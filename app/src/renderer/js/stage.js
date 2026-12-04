// Stage-aware Meeting screen shell.
//
// The workflow has clean, detectable stages; this module derives the current
// one from existing state (nothing new is persisted) and adapts the screen:
// panels that don't matter right now collapse to a one-line summary, a
// next-step strip names the single action that matters, and exactly ONE
// button is visually promoted. The UI suggests, never fights: clicking a
// panel header toggles it manually, and a manual choice sticks until the
// stage changes (or New meeting).
//
// Stages:
//   setup      – blank/being filled, nothing recorded
//   live       – recording running (recorder.js recActive)
//   captured   – a recording is attached, no job yet
//   processing – job queued/normalizing/transcribing/summarizing
//   review     – transcript/summary/pdf present — the polish-and-send phase
//   done       – emailed

let ctx = null;
let els = null;
let currentStage = null;
// Per-stage manual overrides: panelId -> true (collapsed) | false (expanded).
let overrides = {};

const PANEL_IDS = ['panel-details', 'panel-qa', 'panel-record', 'panel-generate'];

// Which panels collapse by default in each stage.
const COLLAPSED = {
  setup: ['panel-generate'],
  live: ['panel-details', 'panel-generate'],
  captured: ['panel-details'],
  // A job that failed before its transcript: its card, with Upload again, is
  // in the Generate panel, so that panel must not be the one folded away.
  failed: ['panel-details'],
  processing: ['panel-details', 'panel-record'],
  review: ['panel-details', 'panel-record'],
  done: ['panel-details', 'panel-record', 'panel-qa'],
};

const BUSY_JOB_STATES = ['drive_waiting', 'queued', 'normalizing', 'transcribing', 'summarizing'];

export function initStage(context) {
  ctx = context;
  els = {
    screen: document.getElementById('screen-meeting'),
    strip: document.getElementById('next-step'),
    stripText: document.getElementById('next-step-text'),
    panels: PANEL_IDS.map((id) => document.getElementById(id)).filter(Boolean),
  };
  if (!els.screen || els.panels.length === 0) return;

  for (const panel of els.panels) {
    const header = panel.querySelector('h2');
    if (!header) continue;
    header.classList.add('stage-toggle');

    // The heading's contents move INSIDE a real button. An <h2> with a click
    // handler is invisible to the keyboard, and collapsed content is
    // display:none — so before this, a keyboard user could not reach a
    // collapsed panel at all. The button lives inside the h2 so the heading
    // keeps its semantics and the section's aria-labelledby chain still
    // resolves to this text.
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'panel-toggle';
    toggle.setAttribute('aria-expanded', 'true');
    while (header.firstChild) toggle.append(header.firstChild);
    header.append(toggle);

    toggle.addEventListener('click', () => {
      const collapsed = panel.classList.contains('is-collapsed');
      overrides[panel.id] = !collapsed; // remember the user's choice this stage
      panel.classList.toggle('is-collapsed', !collapsed);
      toggle.setAttribute('aria-expanded', String(collapsed));
      renderSummaries();
    });

    // Summary line shown only while collapsed.
    const summary = document.createElement('div');
    summary.className = 'panel-summary';
    header.closest('.panel-heading-row')
      ? header.closest('.panel-heading-row').after(summary)
      : header.after(summary);

    wrapBody(panel, summary);
  }

  document.addEventListener('mm:job', refreshStage);
  document.addEventListener('mm:stage', refreshStage);
  refreshStage();
}

// Move everything below the heading into .panel-body > .panel-body-inner.
//
// Collapsing used to be display:none, which cannot animate — there is no
// height to interpolate between. A grid whose single row goes 1fr -> 0fr can,
// and the inner element supplies the overflow:hidden the animation clips
// against. The collapse CONTRACT is unchanged: the class is still
// `is-collapsed` and the rule still targets direct children of .panel.
function wrapBody(panel, summary) {
  const body = document.createElement('div');
  body.className = 'panel-body';
  const inner = document.createElement('div');
  inner.className = 'panel-body-inner';
  body.append(inner);

  // Everything after the summary line is body. (The summary itself, the
  // heading and the heading row stay put — they show while collapsed.)
  let node = summary.nextSibling;
  while (node) {
    const next = node.nextSibling;
    inner.append(node);
    node = next;
  }
  summary.after(body);
}

