// The TV screen page: run the meeting-room TV from the laptop beside it.
//
// The TV is an extended display, so its window is out of reach of anyone
// sitting at the laptop. Everything that window does is set from here
// instead: which display it is on, full screen or not, and whether the
// Who's-away board sits beside the map. Below that, the Who's-away list
// itself, kept on this laptop and read by the TV window from the same
// storage (file:// pages share one origin, and a `storage` event carries
// every change across without an IPC hop).

import {
  load, save, merge, fromJSON, toJSON, normalizeEntry, board, fmtRange, countdown,
  fromISO, iso, midnight,
} from './awayData.js';
import { analyse, build, toEntry, ROLES } from './awayParse.js';
import { saveTextAs } from './saveText.js';
import { showToast } from './toast.js';

const ROOM_KEY = 'notation.room.v1';
// After the first hour of a meeting the map takes the whole TV (map.js). On
// unless turned off: '0' off.
const FULL_KEY = 'notation.room.full.v1';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

let api = {};
let screenState = { open: false, fullscreen: false, displayId: null, displays: [] };
let editingId = null;
let pasted = null;

// ---- The TV window ---------------------------------------------------------

function displayName(d) {
  const bits = [d.name, d.size];
  if (d.primary) bits.push('this laptop');
  else if (d.largest) bits.push('largest');
  return bits.filter(Boolean).join(' · ');
}

function renderScreen() {
  const st = screenState || {};
  const list = Array.isArray(st.displays) ? st.displays : [];
  const sel = $('tv-display');
  const fs = $('tv-fullscreen');
  const here = list.find((d) => d.id === st.displayId);

  if (sel && document.activeElement !== sel) {
    sel.innerHTML = list.map((d) => `<option value="${esc(d.id)}"${d.id === st.displayId ? ' selected' : ''}>${esc(displayName(d))}</option>`).join('')
      || '<option>No displays found</option>';
  }
  if (sel) sel.disabled = !st.open || list.length < 2;
  if (fs) {
    fs.disabled = !st.open;
    fs.checked = Boolean(st.fullscreen);
  }
  $('tv-open-btn').hidden = Boolean(st.open);
  $('tv-close-btn').hidden = !st.open;

  let words;
  if (!st.open) words = 'The TV window is closed.';
  else {
    words = `The TV window is on ${here ? displayName(here) : 'a display'}`;
    words += st.fullscreen ? ', full screen.' : ', in a window.';
    if (list.length < 2) words += ' Only one display is connected: plug in the TV (extend, not mirror) to move it there.';
  }
  $('tv-status').textContent = words;
  $('tv-layout-away').checked = roomOn();
  $('tv-layout-full').checked = fullOn();
  $('tv-layout-full').disabled = !roomOn();
}

function fullOn() {
  try {
    return localStorage.getItem(FULL_KEY) !== '0';
  } catch {
    return true;
  }
}

function roomOn() {
  // The map window's own format: '1' on, '0' off.
  try {
    return localStorage.getItem(ROOM_KEY) === '1';
  } catch {
    return false;
  }
}

async function refreshScreen() {
  if (typeof api.mapScreenState !== 'function') return;
  try {
    screenState = await api.mapScreenState();
  } catch {
    // Leave what was shown.
  }
  renderScreen();
}

async function openOnTv() {
  if (typeof api.mapOpen !== 'function') return;
  await api.mapOpen();
  await refreshScreen();
  // Opened from here, it goes straight to the TV: the largest display that
  // is not this laptop, full screen. With one display, it stays windowed.
  const tv = (screenState.displays || []).find((d) => d.largest && !d.primary)
    || (screenState.displays || []).find((d) => !d.primary);
  if (tv && typeof api.mapScreen === 'function') {
    screenState = await api.mapScreen({ displayId: tv.id, fullscreen: true });
  }
  renderScreen();
}

