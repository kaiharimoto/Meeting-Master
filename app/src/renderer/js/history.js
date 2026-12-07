// Meeting history: save snapshots of past meetings and reopen them later
// (to review, regenerate the PDF, or re-send). Stored in localStorage,
// separate from the single "current meeting" state.

import { showError, setStatus } from './status.js';
import { buildEmptyState } from './emptyState.js';
import { openModal, closeModal } from './modalKit.js';
import { showScreen } from './nav.js';
import { summarized } from './stage.js';

const HISTORY_KEY = 'meetingmaster.history.v1';
const MAX_SNAPSHOTS = 60;

// Meeting fields worth snapshotting (everything needed to fully restore + reprint).
const SNAPSHOT_FIELDS = [
  'meetingId', 'details', 'cards', 'recipients', 'options', 'summary',
  'questions', 'extractedQuestions', 'questionsReviewed', 'transcript',
  'pdfPath', 'job', 'recording', 'upload', 'notesMap',
];

let ctx = null;
let onOpened = null;
let onStartFrom = null;
let backdrop, listHost, saveBtn, closeBtn;

export function initHistory(context, opts) {
  ctx = context;
  onOpened = (opts && opts.onOpened) || function () {};
  onStartFrom = (opts && opts.onStartFrom) || function () {};

  backdrop = document.getElementById('history-modal');
  listHost = document.getElementById('history-list');
  saveBtn = document.getElementById('history-save-btn');
  closeBtn = document.getElementById('history-close-btn');

  document.getElementById('history-btn').addEventListener('click', openHistory);
  saveBtn.addEventListener('click', () => {
    saveCurrentToHistory();
    renderList();
  });
  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(); });
  backdrop.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  });

  // Recordings sent through Drive are followed by the main process whichever
  // meeting is open; History hears where each now stands, and a clicked
  // notification opens the meeting it is about (found by review: it named no
  // meeting, opened none, and History showed none of it).
  if (ctx.api && typeof ctx.api.onJobFollowed === 'function') {
    ctx.api.onJobFollowed(({ jobId, state, ...outcome } = {}) => updateHistoryJobState(jobId, state, outcome));
  }
  if (ctx.api && typeof ctx.api.onJobOpen === 'function') {
    ctx.api.onJobOpen((jobId) => openMeetingForJob(jobId));
  }
}

/** Keep a saved meeting's job state current. Returns whether one changed.
 *  Only the state comes this way, never the transcript or the notes: the
 *  entry is marked `stale`, and opening it fetches them (generate.js
 *  maybeResumePolling). Found by review: opened from the notification or
 *  from History, a meeting whose notes were ready showed its title and
 *  nothing else. */
export function updateHistoryJobState(jobId, state, outcome = {}) {
  if (!jobId || !state) return false;
  // How it ended (ipc.js, jobOutcome): kept with the meeting, so its row
  // says the AI failed and its card shows when it is opened again.
  const ended = {};
  for (const key of ['summaryError', 'questionsError', 'error']) {
    if (key in outcome) ended[key] = String(outcome[key] || '');
  }
  for (const key of ['handover', 'lost']) {
    if (key in outcome) ended[key] = Boolean(outcome[key]);
  }
  const list = load();
  let changed = false;
  for (const snap of list) {
    if (!snap.job || snap.job.id !== jobId) continue;
    const moved = snap.job.state !== state ||
      Object.entries(ended).some(([k, v]) => (snap.job[k] || (typeof v === 'boolean' ? false : '')) !== v);
    if (moved) {
      snap.job = { ...snap.job, ...ended, state, stale: true };
      changed = true;
    }
  }
  if (changed) {
    store(list);
    if (backdrop && !backdrop.hidden) renderList(); // open: show it now
  }
  return changed;
}

/** Show the meeting a job belongs to: the one on screen, or its History entry. */
export function openMeetingForJob(jobId) {
  if (!jobId) return false;
  if (ctx.state.job && ctx.state.job.id === jobId) {
    showScreen('meeting');
    return true;
  }
  const snap = load().find((s) => s.job && s.job.id === jobId);
  if (!snap) return false;
  if (openSnapshot(snap)) showScreen('meeting');
  return true;
}

// Where a saved meeting's job stands, in a few words for its History row.
const JOB_WORDS = {
  drive_waiting: 'Waiting for the home PC',
  queued: 'The home PC is working on it',
  normalizing: 'The home PC is working on it',
  transcribing: 'The home PC is working on it',
  summarizing: 'The home PC is working on it',
  ready: 'Notes ready',
  pdf_received: 'Notes ready',
  emailed: 'Emailed',
  failed: 'Could not finish — open it to see why',
};