/** A summary with something in it. A failed AI step can leave an empty one
 *  (every section blank), and the strip then said "Summary ready — generate
 *  the PDF" beside the card saying the AI had failed. Found by review. */
export function summarized(sum) {
  if (!sum || typeof sum !== 'object') return Boolean(sum);
  return Object.values(sum).some((v) =>
    Array.isArray(v) ? v.length > 0 : v && typeof v === 'object' ? summarized(v) : Boolean(v));
}

function computeStage() {
  const s = ctx.state;
  const job = s.job || {};
  if (typeof ctx.recActive === 'function' && ctx.recActive()) return 'live';
  if (job.id && BUSY_JOB_STATES.includes(job.state)) return 'processing';
  // A picked file on its way has no job yet: it read as a fresh meeting,
  // "Fill in the details". Found by review.
  if (!job.id && typeof ctx.uploadInFlight === 'function' && ctx.uploadInFlight()) return 'processing';
  if (job.state === 'emailed') return 'done';
  if (s.transcript || s.summary || s.pdfPath || job.state === 'ready' || job.state === 'pdf_received') {
    return 'review';
  }
  // Before the captured/setup check: a picked file leaves no attached
  // recording, so a failure would otherwise read as a fresh meeting, with
  // the card saying what happened folded away inside Generate.
  if (job.id && job.state === 'failed' && !s.transcript) return 'failed';
  // An upload that never got there (generate.js): same reason, same stage.
  if (ctx.uploadFailed && ctx.uploadFailed.meetingId === s.meetingId) return 'failed';
  if (s.recording && s.recording.filePath) return 'captured';
  return 'setup';
}

// The one action that matters right now: [text, promoted button id | null].
function nextStep(stage) {
  const s = ctx.state;
  switch (stage) {
    case 'live':
      return ['Recording. Capture Q&A with Q — stop when the meeting ends.', 'rec-stop-btn'];
    case 'captured':
      return ["Recording attached — generate the transcript when you're ready.", 'pick-audio-btn'];
    case 'failed':
      if (!(s.job && s.job.id)) return ['The recording was not sent — what to do is under Generate.', null];
      if (s.job.handover && s.job.lost) {
        return ["The home PC took the recording, but its answer did not come back — what to do is under Generate.", null];
      }
      if (s.job.handover) return ['The recording did not reach the home PC — what to do is under Generate.', null];
      return ['The home PC could not finish this recording — what to do is under Generate.', null];
    case 'processing':
      if (!(s.job && s.job.id)) {
        return ['Sending the recording — keep Notation open until it has gone.', null];
      }
      if (ctx.driveSignedOut && s.job && String(s.job.id).startsWith('drive:')) {
        // Nobody can tell from here what the home PC is doing.
        return ['This laptop is signed out of Google Drive, so it cannot follow this meeting — connect it again in Settings.', null];
      }
      if (ctx.homeQuiet && s.job && String(s.job.id).startsWith('drive:')) {
        return ['The home PC is not answering just now — it may be asleep. The job carries on when it wakes.', null];
      }
      if (s.job && s.job.state === 'drive_waiting') {
        // Not working on it yet: it may be asleep until tonight.
        return ['The recording is in Google Drive, waiting for the home PC to collect it.', null];
      }
      return ['The home server is working on it — progress shows below.', null];
    case 'review':
      if (!summarized(s.summary) && s.job && s.job.summaryError) {
        // Opened before its transcript was fetched (the home PC asleep), it
        // read "Review the results, then generate the PDF", Generate PDF
        // promoted, beside a card saying the AI failed (review, round 11).
        return s.transcript
          ? ['The AI step failed — the transcript is safe. What to do is under Generate.', null]
          : ['The AI step failed — the transcript is safe on the home PC and comes over when it answers. ' +
              'What to do is under Generate.', null];
      }
      if (s.transcript && !summarized(s.summary)) {
        return ['Transcript ready — check the names, then Start AI.', 'start-ai-btn'];
      }
      if (!s.transcript && !summarized(s.summary) && !s.pdfPath && s.job && s.job.id) {
        // Finished, and nothing of it here yet: there is nothing to review.
        return ['The notes are ready on the home PC — they come over when it answers.', null];
      }
      if (summarized(s.summary) && !s.pdfPath) {
        return ['Summary ready — review it, then generate the PDF.', 'generate-pdf-btn'];
      }
      if (s.pdfPath) return ['PDF ready — open it, then send the email.', 'send-email-btn'];
      return ['Review the results, then generate the PDF.', 'generate-pdf-btn'];
    case 'done':
      return ["Emailed. Start a new meeting whenever you're ready.", 'new-meeting-btn'];
    default:
      return ['Fill in the details, then start recording when the meeting begins.', 'rec-start-btn'];
  }
}

