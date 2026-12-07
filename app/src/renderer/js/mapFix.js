// "Fix the meeting map" and "Spellings the map remembers", on the TV screen
// page.
//
// The first edits THIS meeting's map in the main process (liveMap.editMap):
// the TV changes at once, and every later rebuild keeps the operator's
// wording. The second is the list kept on the home server (/live/terms):
// every map, in every later meeting, is told those spellings and corrected
// to them. A fix made in the first offers its misspelled words to the second
// (mapSpellings.js finds them), ticked by default, shown before saving.
//
// Map only: none of this reaches the transcript, the AI prompt or the PDF.

import { spellingPairs } from './mapSpellings.js';
import { showToast } from './toast.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const KIND = { decided: 'Decided', action: 'Action', open: 'Open question', point: 'Point' };

let api = {};
let map = null;
let editing = null; // { subject, field, index, from }
let terms = [];

// ---- This meeting's map ------------------------------------------------------

function renderMap() {
  const host = $('mapedit-list');
  if (!host) return;
  // Leave an open editor alone: a rebuild landing mid-sentence must not
  // throw away what the operator is typing. It redraws on Save or Cancel.
  if (editing && host.querySelector('.mapedit-editor')) return;
  const subjects = map && Array.isArray(map.subjects) ? map.subjects : [];
  if (!subjects.length) {
    host.innerHTML = '<p class="tv-empty">The map appears here once a recording with Live transcript has been going for a few minutes.</p>';
    return;
  }
  host.innerHTML = subjects.map((s) => `
    <div class="mapedit-subject" data-subject="${esc(s.id)}">
      <div class="mapedit-row mapedit-title">
        <b>${esc(s.title)}</b>
        <button type="button" class="btn btn-secondary btn-small" data-edit="title" aria-label="Edit the title ${esc(s.title)}">Edit</button>
      </div>
      ${(s.points || []).map((p, i) => `
        <div class="mapedit-row mapedit-point" data-index="${i}">
          <span class="mapedit-kind">${esc(KIND[p.kind] || 'Point')}</span>
          <span class="mapedit-text">${esc(p.text)}</span>
          <span class="mapedit-actions">
            <button type="button" class="btn btn-secondary btn-small" data-edit="point" aria-label="Edit ${esc(p.text)}">Edit</button>
            <button type="button" class="btn btn-secondary btn-small" data-remove aria-label="Remove ${esc(p.text)}">Remove</button>
          </span>
        </div>`).join('')}
    </div>`).join('');
}

function openEditor(row, e) {
  const subjectEl = row.closest('.mapedit-subject');
  const s = (map.subjects || []).find((x) => x.id === subjectEl.dataset.subject);
  if (!s) return;
  const field = e;
  const index = field === 'point' ? Number(row.dataset.index) : null;
  const from = field === 'title' ? s.title : ((s.points || [])[index] || {}).text || '';
  editing = { subject: s.id, field, index, from };
  const big = field === 'point';
  row.outerHTML = `<div class="mapedit-editor">
      <label class="mapedit-label" for="mapedit-input">${field === 'title' ? 'Subject title' : 'Point'}</label>
      ${big
    ? `<textarea id="mapedit-input" rows="3">${esc(from)}</textarea>`
    : `<input id="mapedit-input" type="text" value="${esc(from)}" autocomplete="off" />`}
      <div id="mapedit-learn" class="mapedit-learn"></div>
      <div class="button-row">
        <button type="button" class="btn btn-primary btn-small" data-save>Save</button>
        <button type="button" class="btn btn-secondary btn-small" data-cancel>Cancel</button>
      </div>
    </div>`;
  const input = $('mapedit-input');
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  input.addEventListener('input', renderLearn);
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') closeEditor();
    if (ev.key === 'Enter' && (!big || ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      saveEditor();
    }
  });
  renderLearn();
}

function renderLearn() {
  const host = $('mapedit-learn');
  if (!host || !editing) return;
  const pairs = spellingPairs(editing.from, $('mapedit-input').value);
  if (!pairs.length) {
    host.innerHTML = '';
    return;
  }
  host.innerHTML = `<label class="settings-check">
      <input id="mapedit-remember" type="checkbox" checked />
      Remember for later meetings: ${pairs.map((p) => `<b>${esc(p.wrong)}</b> → <b>${esc(p.right)}</b>`).join(', ')}
    </label>`;
}

function closeEditor() {
  editing = null;
  renderMap();
}

async function saveEditor() {
  if (!editing) return;
  const text = $('mapedit-input').value.trim();
  const remember = $('mapedit-remember');
  const pairs = remember && remember.checked ? spellingPairs(editing.from, text) : [];
  const edit = { subject: editing.subject, field: editing.field, text };
  if (editing.field === 'point') {
    // The map may have been rebuilt while the editor was open: find the
    // point by its words, not only by where it was.
    const s = (map.subjects || []).find((x) => x.id === editing.subject);
    const pts = (s && s.points) || [];
    edit.index = pts[editing.index] && pts[editing.index].text === editing.from
      ? editing.index
      : pts.findIndex((p) => p.text === editing.from);
  }
  if (text === editing.from) {
    closeEditor();
    return;
  }
  const res = typeof api.mapEdit === 'function' ? await api.mapEdit(edit) : { ok: false, error: 'Needs the desktop app.' };
  if (!res || !res.ok) {
    showToast({ kind: 'error', title: 'Could not change the map', message: (res && res.error) || '' });
    return;
  }
  editing = null;
  if (pairs.length) await learn(pairs);
  renderMap();
}

