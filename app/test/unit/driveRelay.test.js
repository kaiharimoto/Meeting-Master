'use strict';

// The laptop's end of the Drive relay (src/main/drive/relay.js): requests
// left in the folder, answers collected, and what happens when nobody answers.
// The home server's end is played by FakeGoogle.serve(); the real one is
// checked against this file by server/tests/test_relay_parity.py.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const google = require('../../src/main/drive/google');
const { Relay, toResponse, PROTOCOL } = require('../../src/main/drive/relay');
const { FakeGoogle } = require('./helpers/fakeGoogle');

const CLIENT = { clientId: 'abc.apps.googleusercontent.com', clientSecret: 'shh' };

/** A relay on a clock the test moves: sleep() advances it instead of waiting. */
function setup({ onSleep } = {}) {
  const fake = new FakeGoogle();
  const drive = new google.Drive({ fetch: fake.fetch, client: CLIENT, refreshToken: 'fake-refresh', chunk: 256 * 1024 });
  let clock = 1_000_000;
  const relay = new Relay({
    drive,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      if (onSleep) onSleep(fake, clock);
    },
  });
  return { fake, relay, tick: (ms) => (clock += ms), now: () => clock };
}

const readJson = (fake, kind) => fake.byKind(kind).map((f) => JSON.parse(f.content.toString()));

test('a request is written as the server reads it', async () => {
  const { fake, relay } = setup();
  const rid = await relay.submit({
    method: 'post',
    path: '/jobs/abc/answers',
    query: { a: '1' },
    auth: 'Bearer t',
    json: { questions: ['q'] },
    deadline: 123,
  });
  const [req] = readJson(fake, 'req');
  assert.deepEqual(req, {
    v: PROTOCOL,
    rid,
    method: 'POST',
    path: '/jobs/abc/answers',
    auth: 'Bearer t',
    deadline: 123,
    query: { a: '1' },
    json: { questions: ['q'] },
  });
  assert.equal(fake.byKind('req')[0].appProperties.rid, rid);
  assert.equal(fake.byKind('req')[0].name, `req-${rid}.json`);
});

test('an attachment goes up BEFORE its request, so the server never sees one without it', async () => {
  const { fake, relay } = setup();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-')), 'meeting.wav');
  fs.writeFileSync(file, Buffer.alloc(300 * 1024, 7));
  const rid = await relay.submit({
    method: 'POST',
    path: '/jobs',
    auth: 'Bearer t',
    form: { meeting: '{"x":1}' },
    files: { file: { path: file, type: 'audio/wav' } },
    deadline: 1,
  });
  const order = [...fake.files.values()].sort((a, b) => a.createdTime.localeCompare(b.createdTime));
  const kinds = order.map((f) => f.appProperties.notation).filter((k) => k !== 'root');
  assert.deepEqual(kinds, ['blob', 'req']);
  const [blob] = fake.byKind('blob');
  assert.equal(blob.name, `blob-${rid}-file`);
  assert.equal(blob.content.length, 300 * 1024);
  const [req] = readJson(fake, 'req');
  assert.deepEqual(req.files, { file: { id: blob.id, name: 'meeting.wav', type: 'audio/wav' } });
  assert.deepEqual(req.form, { meeting: '{"x":1}' });
  assert.equal(req.json, undefined);
});

test('an answer is read once, as a Response, and deleted', async () => {
  const { fake, relay } = setup();
  const rid = await relay.submit({ method: 'GET', path: '/health', auth: 'Bearer t', deadline: 1 });
  assert.equal(await relay.collect(rid), null, 'nothing yet');
  fake.serve(() => ({ status: 202, body: { id: 'job-1' } }));
  const res = await relay.collect(rid);
  assert.equal(res.status, 202);
  assert.equal(res.headers.get('x-notation-via'), 'google-drive');
  assert.deepEqual(await res.json(), { id: 'job-1' });
  assert.deepEqual(fake.byKind('res'), [], 'read once');
  assert.equal(await relay.collect(rid), null);
});

test('peek reads an answer without deleting it; discard deletes it', async () => {
  const { fake, relay } = setup();
  const rid = await relay.submit({ method: 'POST', path: '/jobs', auth: 'Bearer t', deadline: 1 });
  assert.equal(await relay.peek(rid), null);
  fake.serve(() => ({ status: 202, body: { id: 'job-1' } }));
  const got = await relay.peek(rid);
  assert.deepEqual(await got.response.json(), { id: 'job-1' });
  assert.equal(fake.byKind('res').length, 1, 'still there until the job id is kept');
  const again = await relay.peek(rid);
  assert.deepEqual(await again.response.json(), { id: 'job-1' }, 'read again after a crash');
  await got.discard();
  assert.deepEqual(fake.byKind('res'), []);
});