/** Expand a panel now (a manual-style override for the current stage), e.g.
 *  to put a freshly produced next step in view. */
export function revealPanel(panelId) {
  if (!els || !els.screen) return;
  overrides[panelId] = false;
  refreshStage();
}

export function refreshStage() {
  if (!ctx || !els || !els.screen) return;
  const stage = computeStage();
  if (stage !== currentStage) {
    currentStage = stage;
    overrides = {}; // stage transitions re-apply defaults; user re-overrides freely
  }
  els.screen.dataset.stage = stage;

  const collapsedDefaults = COLLAPSED[stage] || [];
  for (const panel of els.panels) {
    const collapsed =
      overrides[panel.id] !== undefined
        ? overrides[panel.id]
        : collapsedDefaults.includes(panel.id);
    panel.classList.toggle('is-collapsed', collapsed);
    const toggle = panel.querySelector('.panel-toggle');
    if (toggle) toggle.setAttribute('aria-expanded', String(!collapsed));
  }

  const [text, promotedId] = nextStep(stage);
  if (els.strip && els.stripText) {
    els.strip.hidden = false;
    els.stripText.textContent = text;
  }
  for (const btn of document.querySelectorAll('.btn-promoted')) {
    btn.classList.remove('btn-promoted');
  }
  if (promotedId) {
    const btn = document.getElementById(promotedId);
    if (btn) btn.classList.add('btn-promoted');
  }

  renderSummaries();
}

function renderSummaries() {
  const s = ctx.state;
  const d = s.details || {};
  const attendees = Array.isArray(d.attendees) ? d.attendees.length : 0;
  const cards = (s.cards || []).length;
  const rec = s.recording;
  setSummary(
    'panel-details',
    [d.title || 'Untitled meeting', [d.date, d.time].filter(Boolean).join(' '), `${attendees} attendee${attendees === 1 ? '' : 's'}`]
      .filter(Boolean)
      .join(' · ')
  );
  // Detected questions waiting for Review & add are not cards yet, but they
  // are not "nothing" either — saying "No questions captured" over a pending
  // list sent an operator to the PDF without them (v0.22.5 field report).
  const pending = !s.questionsReviewed && Array.isArray(s.extractedQuestions)
    ? s.extractedQuestions.length
    : 0;
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  let qa = cards === 0 ? 'No questions captured' : `${plural(cards, 'question')} captured`;
  if (pending) {
    qa = cards === 0
      ? `${plural(pending, 'detected question')} to review — open to add them`
      : `${qa} · ${pending} more to review`;
  }
  setSummary('panel-qa', qa);
  setSummary(
    'panel-record',
    rec && rec.filePath
      ? `Recording attached — ${fmtDur(rec.durationMs)}`
      : 'No recording attached'
  );
  setSummary('panel-generate', nextStep(currentStage || 'setup')[0]);
}

function setSummary(panelId, text) {
  const panel = document.getElementById(panelId);
  if (!panel) return;
  const summary = panel.querySelector('.panel-summary');
  if (summary) summary.textContent = text;
}

function fmtDur(ms) {
  const totalSec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const m = Math.floor(totalSec / 60);
  return m >= 1 ? `${m} min` : `${totalSec} s`;
}
