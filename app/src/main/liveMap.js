'use strict';

// The meeting map: what it is, where it lives, and how it is kept current.
//
// A TIMELINE of the meeting for the TV in the room: the subjects so far, the
// minute the meeting turned to each (and came back to it), and the few points
// that matter about each. Two asks drive it, on two cadences, both to the home
// server and both from the live draft transcript:
//
//   * REBUILD, every ten minutes by default (GET /live/config map.intervalSec).
//     The map as it stands plus everything said since, with [mm] minute
//     markers, goes to POST /live/map, and the WHOLE map comes back. Whole,
//     because the useful work is tidying — renaming a subject once it is
//     clear, merging two that were one, swapping an answered question for its
//     decision — and a stream of small changes can only add. The server checks
//     every rebuild against the previous map before answering (its
//     livemap.reconcile_map), so this side trusts the shape and keeps the
//     previous map whenever an ask fails.
//   * A CLOSING rebuild when the meeting stops, over whatever was said since
//     the last one — up to ten minutes, often the ones where it decided
//     things. See runClosing.
//   * NOW, every couple of minutes over the last couple of minutes of speech,
//     to POST /live/now: one line, which subject and what is being said about
//     it. It keeps the TV live between rebuilds without redrawing the map.
//
// Why the map lives HERE and not in the renderer's ctx.state:
//   * One owner for every window that shows it. The pop-out on the TV draws
//     it; the operator window is sent the same state too (mapWiring.test.js),
//     so a view of it there would need no second source.
//   * ctx.state is persisted to localStorage on every change, and loadState()
//     merges by top-level key, so a half-built map would survive a restart
//     into a DIFFERENT meeting.
//   * It is derived from the live draft transcript, a main-process
//     module-local that dies with the session. The map belongs on the same
//     side of that line: live-only, never persisted, never part of the meeting
//     record, never seen by the AI that writes the notes.
//
// Both asks share liveGpuLock with the questions loop: a TRY-lock, so a busy
// GPU costs a short retry, never a queue. Each ask keeps its own high-water
// mark, so speech it did not get to is still unread next time — a skipped ask
// is a delay, never a gap.

const homeClient = require('./homeClient');
const liveTranscriber = require('./liveTranscriber');
const gpuLock = require('./liveGpuLock');

// Used until GET /live/config answers (and if it never does).
const DEFAULTS = {
  intervalSec: 600,
  // Used only when /live/config could not be read. The smallest excerpt the
  // server always takes whole (livemap.MIN_EXCERPT_CHARS): a larger guess
  // could be cut by a server on a small context window, and the cut speech
  // would never be sent again.
  windowChars: 2000,
  clientTimeoutSec: 200,
  nowIntervalSec: 120,
  nowWindowChars: 2500,
  nowClientTimeoutSec: 110,
};
// The first rebuild comes sooner than the rest: an empty TV for ten minutes
// reads as broken. Five minutes in, there is usually a subject to show.
const FIRST_REBUILD_MAX_MS = 5 * 60000;
// …and until there is a first map, a quiet start is looked at again every
// minute, not after a whole interval.
const QUIET_RETRY_MS = 60000;
const FIRST_NOW_MS = 60000;
// The GPU was busy (the questions loop, or the server's own 409): try again
// shortly rather than wait out a whole interval with a stale map.
const BUSY_RETRY_MS = 30000;
// A failed rebuild is retried sooner than the interval, a few times, then the
// loop falls back to the normal cadence rather than hammer a broken server.
const FAILED_RETRY_MS = 120000;
const FAILURES_BEFORE_BACKOFF = 3;
// More was said than one rebuild may carry (a long outage): catch up in order.
// "More" is measured against the speech when the rebuild ASKED, not when it
// answered, or a slow answer reads the talk during its own wait as a backlog.
const CATCH_UP_MS = 20000;
// Less new speech than this and a rebuild would only restate the map.
const MIN_NEW_CHARS = 600;
const MIN_NOW_CHARS = 120;
// The excerpt starts a little before the last rebuild's end, so a sentence
// that straddled it is read whole.
const OVERLAP_CHARS = 300;

const NOT_LIVE = 'The map needs live transcription, which is not running for this recording.';

