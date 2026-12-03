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

const httpError = (status) => {
  const err = new Error(`Home server returned ${status}`);
  err.status = status;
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
  const elapsedMin = () => Math.floor((Date.now() - draft.startedAt) / MIN);
  stub(TRANSCRIBER, {
    isActive: () => draft.active,
    getAttendees: () => ['Priya', 'Marcus'],
    getRecentText: (chars) => draft.text.slice(-chars),
    getTextLength: () => draft.text.length,
    getStartedAt: () => draft.startedAt,
    elapsedMin,
    getTimedText: (from, max) => timedSlice(draft.text, draft.marks, from, max, elapsedMin()),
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
    'Map not updated — trying again in two minutes (home server error 502).'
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

test('stop() mid-ask frees the lock, and the abandoned answer neither lands nor frees a later holder', async (t) => {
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
  assert.ok(gpuLock.tryAcquire('questions'));
  resolve(MAP_B);
  await settle();
  assert.equal(gpuLock.heldBy(), 'questions', 'the abandoned ask did not release it');
  assert.equal(h.liveMap.getState().map, null, 'and its map did not land');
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
  assert.equal(kind(httpError(500)), 'home server error 500');
  assert.equal(kind(new Error('Google Drive answered 403')), 'Google Drive relay');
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
