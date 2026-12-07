// Orchestrates the "Generate & send" section: upload + polling, PDF
// rendering, opening, and emailing. Every failure lands on the status line —
// never an uncaught exception.

import { setStatus, showError, friendlyState, isBusyState } from './status.js';
import { renderExtractPrompt, captureExtracted } from './extractReview.js';
import { saveCurrentToHistory, setHistoryJob } from './history.js';
import { showToast } from './toast.js';
import { showProblem, clearProblem, clearAllProblems } from './problems.js';
import { openSettings } from './settings.js';
import { FIRST_TRANSCRIPT_KEY } from './checklist.js';
import { summarized } from './stage.js';
import { copyText } from './clipboard.js';
import { saveTextAs, fileStem } from './saveText.js';
import { segmentsToTimestampedText } from './timecode.js';
import { isTypingTarget, anyModalOpen, matchChord } from './keys.js';
import { refreshFillButton } from './answerFill.js';
import { buildExternalPrompt } from './aiPrompt.js';
import { parseTranscriptFile } from './localTranscript.js';
import { sendPendingNames } from './nameFix.js';

// Renderer modules can't require() the CommonJS shared/schema.js; keep this
// list in sync with READY_STATES there.
const READY_STATES = ['ready', 'pdf_received', 'emailed'];

const POLL_INTERVAL_MS = 3000;

let ctx = null;
let pollTimer = null;
let els = null;

// Upload/poll concurrency guards: `uploading` serializes uploads (and is
// reflected in the button state); `pollInFlight` skips interval ticks while a
// status request is pending; `pollGeneration` invalidates responses that
// resolve after polling stopped or a newer job took over, so a slow
// out-of-order reply can never regress the persisted job state.
let uploading = false;
let uploadingFor = null; // the meeting the upload in flight belongs to
let pollInFlight = false;
let pollGeneration = 0;

// Transcription ETA: wall-clock start of the transcribing state, so progress
// percent can be projected into "~N min left".
let transcribeStartedAt = null;
let lastPolledState = null;
// Which job's transcript-quality warning has already been raised, so a poll
// every few seconds doesn't re-raise the same card.
let transcriptWarningShownFor = null;
// Same, for the separate "the home PC finished this the slow way" notice.
let transcriptNoticeShownFor = null;

// Jobs whose recipient list the operator has confirmed this session (the
// preset list lives on the server and is otherwise invisible from here).
const confirmedSendJobs = new Set();

export function initGenerate(context) {
  ctx = context;
  // History asks, when another meeting is opened mid-upload (history.js).
  ctx.uploadInFlight = uploadInFlight;
  // Every change of the meeting on screen (New meeting, Undo, opening one
  // from History): the cards on screen belong to the meeting that was there.
  // Found by review: a failed upload's card stayed up on the meeting opened
  // next, and its "Upload again" sent the first meeting's recording into the
  // second, replacing that one's notes under its title and recipients.
  document.addEventListener('mm:meeting', onMeetingChanged);
  els = {
    pick: document.getElementById('pick-audio-btn'),
    generate: document.getElementById('generate-pdf-btn'),
    open: document.getElementById('open-pdf-btn'),
    preview: document.getElementById('preview-pdf-btn'),
    send: document.getElementById('send-email-btn'),
  };

  els.pick.addEventListener('click', () => guarded(onPickAudio));
  els.generate.addEventListener('click', () => guarded(onGeneratePdf));
  els.open.addEventListener('click', () => guarded(onOpenPdf));
  if (els.preview) els.preview.addEventListener('click', () => guarded(onPreviewPdf));
  els.send.addEventListener('click', () => guarded(onSendEmail));

  // Explicit file upload — bypasses any attached in-app recording.
  els.pickFile = document.getElementById('pick-file-btn');
  if (els.pickFile) els.pickFile.addEventListener('click', () => guarded(onPickFileExplicit));

  // Offline finish (v0.23.0): a transcript made elsewhere (e.g. a local
  // whisper run) stands in for the server's when the home PC is unreachable.
  els.loadTranscript = document.getElementById('load-transcript-btn');
  if (els.loadTranscript) els.loadTranscript.addEventListener('click', () => guarded(onLoadTranscript));

  // Transcript escape hatch (v0.4.0): grab the raw transcript / the exact AI
  // prompt so an EXTERNAL model can write the summary when the local one
  // can't (context overflow etc.); its JSON reply imports via Edit summary.
  els.copyTranscript = document.getElementById('copy-transcript-btn');
  els.saveTranscript = document.getElementById('save-transcript-btn');
  els.readTranscript = document.getElementById('read-transcript-btn'); // opened by immersive.js
  els.copyPrompt = document.getElementById('copy-ai-prompt-btn');
  els.savePrompt = document.getElementById('save-ai-prompt-btn');
  if (els.copyTranscript) els.copyTranscript.addEventListener('click', () => guarded(onCopyTranscript));
  if (els.saveTranscript) els.saveTranscript.addEventListener('click', () => guarded(onSaveTranscript));
  if (els.copyPrompt) els.copyPrompt.addEventListener('click', () => guarded(onCopyAiPrompt));
  if (els.savePrompt) els.savePrompt.addEventListener('click', () => guarded(onSaveAiPrompt));
  els.startAi = document.getElementById('start-ai-btn');
  if (els.startAi) els.startAi.addEventListener('click', () => guarded(startAi));

  // Whether the PDF carries a transcript appendix. Persisted with the meeting
  // (state.options) rather than as an app-wide setting: it is a property of
  // this document — a board pack wants it, a weekly stand-up does not.
  els.includeTranscript = document.getElementById('include-transcript-check');
  if (els.includeTranscript) {
    els.includeTranscript.checked = Boolean(
      (ctx.state.options || {}).includeTranscriptInPdf
    );
    els.includeTranscript.addEventListener('change', () => {
      ctx.state.options = {
        ...(ctx.state.options || {}),
        includeTranscriptInPdf: els.includeTranscript.checked,
      };
      ctx.persist();
    });
  }

  // Dev nicety: Ctrl+Shift+M loads the mock meeting fixture.
  document.addEventListener('keydown', onDevMockShortcut);

  // An upload the app closed (or crashed) in the middle of says so again.
  // The cards' host is set up after this module (app.js), so the card is
  // shown once boot is done; the stage knows at once.
  if (restoreUploadFailed()) {
    queueMicrotask(() => {
      showUploadFailed();
      document.dispatchEvent(new CustomEvent('mm:stage'));
    });
  }
  // A renderer reload (or app restart) must not orphan a running job: the job
  // id is persisted, so resume polling if it never reached a terminal state.
  maybeResumePolling();

  updateButtons(ctx);
}

