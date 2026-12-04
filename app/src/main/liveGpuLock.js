'use strict';

// One ask at a time across the two live loops.
//
// liveFlagger.js (questions) and liveMap.js (the meeting map) tick on separate
// cadences against the same home server, which has one GPU. The server already
// refuses a live ask while a PIPELINE job holds that GPU (409 from
// _require_gpu_free) — this is the same rule applied to the two live loops
// themselves, which the server cannot enforce because from its side they are
// just two clients.
//
// A TRY-lock, not a queue, and that is the whole design:
//
//   * Queueing would make one loop wait out the other's timeout — up to 110
//     seconds — and then ask with a window that had gone stale while it sat
//     there. The tick it was queued for has come and gone by then.
//   * Skipping costs nothing. Each loop keeps its own high-water mark, so the
//     speech it did not ask about is still unread and goes into the next ask
//     whole. A skipped tick is a delay, never a gap.
//
// Deliberately not a promise chain, a semaphore or an event emitter: the whole
// contract is "is the other loop mid-ask", and anything that can await is
// something that can hold a lock past the session that took it.
//
// An ask that stop() walks away from is still out at the home server until its
// HTTP call returns. stop() ABANDONS its hold: the lock is free at once (the
// next meeting's loops never wait on the last one's), but the hold is
// remembered as still out until its late `finally` releases it — or, should
// that never happen, until that ask's own time limit has passed (the caller
// says how long: the home server sets it, and Google Drive adds its slack).
// The closing map rebuild, sent the moment Stop is pressed, is the one ask
// that waits for that (whenSettled), so it never goes out beside a Now or
// questions ask the same Stop walked away from.

let holder = null; // { name, token } while held
// Holds stop() walked away from: token -> until when it may still be out.
const abandoned = new Map();
const waiters = new Set();
// When the caller does not say: longer than the default map rebuild's 200 s.
// Found by review: a fixed figure lapsed before an ask with a longer limit
// (the home server's LIVE_TIMEOUT_SEC, or Drive's slack) had come back.
const ABANDONED_MAX_MS = 210000;

function purge() {
  const now = Date.now();
  for (const [token, until] of abandoned) {
    if (now >= until) abandoned.delete(token);
  }
}

function longestLeft() {
  let most = 0;
  for (const until of abandoned.values()) most = Math.max(most, until - Date.now());
  return most;
}

function settled() {
  purge();
  return abandoned.size === 0;
}

function wake() {
  if (!settled()) return;
  for (const done of [...waiters]) done();
}

/**
 * Take the lock for `name`, or report that someone else has it.
 * @returns {object|null} a token if the caller now holds it — pass it back to
 *   release() — or null if someone else does.
 *
 * A TOKEN, not a boolean, because an ask can outlive the session that started
 * it: stop() abandons an ask whose HTTP call is still out, and that call's
 * `finally` runs later — by which time another ask may hold the lock. With a
 * token, the late release frees only its own hold, never the newer one.
 */
function tryAcquire(name) {
  if (holder) return null;
  const token = { name: name || 'unknown' };
  holder = token;
  return token;
}

/** Release a hold. A token that no longer holds the lock (released already,
 *  or never held it) is a no-op, which is what makes late releases safe. */
function release(token) {
  if (!token) return;
  if (holder === token) holder = null;
  if (abandoned.delete(token)) wake();
}

/** stop() walked away from this hold while its ask is still out: the lock is
 *  free, and the hold is remembered as still out until the ask comes back and
 *  its `finally` releases it, or `limitMs` passes — the longest the ask itself
 *  can take, so no later than it would have given up. */
function abandon(token, limitMs = ABANDONED_MAX_MS) {
  if (!token || holder !== token) return;
  holder = null;
  abandoned.set(token, Date.now() + (Number(limitMs) > 0 ? Number(limitMs) : ABANDONED_MAX_MS));
}

/** Resolves once no abandoned ask is still out — by default no later than the
 *  last of them could still be — or after `maxMs`. For the closing rebuild
 *  only, which is one bounded ask after Stop; the live loops never wait, they
 *  try. */
function whenSettled(maxMs) {
  if (settled()) return Promise.resolve();
  if (!(maxMs > 0)) maxMs = longestLeft();
  return new Promise((resolve) => {
    let timer = null;
    const done = () => {
      if (timer) clearTimeout(timer);
      waiters.delete(done);
      resolve();
    };
    waiters.add(done);
    timer = setTimeout(done, maxMs);
    if (timer.unref) timer.unref();
  });
}

/** Who holds it, or null. For status lines — never for control flow. */
function heldBy() {
  return holder ? holder.name : null;
}

/** Tests only: forget any hold, as a fresh process would. */
function resetForTests() {
  holder = null;
  abandoned.clear();
  for (const done of [...waiters]) done();
}

module.exports = {
  tryAcquire, release, abandon, whenSettled, isSettled: settled, heldBy, resetForTests, ABANDONED_MAX_MS,
};
