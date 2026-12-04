'use strict';

// An ask through Google Drive ends by its limit, whatever Google does
// (src/main/drive/google.js, relay.js; homeClient.askLimitMs). The live
// loops' GPU lock remembers an abandoned ask for exactly that long, so an ask
// that ran past it let the closing map rebuild go out beside it (found by
// review, round 11: a hung token refresh kept a three-minute ask out for 13
// minutes, a hung look for five).
//
// Real-scale times: Date and the timers are mocked and moved on a quarter
// second at a time; Google is the repo's fake.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const google = require('../../src/main/drive/google');
const { Relay, AFTER_DEADLINE_MS, LAST_LOOK_MS } = require('../../src/main/drive/relay');
const homeClient = require('../../src/main/homeClient');
const { FakeGoogle } = require('./helpers/fakeGoogle');

const CLIENT = { clientId: 'abc.apps.googleusercontent.com', clientSecret: 'shh' };
const LIVE = 110000; // the map's own limit (postLiveMap)
const DEADLINE = homeClient.__test.driveTimeout(LIVE);
const LIMIT = homeClient.askLimitMs(LIVE); // what the GPU lock trusts

const flush = async () => {
  for (let i = 0; i < 30; i += 1) await new Promise((r) => setImmediate(r));
};

function rig(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_700_000_000_000 });
  const fake = new FakeGoogle();
  const drive = new google.Drive({ fetch: fake.fetch, client: CLIENT, refreshToken: 'fake-refresh', chunk: 256 * 1024 });
  const relay = new Relay({ drive });
  return { fake, drive, relay };
}

/** Run `p` to its end on the mocked clock: how long it took, and how it ended. */
async function run(t, p, capMs = 60 * 60 * 1000) {
  const t0 = Date.now();
  let done = false;
  let value;
  let err;
  p.then((v) => { value = v; done = true; }, (e) => { err = e; done = true; });
  while (!done && Date.now() - t0 < capMs) {
    await flush();
    if (!done) t.mock.timers.tick(250);
  }
  await flush();
  return { ms: Date.now() - t0, value, err, done };
}

const mapAsk = (relay) => relay.send({ method: 'POST', path: '/live/map', json: {} }, { timeoutMs: DEADLINE });

/** A fetch that never answers until its signal is aborted. */
const hang = (init) => new Promise((_, reject) => {
  init.signal.addEventListener('abort', () => reject(new Error('aborted')));
});

const SCENARIOS = {
  'the request file POST hangs': (fake) => fake.fail('POST', /uploadType=multipart/, 'hang', 1),
  'Google 503s the request file for good': (fake) => fake.fail('POST', /uploadType=multipart/, 503, 1e6),
  'the Notation folder lookup before the POST hangs': (fake) => fake.fail('GET', /notation.*root|root.*notation/, 'hang', 1),
  'every token refresh hangs': (fake) => fake.fail('POST', /\/token/, 'hang', 1e6),
  'the first look for the answer hangs': (fake) => fake.fail('GET', /notation.*res|res.*notation/, 'hang', 1),
  'the look at 180 s hangs': (fake) => setTimeout(() => fake.fail('GET', /notation.*res|res.*notation/, 'hang', 1), 180000),
  'the take-back at the deadline hangs': (fake) => setTimeout(() => fake.fail('GET', /notation.*req|req.*notation/, 'hang', 1), DEADLINE),
  // The look made between tries, for a request file whose POST went
  // unanswered (it may have landed), is held to the deadline too.
  'every request file POST drops its connection and every look for it hangs': (fake) => {
    fake.fail('POST', /uploadType=multipart/, 0, 1e6);
    fake.fail('GET', /notation.*req|req.*notation/, 'hang', 1e6);
  },
};

for (const [name, arrange] of Object.entries(SCENARIOS)) {
  test(`a live ask ends by its limit when ${name}`, async (t) => {
    const { fake, relay } = rig(t);
    arrange(fake);
    const r = await run(t, mapAsk(relay));
    assert.ok(r.done && r.err, 'it ended, unanswered');
    assert.ok(r.ms <= LIMIT, `ended at ${r.ms / 1000} s, limit ${LIMIT / 1000} s`);
  });
}