test("the relay's own 5xx is an error, a route's is a status", async () => {
  // The live loops stop for the meeting on a route's 503 ("switched off").
  // A home server that restarted mid-request said nothing of the kind.
  const relayAnswer = setup({
    onSleep: (fake) => fake.serve(() => ({
      status: 503, relay: true, body: { detail: 'The home server restarted while handling this. Try again.' },
    })),
  });
  await assert.rejects(
    relayAnswer.relay.send({ method: 'POST', path: '/live/map', auth: 'Bearer t' }, { timeoutMs: 60000 }),
    (err) => err.name === 'RelayError' && err.status === undefined && /restarted while handling this/.test(err.message)
  );
  const routeAnswer = setup({
    onSleep: (fake) => fake.serve(() => ({ status: 503, body: { detail: 'Live map is off.' } })),
  });
  const res = await routeAnswer.relay.send({ method: 'POST', path: '/live/map', auth: 'Bearer t' }, { timeoutMs: 60000 });
  assert.equal(res.status, 503);
  // The relay's 4xx (too late, not allowed) still arrive as statuses, marked.
  const late = toResponse({ status: 410, relay: true, body: '{}' });
  assert.equal(late.status, 410);
  assert.equal(late.headers.get('x-notation-relay'), '1');
  assert.equal(toResponse({ status: 410, body: '{}' }).headers.get('x-notation-relay'), null);
});

test('a binary answer (the PDF) survives the trip byte for byte', async () => {
  const bytes = Buffer.from([0, 1, 2, 255, 254, 37, 80, 68, 70]);
  const res = toResponse({ status: 200, contentType: 'application/pdf', encoding: 'base64', body: bytes.toString('base64') });
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(bytes));
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  // A body-less status must not carry a body (fetch would throw).
  assert.equal(toResponse({ status: 204, body: '' }).status, 204);
  assert.equal(toResponse({ status: 'nonsense' }).status, 502);
});

test('send() waits for the answer like a fetch', async () => {
  const { relay } = setup({
    onSleep: (fake, clock) => {
      if (clock > 1_010_000) fake.serve((req) => ({ status: 200, body: { echo: req.path } }));
    },
  });
  const res = await relay.send({ method: 'GET', path: '/live/config', auth: 'Bearer t' }, { timeoutMs: 60000 });
  assert.deepEqual(await res.json(), { echo: '/live/config' });
});

test('a request nobody collected in time is taken back, with its attachment', async () => {
  const { fake, relay } = setup();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-')), 'a.pdf');
  fs.writeFileSync(file, 'pdf');
  await assert.rejects(
    relay.send({ method: 'POST', path: '/jobs/j/pdf', auth: 'Bearer t', files: { file: { path: file } } }, { timeoutMs: 9000 }),
    (err) => {
      assert.equal(err.name, 'TimeoutError');
      assert.equal(err.relay, 'uncollected');
      assert.match(err.message, /did not pick up this request from Google Drive in time/);
      return true;
    }
  );
  assert.deepEqual(fake.byKind('req'), []);
  assert.deepEqual(fake.byKind('blob'), []);
});

test('a request the server has claimed is left to run, and the wait says so', async () => {
  const { fake, relay } = setup({
    onSleep: (f) => {
      for (const r of f.byKind('req')) r.appProperties.claimed = 'boot-1';
    },
  });
  await assert.rejects(
    relay.send({ method: 'POST', path: '/live/map', auth: 'Bearer t', json: {} }, { timeoutMs: 9000 }),
    (err) => err.relay === 'unanswered' && /took the request from Google Drive but did not answer in time/.test(err.message)
  );
  assert.equal(fake.byKind('req').length, 1, 'still there for the server to finish');
  assert.equal(await relay.withdraw(fake.byKind('req')[0].appProperties.rid), false);
});

test('requestState tells waiting from claimed from gone', async () => {
  const { fake, relay } = setup();
  const rid = await relay.submit({ method: 'GET', path: '/health', auth: 'Bearer t', deadline: 1 });
  assert.equal(await relay.requestState(rid), 'waiting');
  fake.byKind('req')[0].appProperties.claimed = 'boot';
  assert.equal(await relay.requestState(rid), 'claimed');
  fake.serve(() => ({ status: 200, body: {} }));
  assert.equal(await relay.requestState(rid), 'gone');
});

