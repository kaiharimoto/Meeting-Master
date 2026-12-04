'use strict';

// Recordings sent through Google Drive, and the job each became.
//
// An upload through Drive cannot wait for its job id: the home PC may be
// asleep, and picks the recording up whenever it next checks Drive. So the
// upload returns at once with a stand-in id, "drive:<rid>", which the app
// keeps as the meeting's job id for good. When the server's answer arrives,
// the real job id is recorded here, and every later call for "drive:<rid>"
// goes to the real job. Kept on disk, because the answer may come after the
// app has been closed and opened again.

const fs = require('node:fs');
const path = require('node:path');

const PREFIX = 'drive:';
const KEEP_MS = 180 * 24 * 60 * 60 * 1000; // a meeting can be reopened from History months later
// A recording waits in Drive for a week at most (the upload's deadline), and
// a collected one is done within hours; past this, stop following it.
const FOLLOW_MS = 8 * 24 * 60 * 60 * 1000;

function isDriveId(jobId) {
  return typeof jobId === 'string' && jobId.startsWith(PREFIX);
}

function ridOf(jobId) {
  return isDriveId(jobId) ? jobId.slice(PREFIX.length) : '';
}

// This file is the only record of which job each recording became: the
// answer that said so is deleted from Drive once it is read. So it is never
// rewritten in place — a laptop that lost power mid-write left half a file,
// read back as empty, and the next upload saved over every meeting's job.
// It is written beside and renamed over, then copied the same way (.bak),
// and the copy is read when the file itself cannot be.
function readMap(name) {
  const data = JSON.parse(fs.readFileSync(name, 'utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('not a map');
  return data;
}

/** When a recording was sent, read from its rid (newRid: the time in base
 *  36, then random hex), for one this laptop has no record of; else null. */
function ridTime(rid) {
  const m = /^([0-9a-z]{6,10})-[0-9a-f]+$/.exec(String(rid || ''));
  if (!m) return null;
  const at = parseInt(m[1], 36);
  return Number.isFinite(at) && at > 0 ? at : null;
}

function createJobMap(file, now = () => Date.now()) {
  const backup = `${file}.bak`;
  // The map as it should be when the disk would not take it (full, or the
  // folder unwritable). Found by review: a record that could not be saved
  // left its recording unfollowed — no notification — and never taken back
  // after a week. Kept here it is followed for the rest of the session, and
  // written out with the next save that works.
  let unsaved = null;
  function load() {
    if (unsaved) return JSON.parse(JSON.stringify(unsaved));
    for (const name of [file, backup]) {
      try {
        return readMap(name);
      } catch {
        // missing or torn: try the last good copy
      }
    }
    return {};
  }
  function save(data) {
    const cutoff = now() - KEEP_MS;
    for (const [rid, entry] of Object.entries(data)) {
      if (!entry || entry.at < cutoff) delete data[rid];
    }
    const text = JSON.stringify(data, null, 1);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, file);
    } catch (err) {
      unsaved = JSON.parse(text);
      throw err;
    }
    unsaved = null;
    // The copy, the same way: whichever of the two a crash catches, the
    // other is whole. The file itself is saved by now: a copy that fails is
    // only a copy.
    try {
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, backup);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // nothing to tidy
      }
      console.warn(`[drive] could not copy ${file}: ${err.message}`);
    }
  }
  return {
    /** A recording just left for Drive, with its meeting's title (for the
     *  notification: it may come hours later, about a meeting long closed). */
    sent(rid, title = '') {
      const data = load();
      data[rid] = { jobId: null, at: now(), ...(title ? { title: String(title).slice(0, 200) } : {}) };
      save(data);
      return `${PREFIX}${rid}`;
    },
    /** The title the meeting had when it was sent, or ''. */
    title(rid) {
      const entry = load()[rid];
      return entry && entry.title ? entry.title : '';
    },
    /** The real job id, once the server's answer has been read; else null. */
    jobId(rid) {
      const entry = load()[rid];
      return entry && entry.jobId ? entry.jobId : null;
    },
    known(rid) {
      return Boolean(load()[rid]);
    },
    /** When a recording still unanswered was sent (ms), or null. One with
     *  no record at all (lost with the app) is dated by its rid. */
    sentAt(rid) {
      const entry = load()[rid];
      if (!entry) return ridTime(rid);
      return !entry.jobId && !entry.error ? entry.at : null;
    },
    resolved(rid, jobId) {
      const data = load();
      data[rid] = { ...(data[rid] || {}), jobId, at: now() };
      save(data);
    },
    /** The home PC refused the recording. Its answer is read once and then
     *  gone from Drive, so the reason is kept here: without it the next check
     *  would find nothing and go back to waiting for good. */
    failed(rid, error) {
      const data = load();
      data[rid] = { ...(data[rid] && data[rid].title ? { title: data[rid].title } : {}), jobId: null, error: String(error || 'The home PC did not take the recording.'), at: now() };
      save(data);
    },
    /** Why the home PC refused it, or null. */
    failure(rid) {
      const entry = load()[rid];
      return entry && entry.error ? entry.error : null;
    },
    /** The job reached a state it will not leave by itself (ready, failed…):
     *  nothing more to follow in the background. */
    /** The time on this record's clock, taken before a look at a job: what
     *  `settled` is given, so it can tell an answer asked before a re-run. */
    stamp() {
      return now();
    },
    /** `askedAt`: when the look that found it settled was asked (`stamp`).
     *  One asked before a re-run is that run's old "ready" landing late, and
     *  settles nothing: it marked the new run settled while the home PC was
     *  still summarizing, so it was never followed or announced (review,
     *  round 11). The next look settles it. */
    settled(rid, state, { askedAt } = {}) {
      const data = load();
      if (!data[rid] || data[rid].settled) return;
      if (askedAt !== undefined && data[rid].rerunAt !== undefined && askedAt < data[rid].rerunAt) return;
      data[rid].settled = String(state);
      save(data);
    },
    /** The AI is running again on a job that had settled (Retry summary,
     *  Start AI): follow it again, so the new notes are announced too. Found
     *  by review: a re-run on a meeting the owner then moved on from was
     *  never followed, and History said "working on it" until it was opened. */
    rerun(rid) {
      const data = load();
      if (!data[rid] || data[rid].error) return;
      delete data[rid].settled;
      data[rid].at = now();
      data[rid].rerunAt = data[rid].at;
      save(data);
    },
    /** Every recording sent through Drive in the last `withinMs` that has not
     *  settled: the ones the app follows in the background, whichever meeting
     *  is open. Oldest first. */
    following(withinMs = FOLLOW_MS) {
      const cutoff = now() - withinMs;
      return Object.entries(load())
        .filter(([, e]) => e && !e.settled && !e.error && e.at >= cutoff)
        .sort((a, b) => a[1].at - b[1].at)
        .map(([rid]) => `${PREFIX}${rid}`);
    },
  };
}

module.exports = { createJobMap, isDriveId, ridOf, ridTime, PREFIX, FOLLOW_MS };
