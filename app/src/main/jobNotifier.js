'use strict';

// A desktop notification when a job the app is following finishes.
//
// Through Google Drive the home PC can take an hour or a night to get to a
// recording, and the owner will not be watching the app when it does. So the
// moment a job turns ready (or fails), the app says so — the job checks that
// already run every few seconds are what notice it. Only when the window is
// not in front: in front, the app's own toast says the same thing.

const READY = new Set(['ready', 'pdf_received', 'emailed']);

function noteFor(job) {
  if (job.state === 'failed' && job.handover) {
    return {
      title: 'The recording did not reach the home PC',
      body: job.error ? String(job.error).slice(0, 180) : 'Upload it again from Notation.',
    };
  }
  if (job.state === 'failed') {
    return {
      title: 'The home PC could not finish the notes',
      body: job.error ? String(job.error).slice(0, 180) : 'Open Notation to see what went wrong.',
    };
  }
  if (job.state === 'ready') {
    if (job.summaryError) {
      // The transcript is safe; only the AI step failed. Saying "notes are
      // ready" here sent the owner to an empty summary.
      return {
        title: 'The notes could not be written',
        body: `The transcript is ready, but the AI step failed: ${String(job.summaryError).slice(0, 120).replace(/\.?\s*$/, '.')} ` +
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
  return function observe(jobId, job, { focused }) {
    if (!job || !job.state) return null;
    const before = seen.get(jobId);
    seen.set(jobId, job.state);
    // The first look at a job is not a change: opening the app on a job that
    // finished overnight shows it in the window, not as a notification.
    if (before === undefined || before === job.state) return null;
    if (READY.has(before) && READY.has(job.state)) return null;
    const note = noteFor(job);
    if (!note || focused) return null;
    const out = { ...note, jobId };
    show(out);
    return out;
  };
}

module.exports = { createJobNotifier, noteFor };
