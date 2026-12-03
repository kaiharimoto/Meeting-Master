'use strict';

// Recordings sent through Drive are followed from the main process until they
// settle (src/main/drive/follower.js), whichever meeting the window has open —
// and the notification says what actually happened (jobNotifier.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createFollower } = require('../../src/main/drive/follower');
const { createJobMap } = require('../../src/main/drive/jobs');
const { createJobNotifier, noteFor } = require('../../src/main/jobNotifier');

function jobMap(now = () => Date.now()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'follow-'));
  return createJobMap(path.join(dir, 'jobs.json'), now);
}

test('a meeting the window has left is still followed, announced, and then let go', async () => {
  const jobs = jobMap();
  const a = jobs.sent('ra'); // meeting A: sent from work, then a new meeting started
  const b = jobs.sent('rb');
  const states = { [a]: 'drive_waiting', [b]: 'transcribing' };
  const asked = [];
  const shown = [];
  const notify = createJobNotifier({ show: (n) => shown.push(n) });
  const follower = createFollower({
    jobs: () => jobs,
    getJob: async (id) => {
      asked.push(id);
      return { id, state: states[id], summary: states[id] === 'ready' ? { a: 1 } : null };
    },
    observe: (id, job) => notify(id, job, { focused: false }),
    ready: () => true,
  });
  await follower.tick();
  assert.deepEqual(asked, [a, b], 'oldest first, both meetings');
  states[a] = 'ready';
  await follower.tick();
  assert.deepEqual(shown.map((n) => [n.jobId, n.title]), [[a, 'Your meeting notes are ready']]);
  asked.length = 0;
  await follower.tick();
  assert.deepEqual(asked, [b], 'a settled meeting is no longer asked about');
  assert.deepEqual(jobs.following(), [b]);
});

test('nothing is asked while the laptop is not connected to Drive, and a failed look is tried next time', async () => {
  const jobs = jobMap();
  const a = jobs.sent('ra');
  let connected = false;
  let fail = true;
  const asked = [];
  const follower = createFollower({
    jobs: () => jobs,
    getJob: async (id) => {
      asked.push(id);
      if (fail) throw new Error('Google Drive did not answer');
      return { id, state: 'queued' };
    },
    observe: () => {},
    ready: () => connected,
  });
  await follower.tick();
  assert.deepEqual(asked, []);
  connected = true;
  await follower.tick();
  fail = false;
  await follower.tick();
  assert.deepEqual(asked, [a, a]);
});

test('refused, old and already-settled recordings are not followed', () => {
  let now = Date.now();
  const jobs = jobMap(() => now);
  jobs.sent('old');
  now += 9 * 24 * 3600 * 1000; // past the week a recording can wait, plus a day
  jobs.sent('refused');
  jobs.failed('refused', 'too late');
  jobs.sent('done');
  jobs.resolved('done', 'job-1');
  jobs.settled('done', 'ready');
  const live = jobs.sent('live');
  jobs.resolved('live', 'job-2');
  assert.deepEqual(jobs.following(), [live]);
  // Resolving keeps what was recorded before (a settled mark is never lost).
  jobs.resolved('done', 'job-1');
  assert.ok(!jobs.following().includes('drive:done'));
});

test('a ready job whose AI step failed says so instead of "notes are ready"', () => {
  const failed = noteFor({ state: 'ready', summary: null, summaryError: 'Claude CLI failed: usage limit' });
  assert.equal(failed.title, 'The notes could not be written');
  assert.match(failed.body, /^The transcript is ready, but the AI step failed: Claude CLI failed: usage limit\. Open Notation and press Retry summary\.$/);
  const noQuestions = noteFor({ state: 'ready', summary: { a: 1 }, questionsError: 'timeout' });
  assert.equal(noQuestions.title, 'Your meeting notes are ready');
  assert.match(noQuestions.body, /questions asked could not be picked out/);
});

// ---- The status pill follows the setting being checked -------------------------

test('"Through Google Drive only" never opens the direct event stream, and the pill says why it is down', async (t) => {
  const CONFIG = require.resolve('../../src/main/config');
  const HOME = require.resolve('../../src/main/homeClient');
  const SSE = require.resolve('../../src/main/sseClient');
  const stub = (p, exports) => {
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  let healthAnswer = () => Promise.reject(new Error('The home server has never checked Google Drive — connect Drive on its dashboard.'));
  stub(CONFIG, { get: () => ({ mode: 'laptop', relayMode: 'drive', serverUrl: 'http://home:8080', bearerToken: 'tok' }) });
  stub(HOME, { health: () => healthAnswer() });
  delete require.cache[SSE];
  const realFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    throw new Error('no network in this test');
  };
  const sse = require(SSE);
  t.after(() => {
    sse.stop();
    globalThis.fetch = realFetch;
    for (const p of [CONFIG, HOME, SSE]) delete require.cache[p];
  });
  const sent = [];
  sse.start(() => ({ isDestroyed: () => false, webContents: { send: (_c, payload) => sent.push(payload) } }));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fetched, [], 'no direct /events at home while checking the Drive setting');
  let st = sse.getStatus();
  assert.equal(st.reachability, 'unreachable');
  assert.equal(st.via, 'drive');
  assert.match(st.reason, /never checked Google Drive — connect Drive on its dashboard/);

  healthAnswer = () => Promise.resolve({ ok: true, configured: true, via: 'drive', version: '0.24.0' });
  sse.restart();
  await new Promise((r) => setTimeout(r, 20));
  st = sse.getStatus();
  assert.equal(st.reachability, 'ok');
  assert.equal(st.via, 'drive');
  assert.equal(st.reason, null);
});