test('a listing Google gives in short pages is read to its end, so a waiting request is not "gone"', async () => {
  // Google's files.list: "The service may return fewer than this value";
  // the list ends only where nextPageToken is absent. Read as one page, a
  // first page that came back empty took back nothing and reported the
  // recording gone.
  const { fake, relay } = setup();
  const rid = await relay.submit({ method: 'GET', path: '/health', auth: 'Bearer t', deadline: 1 });
  fake.emptyPages = 1;
  assert.equal(await relay.requestState(rid), 'waiting');
  fake.byKind('req')[0].appProperties.claimed = 'boot';
  fake.emptyPages = 1;
  assert.equal(await relay.withdraw(rid), false, 'claimed, so left to run');
  for (let i = 0; i < 3; i += 1) await relay.submit({ method: 'GET', path: '/health', auth: 'Bearer t', deadline: 1 });
  fake.pageMax = 1;
  const all = await relay.drive.find({ notation: 'req' }, { fields: 'id', limit: 10 });
  assert.equal(all.length, 4, 'every page read');
  assert.equal((await relay.drive.find({ notation: 'req' }, { fields: 'id', limit: 2 })).length, 2, 'and no more than asked for');
});

test('the heartbeat is read when there is one, and null when the server never looked', async () => {
  const { fake, relay } = setup();
  assert.equal(await relay.heartbeat(), null);
  fake.heartbeat(42, '0.24.0');
  assert.deepEqual(await relay.heartbeat(), { v: 1, version: '0.24.0', at: 42 });
});

test('a cancelled wait takes its request back', async () => {
  const ctl = new AbortController();
  const { fake, relay } = setup({ onSleep: () => ctl.abort() });
  await assert.rejects(
    relay.send({ method: 'GET', path: '/health', auth: 'Bearer t' }, { timeoutMs: 60000, signal: ctl.signal }),
    /cancelled/
  );
  assert.deepEqual(fake.byKind('req'), []);
});

// ---- Google's passing errors (round 6) ---------------------------------------

/** A relay whose Drive waits for nothing between tries. */
function quick({ callTimeoutMs } = {}) {
  const fake = new FakeGoogle();
  const waits = [];
  const drive = new google.Drive({
    fetch: fake.fetch, client: CLIENT, refreshToken: 'fake-refresh', chunk: 256 * 1024,
    sleep: async (ms) => { waits.push(ms); }, ...(callTimeoutMs ? { callTimeoutMs } : {}),
  });
  let clock = 1_000_000;
  const relay = new Relay({ drive, now: () => clock, sleep: async (ms) => { clock += ms; } });
  return { fake, drive, relay, waits };
}

function wavFile(bytes = 300 * 1024) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-relay-'));
  const file = path.join(dir, 'meeting.wav');
  fs.writeFileSync(file, Buffer.alloc(bytes, 1));
  return file;
}

test('one 503 on the request file after a whole recording went up is tried again, not the end of the upload', async () => {
  // Found by review: the recording was stranded in Drive and the upload failed.
  const { fake, relay, waits } = quick();
  fake.fail('POST', /uploadType=multipart/, 503);
  const rid = await relay.submit({ method: 'POST', path: '/jobs', files: { audio: { path: wavFile() } }, deadline: 9e15 });
  assert.equal(fake.byKind('req').length, 1);
  assert.equal(fake.byKind('blob').length, 1);
  assert.equal(readJson(fake, 'req')[0].rid, rid);
  assert.deepEqual(waits, [1000]);
});

for (const [status, reason] of [[429, 'rateLimitExceeded'], [403, 'userRateLimitExceeded'], [500, 'backendError']]) {
  test(`a ${status} (${reason}) is waited out with backoff`, async () => {
    const { fake, drive, waits } = quick();
    fake.fail('GET', /\/drive\/v3\/files\?q=/, status, 3, reason);
    assert.deepEqual(await drive.find({ notation: 'req' }), []);
    assert.deepEqual(waits, [1000, 2000, 4000]);
  });
}

test('a 403 that is not a rate limit is refused at once', async () => {
  const { fake, drive, waits } = quick();
  fake.fail('GET', /\/drive\/v3\/files\?q=/, 403, 1, 'insufficientFilePermissions');
  await assert.rejects(drive.find({ notation: 'req' }), (err) => err.status === 403);
  assert.deepEqual(waits, []);
});

