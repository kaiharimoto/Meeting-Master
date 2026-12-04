'use strict';

// The meeting map's two loops (src/main/liveMap.js): the ten-minute REBUILD
// and the couple-of-minutes NOW line. They live in the main process, so no
// Playwright spec reaches them; what is worth asserting is what they send,
// when, and what they keep when an ask fails.
//
// homeClient and liveTranscriber are stubbed through the require cache. The
// GPU lock is the real module: whether it is released, and by whom, is the
// point of two of these tests.

const test = require('node:test');
const assert = require('node:assert/strict');

const HOME_CLIENT = require.resolve('../../src/main/homeClient');
const TRANSCRIBER = require.resolve('../../src/main/liveTranscriber');
const LIVE_MAP = require.resolve('../../src/main/liveMap');
const gpuLock = require('../../src/main/liveGpuLock');
const { timedSlice } = require('../../src/main/timedText');

const MIN = 60000;

async function settle() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

const CONFIG = {
  map: {
    enabled: true,
    style: 'rebuild',
    intervalSec: 600,
    windowChars: 14000,
    clientTimeoutSec: 200,
    nowIntervalSec: 120,
    nowWindowChars: 2500,
    nowClientTimeoutSec: 110,
  },
};

const MAP_A = {
  subjects: [{ id: 's1', title: 'Holiday coverage', visits: [0], points: [] }],
  upTo: 5,
};
const MAP_B = {
  subjects: [
    { id: 's1', title: 'Holiday coverage', visits: [0], points: [] },
    { id: 's2', title: 'Vacation requests', visits: [8], points: [] },
  ],
  upTo: 15,
};

// The error homeClient.throwHttpError really throws: its message carries the
// HTTP status and the route's JSON body, `detail` the route's own words. The
// 409 body is the route's (server/app/routes/live.py _require_gpu_free).
const DETAIL = {
  409: "The home server's GPU is busy processing another meeting (transcribing) — live suggestions resume when it finishes.",
  503: 'The meeting map is turned off on this server.',
};
// The route's 502 for an answer with no map in it (routes/live.py wraps
// livemap's MapAnswerError as "Meeting map failed: …").
const NO_MAP = "Meeting map failed: the AI's answer held no map (it listed no usable subjects)";
const noMapError = () => {
  const err = new Error(`Home server returned 502 while asking for the live map — ${JSON.stringify({ detail: NO_MAP })}`);
  err.status = 502;
  err.detail = NO_MAP;
  return err;
};
const httpError = (status, what = 'asking for the meeting map') => {
  const detail = DETAIL[status] || 'Internal Server Error';
  const err = new Error(`Home server returned ${status} while ${what} — ${JSON.stringify({ detail })}`);
  err.status = status;
  err.detail = detail;
  return err;
};

/**
 * Load liveMap with a scripted home server and a draft transcript the test
 * grows with say(). `replies.map` / `replies.now` are queues: each entry is a
 * value to return, an Error to throw, or a function returning a promise.
 */
function load({ config = CONFIG } = {}) {
  const calls = { map: [], now: [] };
  const replies = { map: [], now: [] };
  const draft = { text: '', marks: [], startedAt: Date.now(), active: true };
  const events = [];

  const stub = (path, exports) => {
    require.cache[path] = { id: path, filename: path, loaded: true, exports };
  };
  const answer = async (queue, fallback) => {
    const next = queue.length ? queue.shift() : fallback;
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next();
    return next;
  };
  stub(HOME_CLIENT, {
    // The real one's shape: the limit, plus Drive's slack.
    askLimitMs: (ms) => ms + 80000,
    async getLiveConfig() {
      if (config instanceof Error) throw config;
      return config;
    },
    async postLiveMap(payload, timeoutMs) {
      calls.map.push({ payload, timeoutMs });
      return answer(replies.map, MAP_A);
    },
    async postLiveNow(payload, timeoutMs) {
      calls.now.push({ payload, timeoutMs });
      return answer(replies.now, { subject: 's1', title: 'Holiday coverage', gist: 'Three nights open' });
    },
  });
  const elapsedMin = () => (draft.active ? Math.floor((Date.now() - draft.startedAt) / MIN) : 0);
  // As the real module answers: once its session is stopped, nothing — the
  // text, the names and the clock go with it (liveTranscriber.stop()).
  stub(TRANSCRIBER, {
    isActive: () => draft.active,
    getAttendees: () => (draft.active ? ['Priya', 'Marcus'] : []),
    getRecentText: (chars) => (draft.active ? draft.text.slice(-chars) : ''),
    getTextLength: () => (draft.active ? draft.text.length : 0),
    getStartedAt: () => (draft.active ? draft.startedAt : 0),
    elapsedMin,
    getTimedText: (from, max, atLeast) => (draft.active
      ? timedSlice(draft.text, draft.marks, from, max, elapsedMin(), atLeast)
      : { text: '', end: from, endMin: 0 }),
  });
  delete require.cache[LIVE_MAP];
  const liveMap = require(LIVE_MAP);
  liveMap.setEmitter((p) => events.push(p));

  /** Speech arriving now: one segment of `chars` characters. */
  const say = (chars, word = 'coverage') => {
    if (draft.text) draft.text += ' ';
    draft.marks.push({ pos: draft.text.length, min: elapsedMin() });
    draft.text += `${word} `.repeat(Math.ceil(chars / (word.length + 1))).slice(0, chars).trim();
  };
  return { liveMap, calls, replies, draft, events, say, last: () => events.at(-1) };
}

async function startLoops(h) {
  h.liveMap.start();
  await settle();
}

/** Move the clock in one-second steps, letting each ask's promise settle, as
 *  real time would: one big jump would fire two timers before either ask had
 *  answered, and they would collide on the GPU lock as they never do live. */
async function advance(t, ms) {
  let left = ms;
  while (left > 0) {
    const step = Math.min(1000, left);
    t.mock.timers.tick(step);
    left -= step;
    await settle();
  }
  await settle();
}

test.afterEach(() => {
  delete require.cache[HOME_CLIENT];
  delete require.cache[TRANSCRIBER];
  delete require.cache[LIVE_MAP];
  gpuLock.resetForTests();
});

test('the first rebuild comes five minutes in, with minute markers and no previous map', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(800);
  await advance(t, 2 * MIN);
  h.say(800, 'nights');
  await advance(t, 3 * MIN - 1);
  assert.equal(h.calls.map.length, 0, 'not before five minutes');
  await advance(t, 1);
  assert.equal(h.calls.map.length, 1);
  const { payload, timeoutMs } = h.calls.map[0];
  assert.equal(payload.previous, null);
  assert.match(payload.transcriptWindow, /^\[00\] coverage/);
  assert.match(payload.transcriptWindow, /\[02\] nights/);
  assert.equal(payload.elapsedMin, 2, 'the minute the excerpt runs to');
  assert.deepEqual(payload.attendees, ['Priya', 'Marcus']);
  assert.equal(timeoutMs, 200000, 'the rebuild has its own, longer budget');
  assert.deepEqual(h.last().map, MAP_A);
  assert.equal(h.last().startedAt, h.draft.startedAt, 'the window turns minutes into clock times');
});

