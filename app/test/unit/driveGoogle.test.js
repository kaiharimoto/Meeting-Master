'use strict';

// The laptop's Google Drive client (src/main/drive/google.js), against the
// fake in helpers/fakeGoogle.js. The fake is written from Google's
// documentation, not from an observed run; see the note at its top.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const google = require('../../src/main/drive/google');
const { FakeGoogle } = require('./helpers/fakeGoogle');

const CLIENT = { clientId: 'abc.apps.googleusercontent.com', clientSecret: 'shh' };

function drive(fake, extra = {}) {
  return new google.Drive({ fetch: fake.fetch, client: CLIENT, refreshToken: 'fake-refresh', ...extra });
}

function tmpFile(bytes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-test-'));
  const file = path.join(dir, 'meeting.wav');
  fs.writeFileSync(file, bytes);
  return file;
}

// ---- The client file ----------------------------------------------------------

test('the client file is read as Google gives it, wrapped or not', () => {
  const inner = { client_id: CLIENT.clientId, client_secret: 'shh', redirect_uris: ['http://localhost'] };
  assert.deepEqual(google.parseClient(JSON.stringify({ installed: inner })), CLIENT);
  assert.deepEqual(google.parseClient(JSON.stringify(inner)), CLIENT);
});

test('a Web client, a broken file or a file without its pair is refused with a reason', () => {
  assert.throws(
    () => google.parseClient(JSON.stringify({ web: { client_id: CLIENT.clientId, client_secret: 'x' } })),
    /Desktop app/
  );
  assert.throws(() => google.parseClient('{not json'), /not the client file/);
  assert.throws(() => google.parseClient(JSON.stringify({ installed: { client_id: 'abc' } })), /client_id\/client_secret/);
});

// ---- The sign-in request ------------------------------------------------------

test('the sign-in asks only for its own files and the address, with PKCE and a refresh token', () => {
  const { verifier, challenge } = google.pkcePair();
  assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), challenge);
  const url = new URL(google.authUrl(CLIENT, 'http://127.0.0.1:5555/', 'st', challenge));
  assert.equal(url.origin + url.pathname, google.AUTH_URL);
  const q = Object.fromEntries(url.searchParams);
  assert.equal(q.scope, 'openid email https://www.googleapis.com/auth/drive.file');
  assert.equal(q.code_challenge_method, 'S256');
  assert.equal(q.code_challenge, challenge);
  assert.equal(q.access_type, 'offline');
  assert.equal(q.prompt, 'consent');
  assert.equal(q.redirect_uri, 'http://127.0.0.1:5555/');
  assert.equal(q.state, 'st');
});

test('the code is exchanged for a refresh token and the signed-in address', async () => {
  const fake = new FakeGoogle({ email: 'owner@example.com' });
  const { verifier, challenge } = google.pkcePair();
  const back = new URL(fake.approve(google.authUrl(CLIENT, 'http://127.0.0.1:5555/', 'st', challenge)));
  const token = await google.exchangeCode(fake.fetch, CLIENT, back.searchParams.get('code'), verifier, 'http://127.0.0.1:5555/');
  assert.equal(token.email, 'owner@example.com');
  assert.ok(fake.refreshTokens.has(token.refreshToken));
  // The wrong verifier is what an intercepted code looks like.
  const again = new URL(fake.approve(google.authUrl(CLIENT, 'http://127.0.0.1:5555/', 'st', challenge)));
  await assert.rejects(
    google.exchangeCode(fake.fetch, CLIENT, again.searchParams.get('code'), 'wrong', 'http://127.0.0.1:5555/'),
    (err) => err.name === 'DriveAuthError' && /refused the sign-in/.test(err.message)
  );
});

test('a query by property escapes quotes and always leaves out the bin', () => {
  assert.equal(
    google.propsQuery({ notation: 'req', rid: "a'b" }),
    "appProperties has { key='notation' and value='req' } and appProperties has { key='rid' and value='a\\'b' } and trashed = false"
  );
});

// ---- The session --------------------------------------------------------------

