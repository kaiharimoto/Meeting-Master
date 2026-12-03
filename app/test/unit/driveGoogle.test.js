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

test('an expired access token is refreshed once and the call repeated', async () => {
  const fake = new FakeGoogle();
  const d = drive(fake);
  d.access = 'stale';
  d.expires = Date.now() + 3600 * 1000;
  await d.create('req-1.json', '{}', { notation: 'req', rid: '1' });
  assert.equal(d.access, 'fake-access-token');
  assert.ok(fake.calls.includes('POST /token'));
});

test('a revoked sign-in says to connect again, and why it might recur weekly', async () => {
  const fake = new FakeGoogle();
  const d = new google.Drive({ fetch: fake.fetch, client: CLIENT, refreshToken: 'revoked' });
  await assert.rejects(d.find({ notation: 'req' }), (err) => {
    assert.equal(err.name, 'DriveAuthError');
    assert.match(err.message, /Connect Google Drive again in Settings/);
    assert.match(err.message, /In production/);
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