test('each rebuild sends the map it holds and only what was said since', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(600, 'opening');
  h.say(300, 'coverage'); // the overlap reaches back into this, and no further
  await advance(t, 5 * MIN);

  h.replies.map.push(MAP_B);
  await advance(t, 2 * MIN);
  h.say(900, 'vacation');
  await advance(t, 8 * MIN);
  assert.equal(h.calls.map.length, 2, 'then every ten minutes');
  const second = h.calls.map[1].payload;
  assert.deepEqual(second.previous, MAP_A);
  assert.match(second.transcriptWindow, /\[07\] vacation/);
  assert.match(second.transcriptWindow, /^\[00\] coverage/, 'a short overlap, so a sentence is read whole');
  assert.doesNotMatch(second.transcriptWindow, /opening/, 'older speech is not sent again');
  assert.deepEqual(h.last().map, MAP_B);
});

test('a rebuild waits for enough new speech to be worth one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(100);
  await advance(t, 5 * MIN);
  assert.equal(h.calls.map.length, 0);
});

test('a quiet start looks again every minute, not every ten', async (t) => {
  // A meeting that opens slowly would otherwise wait a whole interval for its
  // first map after the talking had started.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(100);
  await advance(t, 5 * MIN);
  assert.equal(h.calls.map.length, 0);
  h.say(900);
  await advance(t, MIN);
  assert.equal(h.calls.map.length, 1, 'the map comes a minute after the talk, not ten');
  // Once there is a map, a quiet stretch waits out the full interval again.
  await advance(t, 2 * MIN);
  h.say(100);
  await advance(t, 10 * MIN);
  h.say(900, 'vacation');
  await advance(t, 2 * MIN);
  assert.equal(h.calls.map.length, 1, 'no minute-by-minute asking once a map is up');
});

test('a failed rebuild keeps the map, retries in two minutes, and says so', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  h.say(900, 'vacation');
  h.replies.map.push(httpError(502));
  await advance(t, 10 * MIN);
  assert.equal(h.calls.map.length, 2);
  assert.deepEqual(h.last().map, MAP_A, 'the previous map stays up');
  assert.equal(h.last().status.state, 'error');
  // Said in the room's words, with the kind of failure; the detail goes to
  // the log, not the TV.
  assert.equal(
    h.last().status.message,
    'Map not updated — trying again in two minutes (the AI on the home server failed — see its log).'
  );
  await advance(t, 2 * MIN);
  assert.equal(h.calls.map.length, 3, 'retried sooner than the interval');
  assert.deepEqual(
    h.calls.map[2].payload.previous,
    MAP_A,
    'and the speech the failed ask carried is still unread'
  );
  assert.match(h.calls.map[2].payload.transcriptWindow, /vacation/);
});

test('a busy GPU is retried in thirty seconds; a switched-off map stops', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  h.replies.map.push(httpError(409));
  await advance(t, 5 * MIN);
  assert.equal(h.last().status.state, 'waiting');
  // In the room's words: no HTTP, no JSON, no server-side jargon on the wall.
  assert.equal(h.last().status.message, 'The home server is busy with other work — the map will start when it is free.');
  await advance(t, 30000);
  assert.equal(h.calls.map.length, 2);

  h.say(900);
  h.replies.map.push(httpError(503));
  await advance(t, 10 * MIN);
  assert.equal(h.last().status.state, 'off');
  const asked = h.calls.map.length;
  h.say(900);
  await advance(t, 30 * MIN);
  assert.equal(h.calls.map.length, asked, 'no more asks once it is switched off');
});

test('a retry keeps the busy or failed line up until it works: no blank line while it asks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  h.replies.map.push(httpError(409), httpError(409));
  let release;
  h.replies.map.push(() => new Promise((r) => (release = r)));
  await advance(t, 5 * MIN);
  assert.equal(h.last().status.state, 'waiting');
  const from = h.events.length;
  await advance(t, 30000); // second busy answer
  await advance(t, 30000); // third ask: in flight
  assert.equal(h.calls.map.length, 3);
  const states = h.events.slice(from).map((e) => e.status.state);
  assert.ok(!states.includes('asking'), `the line never blanked: ${states.join(', ')}`);
  assert.equal(h.last().status.state, 'waiting');
  release(MAP_A);
  await settle();
  assert.equal(h.last().status.state, 'listening', 'cleared once it worked');

  // The same for a failure: "Map not updated" stays through the retry.
  h.say(900);
  h.replies.map.push(new TypeError('fetch failed'));
  let release2;
  h.replies.map.push(() => new Promise((r) => (release2 = r)));
  await advance(t, 10 * MIN);
  assert.equal(h.last().status.state, 'error');
  await advance(t, 2 * MIN);
  assert.equal(h.last().status.state, 'error', 'still says the map is stale while it retries');
  release2(MAP_B);
  await settle();
  assert.equal(h.last().status.state, 'listening');
});

test('with nothing left to send at Stop, a meeting with no map still says why', async (t) => {
  // Found by review (round 10): the no-closing branch's wording (busy, or the
  // last failure's reason) was never reached by a test.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let h = load();
  await startLoops(h);
  h.say(900);
  h.replies.map.push(new TypeError('fetch failed'));
  await advance(t, 5 * MIN);
  h.draft.active = false; // nothing to send: the transcriber had already gone
  h.liveMap.stop();
  await settle();
  assert.equal(h.last().status.message, 'The meeting ended before a map could be built (home server not reachable).');

  h = load();
  await startLoops(h);
  h.say(900);
  h.replies.map.push(httpError(409));
  await advance(t, 5 * MIN);
  h.draft.active = false;
  h.liveMap.stop();
  await settle();
  assert.equal(h.last().status.message, 'The meeting ended before a map could be built: the home server was busy with other work.');
});

test('a meeting that ends with no map says why, and never "turn on Live transcript"', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let h = load();
  await startLoops(h);
  h.say(900);
  // The rebuild fails, and so does the closing one at Stop.
  h.replies.map.push(new TypeError('fetch failed'), new TypeError('fetch failed'));
  await advance(t, 5 * MIN);
  h.liveMap.stop();
  assert.equal(h.last().status.state, 'stopped');
  assert.equal(h.last().status.message, 'The meeting has ended. Building its map from what was said…');
  await settle();
  assert.equal(h.calls.map.length, 2, 'one last try at Stop');
  assert.equal(h.last().status.message, 'The meeting ended before a map could be built (home server not reachable).');

  h = load();
  await startLoops(h);
  h.say(900);
  h.replies.map.push(httpError(409), httpError(409), httpError(409), httpError(409));
  await advance(t, 5 * MIN);
  h.liveMap.stop();
  await settle();
  // Busy is waited out a little after Stop (three tries in all), then said.
  await advance(t, 2 * 30000);
  assert.equal(h.last().status.message, 'The meeting ended before a map could be built: the home server was busy with other work.');

  h = load();
  await startLoops(h);
  await advance(t, 2 * MIN); // a short meeting: nothing to map yet
  h.liveMap.stop();
  assert.equal(h.last().status.message, 'The meeting ended before there was enough to map.');
});