test('files are made in one Notation folder and found again by their properties', async () => {
  const fake = new FakeGoogle();
  const d = drive(fake);
  const id = await d.create('req-1.json', '{"a":1}', { notation: 'req', rid: '1' });
  await d.create('req-2.json', '{"a":2}', { notation: 'req', rid: '2' });
  const roots = fake.byKind('root');
  assert.equal(roots.length, 1, 'one folder, made once');
  assert.equal(roots[0].name, 'Notation');
  assert.deepEqual(fake.files.get(id).parents, [roots[0].id]);
  const found = await d.find({ notation: 'req', rid: '1' });
  assert.deepEqual(found.map((f) => f.id), [id]);
  assert.equal((await d.read(id)).toString(), '{"a":1}');
  await d.delete(id);
  await d.delete(id); // already gone: not an error
  assert.deepEqual(await d.find({ notation: 'req', rid: '1' }), []);
});

test('a recording goes up in pieces, resuming from what Google says it has', async () => {
  const fake = new FakeGoogle();
  const d = drive(fake, { chunk: 256 * 1024 });
  const bytes = crypto.randomBytes(256 * 1024 * 2 + 1000);
  const file = tmpFile(bytes);
  const progress = [];
  const id = await d.upload(file, 'blob-r-file', { notation: 'blob', rid: 'r' }, 'audio/wav', {
    onProgress: (sent, total) => progress.push([sent, total]),
  });
  assert.ok(fake.files.get(id).content.equals(bytes), 'every byte arrived, in order');
  assert.equal(fake.files.get(id).mimeType, 'audio/wav');
  assert.deepEqual(progress.at(-1), [bytes.length, bytes.length]);
  assert.equal(progress.length, 3);
  assert.equal(fake.calls.filter((c) => c.startsWith('PUT')).length, 3);
});

test('a piece Google did not keep is sent again, and a stuck upload gives up', async () => {
  const fake = new FakeGoogle();
  const bytes = crypto.randomBytes(256 * 1024 * 2);
  const file = tmpFile(bytes);
  // Google answers the first piece with a 308 and no Range header: it has
  // nothing yet (documented), so the piece is sent again from byte 0.
  let dropped = false;
  const flaky = async (url, init = {}) => {
    if (!dropped && (init.method || '') === 'PUT') {
      dropped = true;
      return new Response(null, { status: 308 });
    }
    return fake.fetch(url, init);
  };
  const id = await drive(fake, { fetch: flaky, chunk: 256 * 1024 }).upload(file, 'b', { notation: 'blob', rid: 'x' }, 'audio/wav');
  assert.ok(fake.files.get(id).content.equals(bytes));

  const stuck = async (url, init = {}) =>
    (init.method || '') === 'PUT' ? new Response(null, { status: 308 }) : fake.fetch(url, init);
  await assert.rejects(
    drive(fake, { fetch: stuck, chunk: 256 * 1024 }).upload(file, 'b', { notation: 'blob', rid: 'y' }, 'audio/wav'),
    /kept refusing/
  );
});

test('an upload survives a 5xx, a dropped connection and a piece Google kept only part of', async () => {
  const fake = new FakeGoogle();
  const waits = [];
  const d = drive(fake, { chunk: 256 * 1024, sleep: async (ms) => waits.push(ms) });
  const bytes = crypto.randomBytes(256 * 1024 * 3 + 777);
  const file = tmpFile(bytes);
  // Google's guide: on a 5xx or a broken connection, wait, ask how much the
  // session has ("bytes */total"), and go on from there.
  fake.fail('PUT', /upload_id=/, 503, 1);
  fake.fail('PUT', /upload_id=/, 0, 1);
  const id = await d.upload(file, 'blob-r-file', { notation: 'blob', rid: 'r' }, 'audio/wav');
  assert.ok(fake.files.get(id).content.equals(bytes), 'every byte arrived once, in order');
  // The 503 costs a wait; the status check after it breaks too, so the next
  // wait is longer; the check after that gets through and the upload goes on.
  assert.deepEqual(waits, [1000, 2000]);

  // A piece Google kept only part of: the 308's Range says where to go on.
  const fake2 = new FakeGoogle();
  fake2.partialNext = 1000;
  const id2 = await drive(fake2, { chunk: 256 * 1024, sleep: async () => {} })
    .upload(file, 'b', { notation: 'blob', rid: 's' }, 'audio/wav');
  assert.ok(fake2.files.get(id2).content.equals(bytes));
});