test('passing errors that never pass end after a bounded number of tries, saying so', async () => {
  const { fake, drive, waits } = quick();
  fake.fail('GET', /\/drive\/v3\/files\?q=/, 503, 100);
  await assert.rejects(drive.find({ notation: 'req' }), /Google Drive kept failing \(503/);
  assert.equal(waits.length, google.CALL_TRIES - 1);
});

test('a lost connection is tried again for a look, but never for a POST that may have happened', async () => {
  const { fake, drive, waits } = quick();
  fake.fail('GET', /\/drive\/v3\/files\?q=/, 0, 2);
  assert.deepEqual(await drive.find({ notation: 'req' }), []);
  assert.equal(waits.length, 2);
  fake.fail('POST', /uploadType=multipart/, 0, 1);
  await assert.rejects(drive.create('x.json', '{}', { notation: 'req', rid: 'r' }), /did not answer/);
  assert.equal(fake.byKind('req').length, 0, 'and it made no second file');
});

test('a call that never answers ends at its time limit instead of holding everything for ever', async () => {
  const { fake, drive } = quick({ callTimeoutMs: 50 });
  fake.fail('POST', /uploadType=multipart/, 'hang', 1);
  await assert.rejects(drive.create('x.json', '{}', { notation: 'req', rid: 'r' }), /no answer in/);
});

test('a request file that cannot be written takes its recording back out of Drive', async () => {
  const { fake, relay } = quick();
  fake.fail('POST', /uploadType=multipart/, 400, 1);
  await assert.rejects(relay.submit({ method: 'POST', path: '/jobs', files: { audio: { path: wavFile() } }, deadline: 9e15 }));
  assert.equal(fake.byKind('blob').length, 0, 'no orphan left for nobody to collect');
});

test('a look at Drive that fails while waiting is looked at again, not a reason to ask twice', async () => {
  // Found by review: one blip made send() throw while the home PC was running
  // the request, and the caller's retry ran it twice.
  const { fake, drive } = quick();
  let clock = 1_000_000;
  let looks = 0;
  const relay = new Relay({
    drive,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      looks += 1;
      if (looks === 3) fake.serve(() => ({ status: 200, body: { ok: true } })); // the home PC answers
    },
  });
  await drive.root(); // found before the trouble starts: the request goes in
  fake.fail('GET', /\/drive\/v3\/files\?q=/, 0, 2 * google.CALL_TRIES); // two whole looks fail
  const res = await relay.send({ method: 'GET', path: '/health' }, { timeoutMs: 10 * 60000 });
  assert.equal(res.status, 200);
  assert.equal(fake.byKind('req').length, 0, 'asked once, answered once');
});

test('looks that keep failing to the deadline say Drive failed, not that the home PC was slow', async () => {
  const { fake, drive } = quick();
  let clock = 1_000_000;
  const relay = new Relay({ drive, now: () => clock, sleep: async (ms) => { clock += ms; } });
  await drive.root();
  fake.fail('GET', /\/drive\/v3\/files\?q=/, 503, 10_000); // every look, and the withdraw's own look
  await assert.rejects(
    relay.send({ method: 'GET', path: '/health' }, { timeoutMs: 3 * 60000 }),
    (err) => err.relay === 'unreadable' && /Google Drive kept failing while this laptop waited/.test(err.message)
  );
});

test('a take-back that fails at the deadline says Drive failed, not that the home PC was slow', async () => {
  // Found by review: the failure was swallowed as "not taken back", which
  // reads as "the home server took the request and did not answer", and the
  // meeting map then said the home server was too slow.
  const { fake, drive } = quick();
  let clock = 1_000_000;
  const relay = new Relay({
    drive,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      if (clock - 1_000_000 >= 3 * 60000) fake.fail('DELETE', /\/drive\/v3\/files\//, 400, 10);
    },
  });
  await assert.rejects(
    relay.send({ method: 'GET', path: '/health' }, { timeoutMs: 3 * 60000 }),
    (err) => err.relay === 'unreadable' && /Google Drive kept failing while this laptop waited/.test(err.message)
  );
});