test('more speech than one rebuild carries is caught up in order, not skipped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load({ config: { map: { ...CONFIG.map, windowChars: 2000 } } });
  await startLoops(h);
  for (let i = 0; i < 5; i += 1) {
    h.say(900, `part${i}`);
    await advance(t, MIN);
  }
  await advance(t, 0);
  assert.equal(h.calls.map.length, 1);
  assert.match(h.calls.map[0].payload.transcriptWindow, /part0/);
  assert.doesNotMatch(h.calls.map[0].payload.transcriptWindow, /part4/);
  await advance(t, 20000);
  assert.equal(h.calls.map.length, 2, 'the next chunk follows quickly');
  assert.match(h.calls.map[1].payload.transcriptWindow, /part2/);
});

test('a rebuild skips while the questions loop holds the GPU, and never queues', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  const held = gpuLock.tryAcquire('questions');
  assert.ok(held);
  await advance(t, 5 * MIN);
  assert.equal(h.calls.map.length, 0);
  gpuLock.release(held);
  await advance(t, 30000);
  assert.equal(h.calls.map.length, 1);
  assert.equal(gpuLock.heldBy(), null, 'released after the ask');
});

test('stop() mid-ask frees the lock; the answer lands for this meeting, never frees a later holder', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  let resolve;
  h.replies.map.push(() => new Promise((r) => { resolve = r; }));
  await advance(t, 5 * MIN);
  assert.equal(gpuLock.heldBy(), 'map');
  h.liveMap.stop();
  assert.equal(gpuLock.heldBy(), null, 'stop() releases what the abandoned ask held');
  const held = gpuLock.tryAcquire('questions');
  assert.ok(held);
  resolve(MAP_B);
  await settle();
  assert.equal(gpuLock.heldBy(), 'questions', 'the abandoned ask did not release it');
  assert.deepEqual(h.liveMap.getState().map, MAP_B, "its map is this meeting's, and lands");
  assert.equal(h.calls.map.length, 1, 'it carried everything said: nothing more to ask');
  assert.equal(h.last().status.message, 'The meeting has ended.');
  assert.equal(h.last().status.closing, undefined, 'no longer "adding the last minutes"');
  gpuLock.release(held);
});

test("an answer that arrives after the NEXT meeting started is not that meeting's map", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  let resolve;
  h.replies.map.push(() => new Promise((r) => { resolve = r; }));
  await advance(t, 5 * MIN);
  h.liveMap.stop();
  h.liveMap.start();
  await settle();
  const held = gpuLock.tryAcquire('questions');
  assert.ok(held, 'nothing of the last meeting holds the GPU');
  resolve(MAP_B);
  await settle();
  assert.equal(h.liveMap.getState().map, null);
  assert.equal(gpuLock.heldBy(), 'questions');
  assert.equal(h.last().status.state, 'listening');
  gpuLock.release(held);
  h.liveMap.stop();
});

test('Stop sends what was said since the last rebuild, and the map takes it', async (t) => {
  // Found by review: the map stopped at the last ten-minute mark, so what the
  // meeting decided in its last minutes was never on it.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900, 'holiday');
  await advance(t, 5 * MIN); // MAP_A
  await advance(t, 3 * MIN);
  h.say(700, 'porters');
  let resolve;
  h.replies.map.push(() => new Promise((r) => { resolve = r; }));
  h.liveMap.stop();
  assert.equal(h.calls.map.length, 2);
  const last = h.calls.map[1].payload;
  assert.match(last.transcriptWindow, /porters/);
  assert.match(last.transcriptWindow, /^\[05\]|holiday/, 'from the mark, with its overlap');
  assert.deepEqual(last.previous, MAP_A);
  assert.equal(last.elapsedMin, 8);
  assert.deepEqual(last.attendees, ['Priya', 'Marcus'], 'read at Stop, while the session still has them');
  // Meanwhile the TV says the last minutes are on their way.
  assert.equal(h.last().live, false);
  assert.equal(h.last().status.state, 'stopped');
  assert.equal(h.last().status.closing, true);
  h.draft.active = false; // the transcriber stops right after the map
  resolve(MAP_B);
  await settle();
  assert.deepEqual(h.last().map, MAP_B);
  assert.equal(h.last().status.message, 'The meeting has ended.');
  assert.equal(gpuLock.heldBy(), null);
});

test('a closing rebuild that fails keeps the map and says its last minutes are missing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  h.say(700);
  h.replies.map.push(new TypeError('fetch failed'));
  h.liveMap.stop();
  await settle();
  assert.deepEqual(h.last().map, MAP_A);
  assert.equal(h.last().status.message,
    'The meeting has ended. Its last minutes could not be added to the map (home server not reachable).');
  assert.equal(h.last().status.short, true, 'said over the map, not a plain "Ended"');
  // The meeting did end: not the flag for a map that stopped during it.
  assert.notEqual(h.last().status.early, true);
});

test('a closing rebuild whose AI answered without a map promises no next update', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  h.say(700);
  h.replies.map.push(noMapError());
  h.liveMap.stop();
  await settle();
  // Found by review (round 10): this test used a generic 502, so it never
  // reached the "held no map" wording it is named for.
  assert.match(h.last().status.message, /\(the AI answered without a map\)/);
  assert.doesNotMatch(h.last().status.message, /next update/);
});

test('a rebuild whose AI answered without a map mid-meeting says the next update reads it again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  h.replies.map.push(noMapError());
  await advance(t, 5 * MIN);
  assert.match(h.last().status.message, /the AI answered without a map — the next update reads the same speech again/);
  h.liveMap.stop();
});

test('a rebuild in flight at Stop lands, and the closing one goes on from where it stopped', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900, 'holiday');
  let resolve;
  h.replies.map.push(() => new Promise((r) => { resolve = r; }));
  await advance(t, 5 * MIN);
  h.say(700, 'porters'); // said while it was asking
  h.liveMap.stop();
  h.draft.active = false; // ipc.js stops the transcriber right after the map
  assert.equal(h.calls.map.length, 1, 'the closing ask waits for the one in flight');
  resolve(MAP_B);
  await settle();
  assert.equal(h.calls.map.length, 2);
  const last = h.calls.map[1].payload;
  assert.deepEqual(last.previous, MAP_B, 'built on the map that landed');
  assert.deepEqual(last.attendees, ['Priya', 'Marcus'], 'the names, as they were at Stop');
  assert.match(last.transcriptWindow, /porters/);
  assert.ok(last.transcriptWindow.length < 1100, 'not the speech the first ask already carried');
  assert.deepEqual(h.last().map, MAP_A);
});

test('a rebuild in flight at Stop that fails: the closing one carries its speech too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900, 'holiday');
  let reject;
  h.replies.map.push(() => new Promise((_, r) => { reject = r; }));
  await advance(t, 5 * MIN);
  h.say(700, 'porters');
  h.liveMap.stop();
  h.draft.active = false;
  reject(new TypeError('fetch failed'));
  await settle();
  assert.equal(h.calls.map.length, 2);
  assert.match(h.calls.map[1].payload.transcriptWindow, /holiday[\s\S]*porters/);
  assert.equal(h.calls.map[1].payload.previous, null);
  assert.deepEqual(h.last().map, MAP_A);
});