test('a live ask ends by its limit when every listing 503s once the request is in', async (t) => {
  const { fake, relay } = rig(t);
  const real = fake.fetch;
  let inside = false;
  relay.drive.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (inside && method === 'GET' && /\/drive\/v3\/files$/.test(new URL(url).pathname)) {
      return new Response(JSON.stringify({ error: { code: 503, message: 'x', errors: [{ reason: 'backendError' }] } }), { status: 503 });
    }
    const res = await real(url, init);
    if (method === 'POST' && /uploadType=multipart/.test(url)) inside = true;
    return res;
  };
  const r = await run(t, mapAsk(relay));
  assert.equal(r.err && r.err.relay, 'unreadable');
  assert.ok(r.ms <= LIMIT, `ended at ${r.ms / 1000} s, limit ${LIMIT / 1000} s`);
});

test('a token refresh that falls due mid-wait and hangs is held to the ask', async (t) => {
  const { fake, relay, drive } = rig(t);
  const real = fake.fetch;
  let hung = 0;
  drive.fetch = async (url, init = {}) => {
    if (/\/token$/.test(new URL(url).pathname) && drive.access && hung === 0) {
      hung += 1;
      return hang(init);
    }
    return real(url, init);
  };
  const p = mapAsk(relay);
  setTimeout(() => { drive.expires = 0; }, 150000);
  const r = await run(t, p);
  assert.ok(r.done && r.ms <= LIMIT, `ended at ${r.ms / 1000} s, limit ${LIMIT / 1000} s`);
});

test('the margin covers the clean-up after the deadline', () => {
  assert.ok(LIMIT >= DEADLINE + AFTER_DEADLINE_MS, 'the take-back and last look fit');
  assert.ok(AFTER_DEADLINE_MS >= LAST_LOOK_MS);
});