/** A History row's few words. A ready job whose AI step failed is not
 *  "Notes ready" — unless a summary has been put in since. */
function jobWords(snap) {
  const job = snap.job;
  const ready = ['ready', 'pdf_received'].includes(job.state);
  if (ready && (job.summaryError || job.questionsError) && !summarized(snap.summary)) {
    return job.summaryError ? 'The AI step failed — open it to see why' : 'Q&A detection failed — open it to see why';
  }
  return JOB_WORDS[job.state] || '';
}

function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function store(list) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, MAX_SNAPSHOTS)));
  } catch {
    // Quota/unavailable storage should never break the app.
  }
}

// Does the current meeting hold anything worth keeping? A job, a recording,
// a transcript or a picked file that did not go up is, title or no title: an
// untitled meeting sent through Drive used to vanish on New meeting, and its
// notes with it; one whose upload failed vanished with no Undo (review).
export function hasContent() {
  const s = ctx.state;
  const hasSummary =
    s.summary && (typeof s.summary === 'string' ||
      (typeof s.summary === 'object' &&
        Object.values(s.summary).some((v) => Array.isArray(v) && v.length)));
  return Boolean(
    (s.details && s.details.title) ||
    (s.cards && s.cards.length) ||
    hasSummary ||
    (s.job && s.job.id) ||
    s.recording ||
    s.transcript ||
    // One that failed, or one the app closed or crashed in the middle of
    // (no message: it never finished to say so). One still going is kept by
    // uploadInFlight, unasked. Found by review (round 11): the crashed one
    // vanished on New meeting, though its card had said "upload it again".
    (s.upload && (s.upload.message ||
      (s.upload.filePath && !(typeof ctx.uploadInFlight === 'function' && ctx.uploadInFlight()))))
  );
}

// Upsert a snapshot of the current meeting, keyed by meetingId so re-saving the
// same meeting updates its entry instead of duplicating it. Returns true if saved.
export function saveCurrentToHistory({ force = false } = {}) {
  if (!force && !hasContent()) return false;
  const list = load();
  const snap = { savedAt: new Date().toISOString() };
  SNAPSHOT_FIELDS.forEach((f) => { snap[f] = ctx.state[f]; });
  if (!snap.meetingId) snap.meetingId = `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const idx = list.findIndex((s) => s.meetingId && s.meetingId === snap.meetingId);
  if (idx >= 0) list[idx] = snap;
  else list.unshift(snap);
  store(list);
  return true;
}

/**
 * Give a saved meeting the job its upload became. For an upload that ends
 * after "New meeting" (or after another meeting was opened): the meeting it
 * came from is in History by then, and without this its notes were written
 * on the home PC for a meeting no one could open. Returns whether it found
 * the meeting.
 */
export function setHistoryJob(meetingId, job) {
  if (!meetingId) return false;
  const list = load();
  const snap = list.find((s) => s.meetingId === meetingId);
  if (!snap) return false;
  snap.job = job;
  store(list);
  return true;
}

export function openHistory() {
  renderList();
  openModal(backdrop, closeBtn);
}

function fmtSaved(iso) {
  // Best-effort local datetime; falls back to the raw string.
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso || '';
    return d.toLocaleString();
  } catch {
    return iso || '';
  }
}

function renderList() {
  const list = load();
  listHost.replaceChildren();

  if (list.length === 0) {
    listHost.append(
      buildEmptyState({
        icon: 'clock',
        title: 'No saved meetings yet',
        hint: 'Generating a PDF saves one automatically — or click “Save current”.',
      })
    );
    return;
  }

  list.forEach((snap) => {
    const row = document.createElement('div');
    row.className = 'history-row';

    const info = document.createElement('div');
    info.className = 'history-info';
    const title = document.createElement('div');
    title.className = 'history-title';
    title.textContent = (snap.details && snap.details.title) || 'Untitled meeting';
    const meta = document.createElement('div');
    meta.className = 'history-meta';
    const date = (snap.details && snap.details.date) || '';
    const n = (snap.cards && snap.cards.length) || 0;
    // A picked file that never went up says so: the row said nothing, and
    // the meeting read as one whose recording had been sent (review).
    const where = snap.job && snap.job.id
      ? jobWords(snap)
      : snap.upload && snap.upload.message ? 'Recording not sent — open it to upload again' : '';
    meta.textContent =
      `${where ? where + ' · ' : ''}${date ? date + ' · ' : ''}${n} question${n === 1 ? '' : 's'} · saved ${fmtSaved(snap.savedAt)}`;
    info.append(title, meta);

    const actions = document.createElement('div');
    actions.className = 'history-actions';

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'btn btn-secondary btn-small';
    open.textContent = 'Open';
    open.addEventListener('click', () => openSnapshot(snap));

    const reuse = document.createElement('button');
    reuse.type = 'button';
    reuse.className = 'btn btn-secondary btn-small';
    reuse.textContent = 'Start like this';
    reuse.title =
      'Start a NEW meeting with this one\u2019s title, attendees and recipients — ' +
      'and none of its content';
    reuse.addEventListener('click', () => startFrom(snap));

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn btn-secondary btn-small history-del';
    del.textContent = 'Delete';
    del.addEventListener('click', () => {
      if (!confirm('Delete this saved meeting? This cannot be undone.')) return;
      store(load().filter((s) => s.meetingId !== snap.meetingId));
      renderList();
    });

    actions.append(open, reuse, del);
    row.append(info, actions);
    listHost.append(row);
  });
}

// The same people, the same title, the same distribution list, week after
// week — and today none of it carries over, so a recurring review costs two
// minutes of retyping before anyone has said anything. This copies the SETUP
// and nothing else: no cards, no recording, no transcript, no summary, no job.
function startFrom(snap) {
  if (typeof ctx.recActive === 'function' && ctx.recActive()) {
    showError('A recording is in progress — stop or discard it before starting a new meeting.');
    return;
  }
  // app.js owns the reset (and snapshotting the outgoing meeting to History,
  // exactly as "New meeting" does) — this only says what to seed it with.
  const details = (snap.details && typeof snap.details === 'object') ? snap.details : {};
  onStartFrom({
    details: {
      title: details.title || '',
      // Today's meeting is today's, whatever the template says.
      date: todayIso(),
      time: details.time || '11:00',
      attendees: Array.isArray(details.attendees) ? [...details.attendees] : [],
    },
    recipients: Array.isArray(snap.recipients) ? [...snap.recipients] : [],
    options: snap.options && typeof snap.options === 'object' ? { ...snap.options } : null,
  });
  close();
}

// Local (not UTC) yyyy-mm-dd — the same rule app.js uses for a new meeting.
function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`;
}