test('a closing answer after the next meeting started, or after idle(), does not land', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const then of ['start', 'idle']) {
    const h = load();
    await startLoops(h);
    h.say(900);
    await advance(t, 5 * MIN);
    h.say(700);
    let resolve;
    h.replies.map.push(() => new Promise((r) => { resolve = r; }));
    h.liveMap.stop();
    assert.equal(h.calls.map.length, 2, 'the closing ask is out');
    if (then === 'start') h.liveMap.start();
    else h.liveMap.idle('No live transcript for this one.');
    await settle();
    resolve(MAP_B);
    await settle();
    assert.equal(h.liveMap.getState().map, null, `${then}: not the last meeting shown as this one`);
    assert.equal(h.last().status.state, then === 'start' ? 'listening' : 'off');
    h.liveMap.stop();
  }
});

test('a closing rebuild that finds the GPU taken tries a few times, spaced out, then says so', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  h.say(700);
  const held = gpuLock.tryAcquire('questions');
  h.liveMap.stop();
  await settle();
  assert.equal(h.calls.map.length, 1, 'no ask while the lock is held, and no wait in line for it');
  assert.equal(h.last().status.closing, true, 'still on its way');
  await advance(t, 2 * 30000);
  assert.equal(h.calls.map.length, 1);
  assert.match(h.last().status.message, /last minutes could not be added to the map \(the home server was busy with other work\)/);
  gpuLock.release(held);
});

test('a closing rebuild that finds the GPU busy lands once it is free', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  h.say(700);
  // The home server says busy once (a pipeline job finishing), then answers.
  h.replies.map.push(httpError(409, 'asking for the live map'), MAP_B);
  h.liveMap.stop();
  await settle();
  assert.equal(h.calls.map.length, 2);
  assert.equal(h.last().status.closing, true);
  await advance(t, 30000);
  assert.equal(h.calls.map.length, 3, 'asked again after a wait');
  assert.deepEqual(h.last().map, MAP_B);
  assert.equal(h.last().status.message, 'The meeting has ended.');
  assert.equal(gpuLock.heldBy(), null);
});

test('the closing rebuild is not sent beside a Now ask that Stop walked away from', async (t) => {
  // Found by review: stop() freed the lock of a Now ask still out at the home
  // server, and the closing rebuild went out beside it: two asks at once on
  // one GPU, which the lock exists to prevent.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  h.liveMap.setNowWanted(true);
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  const rebuilt = h.calls.map.length;
  let resolve;
  h.replies.now.push(() => new Promise((r) => { resolve = r; }));
  const asked = h.calls.now.length;
  h.say(700);
  for (let i = 0; i < 300 && h.calls.now.length === asked; i += 1) await advance(t, 1000);
  assert.equal(h.calls.now.length, asked + 1, 'a Now ask is out');
  assert.equal(gpuLock.heldBy(), 'map-now');
  assert.equal(h.calls.map.length, rebuilt, 'and no rebuild meanwhile');
  h.liveMap.stop();
  h.draft.active = false;
  await settle();
  assert.equal(gpuLock.heldBy(), null, 'the lock is free: the next meeting never waits on this one');
  assert.equal(h.calls.map.length, rebuilt, 'but the closing rebuild waits for the Now ask');
  assert.equal(h.last().status.closing, true);
  resolve({ subject: 's1', title: 'Holiday coverage', gist: 'Nights' });
  await settle();
  assert.equal(h.calls.map.length, rebuilt + 1, 'then goes');
  assert.match(h.calls.map.at(-1).payload.transcriptWindow, /coverage/);
});

test('the closing rebuild waits for a questions ask that Stop walked away from', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  const rebuilt = h.calls.map.length;
  h.say(700);
  // liveFlagger.stop() runs first (ipc.js) and abandons its ask's hold.
  const questions = gpuLock.tryAcquire('questions');
  gpuLock.abandon(questions);
  h.liveMap.stop();
  h.draft.active = false;
  await settle();
  assert.equal(h.calls.map.length, rebuilt, 'not beside the questions ask');
  // Its HTTP call returns, and its finally releases its own hold.
  gpuLock.release(questions);
  await settle();
  assert.equal(h.calls.map.length, rebuilt + 1);
  assert.equal(h.last().status.message, 'The meeting has ended.');
});

test('a closing rebuild waits no longer than any ask could still be out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  const rebuilt = h.calls.map.length;
  h.say(700);
  gpuLock.abandon(gpuLock.tryAcquire('questions')); // its finally never comes
  h.liveMap.stop();
  h.draft.active = false;
  await advance(t, gpuLock.ABANDONED_MAX_MS - 1000);
  assert.equal(h.calls.map.length, rebuilt);
  await advance(t, 2000);
  assert.equal(h.calls.map.length, rebuilt + 1);
});

// The next meeting's transcriber: a fresh draft with nothing said yet, so
// any map ask after this is the LAST meeting's.
function nextMeeting(h) {
  h.draft.text = '';
  h.draft.marks = [];
  h.draft.startedAt = Date.now();
  h.draft.active = true;
}

test('a closing rebuild waiting out a busy GPU gives way to the next meeting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  h.say(700);
  h.replies.map.push(httpError(409, 'asking for the live map'));
  h.liveMap.stop();
  await settle();
  const asked = h.calls.map.length;
  nextMeeting(h);
  h.liveMap.start();
  await settle();
  const shown = h.events.length;
  await advance(t, 3 * 30000);
  // Found by review (round 10): this checked only that later asks carried no
  // map, which the closing's own retry also passed once start() had cleared
  // it. The retry must not go out at all, nor say "ended" over the new one.
  assert.equal(h.calls.map.length, asked, 'nothing more of the last meeting was asked about');
  assert.ok(h.events.slice(shown).every((e) => e.status.state !== 'stopped'), 'nor did it say the meeting ended');
  assert.equal(h.liveMap.getState().map, null);
  h.liveMap.stop();
});

test('a closing rebuild held for an abandoned ask gives way to a meeting started meanwhile', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  const rebuilt = h.calls.map.length;
  h.say(700);
  const questions = gpuLock.tryAcquire('questions');
  gpuLock.abandon(questions);
  h.liveMap.stop();
  await settle();
  assert.equal(h.calls.map.length, rebuilt, 'held for the questions ask');
  nextMeeting(h);
  h.liveMap.start();
  await settle();
  const shown = h.events.length;
  gpuLock.release(questions);
  await settle();
  await advance(t, 30000);
  assert.equal(h.calls.map.length, rebuilt, 'the last meeting is not asked about once the ask settles');
  assert.ok(h.events.slice(shown).every((e) => e.status.state !== 'stopped'));
  h.liveMap.stop();
});