let emit = () => {};
let sessionGeneration = 0;
let enabled = true;
let cfg = { ...DEFAULTS };
// Whether /live/config has answered this session. Until it has, the first
// rebuild that works asks for it again (see rebuildTick).
let configLoaded = false;
let map = null; // the server's TimelineMap, or null before the first rebuild
// The operator's corrections to this meeting's map, re-applied to every
// rebuild: the model rebuilds from the transcript, which still has the
// wrong word, and the operator's word has to win. The edited map is also
// what goes back as `previous`, so the model sees the corrected form.
// Spelling fixes are ALSO kept on the home server for later meetings
// (/live/terms); these are this meeting's, and die with it.
let edits = [];
// Set by a caller that says what happened itself, for the one stop() call it
// makes (transcriptionLost): a status from stop() in between flashed "Ended".
let stopSilently = false;
let now = null; // { subject, title, gist, atMin } — the last Now line
let startedAt = 0; // epoch ms the recording's live session began
let nextRebuildAt = 0; // epoch ms, so the TV can say "next about 9:53"
let loopStatus = { state: 'idle', message: '' };
// The one GPU-lock hold either ask may have (liveGpuLock's token), so stop()
// can free a hold an abandoned ask still has.
let lockToken = null;
// True from start() to stop(). The snapshot's `live` reads it as well as the
// transcriber: ipc.js stops the map BEFORE the transcriber, and the last
// thing pushed must already say the meeting is over, or the TV goes on
// counting minutes and never says "Ended".
let running = false;
// Whether anyone wants the Now line: the map window says so when it opens and
// when its toggle changes, and closing it says no. Off, the Now loop does not
// ask at all — turning the line off frees the GPU it would have used.
let nowWanted = false;
const NOW_RESUME_MS = 5000;

function freshLoop() {
  return { timer: null, inFlight: false, failures: 0, mark: 0, busy: false, why: '', pending: null };
}
let rebuild = freshLoop();
let nowLoop = freshLoop();
// The closing rebuild under way, or null. Compared by identity: start() and
// idle() drop it, and an answer for a closing that is no longer this one is
// another meeting's.
let closing = null;
// Less said since the last rebuild than this, and the map already has it.
const MIN_CLOSING_CHARS = 200;
// A long outage leaves more than one rebuild's worth: caught up in order, to
// a point. Past it the oldest of the backlog is what the map gets.
const MAX_CLOSING_ASKS = 3;
// A closing ask that finds the GPU busy tries again, this many times in all,
// BUSY_RETRY_MS apart. After Stop nothing of this meeting's holds it, so it
// is the home server finishing other work: worth a minute, not a queue.
const CLOSING_BUSY_TRIES = 3;

function setEmitter(fn) {
  emit = typeof fn === 'function' ? fn : () => {};
}

function snapshot() {
  return {
    map,
    now,
    status: loopStatus,
    live: running && liveTranscriber.isActive(),
    startedAt,
    nextRebuildAt,
  };
}

/** Everything, to whoever is listening. */
function push() {
  emit(snapshot());
}

/** The current snapshot, for a window that opened mid-meeting (MAP_GET). */
function getState() {
  return snapshot();
}

function status(state, message, extra) {
  loopStatus = { state, message: message || '', ...(extra || {}) };
  push();
}

// ---- Lock --------------------------------------------------------------------

function takeLock(name) {
  const token = gpuLock.tryAcquire(name);
  if (token) lockToken = token;
  return token;
}

/** Release THIS ask's hold. A late finally from an abandoned ask releases
 *  nothing: its token no longer holds the lock. */
function dropLock(token) {
  gpuLock.release(token);
  if (lockToken === token) lockToken = null;
}

// ---- Lifecycle ---------------------------------------------------------------

function clearTimers() {
  for (const loop of [rebuild, nowLoop]) {
    if (loop.timer) clearTimeout(loop.timer);
    loop.timer = null;
  }
}

function start() {
  stop();
  closing = null;
  const gen = ++sessionGeneration;
  cfg = { ...DEFAULTS };
  configLoaded = false;
  enabled = true;
  map = null;
  edits = [];
  now = null;
  rebuild = freshLoop();
  nowLoop = freshLoop();
  startedAt = liveTranscriber.getStartedAt() || Date.now();
  nextRebuildAt = 0;
  running = true;
  status('starting', 'Waiting for the meeting to get going…');
  prepare(gen);
}

/**
 * Stop asking. The MAP ITSELF SURVIVES, deliberately: the minute after a
 * meeting ends is when someone reads what it turned into. The next start()
 * (or idle()) is what clears it.
 */
