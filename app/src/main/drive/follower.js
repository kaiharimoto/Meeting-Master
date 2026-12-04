'use strict';

// Every recording sent through Google Drive is followed from the main
// process until it settles, whichever meeting the window has open.
//
// The window polls only the meeting in front of it. Before this, starting a
// new meeting stopped all interest in the last one: its answer stayed in
// Drive unread, and the "notes are ready" notification never came — for the
// one case the relay exists for, a recording handed over at work and
// finished at home while nobody watched.
//
// Each look is homeClient.getJob, the same call the window makes; a repeat
// within a few seconds of the last look's START is answered from it
// (homeClient), so the two seldom pay twice — but a look through Drive can
// take longer than that, and then they do. That costs a request, not a
// result.

const SETTLED = new Set(['ready', 'pdf_received', 'emailed', 'failed']);
const EVERY_MS = 60 * 1000;
// The first look waits for the window to say which meeting it shows: that
// one is announced by the window's own toast, and a notification as well
// would say it twice.
const FIRST_MS = 15 * 1000;

/**
 * @param {object} deps
 * @param {() => {following(): string[], settled(rid, state, opts): void, stamp?(): number}} deps.jobs
 * @param {(jobId: string) => Promise<object>} deps.getJob
 * @param {(jobId: string, job: object) => void} deps.observe  the notifier
 * @param {() => boolean} deps.ready  is this laptop connected to Drive?
 */
function createFollower({ jobs, getJob, observe, ready, everyMs = EVERY_MS, firstMs = FIRST_MS }) {
  let timer = null;
  let first = null;
  let running = false;

  async function tick() {
    if (running || !ready()) return;
    running = true;
    try {
      const map = jobs();
      for (const jobId of map.following()) {
        let job;
        const askedAt = typeof map.stamp === 'function' ? map.stamp() : undefined;
        try {
          job = await getJob(jobId);
        } catch {
          continue; // Drive or the home PC unreachable: next minute
        }
        if (!job || !job.state) continue;
        observe(jobId, job);
        if (SETTLED.has(job.state)) map.settled(jobId.slice('drive:'.length), job.state, { askedAt });
      }
    } finally {
      running = false;
    }
  }

  return {
    tick,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        tick().catch(() => {});
      }, everyMs);
      if (timer.unref) timer.unref();
      first = setTimeout(() => {
        first = null;
        tick().catch(() => {});
      }, firstMs);
      if (first.unref) first.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      if (first) clearTimeout(first);
      timer = null;
      first = null;
    },
  };
}

module.exports = { createFollower, SETTLED, EVERY_MS, FIRST_MS };