test('no closing rebuild for a map that is off, a meeting with nothing new, or transcription lost', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let h = load({ config: { map: { ...CONFIG.map, enabled: false } } });
  await startLoops(h);
  h.say(900);
  h.liveMap.stop();
  await settle();
  assert.equal(h.calls.map.length, 0);

  h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  h.say(150); // a goodbye
  h.liveMap.stop();
  await settle();
  assert.equal(h.calls.map.length, 1);
  assert.equal(h.last().status.closing, undefined);

  h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  h.say(900);
  h.draft.active = false;
  h.liveMap.transcriptionLost();
  h.liveMap.stop();
  await settle();
  assert.equal(h.calls.map.length, 1, 'its text is gone with the session');
});

test('a long backlog at Stop is caught up in order, to three asks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load({ config: { map: { ...CONFIG.map, windowChars: 2000 } } });
  await startLoops(h);
  h.replies.map.push(new TypeError('fetch failed'));
  for (let i = 0; i < 9; i += 1) h.say(900, `part${i}`);
  await advance(t, 5 * MIN); // fails: nothing read
  h.liveMap.stop();
  await settle();
  const sent = h.calls.map.slice(1).map((c) => c.payload.transcriptWindow);
  assert.equal(sent.length, 3);
  assert.match(sent[0], /part0/);
  assert.match(sent[1], /part2/);
  assert.doesNotMatch(sent[0], /part3/);
  assert.equal(h.calls.map[2].payload.previous, MAP_A, 'each on the map the last one returned');
});

test('the Now line asks with the map subjects and keeps its last line through a pause', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  h.liveMap.setNowWanted(true); // the map window is open with the line on
  await startLoops(h);
  h.say(300);
  await advance(t, MIN);
  assert.equal(h.calls.now.length, 1, 'first a minute in');
  assert.deepEqual(h.calls.now[0].payload.subjects, []);
  assert.equal(h.calls.now[0].timeoutMs, 110000);
  assert.deepEqual(h.last().now, {
    subject: 's1', title: 'Holiday coverage', gist: 'Three nights open', atMin: 1,
  });

  h.say(900);
  await advance(t, 4 * MIN); // the first rebuild lands at five minutes
  h.say(300);
  h.replies.now.push({ subject: '', title: '', gist: '' });
  const before = h.calls.now.length;
  await advance(t, 3 * MIN);
  assert.ok(h.calls.now.length > before);
  const asked = h.calls.now.at(-1).payload;
  assert.deepEqual(asked.subjects, [{ id: 's1', title: 'Holiday coverage' }]);
  assert.equal(h.liveMap.getState().now.gist, 'Three nights open', 'an empty answer keeps the line');
});

test('a server too old for the rebuild says so instead of drawing nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load({ config: { map: { enabled: true, intervalSec: 90 } } });
  await startLoops(h);
  assert.equal(h.last().status.state, 'off');
  assert.match(h.last().status.message, /Update the home server/);
  h.say(900);
  await advance(t, 20 * MIN);
  assert.equal(h.calls.map.length, 0);
});

test('stop() keeps the map; idle() clears it and says why', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  h.liveMap.stop();
  assert.deepEqual(h.last().map, MAP_A, 'the minute after a meeting is when it is read');
  assert.equal(h.last().status.state, 'stopped');

  h.liveMap.idle('The map needs live transcription. Turn on Live transcript.');
  assert.equal(h.last().map, null, 'not the last meeting shown as this one');
  assert.equal(h.last().status.state, 'off');
  assert.match(h.last().status.message, /Turn on Live transcript/);
});

test('the Now line is only asked for while a map window wants it', async (t) => {
  // Off is a setting, not a hidden strip: asking for a line nobody shows
  // would spend the GPU the rebuild needs. Closed or toggled off, no asks;
  // back on mid-meeting, a fresh line in seconds rather than minutes.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(300);
  await advance(t, 4 * MIN);
  assert.equal(h.calls.now.length, 0, 'no window, no Now asks');

  h.liveMap.setNowWanted(true);
  await advance(t, 4999);
  assert.equal(h.calls.now.length, 0);
  await advance(t, 1);
  assert.equal(h.calls.now.length, 1, 'turned on: asked five seconds later');

  h.liveMap.setNowWanted(false);
  h.say(900);
  await advance(t, 10 * MIN);
  assert.equal(h.calls.now.length, 1, 'turned off: no more asks');
  assert.ok(h.calls.map.length >= 1, 'while the rebuild carries on');
});

test('a 503 on the Now line switches the whole map off at once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  h.liveMap.setNowWanted(true);
  await startLoops(h);
  h.say(300);
  h.replies.now.push(httpError(503));
  await advance(t, MIN);
  assert.equal(h.calls.now.length, 1);
  assert.equal(h.last().status.state, 'off');
  assert.equal(h.last().nextRebuildAt, 0, 'the TV stops promising a next map');
  h.say(2000);
  await advance(t, 20 * MIN);
  assert.equal(h.calls.now.length, 1, 'not asked again');
  assert.equal(h.calls.map.length, 0, 'and the rebuild did not wait ten minutes to notice');
});

test('the TV is told when the next map comes, and that the meeting ended', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  const first = h.events.findLast((e) => e.nextRebuildAt);
  assert.ok(first, 'the first rebuild time is pushed');
  assert.equal(first.nextRebuildAt, h.draft.startedAt + 5 * MIN);
  assert.equal(first.live, true);
  await advance(t, 5 * MIN);
  assert.equal(h.last().nextRebuildAt, h.draft.startedAt + 15 * MIN, 'and each one after');

  h.liveMap.stop();
  assert.equal(h.last().live, false, 'stop() says the meeting is over');
  assert.equal(h.last().nextRebuildAt, 0);
});

// ---- timedText.js: the excerpt a rebuild reads ----------------------------------

function draftOf(segments) {
  let text = '';
  const marks = [];
  for (const [min, words] of segments) {
    if (text) text += ' ';
    marks.push({ pos: text.length, min });
    text += words;
  }
  return { text, marks };
}

test('minute markers appear where the minute changes, and only there', () => {
  const d = draftOf([[0, 'Hello all.'], [0, 'Coverage first.'], [1, 'Three nights open.'], [3, 'Vacation next.']]);
  const out = timedSlice(d.text, d.marks, 0);
  assert.equal(out.text, '[00] Hello all. Coverage first. [01] Three nights open. [03] Vacation next.');
  assert.equal(out.end, d.text.length);
  assert.equal(out.endMin, 3);
});

test('a slice starting mid-segment keeps that segment\'s minute', () => {
  const d = draftOf([[0, 'Hello all.'], [2, 'We start with coverage.'], [4, 'Next.']]);
  const out = timedSlice(d.text, d.marks, d.text.indexOf('with'));
  assert.equal(out.text, '[02] with coverage. [04] Next.');
});