function stop() {
  const silent = stopSilently;
  stopSilently = false;
  const wasRunning = running;
  const last = loopStatus;
  const lastWhy = rebuild.why;
  // Read now: ipc.js stops the map BEFORE the transcriber, whose text goes
  // with it.
  const close = wasRunning && !silent ? planClosing() : null;
  if (wasRunning) closing = close;
  sessionGeneration += 1;
  running = false;
  clearTimers();
  // An ask abandoned mid-flight still holds the GPU lock; free it, or the
  // questions loop of the NEXT meeting would find it taken until it returned.
  // Abandoned, not just released: it is still out at the home server, and the
  // closing rebuild waits for it (runClosing, liveGpuLock.whenSettled).
  if (lockToken) {
    // Remembered for as long as the ask out could still take: a rebuild's or
    // a Now line's time limit, with Drive's slack.
    gpuLock.abandon(
      lockToken,
      homeClient.askLimitMs(Math.max(cfg.clientTimeoutSec, cfg.nowClientTimeoutSec) * 1000)
    );
    lockToken = null;
  }
  rebuild.inFlight = false;
  nowLoop.inFlight = false;
  nextRebuildAt = 0;
  if (silent) {
    // The caller says what happened next; a status in between flashed
    // "Ended" on the TV before "Map stopped".
  } else if (loopStatus.state === 'lost' && !wasRunning) {
    // Transcription was lost earlier in this meeting and the recording has
    // now stopped: keep saying why there is no new map, rather than falling
    // back to "appears during a recording with Live transcript on" — it was on.
    // `early`: the window says the map stopped before the meeting did, over
    // the map too, rather than a plain "Ended" that reads as complete.
    status(
      'stopped',
      map && map.subjects && map.subjects.length
        ? 'The meeting has ended. Live transcription had stopped during it, so the map stopped updating then.'
        : 'The meeting ended with no map: live transcription stopped during it.',
      { early: true }
    );
  } else if (map && map.subjects && map.subjects.length > 0) {
    // `closing`: the window says the last minutes are on their way.
    status('stopped', 'The meeting has ended.', close ? { closing: true } : undefined);
  } else if (close) {
    status('stopped', 'The meeting has ended. Building its map from what was said…', { closing: true });
  } else if (wasRunning && loopStatus.state !== 'off') {
    // A meeting ended with no map. Say why, not "turn on Live transcript":
    // it was on.
    let why = 'The meeting ended before there was enough to map.';
    if (last.state === 'waiting') {
      why = 'The meeting ended before a map could be built: the home server was busy with other work.';
    } else if (last.state === 'error' && lastWhy) {
      why = `The meeting ended before a map could be built (${lastWhy}).`;
    }
    status('stopped', why);
  } else if (loopStatus.state !== 'off') {
    status('idle', '');
  } else {
    push(); // `live` changed even if nothing else did
  }
  if (close) {
    runClosing(close).catch((err) => console.warn('[liveMap] closing rebuild:', short(err)));
  }
}

// ---- Closing rebuild ---------------------------------------------------------

/** The speech since the last rebuild, as the rebuilds would have read it:
 *  one excerpt per ask, in order. */
function excerptsFrom(mark) {
  const out = [];
  const end = liveTranscriber.getTextLength();
  let at = mark;
  while (end - at >= MIN_CLOSING_CHARS && out.length < MAX_CLOSING_ASKS) {
    const chunk = liveTranscriber.getTimedText(Math.max(0, at - (at ? OVERLAP_CHARS : 0)), cfg.windowChars, at);
    if (!(chunk.end > at)) break;
    out.push(chunk);
    at = chunk.end;
  }
  return out;
}

/**
 * What one last rebuild would read, taken while the transcript still exists:
 * from the mark, and — when a rebuild is in flight — from where it stops, for
 * if it lands. Null when there is nothing to add, or no map to add it to.
 */
function planClosing() {
  if (!enabled || !liveTranscriber.isActive()) return null;
  const pending = rebuild.inFlight ? rebuild.pending : null;
  const fromMark = excerptsFrom(rebuild.mark);
  const fromAsk = pending ? excerptsFrom(pending.end) : fromMark;
  if (!pending && !fromMark.length) return null;
  return { pending, fromMark, fromAsk, attendees: liveTranscriber.getAttendees() };
}

/**
 * The closing rebuild. Found by review: the map stopped at the last ten-minute
 * mark, so whatever the meeting decided in its last minutes was never on it,
 * and "Ended" over that map read as the whole meeting.
 *
 * A rebuild in flight at Stop lands after all — it is this meeting's map —
 * and the closing asks carry on from where it stopped (or, if it failed,
 * from the mark). Every answer is kept only while this is still the closing
 * under way: a meeting started since has the TV now.
 */