test('a take-back that fails half way leaves the request, so the next one finishes it', async () => {
  // Found by review: the request went first, then the attachment delete
  // failed; the next looks found the request "gone" and failed the meeting as
  // "the home PC collected it, and its answer went missing".
  const { fake, relay } = setup();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-')), 'a.wav');
  fs.writeFileSync(file, 'RIFF');
  const rid = await relay.submit({ method: 'POST', path: '/jobs', auth: 'Bearer t', files: { file: { path: file } }, deadline: 1 });
  fake.fail('DELETE', new RegExp(fake.byKind('blob')[0].id), 400, 1); // the recording's delete
  await assert.rejects(relay.withdraw(rid));
  assert.equal(await relay.requestState(rid), 'waiting', 'not "gone": nobody collected it');
  assert.equal(await relay.withdraw(rid), true);
  assert.deepEqual(fake.byKind('req'), []);
  assert.deepEqual(fake.byKind('blob'), []);
});

test('an answer that lands after the last look, before the deadline, is read, not reported uncollected', async () => {
  // Found by review: the server writes its answer, then deletes the request;
  // withdraw() then found no request and said "taken back", the answer was
  // left unread, and the caller was invited to ask again — running it twice.
  // (The looks are held to the deadline, so the last one is before it: the
  // answer lands between it and the take-back.)
  const { fake, relay } = setup();
  let t = 1_000_000;
  relay.now = () => t;
  relay.sleep = async (ms) => { t += ms; };
  const takeBack = relay.withdraw.bind(relay);
  let landed = false;
  relay.withdraw = async (rid, opts) => {
    assert.ok(t >= 1_000_000 + 90_000, 'taken back at the deadline');
    landed = true;
    fake.serve(() => ({ status: 200, body: { id: 'job-1', state: 'ready' } }));
    return takeBack(rid, opts);
  };
  const res = await relay.send({ method: 'GET', path: '/jobs/job-1', auth: 'Bearer x' }, { timeoutMs: 90_000 });
  assert.ok(landed);
  assert.equal(res.status, 200);
  assert.equal(fake.byKind('res').length, 0, 'the answer was read');
});

test('an outage of minutes just after the last piece is ridden out, saying so, and the recording kept', async () => {
  // Found by review: three tries (about 35 s) at the request file, then the
  // uploaded recording was deleted, while the pieces themselves ride out four
  // minutes. A link that blinked out for a minute cost an hour's upload.
  const { fake, drive } = quick();
  let clock = 1_000_000;
  const relay = new Relay({ drive, now: () => clock, sleep: async (ms) => { clock += ms; } });
  const outageEnds = clock + 3 * 60000;
  const real = fake.fetch;
  drive.fetch = async (url, init = {}) => {
    const isReq = (init.method || '') === 'POST' && /"notation":"req"/.test(String(init.body || ''));
    const look = (init.method || 'GET') === 'GET' && /value%3D%27req%27/.test(url);
    if ((isReq || look) && clock < outageEnds) throw new TypeError('fetch failed', { cause: new Error('ENETUNREACH') });
    return real(url, init);
  };
  const said = [];
  const rid = await relay.submit(
    { method: 'POST', path: '/jobs', auth: 'Bearer x', files: { file: { path: wavFile() } }, deadline: 9e15 },
    { onProgress: (sent, total, info) => { if (info && info.retrying) said.push(info.retrying); } }
  );
  assert.equal(fake.byKind('req').length, 1);
  assert.equal(fake.byKind('req')[0].appProperties.rid, rid);
  assert.equal(fake.byKind('blob').length, 1, 'the recording stays');
  assert.ok(said.length >= 1, 'the wait is shown, not a frozen percentage');
});

test('an outage longer than ten minutes at the request file ends the upload, saying why', async () => {
  const { fake, drive } = quick();
  let clock = 1_000_000;
  const relay = new Relay({ drive, now: () => clock, sleep: async (ms) => { clock += ms; } });
  const real = fake.fetch;
  drive.fetch = async (url, init = {}) => {
    const isReq = (init.method || '') === 'POST' && /"notation":"req"/.test(String(init.body || ''));
    const look = (init.method || 'GET') === 'GET' && /value%3D%27req%27/.test(url);
    if (isReq || look) throw new TypeError('fetch failed', { cause: new Error('ENETUNREACH') });
    return real(url, init);
  };
  const started = clock;
  await assert.rejects(relay.submit({ method: 'POST', path: '/jobs', files: { file: { path: wavFile() } }, deadline: 9e15 }));
  assert.ok(clock - started >= 10 * 60000, 'not before ten minutes');
});