test('a capped slice takes the OLDEST whole segments and says where to resume', () => {
  const d = draftOf([[0, 'a'.repeat(30)], [1, 'b'.repeat(30)], [2, 'c'.repeat(30)]]);
  const first = timedSlice(d.text, d.marks, 0, 75);
  assert.equal(first.text, `[00] ${'a'.repeat(30)} [01] ${'b'.repeat(30)}`);
  assert.equal(first.endMin, 1);
  const rest = timedSlice(d.text, d.marks, first.end, 75);
  assert.equal(rest.text, `[02] ${'c'.repeat(30)}`);
  // One segment longer than the cap is still sent: never an empty excerpt.
  assert.equal(timedSlice(d.text, d.marks, 0, 5).text, `[00] ${'a'.repeat(30)}`);
});

test('nothing new is an empty slice, not an error', () => {
  const d = draftOf([[0, 'Hello.']]);
  assert.deepEqual(timedSlice(d.text, d.marks, d.text.length, 100, 7), {
    text: '', end: d.text.length, endMin: 7,
  });
  assert.deepEqual(timedSlice('', [], 0, 100, 0), { text: '', end: 0, endMin: 0 });
});

test('failures are named by kind, never by their raw text', () => {
  const { liveMap } = load();
  const kind = liveMap.__test.failureKind;
  assert.equal(kind(httpError(500)), 'the home server failed — see its log');
  assert.equal(kind(httpError(502)), 'the AI on the home server failed — see its log');
  const cutOff = Object.assign(
    new Error("Home server returned 502 while asking for the meeting map — {\"detail\":\"Meeting map failed: Ollama's answer was cut off at its 4096-token output limit before the JSON was complete.\"}"),
    { status: 502 }
  );
  assert.equal(kind(cutOff), 'the map outgrew the AI\'s answer limit — raise "Max output tokens per rebuild" on the home PC dashboard');
  assert.equal(kind(httpError(401)), "the home server did not accept this laptop's connection code — paste it again in Settings");
  assert.equal(kind(httpError(404)), 'home server error 404');
  // A Tailscale peer that cannot be reached: undici's connect timeout, inside
  // homeClient's "Could not reach" (doFetch), is not a slow server.
  assert.equal(
    kind(new Error('Could not reach the home server while asking for the meeting map (Connect Timeout Error (attempted address: 100.64.0.2:8080, timeout: 10000ms)). Check HOME_SERVER_URL and that the server (and Tailscale) is up.')),
    'home server not reachable'
  );
  assert.equal(kind(new Error('The home server did not respond in time while asking for the meeting map.')), 'the home server was too slow');
  assert.equal(kind(new Error('HOME_SERVER_URL is not set.')), 'the home server is not set up in Settings');
  assert.equal(kind(new Error('Google Drive answered 403')), 'Google Drive refused the request — see the log');
  // Through Google Drive the room is told which of these it is: found by
  // review, every one of them used to read "(Google Drive relay)".
  const relayed = (cause, extra = {}) => Object.assign(
    new Error(`Google Drive relay failed while asking for the meeting map: ${cause.message}`),
    { cause, via: 'drive' }, extra
  );
  assert.equal(
    kind(Object.assign(new Error('The home PC did not pick up this request from Google Drive in time — it may be asleep or off. (while asking for the meeting map, through Google Drive)'), { relay: 'uncollected' })),
    'the home PC has not picked it up from Google Drive — it may be asleep or off'
  );
  assert.equal(
    kind(Object.assign(new Error('The home server took the request from Google Drive but did not answer in time. (while asking for the meeting map, through Google Drive)'), { relay: 'unanswered' })),
    'the home server was too slow'
  );
  assert.equal(
    kind(Object.assign(new Error("Google Drive kept failing while this laptop waited for the home server's answer (Google Drive kept failing (503: backendError), 6 tries over about half a minute.) (while asking for the meeting map, through Google Drive)"), { relay: 'unreadable' })),
    'Google Drive kept failing from this network'
  );
  const signedOut = Object.assign(new Error('Google signed this laptop out of Drive (Token has been expired or revoked).'), { name: 'DriveAuthError' });
  assert.equal(kind(relayed(signedOut)), 'Google signed this laptop out of Drive — connect it again in Settings');
  // A Workspace admin's block is a DriveAuthError too, but signing in again
  // does not fix it: named as Settings and the meeting's card name it.
  const blocked = Object.assign(new Error("The Google Workspace admin has blocked this app's access to Drive (Blocked by the admin). Ask them to allow it, then Connect Google Drive again in Settings."), { name: 'DriveAuthError' });
  assert.equal(kind(relayed(blocked)), "the Google Workspace admin has blocked this app's access to Drive — ask them to allow it");
  // The request file never went in: Google kept failing, said so (relay.js
  // gives up at the ask's own deadline, homeClient wraps it).
  assert.equal(
    kind(relayed(Object.assign(new Error('Google Drive kept failing (503: Backend Error), 6 tries over about half a minute.'), { name: 'DriveError', status: 503 }))),
    'Google Drive kept failing from this network'
  );
  assert.equal(
    kind(new Error('Settings say to reach the home server through Google Drive, but this laptop is not connected to Google Drive. Connect it in Settings, or set Reach the home server back to Automatically.')),
    'this laptop is not connected to Google Drive — connect it in Settings'
  );
  assert.equal(
    kind(relayed(Object.assign(new Error('Google Drive did not answer (getaddrinfo ENOTFOUND www.googleapis.com).'), { name: 'DriveError' }))),
    'Google Drive could not be reached from this network'
  );
  // The relay's own 503 and 400 say what happened, not "see its log".
  assert.equal(
    kind(relayed(Object.assign(new Error('The home server restarted while handling this. Try again.'), { name: 'RelayError', relayStatus: 503 }))),
    'the home server restarted while making it'
  );
  // The relay's 400 is not thrown as a RelayError (relay.js throws for 500
  // and up): it comes back as an answer, and throwHttpError marks it
  // fromRelay — the shape homeClientDrive.test.js pins.
  const relay400 = Object.assign(
    new Error('Home server returned 400 while asking for the meeting map — {"detail":"This laptop speaks a different relay version — update both."}'),
    { status: 400, detail: 'This laptop speaks a different relay version — update both.', fromRelay: true }
  );
  assert.equal(kind(relay400), 'this laptop and the home PC run different versions of Notation — update both');
  assert.equal(kind({ ...relay400, message: relay400.message, fromRelay: false }), 'home server error 400',
    "a route's own 400 is not a version mismatch");
  // An answer with no map in it: the speech is read again, not lost.
  const noMap = Object.assign(new Error('Home server returned 502 while asking for the meeting map — {"detail":"Meeting map failed: the AI\'s answer held no map (it listed no subjects)"}'),
    { status: 502, detail: "Meeting map failed: the AI's answer held no map (it listed no subjects)" });
  assert.equal(kind(noMap), 'the AI answered without a map — the next update reads the same speech again');
  assert.equal(
    kind(relayed(Object.assign(new Error('The Drive relay failed (500).'), { name: 'RelayError', relayStatus: 500 }))),
    'the home server failed — see its log'
  );
  const timeout = new Error('timed out');
  timeout.name = 'TimeoutError';
  assert.equal(kind(timeout), 'the home server was too slow');
  assert.equal(kind(new TypeError('fetch failed')), 'home server not reachable');
  assert.equal(kind(new Error('Cannot read properties of undefined')), 'unexpected error');
});