async function runClosing(c) {
  let excerpts = c.fromMark;
  if (c.pending) {
    try {
      const result = await c.pending.ask;
      if (closing !== c) return;
      keepMap(result);
      excerpts = c.fromAsk;
    } catch {
      // That ask failed: its speech goes in the closing asks instead.
    }
  }
  if (closing !== c) return;
  // A Now or questions ask that Stop walked away from may still be out at the
  // home server: the closing one is not sent beside it (the two live loops
  // never ask at once). Bounded by that ask's own time limit.
  if (!gpuLock.isSettled()) {
    await gpuLock.whenSettled();
    if (closing !== c) return;
  }
  let failed = null;
  for (const chunk of excerpts) {
    let result = null;
    for (let tries = 1; ; tries += 1) {
      // A try, as every ask, never a wait in line: a few spaced tries, and a
      // meeting started meanwhile takes the TV (`closing` is no longer this).
      let err = null;
      const token = takeLock('map');
      if (!token) {
        err = Object.assign(new Error('the GPU lock is held'), { status: 409 });
      } else {
        try {
          result = await homeClient.postLiveMap(
            { transcriptWindow: chunk.text, attendees: c.attendees, previous: map, elapsedMin: chunk.endMin },
            cfg.clientTimeoutSec * 1000
          );
        } catch (e) {
          err = e;
        } finally {
          dropLock(token);
        }
      }
      if (closing !== c) return;
      if (!err) break;
      if (err.status !== 409 || tries >= CLOSING_BUSY_TRIES) {
        failed = err;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_MS));
      if (closing !== c) return;
    }
    if (failed) break;
    keepMap(result);
  }
  closing = null;
  const had = Boolean(map && map.subjects && map.subjects.length);
  if (!failed) {
    status('stopped', had ? 'The meeting has ended.' : 'The meeting ended before there was enough to map.');
    return;
  }
  console.warn('[liveMap] closing rebuild failed:', short(failed));
  // `final`: there is no next update to promise after Stop.
  const why = failed.status === 409 ? 'the home server was busy with other work' : failureKind(failed, { final: true });
  if (had) {
    // `short`: the window says so over the map, rather than a plain "Ended"
    // over a map that stops short of the end. Not `early`: the meeting did
    // end, and the header and the last line say so ("Ended", "Last
    // discussed"); only its last minutes are missing.
    status('stopped', `The meeting has ended. Its last minutes could not be added to the map (${why}).`, { short: true });
  } else if (failed.status === 409) {
    status('stopped', 'The meeting ended before a map could be built: the home server was busy with other work.');
  } else {
    status('stopped', `The meeting ended before a map could be built (${why}).`);
  }
}

/** An answer with subjects in it replaces the map; an empty one (small talk
 *  so far) does not. */
function keepMap(result) {
  if (result && Array.isArray(result.subjects) && result.subjects.length) map = applyEdits(result, edits);
}

const clip = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * The operator's edits over a map: a title stays as the operator wrote it
 * for the rest of the meeting (by subject id); a point the model copied
 * forward word for word gets the operator's wording, or stays removed.
 * A point the model rewrote since is the model's again — it said something
 * new about it.
 */
function applyEdits(m, list) {
  if (!m || !Array.isArray(m.subjects) || !list.length) return m;
  const out = { ...m, subjects: m.subjects.map((s) => ({ ...s, points: (s.points || []).map((p) => ({ ...p })) })) };
  for (const e of list) {
    const s = out.subjects.find((x) => x.id === e.subject);
    if (!s) continue;
    if (e.field === 'title') {
      s.title = e.to;
      continue;
    }
    const i = s.points.findIndex((p) => p.text === e.from);
    if (i < 0) continue;
    if (e.remove) s.points.splice(i, 1);
    else s.points[i] = { ...s.points[i], text: e.to, short: '' };
  }
  return out;
}

/**
 * One correction from the operator: { subject, field: 'title' | 'point',
 * index (for a point), text, remove }. Applied to the map at once and to
 * every rebuild after it, and pushed to both windows.
 */
function editMap(edit) {
  const e = edit && typeof edit === 'object' ? edit : {};
  if (!map || !Array.isArray(map.subjects)) return { ok: false, error: 'There is no map to edit yet.' };
  const at = map.subjects.findIndex((x) => x.id === e.subject);
  if (at < 0) return { ok: false, error: 'That subject is no longer on the map.' };
  const s = { ...map.subjects[at], points: (map.subjects[at].points || []).map((p) => ({ ...p })) };
  const text = clip(e.text, 300);

  if (e.field === 'title') {
    if (!text) return { ok: false, error: 'A subject needs a title.' };
    const to = clip(text, 80);
    edits = edits.filter((x) => !(x.subject === s.id && x.field === 'title'));
    edits.push({ subject: s.id, field: 'title', to });
    s.title = to;
  } else {
    const i = Number(e.index);
    const p = s.points[i];
    if (!p) return { ok: false, error: 'That point is no longer on the map.' };
    if (!e.remove && !text) return { ok: false, error: 'Remove the point instead of emptying it.' };
    // An edit of an edit keeps the model's first wording, which is what the
    // next rebuild copies forward.
    const earlier = edits.find((x) => x.subject === s.id && x.field === 'point' && !x.remove && x.to === p.text);
    const from = earlier ? earlier.from : p.text;
    if (earlier) edits = edits.filter((x) => x !== earlier);
    edits.push({ subject: s.id, field: 'point', from, to: text, remove: Boolean(e.remove) });
    if (e.remove) s.points.splice(i, 1);
    // The four-word short form was the old wording's; the TV falls back to
    // the full text rather than show it.
    else s.points[i] = { ...p, text, short: '' };
  }
  map = { ...map, subjects: map.subjects.map((x, j) => (j === at ? s : x)) };
  push();
  return { ok: true };
}