test('after a piece breaks, the upload asks how much Google has before it sends again', async () => {
  const fake = new FakeGoogle();
  const file = tmpFile(crypto.randomBytes(256 * 1024 * 2));
  const ranges = [];
  let n = 0;
  const once = async (url, init = {}) => {
    if ((init.method || '') === 'PUT') {
      ranges.push(init.headers['Content-Range']);
      if (++n === 2) return new Response('unavailable', { status: 503 });
    }
    return fake.fetch(url, init);
  };
  await drive(fake, { fetch: once, chunk: 256 * 1024, sleep: async () => {} })
    .upload(file, 'b', { notation: 'blob', rid: 's' }, 'audio/wav');
  assert.match(ranges[1], /^bytes 262144-/, 'the second piece');
  assert.equal(ranges[2], `bytes */${256 * 1024 * 2}`, 'then the status check, not the piece again');
  assert.match(ranges[3], /^bytes 262144-/, 'then on from what Google said it has');
});

for (const [status, body, label] of [
  [429, 'Too Many Requests', 'a 429'],
  [403, '{"error":{"errors":[{"domain":"usageLimits","reason":"rateLimitExceeded"}],"code":403}}', 'a 403 rate limit'],
]) {
  test(`${label} is waited out, not taken for a refusal`, async () => {
    const fake = new FakeGoogle();
    const file = tmpFile(crypto.randomBytes(256 * 1024 * 2));
    let n = 0;
    const limited = async (url, init = {}) => {
      if ((init.method || '') === 'PUT' && ++n === 1) return new Response(body, { status });
      return fake.fetch(url, init);
    };
    const waits = [];
    const id = await drive(fake, { fetch: limited, chunk: 256 * 1024, sleep: async (ms) => waits.push(ms) })
      .upload(file, 'b', { notation: 'blob', rid: `r${status}` }, 'audio/wav');
    assert.ok(id);
    assert.equal(waits.length, 1);
  });
}

test('a 403 that is not a rate limit is a refusal', async () => {
  const fake = new FakeGoogle();
  const file = tmpFile(crypto.randomBytes(256 * 1024));
  const forbidden = async (url, init = {}) => {
    if ((init.method || '') === 'PUT') return new Response('{"error":{"errors":[{"reason":"forbidden"}]}}', { status: 403 });
    return fake.fetch(url, init);
  };
  await assert.rejects(
    drive(fake, { fetch: forbidden, chunk: 256 * 1024, sleep: async () => assert.fail('not waited on') })
      .upload(file, 'b', { notation: 'blob', rid: 'f' }, 'audio/wav'),
    /refused part of an upload \(403\)/
  );
});

