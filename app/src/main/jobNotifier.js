'use strict';

// A desktop notification when a job the app is following finishes.
//
// Through Google Drive the home PC can take an hour or a night to get to a
// recording, and the owner will not be watching the app when it does. So the
// moment a job turns ready (or fails), the app says so — the job checks that
// already run every few seconds are what notice it. Only when the window is
// not in front: in front, the app's own toast says the same thing.

const READY = new Set(['ready', 'pdf_received', 'emailed']);

/** At most ``n`` characters, cut at a word with an ellipsis — never mid-word
 *  ("…from the dashboar."). */
function clip(text, n) {
  const t = String(text).replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const cut = t.slice(0, n + 1).replace(/\s+\S*$/, '').replace(/[\s,;:.\-–—]+$/, '');
  return `${cut || t.slice(0, n)}…`;
}

/** Ends with a full stop unless it already ends a sentence (or is cut). */
function sentence(text) {
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

function noteFor(job) {
  if (job.state === 'failed' && job.handover && job.lost) {
    return {
      title: 'The home PC took the recording, but its answer went missing',
      // The title says what happened; the body is what to do. The full
      // message, clipped, ran out before it got there (found by review).
      body: "The notes are probably on the home PC's dashboard, under Jobs. To have them in this meeting, open it and press Upload again.",
    };
  }
  if (job.state === 'failed' && job.handover) {
    return {
      title: 'The recording did not reach the home PC',
      body: job.error ? clip(job.error, 180) : 'Upload it again from Notation.',
    };
  }
  if (job.state === 'failed' && !job.transcript) {
    return {
      title: 'The home PC could not transcribe the recording',
      body: job.error ? clip(job.error, 180) : 'Open Notation and upload it again.',
    };
  }
  if (job.state === 'failed') {
    return {
      title: 'The home PC could not finish the notes',
      body: job.error ? clip(job.error, 180) : 'The transcript is safe. Open Notation and press Retry AI.',
    };
  }
  if (job.state === 'ready') {
    if (job.summaryError) {
      // The transcript is safe; only the AI step failed. Saying "notes are
      // ready" here sent the owner to an empty summary.
      return {
        title: 'The notes could not be written',
        body: `The transcript is ready, but the AI step failed: ${sentence(clip(job.summaryError, 120))} ` +
          'Open Notation and press Retry summary.',
      };
    }
    if (job.summary == null) {
      return {
        title: 'The transcript is ready',
        body: 'Check the names it found, then start the AI.',
      };
    }
    if (job.questionsError) {
      return {
        title: 'Your meeting notes are ready',
        body: 'Open Notation to review them. The questions asked could not be picked out; add any by hand.',
      };
    }
    return {
      title: 'Your meeting notes are ready',
      body: 'Open Notation to review and adjust them.',
    };
  }
  return null;
}

/**
 * @param {{show: (note: {title, body, jobId}) => void}} deps
 * @returns {(jobId: string, job: object, ctx: {focused: boolean}) => object|null}
 */
function createJobNotifier({ show }) {
  const seen = new Map(); // jobId -> last state observed
  return function observe(jobId, job, { focused, unseen } = {}) {
    if (!job || !job.state) return null;
    // The first look at a job is not a change — unless the caller knows where
    // it stood (`unseen`). The background follower does: it lists only the
    // Drive recordings that had not settled when last looked at, so one it
    // first finds ready finished while the app was closed, and that is news.
    // Found by review: notes finished overnight, for a meeting no longer on
    // screen, gave no notice at all when the app next opened.
    const before = seen.has(jobId) ? seen.get(jobId) : unseen;
    seen.set(jobId, job.state);
    if (before === undefined || before === job.state) return null;
    if (READY.has(before) && READY.has(job.state)) return null;
    const plain = noteFor(job);
    if (!plain || focused) return null;
    const note = named(plain, job);
    const out = { ...note, jobId };
    show(out);
    return out;
  };
}

/** The meeting's name in front of the body, so a notification that comes
 *  hours later says which meeting it is about (found by review). */
function named(note, job) {
  const name = String((job && job.meetingTitle) || '').replace(/\s+/g, ' ').trim();
  return name ? { ...note, body: `${clip(name, 60)}: ${note.body}` } : note;
}

/** How a job ended, for the window's History and for the card a meeting
 *  shows when opened again: only what a job that ended badly carries, cut
 *  short (a whole stack trace has no place in a History row). */
function jobOutcome(job) {
  const cut = (v) => (v ? String(v).slice(0, 2000) : '');
  return {
    summaryError: cut(job && job.summaryError),
    questionsError: cut(job && job.questionsError),
    error: job && job.state === 'failed' ? cut(job.error) : '',
    handover: Boolean(job && job.state === 'failed' && job.handover),
    lost: Boolean(job && job.state === 'failed' && job.lost),
  };
}

module.exports = { createJobNotifier, noteFor, named, jobOutcome };
