'use strict';

// Which way a call to the home server goes (src/main/transport.js), and the
// two small pieces that follow a recording through Google Drive: the job-id
// map (drive/jobs.js) and the desktop notification (jobNotifier.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CONFIG = require.resolve('../../src/main/config');
const LINK = require.resolve('../../src/main/drive/link');
const TRANSPORT = require.resolve('../../src/main/transport');

function load({ cfg, relay = null }) {
  const stub = (p, exports) => {
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  const state = { cfg: { mode: 'laptop', relayMode: 'auto', serverUrl: 'http://home:8080', ...cfg }, relay };
  stub(CONFIG, { get: () => state.cfg });
  stub(LINK, { getAccount: () => ({ getRelay: () => state.relay }) });
  delete require.cache[TRANSPORT];
  return { transport: require(TRANSPORT), state };
}

function probeAnswers(t, answer) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    return answer(url, init);
  };
  t.after(() => {
    globalThis.fetch = real;
  });
  return calls;
}

test.afterEach(() => {
  delete require.cache[CONFIG];
  delete require.cache[LINK];
  delete require.cache[TRANSPORT];
});

test('without a Drive sign-in every call goes direct, as before the relay existed', async (t) => {
  const calls = probeAnswers(t, () => {
    throw new TypeError('fetch failed');
  });
  const { transport } = load({ cfg: { relayMode: 'auto' } });
  assert.equal(await transport.route(), 'direct');
  assert.deepEqual(calls, [], 'not even a probe');
});

test('the home server itself never routes through Drive', async () => {
  const { transport } = load({ cfg: { mode: 'server', relayMode: 'drive' }, relay: {} });
  assert.equal(await transport.route(), 'direct');
});

test('Drive mode without a sign-in says what to do', async () => {
  const { transport } = load({ cfg: { relayMode: 'drive' } });
  await assert.rejects(transport.route(), /not connected to Google Drive/);
});

test('auto asks /health once, shares the answer, and remembers it for a minute', async (t) => {
  let up = true;
  const calls = probeAnswers(t, async () => {
    if (!up) throw new TypeError('fetch failed');
    return new Response('{}', { status: 200 });
  });
  const { transport } = load({ cfg: { relayMode: 'auto' }, relay: {} });
  const routes = await Promise.all([transport.route(), transport.route(), transport.route()]);
  assert.deepEqual(routes, ['direct', 'direct', 'direct']);
  assert.deepEqual(calls, ['http://home:8080/health'], 'one probe for callers that arrive together');
  up = false;
  assert.equal(await transport.route(), 'direct', 'remembered');
  assert.equal(calls.length, 1);
  transport.reset();
  assert.equal(await transport.route(), 'drive');
  assert.equal(transport.lastRoute(), 'drive');
});

test('a direct call that cannot reach the server sends the next one through Drive', async (t) => {
  probeAnswers(t, async () => new Response('{}', { status: 200 }));
  const { transport } = load({ cfg: { relayMode: 'auto' }, relay: {} });
  assert.equal(await transport.route(), 'direct');
  transport.directFailed();
  assert.equal(await transport.route(), 'drive');
});

test('a fixed Direct setting is never overridden by a failure', async (t) => {
  probeAnswers(t, async () => new Response('{}', { status: 200 }));
  const { transport } = load({ cfg: { relayMode: 'direct' }, relay: {} });
  transport.directFailed();
  assert.equal(await transport.route(), 'direct');
});

test('auto with no server address at all goes through Drive', async () => {
  const { transport } = load({ cfg: { relayMode: 'auto', serverUrl: '' }, relay: {} });
  assert.equal(await transport.route(), 'drive');
});

// ---- The job-id map --------------------------------------------------------------

test('a recording sent through Drive is followed by its stand-in id until its job is known', () => {
  const { createJobMap, isDriveId, ridOf } = require('../../src/main/drive/jobs');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-')), 'jobs.json');
  let now = 1_000;
  const jobs = createJobMap(file, () => now);
  const id = jobs.sent('r1');
  assert.equal(id, 'drive:r1');
  assert.ok(isDriveId(id));
  assert.equal(ridOf(id), 'r1');
  assert.equal(isDriveId('abc123'), false);
  assert.equal(jobs.jobId('r1'), null);
  assert.ok(jobs.known('r1'));
  jobs.resolved('r1', 'job-9');
  // Kept on disk: the answer may come after the app was closed and reopened.
  assert.equal(createJobMap(file, () => now).jobId('r1'), 'job-9');
  // A meeting can be reopened from History months later; after half a year
  // the entry goes.
  now += 181 * 24 * 60 * 60 * 1000;
  jobs.sent('r2');
  assert.equal(jobs.known('r1'), false);
  assert.ok(jobs.known('r2'));
});

// ---- The notification ------------------------------------------------------------

test('a job that finishes while the window is behind others is announced once', () => {
  const { createJobNotifier } = require('../../src/main/jobNotifier');
  const shown = [];
  const observe = createJobNotifier({ show: (n) => shown.push(n) });
  // The first look is not a change: opening the app on a job finished
  // overnight shows it in the window, not as a notification.
  assert.equal(observe('drive:r1', { state: 'ready', summary: {} }, { focused: false }), null);
  observe('drive:r2', { state: 'drive_waiting' }, { focused: false });
  observe('drive:r2', { state: 'summarizing' }, { focused: false });
  const note = observe('drive:r2', { state: 'ready', summary: { a: 1 } }, { focused: false });
  assert.deepEqual(note, { title: 'Your meeting notes are ready', body: 'Open Notation to review and adjust them.', jobId: 'drive:r2' });
  assert.equal(observe('drive:r2', { state: 'pdf_received' }, { focused: false }), null, 'ready to ready is not news');
  // Back to 'ready' from a later ready state (the PDF step undone) is not
  // news either: the owner was told once.
  assert.equal(observe('drive:r2', { state: 'ready', summary: { a: 1 } }, { focused: false }), null, 'nor is it the other way');
  assert.equal(shown.length, 1);
});

test('in front, the app says it itself; a failure and a transcript-only job say what they are', () => {
  const { createJobNotifier, noteFor } = require('../../src/main/jobNotifier');
  const shown = [];
  const observe = createJobNotifier({ show: (n) => shown.push(n) });
  observe('j', { state: 'transcribing' }, { focused: true });
  assert.equal(observe('j', { state: 'ready', summary: {} }, { focused: true }), null);
  assert.equal(shown.length, 0);
  assert.equal(noteFor({ state: 'failed', error: 'whisper crashed' }).body, 'whisper crashed');
  assert.equal(noteFor({ state: 'ready', summary: null }).title, 'The transcript is ready');
  assert.equal(noteFor({ state: 'failed', handover: true, error: 'too late' }).title, 'The recording did not reach the home PC');
  assert.equal(noteFor({ state: 'transcribing' }), null);
});