// Resume polling if the current job is mid-pipeline (used at boot, after a
// history snapshot restores a meeting, and after "New meeting"). When the
// current job is terminal or absent this STOPS any leftover interval — an
// interval leaked from a previous meeting would otherwise poll the restored
// job and fire spurious ready/failed toasts.
/** Whether an upload is on its way (History keeps a meeting that has one). */
export function uploadInFlight() {
  return uploading;
}

// The job whose poll is only the look, on opening a failed meeting again, for
// why it failed: see maybeResumePolling.
let reasonOnlyFor = null;
// The job whose card was shown from what the meeting kept, not from an answer.
let cardFromSavedFor = null;

export function maybeResumePolling() {
  const job = ctx.state.job || {};
  reasonOnlyFor = null;
  cardFromSavedFor = null;
  if (ctx.api && job.id && job.state && job.state !== 'failed' &&
      !READY_STATES.includes(job.state)) {
    setStatus(friendlyState(job.state || 'queued'), { busy: true });
    startPolling();
  } else if (ctx.api && job.id && (job.stale || (READY_STATES.includes(job.state) && !ctx.state.transcript))) {
    // Finished while it was not on screen (the main process follows a Drive
    // job whichever meeting is open, and History heard only its state), or
    // finished with nothing of it here: fetch what it came to. The poll stops
    // itself at the answer, filling the meeting in, or showing the card for
    // a failure. Found by review: it opened empty, with nothing to load it.
    // One that ended badly shows its card at once from what History kept of
    // how it ended (ipc.js jobOutcome) — unless the card depends on a
    // transcript this meeting has not fetched yet.
    // A failure whose reason was kept shows it too. Failed almost always
    // means before the transcript (an AI failure ends "ready", worker.py),
    // so the card without one is the likely card, and the answer, when it
    // comes, puts the right one in its place (same card id). It showed
    // nothing, and the status said why was "not here yet" though the
    // meeting kept it (review, round 11).
    const saved = job.stale && (job.handover || job.state !== 'failed' || ctx.state.transcript || job.error)
      ? failureOutcome(job, Boolean(ctx.state.transcript))
      : null;
    if (saved) {
      cardFromSavedFor = job.id;
      showError(saved.line);
      showProblem(saved.card);
    } else {
      setStatus('Fetching the notes from the home server…', { busy: true });
    }
    startPolling();
  } else if (ctx.api && job.id && job.state !== 'failed' && job.summaryError && summarized(ctx.state.summary)) {
    // The AI failed, and the owner has put a summary in since (Import AI
    // output, or typed it): nothing to fetch, and nothing to say again.
    // Found by review: the look below took the home PC's empty summary and
    // wiped theirs.
    stopPolling();
  } else if (ctx.api && job.id && (job.state === 'failed' || job.summaryError)) {
    // A failure opened again (from History, or after a restart): its card
    // comes from what the meeting kept of how it ended, at once, whether or
    // not the home PC answers; then ask once more, for the reason in full
    // (a meeting saved before it was kept) or anything since. That look is
    // for the reason only: it never replaces the meeting's own transcript
    // or summary. Found by review: the strip said "what to do is under
    // Generate" and nothing was there.
    reasonOnlyFor = job.id;
    const saved = failureOutcome(job, Boolean(ctx.state.transcript));
    if (saved) {
      cardFromSavedFor = job.id;
      showError(saved.line);
      showProblem(saved.card);
    } else {
      setStatus('Fetching what happened from the home server…', { busy: true });
    }
    startPolling();
  } else {
    stopPolling();
  }
}

// The meeting JSON exactly as POST /jobs expects it (schemaVersion 1).
function buildMeetingJson() {
  const d = ctx.state.details || {};
  return {
    schemaVersion: 1,
    details: {
      title: (d.title || '').trim(),
      date: d.date || '',
      time: d.time || '',
      attendees: Array.isArray(d.attendees) ? [...d.attendees] : [],
    },
    cards: (ctx.state.cards || []).map((c) => ({
      id: c.id,
      question: c.question,
      answer: c.answer,
      participant: c.participant,
    })),
    // Empty => the home server falls back to its preset recipients list.
    recipients: Array.isArray(ctx.state.recipients) ? [...ctx.state.recipients] : [],
    // Two-step flow: the server stops after transcription so names can be
    // reviewed/fixed BEFORE any AI reads them; "Start AI" runs the rest.
    options: {
      ...(ctx.state.options || { whisperModel: 'large-v3-turbo', emailMode: 'home' }),
      skipAi: true,
    },
  };
}

// What the PDF is made from: the meeting, plus the map the notes print. The
// map rides on the meeting object, never in buildMeetingJson(): that one is
// also the upload, and the home PC is where the map came from.
function pdfMeetingJson() {
  const map = ctx.state.notesMap;
  return Object.assign(buildMeetingJson(), {
    map: map && Array.isArray(map.subjects) && map.subjects.length ? map : null,
  });
}

// Wrap handlers so any thrown/rejected error becomes a status-line message.
async function guarded(fn) {
  try {
    await fn();
  } catch (err) {
    showError(err && err.message ? err.message : String(err));
  }
}

function requireApi() {
  if (!ctx.api) {
    throw new Error('Desktop features are unavailable here (window.api is missing).');
  }
  return ctx.api;
}

// ---- Pick audio & start AI --------------------------------------------------

async function onPickAudio() {
  const api = requireApi();
  if (uploading) {
    setStatus('An upload is already in progress — wait for it to finish.');
    return;
  }

  // An attached in-app recording wins over the file picker. Verify it still
  // exists first — a missing file falls back to the picker instead of a
  // confusing upload error.
  let filePath = null;
  const rec = ctx.state.recording;
  if (rec && rec.filePath && typeof api.recStat === 'function') {
    let exists = false;
    try {
      const s = await api.recStat(rec.filePath);
      exists = Boolean(s && s.exists);
    } catch {
      exists = false;
    }
    if (exists) {
      filePath = rec.filePath;
    } else {
      ctx.state.recording = null;
      ctx.persist();
      showToast({
        kind: 'error',
        title: 'The attached recording file is missing',
        message: 'It may have been deleted from the recordings folder — pick an audio file instead.',
      });
    }
  }

  if (!filePath) {
    ({ filePath } = await api.pickWavFile());
    if (!filePath) {
      setStatus('No audio file picked — nothing was uploaded.');
      return;
    }
  }

  await uploadAudio(filePath);
}

/** "Upload audio file…": always the picker, even with a recording attached. */
async function onPickFileExplicit() {
  const api = requireApi();
  if (uploading) {
    setStatus('An upload is already in progress — wait for it to finish.');
    return;
  }
  const { filePath } = await api.pickWavFile();
  if (!filePath) {
    setStatus('No audio file picked — nothing was uploaded.');
    return;
  }
  await uploadAudio(filePath);
}