test('live transcription stopping on its own stops the map and says so', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  assert.deepEqual(h.last().map, MAP_A);

  h.draft.active = false;
  h.liveMap.transcriptionLost(); // what liveTranscriber's self-stop hook calls
  assert.equal(h.last().live, false);
  assert.equal(h.last().status.state, 'lost');
  assert.match(h.last().status.message, /^Live transcription stopped/);
  assert.deepEqual(h.last().map, MAP_A, 'the last map stays up');
  h.say(900, 'vacation');
  await advance(t, 20 * MIN);
  assert.equal(h.calls.map.length, 1, 'and nothing more is asked');
  assert.equal(h.calls.now.length, 0);
});

test('live transcription lost before the first map says the map cannot be built', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.draft.active = false;
  h.liveMap.transcriptionLost();
  assert.equal(h.last().status.state, 'lost');
  assert.equal(h.last().status.message, 'Live transcription stopped, so the map cannot be built. The recording goes on.');
});

test('lost before the first map, then Stop: the TV keeps saying why there is no map', async (t) => {
  // Found by review: Stop fell through to idle, and the TV said the map
  // "appears during a recording with Live transcript on" — it was on.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.draft.active = false;
  h.liveMap.transcriptionLost();
  h.liveMap.stop(); // the operator presses Stop
  assert.equal(h.last().status.state, 'stopped');
  assert.equal(h.last().status.message, 'The meeting ended with no map: live transcription stopped during it.');
});

test('losing transcription over a map goes straight to "stopped updating", with no "ended" in between', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  const before = h.events.length;
  h.draft.active = false;
  h.liveMap.transcriptionLost();
  const states = h.events.slice(before).map((e) => e.status.state);
  assert.deepEqual(states, ['lost']);
  h.liveMap.stop();
  assert.equal(h.last().status.state, 'stopped');
  assert.match(h.last().status.message, /Live transcription had stopped during it/);
  assert.equal(h.last().status.early, true, 'the window shows it over the map, not a plain "Ended"');
});

test('an empty first answer is not a map: the next try comes at the quiet cadence, not ten minutes on', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  h.replies.map.push({ subjects: [], upTo: 2 }); // small talk so far
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN); // the first rebuild
  assert.equal(h.calls.map.length, 1);
  assert.equal(h.last().map, null, 'nothing to show yet');
  h.say(900);
  await advance(t, 2 * MIN);
  assert.equal(h.calls.map.length, 2, 'asked again within a couple of minutes');
  assert.equal(h.calls.map[1].payload.previous, null);
  assert.deepEqual(h.last().map, MAP_A);
});

test('a loop that finds the transcriber gone stops too, hook or no hook', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN);
  h.draft.active = false; // stopped without telling anyone
  h.say(900, 'vacation');
  await advance(t, 10 * MIN);
  assert.equal(h.calls.map.length, 1);
  assert.equal(h.last().status.state, 'lost');
  assert.equal(h.last().live, false);
});

test('a switched-off map stops both loops and stops promising a next map', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.liveMap.setNowWanted(true);
  h.say(900);
  await advance(t, 5 * MIN);
  h.say(900);
  h.replies.map.push(httpError(503));
  await advance(t, 10 * MIN);
  assert.equal(h.last().status.state, 'off');
  assert.equal(h.last().nextRebuildAt, 0, 'no "next about …" beside "switched off"');
  const nowAsks = h.calls.now.length;
  h.say(900);
  await advance(t, 20 * MIN);
  assert.equal(h.calls.now.length, nowAsks, 'the Now line stops too');
});

test('a first rebuild that fails says the map is not built yet, not that it was not updated', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  h.replies.map.push(httpError(500));
  await advance(t, 5 * MIN);
  assert.equal(h.last().status.message, 'Map not built yet — trying again in two minutes (the home server failed — see its log).');
});

test('three failures in a row back off to the full interval, and say so', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.say(900);
  await advance(t, 5 * MIN); // the first map
  h.replies.map.push(httpError(500), httpError(500), httpError(500));
  h.say(900, 'vacation');
  await advance(t, 10 * MIN); // failure 1
  await advance(t, 2 * MIN); // failure 2
  await advance(t, 2 * MIN); // failure 3
  assert.equal(h.calls.map.length, 4);
  assert.equal(h.last().status.message, 'Map not updated — trying again at the next rebuild (the home server failed — see its log).');
  await advance(t, 2 * MIN);
  assert.equal(h.calls.map.length, 4, 'not two minutes after the third');
  await advance(t, 8 * MIN);
  assert.equal(h.calls.map.length, 5, 'but at the full interval');
  assert.equal(h.last().status.state, 'listening', 'and a success clears it');
});

test('the excerpt size comes from /live/config, and more speech is caught up in order', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load({ config: { map: { ...CONFIG.map, windowChars: 1000 } } });
  await startLoops(h);
  for (let i = 0; i < 6; i += 1) h.say(400, `part${i}`);
  await advance(t, 5 * MIN);
  const first = h.calls.map[0].payload.transcriptWindow;
  assert.ok(first.length <= 1000, `the server's size, not the default (${first.length})`);
  assert.match(first, /part0/);
  assert.doesNotMatch(first, /part5/);
  await advance(t, 20000);
  assert.equal(h.calls.map.length, 2, 'the rest comes 20 s later');
  assert.match(h.calls.map[1].payload.transcriptWindow, /part2|part3/);
});

test('a slow rebuild does not read the talk during it as a backlog', async (t) => {
  // Found by review: "behind" was measured after the answer, so a 60 s
  // rebuild over a busy room counted the room's own talk as more than one
  // ask could carry, and the map rebuilt every 80-90 s for the rest of the
  // meeting, starving the Now line and live suggestions of the GPU.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  const slow = () => new Promise((resolve) => {
    // While it runs the room goes on talking: 900 characters a minute.
    h.say(900, 'during');
    setTimeout(() => resolve(MAP_A), 60000);
  });
  h.replies.map.push(slow, slow, slow);
  for (let i = 0; i < 5; i += 1) h.say(900, `minute${i}`);
  await advance(t, 5 * MIN + 61000);
  assert.equal(h.calls.map.length, 1);
  await advance(t, 5 * MIN);
  assert.equal(h.calls.map.length, 1, 'no catch-up: everything there was went in that ask');
  h.say(900, 'later');
  await advance(t, 6 * MIN);
  assert.equal(h.calls.map.length, 2, 'the next one at the interval');
});

test('a /live/config that failed at the start is read again once a rebuild works', async (t) => {
  // Found by review: the PC asleep at the start left the 2,000-character
  // fallback for the whole meeting, a fifth of a normal excerpt, and the map
  // fell further behind the room.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let asleep = true;
  const h = load({ config: null });
  const home = require.cache[HOME_CLIENT].exports;
  home.getLiveConfig = async () => {
    if (asleep) throw new Error('Could not reach the home server while reading the live settings (fetch failed).');
    return CONFIG;
  };
  await startLoops(h);
  asleep = false;
  for (let i = 0; i < 12; i += 1) h.say(900, `part${i}`);
  await advance(t, 5 * MIN);
  assert.ok(h.calls.map[0].payload.transcriptWindow.length <= 2000, 'the fallback until then');
  await advance(t, 20000); // behind: the fallback could not carry it all
  assert.equal(h.calls.map.length, 2);
  assert.ok(h.calls.map[1].payload.transcriptWindow.length > 2000, `the server's size now (${h.calls.map[1].payload.transcriptWindow.length})`);
});