/**
 * Live transcription stopped on its own mid-meeting (whisper failing three
 * times running). The recording goes on, but nothing new can reach the map:
 * say so on the TV and keep the map, instead of counting minutes over a map
 * that has silently stopped.
 */
function transcriptionLost() {
  if (!running) return;
  const had = Boolean(map && map.subjects && map.subjects.length);
  stopSilently = true;
  stop();
  status(
    'lost',
    had
      ? 'Live transcription stopped, so the map is no longer updating. The recording goes on.'
      : 'Live transcription stopped, so the map cannot be built. The recording goes on.'
  );
}

/** The map window wants the Now line (open, toggle on) or not. */
function setNowWanted(on) {
  const want = Boolean(on);
  if (want === nowWanted) return;
  nowWanted = want;
  if (!want) {
    if (nowLoop.timer) clearTimeout(nowLoop.timer);
    nowLoop.timer = null;
    return;
  }
  // Back on mid-meeting: a fresh line shortly, not at the next interval.
  if (enabled && isCurrent(sessionGeneration) && !nowLoop.inFlight && !nowLoop.timer) {
    scheduleNow(NOW_RESUME_MS);
  }
}

/**
 * A recording started WITHOUT live transcription, or live transcription
 * failed to start. The map cannot work, and the TV must say so and why —
 * not keep showing the last meeting's map as if it were this one's.
 */
function idle(reason) {
  stop();
  closing = null;
  map = null;
  now = null;
  startedAt = 0;
  status('off', String(reason || NOT_LIVE).slice(0, 300));
}

function isCurrent(gen) {
  return gen === sessionGeneration && liveTranscriber.isActive();
}