test('a proxy that breaks every piece but lets the status check through cannot keep the upload going', async () => {
  const fake = new FakeGoogle();
  const file = tmpFile(crypto.randomBytes(256 * 1024 * 3));
  // Found by review: a 308 from the empty status check reset the count, so
  // this looped for ever (204 tries and counting).
  let dataPuts = 0;
  let checks = 0;
  const proxy = async (url, init = {}) => {
    if ((init.method || '') === 'PUT') {
      if (/^bytes \*\//.test(init.headers['Content-Range'])) checks += 1;
      else if (++dataPuts > 100) return new Response('the loop never ended', { status: 400 });
      else if (dataPuts > 1) return new Response('bad gateway', { status: 502 });
    }
    return fake.fetch(url, init);
  };
  await assert.rejects(
    drive(fake, { fetch: proxy, chunk: 256 * 1024, sleep: async () => {} })
      .upload(file, 'b', { notation: 'blob', rid: 'p' }, 'audio/wav'),
    /kept breaking off \(HTTP 502\)/
  );
  assert.equal(dataPuts, 1 + google.UPLOAD_TRIES, 'the first piece, then six that gained nothing');
  assert.ok(checks >= google.UPLOAD_TRIES - 1, 'it did ask how much Google had');
});

test('a try that moves the upload on starts the count again', async () => {
  const fake = new FakeGoogle();
  const pieces = google.UPLOAD_TRIES + 2;
  const file = tmpFile(crypto.randomBytes(256 * 1024 * pieces));
  // Every piece fails once before it goes: more failures in all than
  // UPLOAD_TRIES, never that many in a row without progress.
  let n = 0;
  const flaky = async (url, init = {}) => {
    if ((init.method || '') === 'PUT' && !/^bytes \*\//.test(init.headers['Content-Range']) && ++n % 2 === 1) {
      return new Response('unavailable', { status: 503 });
    }
    return fake.fetch(url, init);
  };
  const id = await drive(fake, { fetch: flaky, chunk: 256 * 1024, sleep: async () => {} })
    .upload(file, 'b', { notation: 'blob', rid: 'q' }, 'audio/wav');
  assert.ok(id);
});

test('an upload that keeps breaking off gives up and says how much got there; a closed session is not retried', async () => {
  const fake = new FakeGoogle();
  const bytes = crypto.randomBytes(256 * 1024 * 2);
  const file = tmpFile(bytes);
  // The first piece goes; then every call to the session breaks.
  let puts = 0;
  const broken = async (url, init = {}) => {
    if ((init.method || '') === 'PUT' && ++puts > 1) throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') });
    return fake.fetch(url, init);
  };
  const waits = [];
  await assert.rejects(
    drive(fake, { fetch: broken, chunk: 256 * 1024, sleep: async (ms) => waits.push(ms) })
      .upload(file, 'b', { notation: 'blob', rid: 'x' }, 'audio/wav'),
    /kept breaking off \(fetch failed\), so it stopped\. Nothing reached the home PC; press Upload again/
  );
  assert.equal(waits.length, google.DROP_TRIES - 1, 'a dropped connection is waited on longer');
  assert.ok(waits.every((ms, i) => i === 0 || ms >= waits[i - 1]), 'each wait at least as long as the last');

  fake.fail('PUT', /upload_id=/, 404, 1);
  await assert.rejects(
    drive(fake, { chunk: 256 * 1024, sleep: async () => assert.fail('a closed session is not waited on') })
      .upload(file, 'b', { notation: 'blob', rid: 'y' }, 'audio/wav'),
    /closed the upload before it finished/
  );
  fake.fail('PUT', /upload_id=/, 400, 1);
  await assert.rejects(
    drive(fake, { chunk: 256 * 1024, sleep: async () => assert.fail('a 400 is not retried') })
      .upload(file, 'b', { notation: 'blob', rid: 'z' }, 'audio/wav'),
    /refused part of an upload \(400\)/
  );
});

test('a token refresh that fails in passing, drops or hangs is tried again', async () => {
  // Found by review: the refresh ran outside the call's retries and time
  // limit, so after an hour-long upload one 503 at the token endpoint failed
  // the request file and took the recording back out of Drive.
  for (const status of [503, 0, 'hang']) {
    const fake = new FakeGoogle();
    fake.fail('POST', /^\/token$/, status, 1);
    const waits = [];
    const files = await drive(fake, { callTimeoutMs: 50, sleep: async (ms) => waits.push(ms) })
      .find({ notation: 'root' });
    assert.deepEqual(files, [], `after a ${status} at the token endpoint`);
    assert.equal(waits.length, 1, `one wait after a ${status}`);
  }
  // A lost sign-in is not passing: it is said at once.
  const fake = new FakeGoogle();
  await assert.rejects(
    new google.Drive({ fetch: fake.fetch, client: CLIENT, refreshToken: 'revoked',
      sleep: async () => assert.fail('a lost sign-in is not waited on') }).find({ notation: 'root' }),
    (err) => err.name === 'DriveAuthError'
  );
  // Nor is it tried for ever.
  const down = new FakeGoogle();
  down.fail('POST', /^\/token$/, 503, 99);
  await assert.rejects(drive(down, { sleep: async () => {} }).find({ notation: 'root' }),
    /Could not refresh the Google sign-in \(503\)/);
});

test('a piece that hangs is given up on and resumed, without waiting for ever', async () => {
  const fake = new FakeGoogle();
  const bytes = crypto.randomBytes(256 * 1024 * 2);
  const file = tmpFile(bytes);
  let hung = false;
  const hangOnce = async (url, init = {}) => {
    if (!hung && (init.method || '') === 'PUT') {
      hung = true;
      // A connection that silently died: nothing comes back until aborted.
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }
    return fake.fetch(url, init);
  };
  const id = await drive(fake, { fetch: hangOnce, chunk: 256 * 1024, pieceTimeoutMs: 50, sleep: async () => {} })
    .upload(file, 'b', { notation: 'blob', rid: 'h' }, 'audio/wav');
  assert.ok(fake.files.get(id).content.equals(bytes));
});

test('a cancelled upload stops at once and is not retried', async () => {
  const fake = new FakeGoogle();
  const file = tmpFile(crypto.randomBytes(256 * 1024 * 2));
  const ac = new AbortController();
  const cancelling = async (url, init = {}) => {
    if ((init.method || '') === 'PUT') {
      ac.abort();
      throw new DOMException('aborted', 'AbortError');
    }
    return fake.fetch(url, init);
  };
  await assert.rejects(
    drive(fake, { fetch: cancelling, chunk: 256 * 1024, sleep: async () => assert.fail('not retried') })
      .upload(file, 'b', { notation: 'blob', rid: 'c' }, 'audio/wav', { signal: ac.signal }),
    /cancelled/
  );
});

test('a Notation folder put in the bin is replaced, so files sent later are not binned with it', async () => {
  const fake = new FakeGoogle();
  let now = Date.now();
  const d = drive(fake, { now: () => now });
  await d.create('req-1.json', '{}', { notation: 'req', rid: '1' });
  const first = await d.root();
  fake.trash(first);
  assert.deepEqual(await d.find({ notation: 'req', rid: '1' }), [], 'binned with its folder');
  // Within a few minutes the folder is looked up again and a new one made.
  now += google.ROOT_TTL_MS + 1;
  await d.create('req-2.json', '{}', { notation: 'req', rid: '2' });
  assert.notEqual(await d.root(), first);
  assert.equal((await d.find({ notation: 'req', rid: '2' })).length, 1, 'the server can find it');
});

test('a folder that is gone altogether is found again at once', async () => {
  const fake = new FakeGoogle();
  const d = drive(fake);
  await d.create('req-1.json', '{}', { notation: 'req', rid: '1' });
  const first = await d.root();
  // Deleted for good: making a file in it is a 404 for the parent.
  fake.files.delete(first);
  const real = fake.create.bind(fake);
  fake.create = (meta, content) => {
    if ((meta.parents || []).includes(first)) throw Object.assign(new Error('parent gone'), { gone: true });
    return real(meta, content);
  };
  const realFetch = fake.fetch;
  const d2 = drive(fake, {
    fetch: async (url, init) => {
      try {
        return await realFetch(url, init);
      } catch (err) {
        if (err.gone) return new Response(JSON.stringify({ error: { code: 404, message: `File not found: ${first}.` } }), { status: 404 });
        throw err;
      }
    },
  });
  d2.rootId = first;
  d2.rootAt = Date.now();
  const id = await d2.create('req-2.json', '{}', { notation: 'req', rid: '2' });
  assert.notEqual(fake.files.get(id).parents[0], first);
});

test('an expired access token is refreshed once and the call repeated', async () => {
  const fake = new FakeGoogle();
  const d = drive(fake);
  d.access = 'stale';
  d.expires = Date.now() + 3600 * 1000;
  await d.create('req-1.json', '{}', { notation: 'req', rid: '1' });
  assert.equal(d.access, 'fake-access-token');
  assert.ok(fake.calls.includes('POST /token'));
});

test("a Workspace admin's block is a lost sign-in that names the admin, not a passing error", async () => {
  const fake = new FakeGoogle();
  const d = new google.Drive({ fetch: fake.fetch, client: CLIENT, refreshToken: 'admin-blocked' });
  await assert.rejects(d.find({ notation: 'req' }), (err) =>
    err.name === 'DriveAuthError' && /Workspace admin has blocked this app's access to Drive/.test(err.message));
  assert.equal(fake.calls.filter((c) => c.endsWith('/token')).length, 1, 'asked once: no retry helps');
});

test('a deleted sign-in client is a lost sign-in that says to make a new client, not a passing error', async () => {
  // Found by review: it read as "Could not refresh the Google sign-in (401)",
  // so Settings never said signed out.
  const fake = new FakeGoogle();
  const d = new google.Drive({ fetch: fake.fetch, client: CLIENT, refreshToken: 'deleted-client',
    sleep: async () => assert.fail('no wait helps') });
  await assert.rejects(d.find({ notation: 'req' }), (err) =>
    err.name === 'DriveAuthError' && /no longer exists/.test(err.message) && /step 1\.5/.test(err.message));
  assert.equal(d.authError, 'deleted_client');
});

test('a revoked sign-in says to connect again, and why it might recur weekly', async () => {
  const fake = new FakeGoogle();
  const d = new google.Drive({ fetch: fake.fetch, client: CLIENT, refreshToken: 'revoked' });
  await assert.rejects(d.find({ notation: 'req' }), (err) => {
    assert.equal(err.name, 'DriveAuthError');
    assert.match(err.message, /Connect Google Drive again in Settings/);
    assert.match(err.message, /In production/);
    // Google's reason ends in its own full stop: one, not "revoked.)."
    assert.match(err.message, /\(Token has been expired or revoked\)\. Connect/);
    return true;
  });
});

test('a Drive error carries Google\'s own message and status', async () => {
  const fake = new FakeGoogle();
  const d = drive(fake);
  await assert.rejects(d.read('no-such-file'), (err) => err.status === 404 && /File not found/.test(err.message));
  const offline = async () => {
    throw new TypeError('fetch failed');
  };
  await assert.rejects(
    new google.Drive({ fetch: offline, client: CLIENT, refreshToken: 'fake-refresh' }).find({ notation: 'req' }),
    /Could not reach Google/
  );
});

test('upload pieces must be a multiple of 256 KiB, as Google requires', () => {
  assert.throws(() => drive(new FakeGoogle(), { chunk: 1000 }), /256 KiB/);
  assert.equal(google.CHUNK % (256 * 1024), 0);
});

// ---- Guarantees a review found no test for ------------------------------------

test('a listing whose body breaks off is asked for again, never read as an empty folder', async () => {
  const fake = new FakeGoogle();
  const d = drive(fake, { sleep: async () => {} });
  const id = await d.create('req-x.json', '{}', { notation: 'req', rid: 'x' });
  let broken = 2;
  const breaks = async (url, init = {}) => {
    if ((init.method || 'GET') === 'GET' && /\/drive\/v3\/files\?/.test(url) && broken > 0) {
      broken -= 1;
      // A 200 whose body stops half way: what a dropped link looks like once
      // Google has answered.
      return new Response('{"files":[{"id":"', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return fake.fetch(url, init);
  };
  d.fetch = breaks;
  const found = await d.find({ notation: 'req', rid: 'x' }, { fields: 'id' });
  assert.deepEqual(found.map((f) => f.id), [id]);
  assert.equal(broken, 0);
  // One that never stops breaking is an error, still not an empty folder.
  d.fetch = async (url, init = {}) => ((init.method || 'GET') === 'GET' && /\/drive\/v3\/files\?/.test(url)
    ? new Response('{"files":[', { status: 200 })
    : fake.fetch(url, init));
  await assert.rejects(d.find({ notation: 'req', rid: 'x' }), /list of files kept breaking off/);
});

test('a listing whose body stalls half way is cut off at the time limit and asked again', { timeout: 10000 }, async () => {
  const fake = new FakeGoogle();
  const d = drive(fake, { sleep: async () => {}, callTimeoutMs: 100 });
  const id = await d.create('req-y.json', '{}', { notation: 'req', rid: 'y' });
  let stalled = false;
  d.fetch = async (url, init = {}) => {
    if (!stalled && (init.method || 'GET') === 'GET' && /\/drive\/v3\/files\?/.test(url)) {
      stalled = true;
      // fetch's own behaviour: aborting the signal after the answer came
      // errors the body that is still being read.
      const body = new ReadableStream({
        start(ctl) {
          ctl.enqueue(new TextEncoder().encode('{"files":['));
          init.signal.addEventListener('abort', () => ctl.error(new DOMException('aborted', 'AbortError')));
        },
      });
      return new Response(body, { status: 200 });
    }
    return fake.fetch(url, init);
  };
  // A real stalled socket keeps the process alive; the stub has none, and the
  // call's own timer is unref'd once Google has answered.
  const socket = setInterval(() => {}, 1000);
  try {
    const found = await d.find({ notation: 'req', rid: 'y' }, { fields: 'id' });
    assert.deepEqual(found.map((f) => f.id), [id]);
    assert.ok(stalled);
  } finally {
    clearInterval(socket);
  }
});

test('a 408 is a passing error, waited out like a 5xx', async () => {
  const fake = new FakeGoogle();
  fake.fail('GET', /^\/drive\/v3\/files\?/, 408, 1);
  const waits = [];
  const found = await drive(fake, { sleep: async (ms) => waits.push(ms) }).find({ notation: 'root' });
  assert.deepEqual(found, []);
  assert.equal(waits.length, 1);
});

test('an upload that keeps dropping waits longer each time, but never more than half a minute', async () => {
  const fake = new FakeGoogle();
  const bytes = crypto.randomBytes(256 * 1024 * 2);
  const file = tmpFile(bytes);
  let drops = 9;
  const dropping = async (url, init = {}) => {
    if ((init.method || '') === 'PUT' && drops > 0) {
      drops -= 1;
      throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') });
    }
    return fake.fetch(url, init);
  };
  const waits = [];
  const id = await drive(fake, { fetch: dropping, chunk: 256 * 1024, sleep: async (ms) => waits.push(ms) })
    .upload(file, 'b', { notation: 'blob', rid: 'cap' }, 'audio/wav');
  assert.ok(fake.files.get(id).content.equals(bytes));
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000]);
});

test('an upload session whose opening answer was lost is opened again', async () => {
  const fake = new FakeGoogle();
  const bytes = crypto.randomBytes(1000);
  const file = tmpFile(bytes);
  let dropped = false;
  const dropStart = async (url, init = {}) => {
    if (!dropped && (init.method || '') === 'POST' && /uploadType=resumable/.test(url)) {
      dropped = true;
      throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') });
    }
    return fake.fetch(url, init);
  };
  const id = await drive(fake, { fetch: dropStart, sleep: async () => {} })
    .upload(file, 'b', { notation: 'blob', rid: 'start' }, 'audio/wav');
  assert.ok(dropped);
  assert.ok(fake.files.get(id).content.equals(bytes));
});

test('a piece that hangs is given up on even when the caller passed no signal of its own', { timeout: 10000 }, async () => {
  // The hang test above rejects at once when fetch is given no signal, which
  // looks like a dropped connection: this one hangs whatever it is given, so
  // only the piece's own time limit can end it.
  const fake = new FakeGoogle();
  const bytes = crypto.randomBytes(256 * 1024 * 2);
  const file = tmpFile(bytes);
  let hung = false;
  const hangOnce = async (url, init = {}) => {
    if (!hung && (init.method || '') === 'PUT') {
      hung = true;
      return new Promise((_, reject) => {
        if (init.signal) init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }
    return fake.fetch(url, init);
  };
  const id = await drive(fake, { fetch: hangOnce, chunk: 256 * 1024, pieceTimeoutMs: 50, sleep: async () => {} })
    .upload(file, 'b', { notation: 'blob', rid: 'h2' }, 'audio/wav');
  assert.ok(fake.files.get(id).content.equals(bytes));
});

test('a listing gives only the fields it asked for, as Google does', async () => {
  // The fake honours the field mask: a listing that forgot appProperties
  // would read every request as malformed against the real Drive.
  const fake = new FakeGoogle();
  const d = drive(fake);
  await d.create('req-1.json', '{"a":1}', { notation: 'req', rid: '1' });
  const [bare] = await d.find({ notation: 'req', rid: '1' }, { fields: 'id' });
  assert.deepEqual(Object.keys(bare), ['id']);
  const [full] = await d.find({ notation: 'req', rid: '1' });
  assert.deepEqual(full.appProperties, { notation: 'req', rid: '1' });
});

// ---- Round 10 facts review: guarantees with no test ----------------------------

test('a token refresh that never answers is given up on after a minute, not the five a call gets', async (t) => {
  // Documented (ARCHITECTURE.md, the Drive relay's time limits): a token is a
  // few hundred bytes, so its refresh is held to a minute.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = new FakeGoogle();
  let hanging = 0;
  const fetch = (url, init = {}) => {
    if (/\/token$/.test(new URL(url).pathname) && hanging === 0) {
      hanging += 1;
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }
    return fake.fetch(url, init);
  };
  let done = false;
  const waits = [];
  const found = drive(fake, { fetch, sleep: async (ms) => { waits.push(ms); } })
    .find({ notation: 'root' })
    .then((v) => { done = true; return v; });
  const turns = async () => { for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r)); };
  await turns();
  assert.equal(hanging, 1, 'the refresh is out');
  t.mock.timers.tick(59_000);
  await turns();
  assert.equal(done, false, 'still waiting at 59 s');
  t.mock.timers.tick(1_000);
  await turns();
  assert.equal(done, true, 'given up on at a minute, and asked again');
  assert.deepEqual(await found, []);
  assert.equal(waits.length, 1);
});

test('a token answer of 200 whose body breaks off is asked for again, not taken for a sign-in', async () => {
  const fake = new FakeGoogle();
  let broken = 0;
  const fetch = async (url, init = {}) => {
    if (/\/token$/.test(new URL(url).pathname) && broken === 0) {
      broken += 1;
      return new Response('{"access_token": "ya29.half', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return fake.fetch(url, init);
  };
  const waits = [];
  const found = await drive(fake, { fetch, sleep: async (ms) => { waits.push(ms); } }).find({ notation: 'root' });
  assert.deepEqual(found, []);
  assert.equal(broken, 1);
  assert.equal(waits.length, 1, 'one wait, then a good token');
});

test('a 408 on an upload piece is waited out and the piece sent again, as for a 5xx', async () => {
  // Documented: ARCHITECTURE.md lists 408 among the passing errors of an upload.
  const fake = new FakeGoogle();
  const bytes = crypto.randomBytes(256 * 1024 * 2);
  fake.fail('PUT', /upload_id=/, 408, 1);
  const waits = [];
  const id = await drive(fake, { chunk: 256 * 1024, sleep: async (ms) => { waits.push(ms); } })
    .upload(tmpFile(bytes), 'b', { notation: 'blob', rid: 'q' }, 'audio/wav');
  assert.ok(fake.files.get(id).content.equals(bytes));
  assert.equal(waits.length, 1);
});

// The message is the one the owner's home PC showed (OBSERVED 2026-12-07); the
// rest of the body is the shape Google documents for its JSON errors.
const SCOPE_403 = JSON.stringify({ error: {
  code: 403, message: 'Request had insufficient authentication scopes.',
  errors: [{ message: 'Insufficient Permission', domain: 'global', reason: 'insufficientPermissions' }],
  status: 'PERMISSION_DENIED',
} });

test('a sign-in without the Drive box ticked is refused, saying which box', async () => {
  const answer = (scope) => async () => new Response(JSON.stringify({
    access_token: 'a', refresh_token: 'r', id_token: '', scope,
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  await assert.rejects(
    google.exchangeCode(answer('openid https://www.googleapis.com/auth/userinfo.email'), CLIENT, 'c', 'v', 'http://127.0.0.1:1/'),
    (err) => err.name === 'DriveAuthError' && /tick that box/.test(err.message)
  );
  const ok = await google.exchangeCode(answer('openid https://www.googleapis.com/auth/drive.file'), CLIENT, 'c', 'v', 'http://127.0.0.1:1/');
  assert.equal(ok.refreshToken, 'r');
});

test('a Drive call refused for scope is a lost sign-in that says what to tick, not a passing error', async () => {
  const fetchImpl = async (url) => (new URL(url).host === 'oauth2.googleapis.com'
    ? new Response(JSON.stringify({ access_token: 'a', expires_in: 3599 }), { status: 200 })
    : new Response(SCOPE_403, { status: 403, headers: { 'content-type': 'application/json' } }));
  const drive = new google.Drive({ fetch: fetchImpl, client: CLIENT, refreshToken: 'r' });
  await assert.rejects(drive.find({ notation: 'req' }), (err) => err.name === 'DriveAuthError' && /tick that box/.test(err.message));
  assert.equal(drive.authError, 'insufficient_scope');
});