test('the Now ask takes the GPU lock, and skips while the questions loop has it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.liveMap.setNowWanted(true);
  const held = gpuLock.tryAcquire('questions');
  h.say(300);
  await advance(t, 6000);
  assert.equal(h.calls.now.length, 0, 'never two asks at once');
  gpuLock.release(held);
  let resolve;
  h.replies.now.push(() => new Promise((r) => { resolve = r; }));
  await advance(t, 30000);
  assert.equal(h.calls.now.length, 1);
  assert.equal(gpuLock.heldBy(), 'map-now', 'held for the length of the ask');
  resolve({ subject: 's1', title: 'Holiday coverage', gist: 'Nights' });
  await settle();
  assert.equal(gpuLock.heldBy(), null);
});

test('a busy server is retried for the Now line in thirty seconds, with no status line', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.liveMap.setNowWanted(true);
  h.say(300);
  h.replies.now.push(httpError(409, 'asking what the meeting is discussing now'));
  await advance(t, 6000);
  assert.equal(h.calls.now.length, 1);
  assert.notEqual(h.last().status.state, 'waiting', 'the lesser half does not take the status line');
  h.say(300);
  await advance(t, 30000);
  assert.equal(h.calls.now.length, 2, 'thirty seconds, not the two-minute interval');
});

test('a Now answer that arrives after stop() does not land', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const h = load();
  await startLoops(h);
  h.liveMap.setNowWanted(true);
  h.say(300);
  let resolve;
  h.replies.now.push(() => new Promise((r) => { resolve = r; }));
  await advance(t, 6000);
  h.liveMap.stop();
  resolve({ subject: 's1', title: 'Holiday coverage', gist: 'Should not appear' });
  await settle();
  assert.equal(h.liveMap.getState().now, null);
});

test('a slice is measured as the server counts it, and always moves past the mark', () => {
  const { units } = require('../../src/main/timedText');
  assert.equal(units('abc'), 3);
  assert.equal(units('会議'), 6);
  // Ten segments of Japanese: 60 characters are 180 units.
  const seg = '会議の議題について話す'; // 11 characters, 33 units
  let text = '';
  const marks = [];
  for (let i = 0; i < 10; i += 1) {
    if (text) text += ' ';
    marks.push({ pos: text.length, min: i });
    text += seg;
  }
  const slice = timedSlice(text, marks, 0, 100, 10);
  assert.ok(units(slice.text) <= 100, `within the budget in units (${units(slice.text)})`);
  assert.equal(slice.text.split(' [').length, 2, 'two segments of 33 units plus markers, not nine');
  // One segment longer than the whole window, right after the overlap: the
  // slice still reaches past the mark instead of stopping in the overlap.
  const long = 'x'.repeat(50) + ' ' + 'y'.repeat(500);
  const lm = [{ pos: 0, min: 0 }, { pos: 51, min: 1 }];
  const stuck = timedSlice(long, lm, 20, 200, 2, 51);
  assert.ok(stuck.end > 51, 'progress past the mark');
  assert.equal(stuck.end, long.length);
});

test('settings that cannot be read go to the log, and the map still runs with its defaults', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const err = new TypeError('fetch failed');
  err.cause = new Error('connect ECONNREFUSED 100.64.0.2:8080');
  const h = load({ config: err });
  await startLoops(h);
  const said = h.events.map((e) => e.status && e.status.message);
  assert.ok(!said.some((m) => /ECONNREFUSED|fetch failed/.test(m || '')), 'the raw error is for the log');
  // No status that the next one overwrites in the same tick: the loop goes on
  // listening, with the defaults.
  assert.equal(h.events.at(-1).status.state, 'listening');
  assert.ok(!said.some((m) => /default settings/.test(m || '')));
  h.say(900);
  await advance(t, 5 * MIN);
  assert.equal(h.calls.map.length, 1, 'with the defaults');
});

test('the closing rebuild waits for the LAST abandoned ask to be back, not the first', async (t) => {
  // Found by review (round 11, G14): whenSettled() with no limit waits as
  // long as the longest abandoned ask can still take (longestLeft), or the
  // closing rebuild goes out beside the one still out.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  gpuLock.resetForTests();
  gpuLock.abandon(gpuLock.tryAcquire('questions'), 1000);
  gpuLock.abandon(gpuLock.tryAcquire('map'), 3000);
  let settled = false;
  gpuLock.whenSettled().then(() => { settled = true; });
  t.mock.timers.tick(2000);
  await Promise.resolve();
  assert.equal(settled, false, 'the 3 s ask could still be out');
  t.mock.timers.tick(1100);
  await Promise.resolve();
  assert.equal(settled, true);
});

test('a limit that is not a positive number falls back to the defaults', async (t) => {
  // Found by review (round 11, G15): abandon() with a bad limit remembers
  // the ask for ABANDONED_MAX_MS, and whenSettled() with one waits for the
  // longest left, instead of forgetting the ask or waiting for nothing.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const bad of [0, -5, NaN, 'soon', undefined]) {
    gpuLock.resetForTests();
    gpuLock.abandon(gpuLock.tryAcquire('map'), bad);
    let settled = false;
    gpuLock.whenSettled(bad).then(() => { settled = true; });
    t.mock.timers.tick(gpuLock.ABANDONED_MAX_MS - 1000);
    await Promise.resolve();
    assert.equal(gpuLock.isSettled(), false, `abandon(${String(bad)}) remembers it`);
    assert.equal(settled, false, `whenSettled(${String(bad)}) waits for it`);
    t.mock.timers.tick(2000);
    await Promise.resolve();
    assert.equal(settled, true, `whenSettled(${String(bad)}) stops waiting once it could be back`);
    assert.equal(gpuLock.isSettled(), true);
  }
});

test('an abandoned ask is waited for as long as its own limit, not a fixed figure', async (t) => {
  // Found by review: the wait was a fixed 210 s, while an ask's limit follows
  // the home server's LIVE_TIMEOUT_SEC and gets Drive's slack on top.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  gpuLock.resetForTests();
  const limit = 330000; // a 250 s limit, through Drive (homeClient.askLimitMs)
  gpuLock.abandon(gpuLock.tryAcquire('questions'), limit);
  let settled = false;
  gpuLock.whenSettled().then(() => { settled = true; });
  t.mock.timers.tick(gpuLock.ABANDONED_MAX_MS + 1000);
  await Promise.resolve();
  assert.equal(settled, false, 'still out past the old fixed figure');
  t.mock.timers.tick(limit);
  await Promise.resolve();
  assert.equal(settled, true);
  assert.equal(gpuLock.isSettled(), true);
});