function initScreen() {
  $('tv-open-btn').addEventListener('click', () => {
    openOnTv().catch((err) => showToast({ kind: 'error', title: 'Could not open the TV window', message: String(err && err.message || err) }));
  });
  $('tv-close-btn').addEventListener('click', () => {
    if (typeof api.mapClose === 'function') api.mapClose().catch(() => {});
  });
  $('tv-display').addEventListener('change', async (e) => {
    const id = Number(e.target.value);
    if (!Number.isFinite(id) || typeof api.mapScreen !== 'function') return;
    screenState = await api.mapScreen({ displayId: id });
    e.target.blur();
    renderScreen();
  });
  $('tv-fullscreen').addEventListener('change', async (e) => {
    if (typeof api.mapScreen !== 'function') return;
    screenState = await api.mapScreen({ fullscreen: e.target.checked });
    renderScreen();
  });
  $('tv-layout-away').addEventListener('change', (e) => {
    localStorage.setItem(ROOM_KEY, e.target.checked ? '1' : '0');
    $('tv-layout-full').disabled = !e.target.checked;
  });
  $('tv-layout-full').addEventListener('change', (e) => {
    localStorage.setItem(FULL_KEY, e.target.checked ? '1' : '0');
  });
  window.addEventListener('storage', (e) => {
    if (e.key === ROOM_KEY || e.key === FULL_KEY) renderScreen();
    if (e.key === null || e.key === 'notation.away.v1') renderList();
  });
  if (typeof api.onMapScreen === 'function') {
    api.onMapScreen((st) => {
      if (st && typeof st === 'object') screenState = st;
      renderScreen();
    });
  }
  renderScreen();
  refreshScreen();
}

// ---- Who's away ------------------------------------------------------------

function persist(entries) {
  save(entries);
  renderList();
}

function renderList() {
  const host = $('away-list');
  if (!host) return;
  const entries = load();
  const today = midnight(new Date());
  const b = board(entries, today);
  const rows = [
    ...b.now.map((d) => ({ d, group: 'Away now' })),
    ...b.next.map((d) => ({ d, group: 'Coming up' })),
    ...b.past.map((d) => ({ d, group: 'Ended' })),
  ];
  if (!rows.length) {
    host.innerHTML = '<p class="tv-empty">Nobody on the list yet. Add a person, paste rows from a spreadsheet, or import last time’s JSON.</p>';
    return;
  }
  let last = '';
  const out = [];
  for (const { d, group } of rows) {
    if (group !== last) {
      out.push(`<h3 class="away-group">${esc(group)}${group === 'Ended' ? ' <button type="button" class="btn btn-secondary btn-small" data-clear-past>Remove ended leave</button>' : ''}</h3>`);
      last = group;
    }
    const sub = [d.e.position, d.e.department].filter(Boolean).map(esc).join(' · ');
    const when = esc(fmtRange(d.start, d.end));
    const note = group === 'Ended' ? '' : esc(countdown(d));
    out.push(`<div class="away-item" data-id="${esc(d.e.id)}">
      <div class="away-who"><b>${esc(d.e.name)}</b>${sub ? `<span>${sub}</span>` : ''}</div>
      <div class="away-when"><b>${when}</b>${note ? `<span>${note}</span>` : ''}</div>
      <div class="away-actions">
        <button type="button" class="btn btn-secondary btn-small" data-edit="${esc(d.e.id)}" aria-label="Edit ${esc(d.e.name)}">Edit</button>
        <button type="button" class="btn btn-secondary btn-small" data-remove="${esc(d.e.id)}" aria-label="Remove ${esc(d.e.name)}">Remove</button>
      </div>
    </div>`);
  }
  host.innerHTML = out.join('');
}

function showForm(entry) {
  editingId = entry ? entry.id : null;
  $('away-paste').hidden = true;
  $('away-form').hidden = false;
  $('away-form-error').hidden = true;
  $('away-name').value = entry ? entry.name : '';
  $('away-position').value = entry ? entry.position : '';
  $('away-department').value = entry ? entry.department : '';
  $('away-approved').value = entry ? entry.dateApproved : iso(new Date());
  $('away-start').value = entry ? entry.dates.start : '';
  $('away-end').value = entry ? entry.dates.end : '';
  $('away-save-btn').textContent = entry ? 'Save changes' : 'Add';
  $('away-name').focus();
}