/** Through Google Drive the recording waits in Drive until the home PC
 *  collects it: "queued" said "the home server is working on it" for the
 *  seconds until the first check. */
function afterUpload(jobId) {
  return String(jobId).startsWith('drive:') ? 'drive_waiting' : 'queued';
}

async function uploadAudio(filePath) {
  const api = requireApi();
  // Still with the home PC (waiting in Drive, or being worked on): sending it
  // again makes a second job for the same meeting. Asked, not blocked — a job
  // stuck on a home PC that never comes back has to be re-sendable.
  const prior = ctx.state.job || {};
  if (prior.id && isBusyState(prior.state) && !window.confirm(
    prior.state === 'drive_waiting'
      ? 'This recording is already in Google Drive, waiting for the home PC. Send it again? The home PC would then make the notes twice.'
      : 'The home PC is already working on this recording. Send it again? It would then make the notes twice.'
  )) {
    setStatus('Not sent again — the home PC still has the first one.');
    return;
  }
  // "New meeting" replaces state.job with a fresh object, so holding the
  // reference lets us detect a mid-upload reset and drop this continuation
  // instead of attaching the old meeting's job to the new meeting.
  const jobRef = ctx.state.job;
  const meetingId = ctx.state.meetingId;
  uploading = true;
  updateButtons(ctx);
  document.dispatchEvent(new CustomEvent('mm:stage')); // the strip: on its way
  // A fresh upload is a fresh attempt — retire the previous failure cards.
  clearProblem('pipeline');
  clearProblem('email');
  clearProblem('upload');
  ctx.uploadFailed = null;
  // Kept with the meeting until it is sent: an upload the app closed, or
  // crashed, in the middle of is otherwise a fresh meeting when it reopens,
  // with nothing to say the recording never left (found by review).
  ctx.state.upload = { filePath, message: null };
  uploadingFor = meetingId;
  ctx.persist();
  // Neutral: through Drive it is not the home server it goes to (yet).
  setStatus('Sending the recording…', { busy: true });
  try {
    const { jobId } = await api.uploadMeeting(buildMeetingJson(), filePath);
    // Undo after "New meeting" brings the same meeting back as a copy: still
    // this upload's meeting, so it gets the job as usual.
    if (ctx.state.job !== jobRef && ctx.state.meetingId !== meetingId) {
      // The meeting it came from was put in History meanwhile. Its notes go
      // there: dropping the job here left them on the home PC for a meeting
      // no one could open, while the notification said they were ready.
      const job = { id: jobId, state: afterUpload(jobId) };
      if (setHistoryJob(meetingId, job)) {
        setStatus(
          'The previous meeting finished uploading. Its notes will be in History ' +
            'when the home PC has written them — open it there.'
        );
        showToast({
          kind: 'info',
          title: 'The previous meeting finished uploading',
          message: 'Its notes will be in History when the home PC has written them.',
        });
      } else {
        setStatus('Upload finished for a meeting that was discarded — ignored.');
      }
      return;
    }
    ctx.state.job = { id: jobId, state: afterUpload(jobId) };
    delete ctx.state.upload;
    // A re-run on the same meeting (no "New meeting") must surface the NEW
    // recording's detected questions — clear the prior review so pollOnce's
    // `!questionsReviewed` capture guard doesn't drop them.
    ctx.state.extractedQuestions = [];
    ctx.state.questionsReviewed = false;
    ctx.persist();
    renderExtractPrompt();
    startPolling();
  } catch (err) {
    // Nothing was sent. Found by review: for a picked file (no recording
    // attached) this read as a fresh meeting, "Fill in the details", with
    // the reason in a status line folded away inside Generate. A card, the
    // same file one press away, and a stage that unfolds it.
    if (ctx.state.meetingId !== meetingId) throw err; // that meeting is gone
    const message = err && err.message ? err.message : String(err);
    ctx.uploadFailed = { meetingId, filePath, message };
    ctx.state.upload = { filePath, message };
    ctx.persist();
    showUploadFailed();
    setStatus('The recording was not sent — what to do is under Generate.');
    document.dispatchEvent(new CustomEvent('mm:stage'));
  } finally {
    uploading = false;
    uploadingFor = null;
    updateButtons(ctx);
    document.dispatchEvent(new CustomEvent('mm:stage'));
  }
}

/** The failed-upload card's facts, for a meeting whose upload never finished
 *  (failed, or the app closed in the middle of it) and that has no job: kept
 *  with the meeting, so a restart or History brings the card back. True if
 *  there is one to show. */
function restoreUploadFailed() {
  const up = ctx.state.upload;
  if (!up || !up.filePath || (ctx.state.job && ctx.state.job.id)) return false;
  if (uploading && uploadingFor === ctx.state.meetingId) return false; // still on its way
  if (ctx.uploadFailed && ctx.uploadFailed.meetingId === ctx.state.meetingId) return true;
  ctx.uploadFailed = {
    meetingId: ctx.state.meetingId,
    filePath: up.filePath,
    message: up.message || 'The recording did not finish uploading, so it was not sent — upload it again.',
  };
  return true;
}

/** The failed-upload card, for the meeting on screen only. */
function showUploadFailed() {
  const failed = ctx.uploadFailed;
  if (!failed || failed.meetingId !== ctx.state.meetingId) return;
  showProblem({
    id: 'upload',
    title: 'The recording was not sent',
    detail: failed.message,
    actions: [{
      label: 'Upload again',
      primary: true,
      onClick: () => guarded(async () => {
        // The card is the meeting's own, and the file with it: never send
        // one meeting's recording into another.
        if (ctx.state.meetingId !== failed.meetingId) {
          clearProblem('upload');
          setStatus('That card belonged to another meeting — open that meeting to send its recording.');
          return;
        }
        await uploadAudio(failed.filePath);
      }),
    }, ...(/signed this laptop out of Drive|not connected to Google Drive|Workspace admin has blocked|sign-in client this laptop uses no longer exists/i.test(failed.message || '')
      // Sending it again cannot work until the laptop is connected again.
      ? [{ label: 'Open Settings', onClick: () => openSettings() }]
      : [])],
  });
}

function onMeetingChanged() {
  clearAllProblems();
  ctx.homeQuiet = false; // that was the last meeting's job not answering
  // A meeting whose upload failed, opened again, says so again.
  restoreUploadFailed();
  showUploadFailed();
}

// ---- Polling ----------------------------------------------------------------

function startPolling() {
  stopPolling();
  pollOnce(); // immediate first check, then every 3s
  pollTimer = setInterval(pollOnce, POLL_INTERVAL_MS);
}