function openSnapshot(snap) {
  if (typeof ctx.recActive === 'function' && ctx.recActive()) {
    showError('A recording is in progress — stop or discard it before opening a saved meeting.');
    return false;
  }
  const cur = ctx.state;
  // The meeting on screen IS this one, and newer than its History copy:
  // History holds what it was when it was last put away (in the relay's flow
  // always: it is opened from the notification, then added to). Opening the
  // copy put it over the owner's questions and summary edits, unasked
  // (review, round 11). Its copy is brought up to date instead.
  if (cur.meetingId && cur.meetingId === snap.meetingId) {
    saveCurrentToHistory();
    close();
    showScreen('meeting');
    setStatus('This meeting is already open — History now has its latest version.');
    return true;
  }
  const dirty = hasContent() && (!cur.meetingId || cur.meetingId !== snap.meetingId);
  if (dirty && !confirm(
    'Open this saved meeting? The one on screen is kept in History, and you ' +
    'can open it again from there.'
  )) {
    return false;
  }
  // Preserve the current meeting so it isn't lost by opening another — and
  // one still uploading whatever it holds: its notes come back to it there.
  const uploadingNow = typeof ctx.uploadInFlight === 'function' && ctx.uploadInFlight();
  if (dirty || uploadingNow) saveCurrentToHistory({ force: uploadingNow });

  SNAPSHOT_FIELDS.forEach((f) => {
    if (snap[f] !== undefined) ctx.state[f] = snap[f];
  });
  // Legacy snapshots predate audio attachments — never leave another
  // meeting's recording attached to the one just opened.
  if (snap.recording === undefined) ctx.state.recording = null;
  // Nor another meeting's unsent upload.
  if (snap.upload === undefined) ctx.state.upload = null;
  // Nor another meeting's map: a meeting saved before v0.26.0 has none.
  if (snap.notesMap === undefined) ctx.state.notesMap = null;
  ctx.persist();
  // Another meeting is on screen: the last one's cards go (generate.js).
  document.dispatchEvent(new CustomEvent('mm:meeting'));
  close();
  onOpened();
  return true;
}

function close() {
  closeModal(backdrop);
}