function positive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function short(err) {
  const text = String((err && err.message) || err || 'unknown error');
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

const VERSIONS_DIFFER = 'this laptop and the home PC run different versions of Notation — update both';

/** What went wrong, in a few words with a next step where there is one.
 *  `final`: the meeting has ended, so nothing will try again. */
function failureKind(err, { final = false } = {}) {
  const text = String((err && err.message) || '');
  const code = err && err.status;
  if (code === 401) return "the home server did not accept this laptop's connection code — paste it again in Settings";
  if (code === 502 && /cut off at its \d+-token output limit/i.test(text)) {
    // The server already knows the fix; say it in the dashboard's own words.
    return 'the map outgrew the AI\'s answer limit — raise "Max output tokens per rebuild" on the home PC dashboard';
  }
  if (code === 502 && /held no map/i.test(text)) {
    // The speech is kept: the mark moves on only when a rebuild lands.
    if (final) return 'the AI answered without a map';
    return 'the AI answered without a map — the next update reads the same speech again';
  }
  if (code === 502) return 'the AI on the home server failed — see its log';
  if (code >= 500) return 'the home server failed — see its log';
  if (code === 400 && err.fromRelay) return VERSIONS_DIFFER;
  if (code) return `home server error ${code}`;
  const drive = driveFailureKind(err, text);
  if (drive) return drive;
  if (err && err.name === 'TimeoutError') return 'the home server was too slow';
  // Before the timeout words: a peer that cannot be reached fails with
  // "Connect Timeout Error" inside "Could not reach the home server…".
  if (/could not reach|ECONN|ENOTFOUND|EHOSTUNREACH|fetch failed/i.test(text)) {
    return 'home server not reachable';
  }
  if (/in time|timed? ?out/i.test(text)) return 'the home server was too slow';
  if (/not configured|not set|connection code/i.test(text)) return 'the home server is not set up in Settings';
  return 'unexpected error';
}

/** Through Google Drive, the relay knows more than "it failed": whether the
 *  home PC ever picked the ask up, whether this laptop is still signed in,
 *  whether Google answered at all. Each is a different thing to do. */
function driveFailureKind(err, text) {
  const cause = (err && err.cause) || {};
  if (err && err.relay === 'uncollected') {
    return 'the home PC has not picked it up from Google Drive — it may be asleep or off';
  }
  if (err && err.relay === 'unanswered') return 'the home server was too slow';
  if (err && err.relay === 'unreadable') return 'Google Drive kept failing from this network';
  if (/Workspace admin has blocked/i.test(text)) {
    return "the Google Workspace admin has blocked this app's access to Drive — ask them to allow it";
  }
  if (/sign-in client this laptop uses no longer exists/i.test(text)) {
    // Signing in again cannot help: the client file has to be made again.
    return 'the Google sign-in client this laptop uses no longer exists — see Settings';
  }
  if (cause.name === 'DriveAuthError' || /signed this laptop out of Drive/i.test(text)) {
    return 'Google signed this laptop out of Drive — connect it again in Settings';
  }
  if (/not connected to Google Drive/i.test(text)) {
    return 'this laptop is not connected to Google Drive — connect it in Settings';
  }
  if (/Could not reach Google|Google Drive did not answer|Could not refresh the Google sign-in/i.test(text)) {
    return 'Google Drive could not be reached from this network';
  }
  if (cause.name === 'RelayError') {
    // The relay's own failures (500 and up; its 400 comes back as an answer,
    // with err.fromRelay), not the map route's: each says what happened.
    if (cause.relayStatus === 503 && /restarted/i.test(cause.message || '')) {
      return 'the home server restarted while making it';
    }
    return 'the home server failed — see its log';
  }
  if (/Google Drive kept failing/i.test(text)) return 'Google Drive kept failing from this network';
  if (/Google Drive/i.test(text)) return 'Google Drive refused the request — see the log';
  return '';
}

/** A 409: the GPU is busy, most often with the last meeting's notes. Said in
 *  the room's words; the server's own wording (and the HTTP around it) is for
 *  the log, not the wall. */
function busyMessage(err) {
  console.warn('[liveMap] home server busy:', short(err));
  return map
    ? 'The home server is busy with other work — the map will update when it is free.'
    : 'The home server is busy with other work — the map will start when it is free.';
}

function scheduleRebuild(delayMs) {
  if (rebuild.timer) clearTimeout(rebuild.timer);
  nextRebuildAt = Date.now() + delayMs;
  rebuild.timer = setTimeout(rebuildTick, delayMs);
  push(); // the TV says when the next map comes; keep it true
}

function scheduleNow(delayMs) {
  if (nowLoop.timer) clearTimeout(nowLoop.timer);
  nowLoop.timer = null;
  if (!nowWanted) return;
  nowLoop.timer = setTimeout(nowTick, delayMs);
}

/**
 * Read the map's half of GET /live/config, then start both loops.
 *
 * No warmup of its own. When live suggestions are on, the questions loop
 * warms the same model; when they are off (/live/warmup answers to their
 * switch), the first rebuild pays for loading it, which its longer timeout
 * allows for.
 */
/** Take the map's half of /live/config. False when it switches the map off
 *  (and the TV has been told why). */
function applyConfig(remote) {
  const mapCfg = (remote && remote.map) || null;
  if (!mapCfg) {
    enabled = false;
    status('off', 'This home server is too old to build a meeting map.');
    return false;
  }
  if (mapCfg.enabled === false) {
    enabled = false;
    status('off', 'The meeting map is switched off on the home server.');
    return false;
  }
  if (mapCfg.style !== 'rebuild') {
    // A v0.22-0.23 server answers with a list of changes this window no
    // longer draws. Say so plainly instead of drawing nothing.
    enabled = false;
    status('off', 'Update the home server to see the meeting map — it runs an older version.');
    return false;
  }
  cfg = {
    intervalSec: positive(mapCfg.intervalSec, DEFAULTS.intervalSec),
    windowChars: positive(mapCfg.windowChars, DEFAULTS.windowChars),
    clientTimeoutSec: positive(mapCfg.clientTimeoutSec, DEFAULTS.clientTimeoutSec),
    nowIntervalSec: positive(mapCfg.nowIntervalSec, DEFAULTS.nowIntervalSec),
    nowWindowChars: positive(mapCfg.nowWindowChars, DEFAULTS.nowWindowChars),
    nowClientTimeoutSec: positive(mapCfg.nowClientTimeoutSec, DEFAULTS.nowClientTimeoutSec),
  };
  configLoaded = true;
  return true;
}

/** /live/config failed at the start (the home PC asleep): ask again once a
 *  rebuild has worked. Found by review: the 2,000-character fallback was
 *  kept for the whole meeting, so every rebuild after the PC woke carried
 *  a fifth of a normal one and the map fell further behind the room. */
function reloadConfig(gen) {
  homeClient.getLiveConfig().then((remote) => {
    if (!isCurrent(gen) || configLoaded) return;
    if (!applyConfig(remote)) {
      clearTimers();
      nextRebuildAt = 0;
    }
  }).catch((err) => console.warn('[liveMap] /live/config failed again:', short(err)));
}

async function prepare(gen) {
  try {
    const remote = await homeClient.getLiveConfig();
    if (!isCurrent(gen)) return;
    if (!applyConfig(remote)) return;
  } catch (err) {
    if (!isCurrent(gen)) return;
    if (err && err.status === 503) {
      enabled = false;
      status('off', 'The meeting map is switched off on the home server.');
      return;
    }
    // The log only. A status here was overwritten by "listening" in the same
    // tick, so the TV never showed it; and the room needs no word about
    // settings — if the server is really out of reach, the first rebuild
    // fails and says so in the room's terms.
    console.warn('[liveMap] /live/config failed, using defaults:', short(err));
  }

  if (!isCurrent(gen)) return;
  status('listening', LISTENING);
  scheduleRebuild(Math.min(FIRST_REBUILD_MAX_MS, cfg.intervalSec * 1000));
  scheduleNow(Math.min(FIRST_NOW_MS, cfg.nowIntervalSec * 1000));
}

const LISTENING = 'Listening — the first map appears a few minutes in.';

// ---- Rebuild -----------------------------------------------------------------

function rebuildDelay() {
  if (rebuild.busy) return Math.min(BUSY_RETRY_MS, cfg.intervalSec * 1000);
  if (rebuild.failures > 0 && rebuild.failures < FAILURES_BEFORE_BACKOFF) {
    return Math.min(FAILED_RETRY_MS, cfg.intervalSec * 1000);
  }
  return cfg.intervalSec * 1000;
}

/** Ticks that find the transcriber gone while this session still runs. */
function noticeLostTranscription(gen) {
  if (gen === sessionGeneration && running && !liveTranscriber.isActive()) {
    transcriptionLost();
    return true;
  }
  return false;
}

async function rebuildTick() {
  rebuild.timer = null;
  const gen = sessionGeneration;
  if (noticeLostTranscription(gen)) return;
  if (!enabled || !isCurrent(gen)) return;
  if (rebuild.inFlight) {
    scheduleRebuild(rebuildDelay());
    return;
  }
  if (liveTranscriber.getTextLength() - rebuild.mark < MIN_NEW_CHARS) {
    scheduleRebuild(map ? rebuildDelay() : Math.min(QUIET_RETRY_MS, rebuildDelay()));
    return;
  }
  const token = takeLock('map');
  if (!token) {
    rebuild.busy = true;
    scheduleRebuild(rebuildDelay());
    return;
  }

  // This session's loop object: an ask abandoned by stop() must not touch
  // the fresh one the next session makes.
  const loop = rebuild;
  loop.inFlight = true;
  loop.busy = false;
  const from = Math.max(0, rebuild.mark - (rebuild.mark ? OVERLAP_CHARS : 0));
  // Always past the mark: a single segment longer than the window still goes
  // (the server keeps its end), rather than the slice stopping in the overlap
  // and the map never moving again.
  const chunk = liveTranscriber.getTimedText(from, cfg.windowChars, rebuild.mark);
  // What there was to send when it was sent. Behind is only what this ask
  // could not carry: speech that arrives while it runs is the next interval's,
  // like any other. Measured after the answer instead, one slow rebuild (a
  // big map, or Drive in between) read the room's own talk as a backlog and
  // the map rebuilt every 80-90 s for the rest of the meeting, starving the
  // Now line and live suggestions of the GPU (found by review).
  const textAtAsk = liveTranscriber.getTextLength();
  let caughtUp = true;
  let emptyAnswer = false;
  try {
    // A retry keeps saying what is wrong until it has worked: blanking the
    // line for the length of each ask made it flicker every 30 s while the
    // server was busy, re-announced it each time, and left the TV with no
    // sign the map was stale for most of a slow retry.
    if (!['waiting', 'error'].includes(loopStatus.state)) {
      status('asking', map ? 'Rebuilding the map…' : 'Building the map…');
    }
    const ask = homeClient.postLiveMap(
      {
        transcriptWindow: chunk.text,
        attendees: liveTranscriber.getAttendees(),
        previous: map,
        elapsedMin: chunk.endMin,
      },
      cfg.clientTimeoutSec * 1000
    );
    // For a Stop while it runs: the closing rebuild takes its answer.
    loop.pending = { ask, end: chunk.end };
    const result = await ask;
    // Checked BEFORE keeping it: a map from an abandoned session must never
    // replace the one that followed it.
    if (!isCurrent(gen)) return;
    rebuild.failures = 0;
    rebuild.mark = chunk.end;
    caughtUp = chunk.end >= textAtAsk - MIN_NEW_CHARS;
    if (!configLoaded) reloadConfig(gen);
    // An empty answer (small talk so far) is not a first map: kept as one,
    // the next try waited a full interval and the TV stayed blank until
    // minute fifteen.
    keepMap(result);
    emptyAnswer = !map;
    status('listening', '');
  } catch (err) {
    if (!isCurrent(gen)) return;
    if (err && err.status === 503) {
      // Both loops stop, and the TV stops promising a next map.
      enabled = false;
      clearTimers();
      nextRebuildAt = 0;
      status('off', 'The meeting map is switched off on the home server.');
      return;
    }
    if (err && err.status === 409) {
      rebuild.busy = true;
      status('waiting', busyMessage(err));
      return;
    }
    rebuild.failures += 1;
    rebuild.why = failureKind(err);
    // The TV says what happens next, in words a room can read; the raw
    // error is for the log, not the wall.
    console.warn('[liveMap] rebuild failed:', short(err));
    const what = map ? 'Map not updated' : 'Map not built yet';
    status(
      'error',
      rebuild.failures >= FAILURES_BEFORE_BACKOFF
        ? `${what} — trying again at the next rebuild (${failureKind(err)}).`
        : `${what} — trying again in two minutes (${failureKind(err)}).`
    );
  } finally {
    dropLock(token);
    loop.inFlight = false;
    loop.pending = null;
    if (isCurrent(gen) && enabled) {
      scheduleRebuild(
        !caughtUp ? CATCH_UP_MS : emptyAnswer ? Math.min(QUIET_RETRY_MS, rebuildDelay()) : rebuildDelay()
      );
    }
  }
}

// ---- Now line ----------------------------------------------------------------

function nowDelay() {
  if (nowLoop.busy) return Math.min(BUSY_RETRY_MS, cfg.nowIntervalSec * 1000);
  return nowLoop.failures >= FAILURES_BEFORE_BACKOFF
    ? cfg.nowIntervalSec * 1000 * 2
    : cfg.nowIntervalSec * 1000;
}

async function nowTick() {
  nowLoop.timer = null;
  const gen = sessionGeneration;
  if (noticeLostTranscription(gen)) return;
  if (!enabled || !nowWanted || !isCurrent(gen)) return;
  if (nowLoop.inFlight || liveTranscriber.getTextLength() - nowLoop.mark < MIN_NOW_CHARS) {
    scheduleNow(nowDelay());
    return;
  }
  const token = takeLock('map-now');
  if (!token) {
    nowLoop.busy = true;
    scheduleNow(nowDelay());
    return;
  }

  const loop = nowLoop;
  loop.inFlight = true;
  loop.busy = false;
  const end = liveTranscriber.getTextLength();
  const atMin = liveTranscriber.elapsedMin();
  try {
    const subjects = map && Array.isArray(map.subjects)
      ? map.subjects.map((s) => ({ id: s.id, title: s.title }))
      : [];
    const result = await homeClient.postLiveNow(
      {
        transcriptWindow: liveTranscriber.getRecentText(cfg.nowWindowChars),
        attendees: liveTranscriber.getAttendees(),
        subjects,
      },
      cfg.nowClientTimeoutSec * 1000
    );
    if (!isCurrent(gen)) return;
    nowLoop.failures = 0;
    nowLoop.mark = end;
    // An empty gist means small talk or a pause: keep the last line, which
    // carries its own "as of" time, rather than blank the strip.
    if (result && String(result.gist || '').trim()) {
      now = {
        subject: String(result.subject || ''),
        title: String(result.title || ''),
        gist: String(result.gist || ''),
        atMin,
      };
      push();
    }
  } catch (err) {
    if (!isCurrent(gen)) return;
    if (err && err.status === 503) {
      // The map's switch, flipped mid-meeting: stop both loops now, not at
      // the next rebuild up to ten minutes away.
      enabled = false;
      clearTimers();
      nextRebuildAt = 0;
      status('off', 'The meeting map is switched off on the home server.');
      return;
    }
    if (err && err.status === 409) {
      nowLoop.busy = true;
      return;
    }
    // The Now line is the lesser half: a failure is not worth a status line
    // over the rebuild's. It simply ages, and its "as of" says so.
    nowLoop.failures += 1;
  } finally {
    dropLock(token);
    loop.inFlight = false;
    if (isCurrent(gen) && enabled) scheduleNow(nowDelay());
  }
}

module.exports = {
  setEmitter,
  start,
  stop,
  idle,
  getState,
  editMap,
  setNowWanted,
  transcriptionLost,
  // For the unit tests: drive the loops with stubbed modules and no timers.
  __test: {
    rebuildTick,
    nowTick,
    failureKind,
    prepare: () => prepare(sessionGeneration),
    generation: () => sessionGeneration,
    loops: () => ({ rebuild, nowLoop }),
    lockHeld: () => lockToken !== null,
    nowWanted: () => nowWanted,
    constants: { MIN_NEW_CHARS, MIN_NOW_CHARS, OVERLAP_CHARS, FIRST_REBUILD_MAX_MS },
    keepMap,
    setMap: (m) => { map = m; edits = []; },
  },
};