async function removePoint(row) {
  const subject = row.closest('.mapedit-subject').dataset.subject;
  if (typeof api.mapEdit !== 'function') return;
  const res = await api.mapEdit({ subject, field: 'point', index: Number(row.dataset.index), remove: true });
  if (!res || !res.ok) showToast({ kind: 'error', title: 'Could not remove it', message: (res && res.error) || '' });
}

// ---- Spellings kept on the home server --------------------------------------

function renderTerms() {
  const list = $('terms-list');
  if (!list) return;
  if (!terms.length) {
    list.innerHTML = '<li class="tv-empty">None yet. Fix a misheard name on the map, or add one here.</li>';
    return;
  }
  list.innerHTML = terms.slice().reverse().map((t) => `
    <li class="terms-item">
      <span><s>${esc(t.wrong)}</s> → <b>${esc(t.right)}</b></span>
      <button type="button" class="btn btn-secondary btn-small" data-wrong="${esc(t.wrong)}" aria-label="Forget ${esc(t.wrong)}">Forget</button>
    </li>`).join('');
}

function termsStatus(text) {
  const el = $('terms-status');
  if (el) el.textContent = text;
}

async function loadTerms() {
  if (typeof api.mapTerms !== 'function') return;
  try {
    const res = await api.mapTerms('GET');
    terms = Array.isArray(res && res.terms) ? res.terms : [];
    termsStatus('');
  } catch (err) {
    termsStatus(`Could not reach the home PC for the list (${short(err)}). Fixes on the map still work for this meeting.`);
  }
  renderTerms();
}

function short(err) {
  return String((err && err.message) || err || '').replace(/^Error invoking remote method '[^']+': (Error: )?/, '').slice(0, 160);
}

async function learn(pairs) {
  try {
    const res = await api.mapTerms('POST', pairs);
    terms = Array.isArray(res && res.terms) ? res.terms : terms;
    renderTerms();
    showToast({ kind: 'success', title: 'Remembered for later meetings', message: pairs.map((p) => `${p.wrong} → ${p.right}`).join(', ') });
  } catch (err) {
    showToast({ kind: 'error', title: 'The map is fixed, but the spelling was not saved', message: short(err) });
  }
}

async function forget(wrong) {
  try {
    const res = await api.mapTerms('PUT', terms.filter((t) => t.wrong !== wrong));
    terms = Array.isArray(res && res.terms) ? res.terms : terms;
    renderTerms();
  } catch (err) {
    showToast({ kind: 'error', title: 'Could not change the list', message: short(err) });
  }
}

// ---- Wiring -----------------------------------------------------------------

export function initMapFix(ctx) {
  if (!$('mapedit-list')) return;
  api = (ctx && ctx.api) || window.api || {};

  $('mapedit-list').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button');
    if (!btn) return;
    if (btn.hasAttribute('data-save')) saveEditor();
    else if (btn.hasAttribute('data-cancel')) closeEditor();
    else if (btn.dataset.edit) {
      const field = btn.dataset.edit;
      const at = field === 'title'
        ? null
        : Number(btn.closest('.mapedit-point').dataset.index);
      const subject = btn.closest('.mapedit-subject').dataset.subject;
      if (editing) closeEditor(); // redraws: find the row again
      const sub = [...document.querySelectorAll('.mapedit-subject')].find((x) => x.dataset.subject === subject);
      const row = sub && (field === 'title'
        ? sub.querySelector('.mapedit-title')
        : sub.querySelector(`.mapedit-point[data-index="${at}"]`));
      if (row) openEditor(row, field);
    } else if (btn.hasAttribute('data-remove')) removePoint(btn.closest('.mapedit-point'));
  });

  $('terms-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const wrong = $('terms-wrong').value.trim();
    const right = $('terms-right').value.trim();
    if (!wrong || !right || wrong === right) {
      termsStatus('Both, please, and different.');
      return;
    }
    await learn([{ wrong, right }]);
    $('terms-wrong').value = '';
    $('terms-right').value = '';
    $('terms-wrong').focus();
  });
  $('terms-list').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-wrong]');
    if (btn) forget(btn.dataset.wrong);
  });

  if (typeof api.onMapState === 'function') {
    api.onMapState((st) => {
      map = st && st.map ? st.map : null;
      renderMap();
    });
  }
  const pull = () => {
    if (typeof api.getMap === 'function') {
      api.getMap().then((st) => {
        map = st && st.map ? st.map : null;
        renderMap();
      }).catch(() => {});
    }
  };
  pull();
  renderMap();
  document.addEventListener('mm:screen', (e) => {
    if (e.detail && e.detail.screen === 'tv') {
      pull();
      loadTerms();
    }
  });
}