test('the recording\'s own pieces say when they are waiting out a dropped link', async () => {
  const { fake, drive } = quick();
  fake.fail('PUT', /upload_id=/, 0, 2);
  const said = [];
  await drive.upload(wavFile(), 'b', { notation: 'blob', rid: 'r' }, 'audio/wav', {
    onProgress: (sent, total, info) => { if (info && info.retrying) said.push([sent, info.retrying]); },
  });
  assert.equal(said.length, 2);
  assert.match(said[0][1], /fetch failed/);
});

test('a request file whose POST went unanswered is looked for, not lost and not made twice', async () => {
  // Found by review: one dropped connection on the request file, after the
  // whole recording had gone up, threw the recording away.
  for (const landed of [true, false]) {
    const { fake, relay } = setup();
    const real = fake.fetch;
    let dropped = false;
    relay.drive.fetch = async (url, init = {}) => {
      const isReq = (init.method || '') === 'POST' && /"notation":"req"/.test(String(init.body || '')) &&
        /uploadType=multipart/.test(url);
      if (isReq && !dropped) {
        dropped = true;
        if (landed) await real(url, init); // it got there; the answer did not come back
        throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') });
      }
      return real(url, init);
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
    const file = path.join(dir, 'm.wav');
    fs.writeFileSync(file, Buffer.alloc(300 * 1024, 1));
    const rid = await relay.submit({
      method: 'POST', path: '/jobs', auth: 'Bearer x', form: { meeting: '{}' },
      files: { file: { path: file } }, deadline: Date.now() + 60_000,
    });
    assert.ok(dropped, 'the drop happened');
    assert.equal(fake.byKind('req').length, 1, `one request (${landed ? 'landed' : 'lost'})`);
    assert.equal(fake.byKind('req')[0].appProperties.rid, rid);
    assert.equal(fake.byKind('blob').length, 1, 'the recording stays');
  }
});

// ---- Guarantees a review found no test for ------------------------------------

test('a lost sign-in while waiting ends the wait at once, saying so, instead of at the deadline', async () => {
  const { fake, relay, now } = setup();
  const start = now();
  let looks = 0;
  relay.sleep = async (ms) => {
    looks += 1;
    // Signed out from the Google account page half way through the wait.
    if (looks === 2) {
      fake.refreshTokens.clear();
      relay.drive.access = '';
    }
  };
  relay.now = () => start + looks * 5000;
  await assert.rejects(
    relay.send({ method: 'GET', path: '/jobs/j', auth: 'Bearer t' }, { timeoutMs: 10 * 60 * 1000 }),
    (err) => err.name === 'DriveAuthError' && /Connect Google Drive again/.test(err.message)
  );
  assert.ok(looks < 10, `ended after ${looks} looks, not at the ten-minute deadline`);
});

test("an answer read at the deadline is still the relay's error when the relay failed", async () => {
  // The same late look as above, but the answer is the relay's own 503: it
  // must not reach the caller as the route's status.
  const { fake, relay } = setup();
  let t = 1_000_000;
  relay.now = () => t;
  relay.sleep = async (ms) => { t += ms; };
  const takeBack = relay.withdraw.bind(relay);
  let lastLook = false;
  relay.withdraw = async (rid, opts) => {
    lastLook = true;
    fake.serve(() => ({ status: 503, relay: true, body: { detail: 'The home server restarted while handling this. Try again.' } }));
    return takeBack(rid, opts);
  };
  await assert.rejects(
    relay.send({ method: 'POST', path: '/live/map', auth: 'Bearer x' }, { timeoutMs: 90_000 }),
    (err) => err.name === 'RelayError' && /restarted while handling this/.test(err.message)
  );
  assert.ok(lastLook);
});

test('discarding an answer deletes every copy of it, not just the first', async () => {
  // Two copies happen: an answer whose upload Google took but whose reply was
  // lost is written again. One left behind would be read as the answer to
  // nothing, and sit in the owner's Drive.
  const { fake, relay } = setup();
  const rid = await relay.submit({ method: 'POST', path: '/jobs', auth: 'Bearer t', deadline: 1 });
  fake.serve(() => ({ status: 202, body: { id: 'job-1' } }));
  const [first] = fake.byKind('res');
  fake.add(`res-${rid}.json`, first.content, { notation: 'res', rid });
  assert.equal(fake.byKind('res').length, 2);
  const got = await relay.peek(rid);
  await got.discard();
  assert.deepEqual(fake.byKind('res'), []);
});

test('the request file waits out each of Google\'s passing errors, and not a refusal', async () => {
  // Found by review: 5xx and 429 were waited out, but Google's documented
  // 403 rate limits ended the upload at once and deleted the recording.
  for (const [status, reason] of [[503, 'backendError'], [429, 'rateLimitExceeded'], [403, 'userRateLimitExceeded'], [403, 'rateLimitExceeded']]) {
    const { fake, relay } = quick();
    fake.fail('POST', /uploadType=multipart/, status, 2 * google.CALL_TRIES, reason);
    const said = [];
    const rid = await relay.submit(
      { method: 'POST', path: '/jobs', files: { file: { path: wavFile() } }, deadline: 9e15 },
      { onProgress: (sent, total, info) => { if (info && info.retrying) said.push(info.retrying); } }
    );
    assert.equal(fake.byKind('req').length, 1, `${status} ${reason}: the request went in`);
    assert.equal(fake.byKind('req')[0].appProperties.rid, rid);
    assert.equal(fake.byKind('blob').length, 1, `${status} ${reason}: the recording stays`);
    assert.deepEqual(said, [`HTTP ${status}`, `HTTP ${status}`]);
  }
  const { fake, relay } = quick();
  fake.fail('POST', /uploadType=multipart/, 403, 1, 'insufficientFilePermissions');
  await assert.rejects(
    relay.submit({ method: 'POST', path: '/jobs', files: { file: { path: wavFile() } }, deadline: 9e15 }),
    /Google Drive returned 403/
  );
  assert.equal(fake.byKind('req').length, 0);
  assert.equal(fake.byKind('blob').length, 0, 'a refusal is not waited out: the orphan recording is taken back');
});

test('a request file is not waited for past the request\'s own deadline', async () => {
  // Found by review: a map rebuild (about three minutes) waited ten minutes
  // on a Google outage, was written after its caller had given up, and was
  // then blamed on the home PC being "asleep or off".
  const { fake, relay } = quick();
  let clock = 1_000_000;
  relay.now = () => clock;
  relay.sleep = async (ms) => { clock += ms; };
  fake.fail('POST', /uploadType=multipart/, 503, 100000);
  const started = clock;
  await assert.rejects(
    relay.send({ method: 'POST', path: '/live/map', json: {} }, { timeoutMs: 185000 }),
    (err) => {
      assert.match(err.message, /Google Drive kept failing \(503/);
      assert.notEqual(err.relay, 'uncollected');
      return true;
    }
  );
  assert.ok(clock - started <= 185000, `gave up at +${clock - started} ms, past the 185 s deadline`);
  assert.equal(fake.byKind('req').length, 0);
});

test('a request that went in late, after Google kept failing, is not blamed on the home PC', async () => {
  const { fake, relay } = quick();
  let clock = 1_000_000;
  relay.now = () => clock;
  relay.sleep = async (ms) => { clock += ms; };
  fake.fail('POST', /uploadType=multipart/, 503, 30 * google.CALL_TRIES); // about 150 s of 503s
  await assert.rejects(
    relay.send({ method: 'POST', path: '/live/map', json: {} }, { timeoutMs: 185000 }),
    (err) => {
      assert.equal(err.name, 'TimeoutError');
      assert.equal(err.relay, 'unreadable');
      assert.match(err.message, /Google Drive kept failing while this laptop sent the request \(HTTP 503\)/);
      assert.doesNotMatch(err.message, /asleep or off/);
      return true;
    }
  );
  assert.equal(fake.byKind('req').length, 0, 'withdrawn, unclaimed');
});

test('one blip while sending, with minutes still left, is not blamed on Google when the home PC never collects', async () => {
  // Found by review (round 10): any retry while sending, even one dropped
  // piece that cost a second, turned "asleep or off" into "Google kept
  // failing", sending the owner to check Google instead of the home PC.
  for (const blip of ['piece', 'request']) {
    const { fake, relay } = quick();
    const req = blip === 'piece'
      ? { method: 'POST', path: '/jobs', files: { audio: { path: wavFile() } } }
      : { method: 'POST', path: '/live/map', json: {} };
    if (blip === 'piece') fake.fail('PUT', /upload_id=/, 0, 1);
    else fake.fail('POST', /uploadType=multipart/, 0, 1);
    let retried = false;
    await assert.rejects(
      relay.send(req, { timeoutMs: 185000, onProgress: (s, t, info) => { if (info && info.retrying) retried = true; } }),
      (err) => {
        assert.equal(err.name, 'TimeoutError');
        assert.equal(err.relay, 'uncollected', blip);
        assert.match(err.message, /asleep or off/);
        assert.doesNotMatch(err.message, /Google Drive kept failing/);
        return true;
      }
    );
    assert.ok(retried, `the ${blip} was retried`);
    assert.equal(fake.byKind('req').length, 0, 'withdrawn');
    assert.equal(fake.byKind('blob').length, 0, 'with its recording');
  }
});

test('a request file whose POST hangs gives up by the request deadline, not the call limit', async () => {
  // Found by review (round 10): the call in flight ran to its own limit, so
  // a live ask's request file gave up at 300 s against its 185.
  const { fake, relay } = quick({ callTimeoutMs: 20000 });
  fake.fail('POST', /uploadType=multipart/, 'hang', 100);
  const started = Date.now();
  await assert.rejects(
    relay.submit({ method: 'POST', path: '/live/map', json: {}, deadline: relay.now() + 300 }),
    /Google Drive did not answer \(no answer in the time the request had left\)/
  );
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms, not the 20 s call limit`);
  assert.equal(fake.byKind('req').length, 0);
});

test('a request file that landed as the time ran out is found by one last look, and its recording kept', async () => {
  // Found by review (round 10): out of time on a POST with no answer, the
  // recording was taken back at once, so a request that HAD landed pointed
  // the home PC at files deleted under it.
  for (const landed of [true, false]) {
    const { fake, relay } = quick();
    let clock = 1_000_000;
    relay.now = () => clock;
    relay.sleep = async (ms) => { clock += ms; };
    const real = fake.fetch;
    relay.drive.fetch = async (url, init = {}) => {
      const isReq = (init.method || '') === 'POST' && /uploadType=multipart/.test(url) &&
        /"notation":"req"/.test(String(init.body || ''));
      if (isReq) {
        if (landed) await real(url, init); // it got there; the answer did not come back
        clock += 60_000; // and the time ran out while it went
        throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') });
      }
      return real(url, init);
    };
    const req = { method: 'POST', path: '/jobs', files: { audio: { path: wavFile() } }, deadline: clock + 30_000 };
    if (landed) {
      const rid = await relay.submit(req);
      assert.equal(fake.byKind('req').length, 1);
      assert.equal(fake.byKind('req')[0].appProperties.rid, rid);
      assert.equal(fake.byKind('blob').length, 1, 'the recording stays for the request that points at it');
    } else {
      await assert.rejects(relay.submit(req), /fetch failed/);
      assert.equal(fake.byKind('req').length, 0);
      assert.equal(fake.byKind('blob').length, 0, 'an orphan recording is taken back');
    }
  }
});

test('cancelling while the request file waits out an outage takes the recording back', async () => {
  const { fake, drive } = quick();
  const ac = new AbortController();
  let clock = 1_000_000;
  const relay = new Relay({ drive, now: () => clock, sleep: async (ms) => { clock += ms; ac.abort(); } });
  fake.fail('POST', /uploadType=multipart/, 0, 100000);
  await assert.rejects(
    relay.submit({ method: 'POST', path: '/jobs', files: { file: { path: wavFile() } }, deadline: 9e15 }, { signal: ac.signal })
  );
  assert.ok(clock - 1_000_000 <= 5000, 'one wait, then the cancel is seen');
  assert.equal(fake.byKind('req').length, 0);
  assert.equal(fake.byKind('blob').length, 0);
});

test('a heartbeat that is there but cannot be read is an error, not "never checked"', async () => {
  const { fake, relay } = quick();
  fake.add('server.json', JSON.stringify({ v: 1, at: 1 }), { notation: 'heartbeat' });
  fake.fail('GET', /alt=media/, 503, google.CALL_TRIES);
  await assert.rejects(relay.heartbeat(), /Google Drive kept failing \(503/);
  assert.deepEqual(await relay.heartbeat(), { v: 1, at: 1 });
});

test('the wait before looking for an unanswered request file never runs past the deadline', async () => {
  // Found by review (round 10): the five-second wait was not clipped, so a
  // request with two seconds left waited five before giving up.
  const { fake, relay } = quick();
  let clock = 1_000_000;
  relay.now = () => clock;
  const slept = [];
  relay.sleep = async (ms) => { slept.push(ms); clock += ms; };
  fake.fail('POST', /uploadType=multipart/, 0, 100);
  await assert.rejects(relay.submit({ method: 'POST', path: '/live/map', json: {}, deadline: clock + 2000 }), /fetch failed/);
  assert.deepEqual(slept, [2000], 'one wait, of the two seconds left');
  assert.equal(clock, 1_002_000);
});