function hideForm() {
  editingId = null;
  $('away-form').hidden = true;
}

function submitForm(e) {
  e.preventDefault();
  const err = $('away-form-error');
  const start = fromISO($('away-start').value);
  const end = fromISO($('away-end').value) || start;
  const fail = (msg) => {
    err.textContent = msg;
    err.hidden = false;
  };
  if (!$('away-name').value.trim()) return fail('A name, please.');
  if (!start) return fail('The first day away, please.');
  if (end < start) return fail('The last day is before the first.');
  const entry = normalizeEntry({
    id: editingId || undefined,
    name: $('away-name').value,
    position: $('away-position').value,
    department: $('away-department').value,
    dateApproved: $('away-approved').value,
    dates: { start: iso(start), end: iso(end) },
  });
  const entries = load();
  const at = entries.findIndex((x) => x.id === editingId);
  if (at >= 0) entries[at] = entry;
  else entries.push(entry);
  persist(entries);
  hideForm();
  showToast({ kind: 'success', title: at >= 0 ? 'Saved' : `${entry.name} added` });
  return undefined;
}

function renderPreview() {
  const host = $('away-paste-preview');
  const text = $('away-paste-text').value;
  const add = $('away-paste-add');
  if (!text.trim()) {
    host.innerHTML = '';
    pasted = null;
    add.disabled = true;
    return;
  }
  const today = midnight(new Date());
  const a = analyse(text, today);
  const recs = build(a.rows, a.roles, today);
  const good = recs.filter((r) => r.ok);
  pasted = { a, recs };
  add.disabled = !good.length;
  add.textContent = good.length ? `Add ${good.length} ${good.length === 1 ? 'person' : 'people'}` : 'Add these';
  const roleName = (v) => (ROLES.find((r) => r.v === v) || {}).label || v;
  const cols = a.roles.map((r, i) => `<label class="away-role">Column ${i + 1}
      <select data-col="${i}">${ROLES.map((x) => `<option value="${x.v}"${x.v === r ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select>
    </label>`).join('');
  const lines = recs.slice(0, 50).map((r) => (r.ok
    ? `<li><b>${esc(r.name)}</b> ${esc([r.position, r.department].filter(Boolean).join(' · '))} — ${esc(fmtRange(r.start, r.end))}</li>`
    : `<li class="is-bad">Row ${r.line}: ${esc(r.why)}${r.name ? ` (${esc(r.name)})` : ''}</li>`)).join('');
  host.innerHTML = `<p class="tv-hint">Read as: ${a.roles.filter((r) => r !== 'ignore').map(roleName).map(esc).join(', ') || 'nothing yet'}. Change a column below if it guessed wrong.</p>
    <div class="away-roles">${cols}</div>
    <ul class="away-preview-list">${lines}</ul>`;
}

function addPasted() {
  if (!pasted) return;
  const good = pasted.recs.filter((r) => r.ok);
  const incoming = good.map((r) => normalizeEntry(toEntry(r))).filter(Boolean);
  const res = merge(load(), incoming);
  persist(res.entries);
  $('away-paste').hidden = true;
  $('away-paste-text').value = '';
  renderPreview();
  showToast({
    kind: 'success',
    title: `${res.added} added`,
    message: res.duplicates ? `${res.duplicates} already on the list.` : '',
  });
}

function importFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const { entries, skipped } = fromJSON(String(reader.result || ''));
      const res = merge(load(), entries);
      persist(res.entries);
      const notes = [];
      if (res.duplicates) notes.push(`${res.duplicates} already on the list`);
      if (skipped) notes.push(`${skipped} unreadable`);
      showToast({ kind: 'success', title: `${res.added} imported`, message: notes.join(', ') });
    } catch (err) {
      showToast({ kind: 'error', title: 'Could not import that file', message: String(err && err.message || err) });
    }
  };
  reader.readAsText(file);
}

async function exportFile() {
  const name = `whos-away-${iso(new Date())}.json`;
  try {
    const saved = await saveTextAs(api, name, toJSON(load()));
    if (saved) showToast({ kind: 'success', title: 'Exported', message: saved });
  } catch (err) {
    showToast({ kind: 'error', title: 'Could not export', message: String(err && err.message || err) });
  }
}

function initAway() {
  $('away-add-btn').addEventListener('click', () => showForm(null));
  $('away-cancel-btn').addEventListener('click', hideForm);
  $('away-form').addEventListener('submit', submitForm);
  $('away-paste-btn').addEventListener('click', () => {
    hideForm();
    $('away-paste').hidden = false;
    $('away-paste-text').focus();
  });
  $('away-paste-cancel').addEventListener('click', () => {
    $('away-paste').hidden = true;
  });
  $('away-paste-text').addEventListener('input', renderPreview);
  $('away-paste-preview').addEventListener('change', (e) => {
    const col = e.target && e.target.dataset ? e.target.dataset.col : undefined;
    if (col == null || !pasted) return;
    // Redraw from the corrected columns, not a fresh guess.
    pasted.a.roles[Number(col)] = e.target.value;
    redrawWithRoles(pasted.a);
  });
  $('away-paste-add').addEventListener('click', addPasted);
  $('away-import-btn').addEventListener('click', () => $('away-import-file').click());
  $('away-import-file').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) importFile(file);
    e.target.value = '';
  });
  $('away-export-btn').addEventListener('click', exportFile);
  $('away-list').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const entries = load();
    if (btn.dataset.edit) {
      const entry = entries.find((x) => String(x.id) === btn.dataset.edit);
      if (entry) showForm(entry);
    } else if (btn.dataset.remove) {
      const entry = entries.find((x) => String(x.id) === btn.dataset.remove);
      persist(entries.filter((x) => String(x.id) !== btn.dataset.remove));
      if (entry) showToast({ kind: 'info', title: `${entry.name} removed` });
    } else if (btn.hasAttribute('data-clear-past')) {
      const today = midnight(new Date());
      persist(entries.filter((x) => fromISO(x.dates.end) >= today));
    }
  });
  renderList();
  // The list moves on at midnight even with nothing edited.
  setInterval(renderList, 10 * 60 * 1000);
}

function redrawWithRoles(a) {
  const today = midnight(new Date());
  const recs = build(a.rows, a.roles, today);
  pasted = { a, recs };
  const good = recs.filter((r) => r.ok);
  const add = $('away-paste-add');
  add.disabled = !good.length;
  add.textContent = good.length ? `Add ${good.length} ${good.length === 1 ? 'person' : 'people'}` : 'Add these';
  const list = $('away-paste-preview').querySelector('.away-preview-list');
  if (list) {
    list.innerHTML = recs.slice(0, 50).map((r) => (r.ok
      ? `<li><b>${esc(r.name)}</b> ${esc([r.position, r.department].filter(Boolean).join(' · '))} — ${esc(fmtRange(r.start, r.end))}</li>`
      : `<li class="is-bad">Row ${r.line}: ${esc(r.why)}${r.name ? ` (${esc(r.name)})` : ''}</li>`)).join('');
  }
  $('away-paste-preview').querySelectorAll('select[data-col]').forEach((s) => {
    s.value = a.roles[Number(s.dataset.col)];
  });
}

export function initTv(ctx) {
  if (!$('screen-tv')) return;
  api = (ctx && ctx.api) || window.api || {};
  initScreen();
  initAway();
  document.addEventListener('mm:screen', (e) => {
    if (e.detail && e.detail.screen === 'tv') {
      refreshScreen();
      renderList();
    }
  });
}