function stopPolling() {
  pollGeneration += 1; // invalidate any response still in flight
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function pollOnce() {
  const jobId = ctx.state.job && ctx.state.job.id;
  if (!jobId) {
    stopPolling();
    return;
  }
  if (pollInFlight) return; // a slow request is still pending — skip this tick

  const gen = pollGeneration;
  // Identity snapshot: "New meeting" / history-open replace state.job with a
  // fresh object; a response that resolves after that must not write the old
  // meeting's results into the new meeting's state.
  const jobRef = ctx.state.job;
  let job;
  pollInFlight = true;
  try {
    job = await ctx.api.getJobStatus(jobId);
  } catch (err) {
    if (gen !== pollGeneration) return; // polling stopped/superseded meanwhile
    if (aiAsking) return; // Retry is being asked: the next look says how it went
    // 401/404 cannot heal on their own — stop instead of spinning forever.
    if (/returned 401 /.test(err.message)) {
      stopPolling();
      showError(
        'The home server rejected the token (401) — make sure BEARER_TOKEN ' +
          'matches on both machines, then upload again.'
      );
      return;
    }
    if (/returned 404 /.test(err.message)) {
      stopPolling();
      showError(
        'The home server no longer knows this job (404) — its data may have ' +
          'been cleared. Upload the recording again.'
      );
      return;
    }
    // Signed out of Drive: polling goes on (the recording waits safely), but
    // this one will not heal by itself, so the fix gets a button.
    const blocked = /Workspace admin has blocked/.test(err.message);
    const clientGone = /sign-in client this laptop uses no longer exists/.test(err.message);
    if (blocked || clientGone || /signed this laptop out of Drive/.test(err.message)) {
      if (!ctx.driveSignedOut) {
        ctx.driveSignedOut = true; // the banner must not say the home PC is on it
        document.dispatchEvent(new CustomEvent('mm:stage'));
      }
      showProblem({
        id: 'drive-signed-out',
        title: blocked
          ? "The Google Workspace admin has blocked this app's access to Drive"
          : clientGone
            ? 'The Google sign-in client this laptop uses no longer exists'
            : 'This laptop is signed out of Google Drive',
        detail: err.message,
        actions: [{ label: 'Open Settings', primary: true, onClick: () => openSettings() }],
      });
    } else {
      clearProblem('drive-signed-out');
    }
    // The home PC stopped collecting requests from Drive mid-job (asleep, or
    // off): said plainly, on the strip too, which otherwise went on saying
    // "the home server is working on it" (found by review).
    const quiet = /did not pick up this request from Google Drive/.test(err.message);
    if (quiet !== Boolean(ctx.homeQuiet)) {
      ctx.homeQuiet = quiet;
      document.dispatchEvent(new CustomEvent('mm:stage'));
    }
    const kept = ctx.state.job || {};
    const ended = kept.state === 'failed' ||
      (READY_STATES.includes(kept.state) && Boolean(kept.summaryError || kept.questionsError));
    if (quiet && ended) {
      // A meeting that ended badly, opened again: "the job carries on when it
      // wakes" would be untrue (found by review). Its card and reason are on
      // screen if it kept them; if not, say what is known.
      if (cardFromSavedFor !== jobId) {
        setStatus(
          'This meeting did not finish. The home PC is not answering through Google Drive just now, ' +
            'so why is not here yet — Notation keeps checking.',
          { busy: true }
        );
      }
      return;
    }
    if (quiet) {
      setStatus(
        'The home PC is not answering through Google Drive just now — it may be asleep or off. ' +
          'Notation keeps checking; the job carries on when it wakes.',
        { busy: true }
      );
      return;
    }
    // Transient network blips are expected over a home connection: keep
    // polling, but tell the operator what is happening.
    setStatus(`Waiting for the home server… (${err.message})`, { busy: true });
    return;
  } finally {
    pollInFlight = false;
  }
  if (gen !== pollGeneration) return; // stale response — a newer one already won
  if (ctx.state.job !== jobRef) return; // meeting was replaced mid-flight
  // Asked before Retry went in, it is the old failure: it put the old reason
  // back on the status line for seconds while Retry was being asked (review,
  // round 11). The look after it says how the re-run goes.
  if (aiAsking) return;
  clearProblem('drive-signed-out');
  ctx.driveSignedOut = false;
  if (ctx.homeQuiet) {
    ctx.homeQuiet = false;
    document.dispatchEvent(new CustomEvent('mm:stage'));
  }

  ctx.state.job.state = job.state;
  delete ctx.state.job.stale; // fetched: what it came to is here now
  ctx.state.job.progress = typeof job.progress === 'number' ? job.progress : null;
  // Kept for the strip (stage.js): "the AI failed", not "summary ready".
  ctx.state.job.summaryError = job.summaryError ? String(job.summaryError) : '';
  // Kept so the card can be shown again when the meeting is opened again,
  // with or without an answer from the home PC (failureOutcome).
  ctx.state.job.questionsError = job.questionsError ? String(job.questionsError) : '';
  ctx.state.job.error = job.state === 'failed' && job.error ? String(job.error) : '';
  // The look on opening a failed meeting again is for the reason only, while
  // the job still stands where it ended; once it has moved on (a re-run from
  // elsewhere), what it comes to is news like any other answer.
  const reasonOnly = reasonOnlyFor === jobId &&
    (job.state === 'failed' || (READY_STATES.includes(job.state) && Boolean(job.summaryError || job.questionsError)));
  if (!reasonOnly) reasonOnlyFor = null;
  // Kept for the strip too: a recording that never reached the home PC is
  // not one the home PC "could not finish".
  ctx.state.job.handover = Boolean(job.state === 'failed' && job.handover);
  ctx.state.job.lost = Boolean(job.state === 'failed' && job.lost);
  if (job.state !== lastPolledState) {
    lastPolledState = job.state;
    transcribeStartedAt = job.state === 'transcribing' ? Date.now() : null;
  }
  if (job.transcript) {
    // Not over the meeting's own copy on the look for a reason: its names
    // may have been fixed here when the home PC's rewrite failed.
    // Nor while fixes made here wait to be sent (nameFix.sendPendingNames).
    const namesWaiting = Array.isArray(ctx.state.job.namesPending) && ctx.state.job.namesPending.length > 0;
    if (!((reasonOnly || namesWaiting) && ctx.state.transcript)) ctx.state.transcript = job.transcript;
    // First-run checklist: the pipeline has produced a transcript once.
    try {
      localStorage.setItem(FIRST_TRANSCRIPT_KEY, '1');
    } catch {
      // Storage unavailable — the checklist item just stays open.
    }
    // A damaged transcript (a whisper repetition loop over quiet audio) still
    // LOOKS like a transcript, so it would flow into the summary and the Q&A
    // extraction unremarked and produce thin, strange notes. Say so before the
    // operator clicks Start AI — this is the one moment the warning can change
    // what they do.
    if (job.transcript.warning && transcriptWarningShownFor !== job.id) {
      transcriptWarningShownFor = job.id;
      showProblem({
        id: 'transcript-quality',
        title: 'This transcript looks damaged',
        detail: job.transcript.warning,
        actions: [
          {
            label: 'Read the transcript',
            primary: true,
            onClick: () => els.copyTranscript && els.copyTranscript.click(),
          },
        ],
      });
    } else if (!job.transcript.warning) {
      clearProblem('transcript-quality');
    }
    // Separate from `warning`, and deliberately so: the TEXT is fine, the
    // machine is not. whisper.cpp crashed on the home PC's GPU and the job
    // only finished because the server retried it on a slower path. Nothing
    // to redo — but silence here reads as "the home PC has got slow lately",
    // which sends nobody to the actual cause.
    if (job.transcript.notice && transcriptNoticeShownFor !== job.id) {
      transcriptNoticeShownFor = job.id;
      showProblem({
        id: 'transcript-slow-path',
        title: 'The transcript is fine — the home PC had to work around its GPU',
        detail: job.transcript.notice,
      });
    } else if (!job.transcript.notice) {
      clearProblem('transcript-slow-path');
    }
  }
  // A failed AI step stores an EMPTY summary (worker.py), which is not a
  // result: it never replaces a summary the owner put in by hand or from an
  // outside AI. Found by review: opening the meeting again wiped theirs.
  const keepOwn = (reasonOnly || job.summaryError) && summarized(ctx.state.summary);
  if (job.summary !== null && job.summary !== undefined && !keepOwn) {
    ctx.state.summary = job.summary;
  }
  // The map the notes print, rebuilt on the home PC from the final transcript.
  // It comes with the summary, so it follows the same rule: a failed AI step
  // keeps what is here. A server from before v0.26.0 sends no map at all.
  if (job.map !== undefined && !keepOwn && READY_STATES.includes(job.state)) {
    ctx.state.notesMap = job.map && Array.isArray(job.map.subjects) && job.map.subjects.length ? job.map : null;
  }
  ctx.state.job.mapError = job.mapError ? String(job.mapError) : '';
  // Capture AI-detected Q&A candidates once (they are approved, not auto-added),
  // dropping any that duplicate a card the operator already typed. Guard on
  // !reviewed so a late poll can't resurrect a list the user culled.
  if (Array.isArray(job.questions) && job.questions.length && !ctx.state.questionsReviewed) {
    captureExtracted(job.questions);
  }
  ctx.persist();
  updateButtons(ctx);
  renderExtractPrompt();
  // Let passive views (the Activity pipeline) re-render on each poll result.
  document.dispatchEvent(new CustomEvent('mm:job'));

  const failure = failureOutcome(job, Boolean(job.transcript));
  if (failure) {
    stopPolling();
    showError(failure.line);
    // Persistent card with the remedies attached — a failed pipeline stage is
    // not transient, and its fix shouldn't depend on a toast you missed.
    showProblem(failure.card);
  } else if (READY_STATES.includes(job.state)) {
    stopPolling();
    // Two-step checkpoint: transcript done, AI deliberately not run yet
    // (options.skipAi → summary is null, no questions, no AI errors). An AI
    // run that produced nothing still stores an EMPTY summary object, so
    // null summary + no questions is unambiguous.
    if (
      job.state === 'ready' && job.summary == null &&
      !(Array.isArray(job.questions) && job.questions.length) &&
      job.transcript
    ) {
      updateButtons(ctx);
      setStatus('Transcript ready — review the names, then click Start AI.');
      showToast({
        kind: 'success',
        title: 'Transcript ready',
        message: 'Check the detected names (misspellings get merged), then Start AI.',
      });
      if (ctx.state.namesPromptedJobId !== job.id) {
        ctx.state.namesPromptedJobId = job.id; // auto-open once per job
        ctx.persist();
        import('./nameFix.js').then((m) => m.openNameFix()).catch(() => {});
      }
      return;
    }
    clearProblem('pipeline'); // a clean result retires the failure card
    setStatus(friendlyState(job.state));
    showToast({
      kind: 'success',
      title: 'Summary & Q&A are ready',
      message: 'Review the detected questions, then generate the PDF.',
    });
  } else {
    // Append a live percentage when the server reports one (transcription),
    // plus a projected time remaining — waiting with an ETA feels completely
    // different from waiting without one.
    let text = job.relayNote || friendlyState(job.state);
    if (typeof job.progress === 'number' && job.progress > 0) {
      text += ` — ${job.progress}%`;
      if (job.state === 'transcribing' && transcribeStartedAt && job.progress >= 5) {
        const elapsed = Date.now() - transcribeStartedAt;
        const remainMs = (elapsed * (100 - job.progress)) / job.progress;
        text += ` · ${fmtEta(remainMs)}`;
      }
    }
    setStatus(text, {
      busy: isBusyState(job.state),
      progress: typeof job.progress === 'number' ? job.progress : null,
    });
  }
}

/**
 * What to show for a job that ended badly — `{line, card}` for the status
 * line and the Generate card — or null. `job` is the home server's record,
 * or the meeting's own saved copy of how it ended (state, error,
 * summaryError, questionsError, handover, lost), so a failure opened again
 * shows its card at once. Found by review: opened while the home PC slept,
 * the strip said "what to do is under Generate" over an empty Generate.
 */
function failureOutcome(job, hasTranscript) {
  if (job.state === 'failed' && job.handover) {
    // Sent through Google Drive and refused before it became a job: there is
    // no AI run to retry, only the upload to send again.
    const detail = job.error || 'The home PC did not take the recording. Upload it again.';
    return {
      line: detail,
      card: {
        id: 'pipeline',
        title: job.lost
          ? 'The home PC took the recording, but its answer went missing'
          : 'The recording did not reach the home PC',
        detail,
        actions: [
          // The attached recording if it is still there, else the file picker.
          { label: 'Upload again', primary: true, onClick: () => guarded(onPickAudio) },
        ],
      },
    };
  }
  if (job.state === 'failed' && !hasTranscript) {
    // Failed before there was a transcript: Retry AI has nothing to work on
    // (the server answers 404), so the way on is the recording again.
    return {
      line: job.error || 'The home PC could not transcribe the recording. Upload it again.',
      card: {
        id: 'pipeline',
        title: 'The home PC could not transcribe the recording',
        detail: job.error || 'The home server reported a failure. Upload the recording again.',
        actions: [
          { label: 'Upload again', primary: true, onClick: () => guarded(onPickAudio) },
        ],
      },
    };
  }
  if (job.state === 'failed') {
    return {
      line: `AI processing failed on the home server${job.error ? `: ${job.error}` : '.'}`,
      card: {
        id: 'pipeline',
        title: 'AI processing failed on the home server',
        detail: job.error || 'The home server reported a failure.',
        actions: [
          { label: 'Retry AI', primary: true, onClick: () => startAi() },
          {
            label: 'Copy AI prompt',
            onClick: () => els.copyPrompt && els.copyPrompt.click(),
          },
        ],
      },
    };
  }
  // A ready job can still carry per-AI-stage failures (transcript done,
  // summary and/or Q&A extraction failed) — say so LOUDLY with remedies,
  // never silently ship an empty summary (v0.4.x field report).
  if (READY_STATES.includes(job.state) && (job.summaryError || job.questionsError)) {
    const failedBits = [
      job.summaryError ? 'summary' : null,
      job.questionsError ? 'Q&A detection' : null,
    ].filter(Boolean).join(' and ');
    const reason = job.summaryError || job.questionsError;
    return {
      line: `Transcript is ready, but the AI ${failedBits} failed: ${reason}`,
      card: {
        id: 'pipeline',
        title: `AI ${failedBits} failed — the transcript is safe`,
        detail:
          `${reason}. Retry (e.g. after lowering the context window in the ` +
          'server Settings), or hand the transcript to an external AI.',
        actions: [
          { label: 'Retry summary', primary: true, onClick: () => startAi() },
          {
            label: 'Copy AI prompt',
            onClick: () => els.copyPrompt && els.copyPrompt.click(),
          },
        ],
      },
    };
  }
  return null;
}

function fmtEta(ms) {
  if (ms < 60000) return 'under a minute left';
  const min = Math.round(ms / 60000);
  return `~${min} min left`;
}

// ---- Generate / open PDF ------------------------------------------------------

/** The transcript to print, or undefined for the lean notes document.
 *
 *  Off by default and deliberately so — a full transcript swamps a notes PDF,
 *  which is why it was kept out of the printed document for so long. The
 *  checkbox exists because a transcript that only lives in the app is no use
 *  for finding a moment in the recording months later, once the meeting has
 *  scrolled out of History. */
function transcriptForPdf() {
  // Read the state, not the checkbox: restoring a meeting from History swaps
  // the state out from under the DOM, and the printed document must follow
  // the meeting rather than whatever the box happened to be left on.
  if (!(ctx.state.options || {}).includeTranscriptInPdf) return undefined;
  return ctx.state.transcript || undefined;
}

async function onGeneratePdf() {
  const api = requireApi();
  // Detected/imported questions reach the PDF only once approved as cards.
  // Left unreviewed they printed as "No questions were captured" (field
  // report, v0.22.5) — offer the review first.
  const pending = Array.isArray(ctx.state.extractedQuestions) ? ctx.state.extractedQuestions : [];
  if (pending.length && !ctx.state.questionsReviewed) {
    const review = window.confirm(
      `${pending.length} detected question(s) haven't been added to the Q&A yet, ` +
        'so they would be missing from the PDF.\n\nOK = review & add them now\n' +
        'Cancel = generate the PDF without them'
    );
    if (review) {
      const { openExtractModal } = await import('./extractReview.js');
      openExtractModal();
      setStatus('Tick the questions to keep and click Add selected, then Generate PDF again.');
      return;
    }
  }
  setStatus('Rendering the PDF…', { busy: true });
  // Works even before/without AI results: the print template shows a
  // placeholder when summary is null.
  const { pdfPath, fontUsed, warning } = await api.renderPdf(
    pdfMeetingJson(),
    ctx.state.summary,
    transcriptForPdf()
  );

  ctx.state.pdfPath = pdfPath;
  ctx.persist();
  updateButtons(ctx);
  // A generated PDF is a natural checkpoint — snapshot the meeting to history.
  saveCurrentToHistory();

  const mapNote = missingMapNote();
  if (!fontUsed && warning) {
    showError(`PDF saved to ${pdfPath} — but: ${warning}${mapNote}`);
  } else {
    setStatus(`PDF saved to ${pdfPath}${warning ? ` (${warning})` : ''}${mapNote}`);
    showToast({ kind: 'success', title: 'PDF saved', message: pdfPath });
  }
}

// The same render as Generate PDF, shown in a window instead of written to
// disk — same template path, same font injection, same paper geometry. Seeing
// the document beats generating a file to find out.
/** A map that could not be drawn is said, on Preview and on save, not
 *  silently missing. */
function missingMapNote() {
  const mapError = !ctx.state.notesMap && ctx.state.job && ctx.state.job.mapError;
  return mapError ? ` The meeting map is not in it: ${mapError}` : '';
}

async function onPreviewPdf() {
  const api = requireApi();
  if (typeof api.previewPdf !== 'function') {
    showError('The PDF preview needs a newer version of the desktop app.');
    return;
  }
  setStatus('Opening the preview…', { busy: true });
  const { warning } = await api.previewPdf(
    pdfMeetingJson(),
    ctx.state.summary,
    transcriptForPdf()
  );
  setStatus((warning ? `Preview open — ${warning}` : 'Preview open in its own window.') + missingMapNote());
}

async function onOpenPdf() {
  const api = requireApi();
  if (!ctx.state.pdfPath) {
    showError('Generate the PDF first.');
    return;
  }
  await api.openPdf(ctx.state.pdfPath);
}

// ---- Send email -----------------------------------------------------------------

async function onSendEmail() {
  const api = requireApi();
  if (!ctx.state.pdfPath) {
    showError('Generate the PDF first — there is nothing to email yet.');
    return;
  }

  const cfg = ctx.config || (await api.getConfig());

  if (cfg.emailMode === 'laptop') {
    setStatus('Sending the email from this laptop via Gmail…', { busy: true });
    await api.sendPdfViaLaptop(buildMeetingJson(), ctx.state.pdfPath);
    setStatus('Email sent from this laptop.');
    showToast({ kind: 'success', title: 'Email sent', message: 'Sent from this laptop via Gmail.' });
    return;
  }

  // Default: home mode — the home server emails the PDF for this job.
  const jobId = ctx.state.job && ctx.state.job.id;
  if (!jobId) {
    showError(
      'Home email mode needs an AI job for this meeting — run "Pick audio & start AI" ' +
        'first, or set EMAIL_MODE=laptop to send directly.'
    );
    return;
  }

  // The preset recipient list lives on the SERVER and is invisible from this
  // laptop — confirm who actually gets the email once per meeting, with the
  // real resolved recipients + subject when the server can tell us.
  if (!confirmedSendJobs.has(jobId)) {
    let prompt = 'Send the meeting PDF to the preset recipient list now?';
    try {
      if (typeof api.getEmailPreview === 'function') {
        const preview = await api.getEmailPreview(jobId);
        const to = Array.isArray(preview.recipients)
          ? preview.recipients.join(', ')
          : preview.to || '';
        prompt =
          `Send the meeting PDF now?\n\n` +
          (to ? `To: ${to}\n` : '') +
          (preview.subject ? `Subject: ${preview.subject}` : '');
      }
    } catch {
      // Preview unavailable — fall back to the generic confirmation.
    }
    if (!window.confirm(prompt)) {
      setStatus('Email not sent.');
      return;
    }
    confirmedSendJobs.add(jobId);
  }

  setStatus('Sending the PDF to the home server for emailing…', { busy: true });
  const result = await api.sendPdfViaHome(jobId, ctx.state.pdfPath);
  if (result && result.emailed) {
    clearProblem('email');
    setStatus('Email sent by the home server.');
    showToast({ kind: 'success', title: 'Email sent', message: 'Delivered by the home server.' });
  } else {
    const detail = result && result.error ? `: ${result.error}` : '.';
    showError(`The home server stored the PDF but could not send the email${detail}`);
    showProblem({
      id: 'email',
      title: 'The email could not be sent',
      detail:
        (result && result.error ? `${result.error}. ` : '') +
        'The PDF is stored on the home server — retry, or send it yourself.',
      actions: [
        { label: 'Retry send', primary: true, onClick: () => els.send && els.send.click() },
        {
          label: 'Email text…',
          onClick: () => {
            const btn = document.getElementById('email-text-btn');
            if (btn) btn.click();
          },
        },
      ],
    });
  }
}

// ---- Button enable/disable -----------------------------------------------------

export function updateButtons(context) {
  if (!els) return;
  const c = context || ctx;
  const hasApi = Boolean(c.api);
  // No uploads while a recording is running — the file is still being written.
  const recBusy = typeof c.recActive === 'function' && c.recActive();
  els.pick.disabled = !hasApi || uploading || recBusy;
  if (els.pickFile) els.pickFile.disabled = !hasApi || uploading || recBusy;
  if (els.loadTranscript) {
    els.loadTranscript.disabled =
      !hasApi || uploading || recBusy || typeof c.api.openTranscriptFile !== 'function';
  }
  els.generate.disabled = !hasApi; // PDF works even without AI results
  els.open.disabled = !hasApi || !c.state.pdfPath;
  els.send.disabled = !hasApi || !c.state.pdfPath;
  const transcriptText = c.state.transcript && c.state.transcript.text;
  if (els.copyTranscript) els.copyTranscript.disabled = !transcriptText;
  // Reading needs no API bridge at all — it renders state we already hold.
  if (els.readTranscript) els.readTranscript.disabled = !transcriptText;
  if (els.includeTranscript) {
    // Follows the meeting, so a History restore moves it (see transcriptForPdf).
    els.includeTranscript.checked = Boolean((c.state.options || {}).includeTranscriptInPdf);
    els.includeTranscript.disabled = !transcriptText;
  }
  if (els.saveTranscript) {
    els.saveTranscript.disabled =
      !transcriptText || !hasApi || typeof c.api.saveTextFile !== 'function';
  }
  // The server's prompt is preferred while its job exists; with no job (a
  // loaded transcript) or no server, the identical prompt is built locally —
  // so a transcript is all either prompt button needs. Saving additionally
  // needs the file-write bridge.
  const promptUnavailable = !transcriptText;
  if (els.copyPrompt) els.copyPrompt.disabled = promptUnavailable;
  if (els.savePrompt) {
    els.savePrompt.disabled = promptUnavailable || typeof c.api.saveTextFile !== 'function';
  }
  if (els.startAi) {
    const jobId = c.state.job && c.state.job.id;
    els.startAi.disabled =
      !hasApi || !jobId || !transcriptText || typeof c.api.retrySummary !== 'function' || aiAsking;
  }
  const emailBtn = document.getElementById('email-text-btn');
  if (emailBtn) {
    const jobId = c.state.job && c.state.job.id;
    emailBtn.disabled = !hasApi || !jobId || typeof c.api.getEmailPreview !== 'function';
  }
  // Owned by answerFill.js — it depends on how many cards are still blank,
  // which nothing else here tracks.
  refreshFillButton();
}

// ---- Transcript / external-AI escape hatch ----------------------------------

// A Start AI / Retry summary on its way. Through Google Drive the answer
// waits for the home PC's next look, up to half a minute; found by review,
// nothing on screen changed meanwhile, and a second press ran the AI twice.
let aiAsking = false;

/** Start (or re-run) the AI stages on the server's stored transcript. */
export async function startAi() {
  const jobId = ctx.state.job && ctx.state.job.id;
  if (!jobId || !ctx.api || typeof ctx.api.retrySummary !== 'function') return;
  if (aiAsking) return;
  // One put in by the owner after the AI failed (Import AI output, or
  // typed) is theirs: a re-run that works replaces it, so it asks (review,
  // round 11: Retry replaced an imported summary unasked).
  if (ctx.state.job.summaryError && summarized(ctx.state.summary) &&
      !confirm('Run the AI again? If it works, its summary replaces the one on screen.')) {
    return;
  }
  aiAsking = true;
  updateButtons(ctx);
  setStatus('Asking the home PC to run the AI…', { busy: true });
  try {
    if (Array.isArray(ctx.state.job.namesPending) && ctx.state.job.namesPending.length) {
      try {
        await sendPendingNames(ctx);
      } catch (err) {
        setStatus('');
        showError(
          'The names fixed on this laptop have not reached the home PC yet, so the AI would run on the old ' +
            `names. Try again when the home PC answers. (${err && err.message ? err.message : err})`
        );
        return;
      }
    }
    await ctx.api.retrySummary(jobId);
    // The meeting on screen may have changed while it asked.
    if (!ctx.state.job || ctx.state.job.id !== jobId) return;
    ctx.state.job.state = 'summarizing';
    ctx.state.job.summaryError = ''; // the strip: running again, not "the AI step failed"
    ctx.state.job.questionsError = '';
    ctx.state.job.error = '';
    ctx.persist();
    clearProblem('pipeline'); // the failure it retries is not the news any more
    setStatus('Running the AI summary + question detection…', { busy: true });
    // Found by review: the strip went on saying "the AI step failed" until
    // the first check came back.
    document.dispatchEvent(new CustomEvent('mm:stage'));
    maybeResumePolling();
  } catch (err) {
    setStatus('');
    showError(err && err.message ? err.message : String(err));
  } finally {
    aiAsking = false;
    updateButtons(ctx);
  }
}

function transcriptOrExplain() {
  const text = ctx.state.transcript && ctx.state.transcript.text;
  if (!text) {
    showError('No transcript yet — it appears once the AI job has transcribed the audio.');
    return null;
  }
  return text;
}

async function onCopyTranscript() {
  const text = transcriptOrExplain();
  if (!text) return;
  if (!(await copyText(text))) {
    showError('Could not copy to the clipboard — use "Save transcript" to write it to a file instead.');
    return;
  }
  setStatus('Transcript copied to the clipboard.');
  showToast({ kind: 'success', title: 'Transcript copied', message: 'Paste it anywhere.' });
}

async function onSaveTranscript() {
  const text = transcriptOrExplain();
  if (!text) return;
  // The saved file is for going BACK to a moment in the recording, so it gets
  // the per-segment timestamps whisper already produced. The clipboard copy
  // deliberately stays flat: it is pasted into things that want prose.
  const segments = ctx.state.transcript && ctx.state.transcript.segments;
  const body = segmentsToTimestampedText(segments) || text;
  const safe = fileStem(ctx.state.details && ctx.state.details.title);
  const filePath = await saveTextAs(ctx.api, `${safe}-transcript.txt`, body);
  if (!filePath) return;
  setStatus(`Transcript saved: ${filePath}`);
}

async function onCopyAiPrompt() {
  const text = await fetchPromptOrExplain();
  if (!text) return;
  if (!(await copyText(text))) {
    // The prompt isn't shown anywhere to select by hand, so offer the file
    // route rather than leaving the operator with no way to get at it.
    showError('Could not copy to the clipboard — save the prompt to a file instead.');
    showToast({
      kind: 'error',
      title: 'Clipboard unavailable',
      message: 'Save the AI prompt as a .txt file and open it from there.',
      action: { label: 'Save prompt…', onClick: () => guarded(() => savePromptToFile(text)) },
    });
    return;
  }
  setStatus('AI prompt copied — paste it into your model, then import its JSON reply via Edit summary.');
  showToast({
    kind: 'success',
    title: 'AI prompt copied',
    message: 'Paste into Claude/ChatGPT; import the JSON reply via Edit summary → Import AI output.',
  });
}

/** The prompt text for this meeting's job, or null with the reason shown. */
async function fetchPromptOrExplain() {
  const transcript = transcriptOrExplain();
  if (!transcript) return null;
  const jobId = ctx.state.job && ctx.state.job.id;
  if (jobId && ctx.api && typeof ctx.api.getJobPrompt === 'function') {
    setStatus('Fetching the AI prompt…', { busy: true });
    try {
      const { text } = await ctx.api.getJobPrompt(jobId);
      if (text) return text;
    } catch {
      // Server unreachable or the job is gone — fall through to the local
      // build, which is the same prompt over the transcript held here.
    }
  }
  return buildExternalPrompt(transcript, ctx.state.details);
}

/** Save AI prompt: the phone-friendly route out of the app. Copying a whole
 *  transcript by hand is unreliable on a touch device, and the prompt is not
 *  rendered anywhere to select — a file is the dependable handoff. */
async function onSaveAiPrompt() {
  const text = await fetchPromptOrExplain();
  if (!text) return;
  await savePromptToFile(text);
}

async function savePromptToFile(text) {
  const safe = fileStem(ctx.state.details && ctx.state.details.title);
  const filePath = await saveTextAs(ctx.api, `${safe}-ai-prompt.txt`, text);
  if (!filePath) return;
  setStatus(`AI prompt saved: ${filePath} — open it on your phone, paste into your model, then import the JSON reply via Edit summary.`);
  showToast({
    kind: 'success',
    title: 'AI prompt saved',
    message: 'Import the model’s JSON reply via Edit summary → Import AI output.',
  });
}

/** Load a transcript file made off the home server (e.g. local whisper).
 *  An explicit, operator-picked full transcript of the recording — never the
 *  live draft (see test/unit/transcriptSource.test.js). */
async function onLoadTranscript() {
  const api = requireApi();
  const job = ctx.state.job || {};
  if (job.id && !window.confirm(
    'This meeting already has a home-server job. Loading a transcript file ' +
      'replaces its transcript and detaches the meeting from that job ' +
      '(finish it with Copy AI prompt → Import AI output). Continue?'
  )) {
    return;
  }
  const { filePath, text } = await api.openTranscriptFile();
  if (!filePath) {
    setStatus('No transcript file picked.');
    return;
  }
  const name = filePath.split(/[\\/]/).pop();
  const loaded = parseTranscriptFile(name, text); // throws a readable error
  stopPolling();
  ctx.state.job = { id: null, state: null };
  ctx.state.transcript = loaded; // from a transcript file the operator picked
  // The map was drawn from the job's transcript, not this one.
  ctx.state.notesMap = null;
  ctx.state.pdfPath = null;
  ctx.persist();
  ctx.renderAll();
  updateButtons(ctx);
  renderExtractPrompt();
  document.dispatchEvent(new CustomEvent('mm:stage'));
  setStatus(
    `Transcript loaded from ${name} (${loaded.text.length.toLocaleString()} characters). ` +
      'Next: Copy AI prompt → paste into your AI → Edit summary → Import AI output.'
  );
  showToast({
    kind: 'success',
    title: 'Transcript loaded',
    message: 'Fix names if needed, then Copy AI prompt.',
  });
  import('./nameFix.js').then((m) => m.openNameFix()).catch(() => {});
}

// ---- Dev shortcut ----------------------------------------------------------------

async function onDevMockShortcut(e) {
  if (!matchChord(e, 'ctrl+shift+m')) return;
  // Guards every other global shortcut has and this one didn't: never fire
  // while typing, never fire over an open dialog.
  if (isTypingTarget(e.target) || anyModalOpen()) return;
  e.preventDefault();
  try {
    // Dev-only nicety: the fixture only exists relative to the source tree,
    // and fetch() may reject file: URLs — both failure modes are silent.
    const res = await fetch('../../test/fixtures/mockMeeting.json');
    if (!res.ok) return;
    const mock = await res.json();

    ctx.state.details = mock.details || ctx.state.details;
    ctx.state.cards = mock.cards || [];
    ctx.state.recipients = mock.recipients || [];
    ctx.state.options = mock.options || ctx.state.options;
    ctx.state.transcript = mock.transcript || null;
    ctx.state.summary = mock.summary || null;
    ctx.state.extractedQuestions = mock.questions || [];
    ctx.state.questionsReviewed = false;
    ctx.persist();
    ctx.renderAll();
    setStatus('Mock meeting loaded (dev shortcut).');
  } catch {
    // Packaged build or fetch-blocked environment: silently unavailable.
  }
}