test('a call held to a time: its backoff, a 401 retried, a find and a listing never run past it', async (t) => {
  const { fake, drive } = rig(t);
  // A 503 then a hang: the backoff and the second try share the time.
  fake.fail('GET', /\/drive\/v3\/files/, 503, 1);
  fake.fail('GET', /\/drive\/v3\/files/, 'hang', 1);
  let r = await run(t, drive.find({ notation: 'res', rid: 'a' }, { within: 20000 }));
  assert.ok(r.err && r.ms <= 20000, `find: ${r.ms / 1000} s`);
  // A 401 asks for a new token and tries again, still within the time.
  fake.fail('GET', /\/drive\/v3\/files/, 401, 1);
  fake.fail('GET', /\/drive\/v3\/files/, 'hang', 1);
  r = await run(t, drive.call('GET', 'https://www.googleapis.com/drive/v3/files?q=x', { within: 20000 }));
  assert.ok(r.err && r.ms <= 20000, `a 401 retried: ${r.ms / 1000} s`);
  // A listing whose body breaks off is tried again within the time, not past it.
  const real = fake.fetch;
  drive.fetch = async (url, init = {}) => {
    if (/\/drive\/v3\/files$/.test(new URL(url).pathname)) {
      return new Response('{"files": [', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return real(url, init);
  };
  r = await run(t, drive.find({ notation: 'res', rid: 'b' }, { within: 5000 }));
  assert.ok(r.err && r.ms <= 5000, `a broken listing: ${r.ms / 1000} s`);
});

test('an error body that never finishes is cut off at the call\'s time', async (t) => {
  // Found by review: the timer was cleared before the body of a 503 was
  // read, so one that stalled held the call for good.
  const { fake, drive } = rig(t);
  const real = fake.fetch;
  let stalled = 0;
  drive.fetch = async (url, init = {}) => {
    if (/\/drive\/v3\/files$/.test(new URL(url).pathname) && stalled === 0) {
      stalled += 1;
      const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"error": {"code": 503,')); } });
      return new Response(body, { status: 503, headers: { 'content-type': 'application/json' } });
    }
    return real(url, init);
  };
  const r = await run(t, drive.find({ notation: 'res', rid: 'x' }, { within: 20000 }), 30 * 60 * 1000);
  assert.ok(r.done, 'it ended');
  assert.ok(r.ms <= 20000, `${r.ms / 1000} s`);
  assert.match(r.err.message, /until the request ran out of time/);
});

test('no request file is posted once the deadline has passed', async (t) => {
  // Found by review: after the wait clipped to the deadline, one more POST
  // went out with a millisecond to answer in.
  const { fake, relay } = rig(t);
  fake.fail('POST', /uploadType=multipart/, 503, 1e6);
  let late = 0;
  const real = fake.fetch;
  relay.drive.fetch = async (url, init = {}) => {
    if ((init.method || 'GET') === 'POST' && /uploadType=multipart/.test(url) && Date.now() >= t0 + DEADLINE) late += 1;
    return real(url, init);
  };
  const t0 = Date.now();
  await run(t, mapAsk(relay));
  assert.equal(late, 0);
});

test('a request file that landed unanswered is found even when later tries were refused', async (t) => {
  // Found by review: the last look was made only when the LAST try had no
  // answer, so a first POST that landed, then 503s to the end, took the
  // recording back out of Drive while its request stayed there.
  const fake = new FakeGoogle();
  let clock = 1_000_000;
  const sleep = async (ms) => { clock += ms; };
  const drive = new google.Drive({ fetch: fake.fetch, client: CLIENT, refreshToken: 'fake-refresh', chunk: 256 * 1024, sleep, now: () => clock });
  const relay = new Relay({ drive, now: () => clock, sleep });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deadline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wav = path.join(dir, 'm.wav');
  fs.writeFileSync(wav, Buffer.alloc(300 * 1024, 1));
  const real = fake.fetch;
  let posts = 0;
  let landedAt = null;
  drive.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    if (method === 'POST' && /uploadType=multipart/.test(url) && /"notation":"req"/.test(String(init.body || ''))) {
      posts += 1;
      if (posts === 1) {
        await real(url, init);
        landedAt = clock;
        throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') });
      }
      return new Response(JSON.stringify({ error: { code: 503, message: 'x', errors: [{ reason: 'backendError' }] } }), { status: 503 });
    }
    const res = await real(url, init);
    // Google's listing lags the write by ten seconds.
    if (method === 'GET' && /\/drive\/v3\/files$/.test(new URL(url).pathname) && landedAt !== null && clock - landedAt < 10000) {
      const body = await res.json();
      const reqIds = new Set(fake.byKind('req').map((f) => f.id));
      body.files = body.files.filter((f) => !reqIds.has(f.id));
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return res;
  };
  const rid = await relay.submit({ method: 'POST', path: '/jobs', files: { file: { path: wav } }, deadline: clock + 7 * 864e5 });
  assert.ok(rid);
  assert.equal(fake.byKind('req').length, 1);
  assert.equal(fake.byKind('blob').length, 1, 'the recording stays with its request');
});

test('a cancelled send makes no last look, and its take-back is held to a time', async (t) => {
  const { fake, relay } = rig(t);
  fake.fail('POST', /uploadType=multipart/, 0, 1e6); // never answered
  const ac = new AbortController();
  let looksAfterCancel = 0;
  const real = fake.fetch;
  relay.drive.fetch = async (url, init = {}) => {
    if (ac.signal.aborted && (init.method || 'GET') === 'GET') looksAfterCancel += 1;
    return real(url, init);
  };
  setTimeout(() => ac.abort(), 30000);
  const r = await run(t, relay.send({ method: 'POST', path: '/live/map', json: {} }, { timeoutMs: DEADLINE, signal: ac.signal }));
  assert.ok(r.done && r.err);
  assert.equal(looksAfterCancel, 0, 'no look for a request the owner cancelled');
});
