// The meeting map window: option A, Timeline.
//
// A pure subscriber, like mini.js: the map lives in the main process
// (liveMap.js), and this page only ever draws what it is handed. It has no
// ctx, no meeting state, and nothing in localStorage beyond two remembered
// preferences (keep on top, show the Now line).
//
// Two channels, and both are needed: MAP_STATE pushes every change, and
// getMap() pulls once on load, because the window is often opened mid-meeting.
//
// What it draws, from the server's TimelineMap:
//   * Chapters down a time rail: every visit of every subject, in order. A
//     return to a subject is a new chapter with a back arrow; the subject's
//     points sit at its LATEST chapter, and the earlier ones keep only their
//     time and title, in grey.
//   * At most three points per subject, each with a marker that says its kind
//     by shape as well as colour (decided, open question, action, point).
//   * The Now line underneath: what the room is discussing at this moment, and
//     as of when.
// Then it FITS the column to the screen, because a TV cannot scroll: older
// points are written shorter, then the least important and oldest are left
// out, then the oldest chapters fold into one line — decisions go last, after
// any chapter that shows none, and the current chapter never loses a point —
// and whatever still fits is given back.

const api = window.api || {};

const DESIGN_WIDTH = 576; // CSS px: the column on a 1920 px TV
const PIN_KEY = 'meetingmaster.map.pinned.v1';
const NOW_KEY = 'meetingmaster.map.now.v1';

const els = {
  stage: document.getElementById('map-stage'),
  col: document.getElementById('map-col'),
  elapsed: document.getElementById('map-elapsed'),
  rebuilt: document.getElementById('map-rebuilt'),
  status: document.getElementById('map-status'),
  body: document.getElementById('map-body'),
  inner: document.getElementById('map-inner'),
  empty: document.getElementById('map-empty'),
  legend: document.getElementById('map-legend'),
  now: document.getElementById('map-now'),
  nowTitle: document.getElementById('map-now-title'),
  nowAt: document.getElementById('map-now-at'),
  nowGist: document.getElementById('map-now-gist'),
  nowToggle: document.getElementById('map-now-toggle'),
  pin: document.getElementById('map-pin'),
  save: document.getElementById('map-save'),
  close: document.getElementById('map-close'),
};

let current = { map: null, now: null, status: null, live: false, startedAt: 0, nextRebuildAt: 0 };
let showNow = true;

// ---- Markers -----------------------------------------------------------------

const KIND = { decided: 'd', open: 'q', action: 'a', point: 'p' };
const NAME = { d: 'Decided', q: 'Open question', a: 'Action', p: 'Point' };
const MARK = {
  d: '<rect x="1" y="1" width="26" height="26" rx="2" fill="currentColor"/><path d="M7.5 14.5l4.2 4.2 8.8-9.4" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>',
  q: '<circle cx="14" cy="14" r="12" fill="#fff" stroke="currentColor" stroke-width="3"/><path d="M10.6 11.2a3.5 3.5 0 1 1 5.3 3c-1.2.7-1.9 1.4-1.9 2.6v.6" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"/><circle cx="14" cy="21" r="1.7" fill="currentColor"/>',
  a: '<path d="M3 14h20M16 7l7 7-7 7" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>',
  p: '<circle cx="14" cy="14" r="6" fill="currentColor"/>',
};
const BACK_PATH = '<path d="M27 8v7a5 5 0 0 1-5 5H7M13 13l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>';
const LINK_PATH = '<path d="M3 12h18M8 7l-5 5 5 5M16 7l5 5-5 5" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>';

/** A marker. On the map it is named, so a screen reader hears the kind; in
 *  the legend it is decoration next to its own word. */
function marker(k, { named = true } = {}) {
  const a11y = named ? `role="img" aria-label="${NAME[k]}"` : 'aria-hidden="true"';
  return `<svg class="mk mk-${k}" viewBox="0 0 28 28" ${a11y}>${MARK[k]}</svg>`;
}

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---- Time --------------------------------------------------------------------

/** A clock time like 9:40, for a moment in epoch ms. */
function clockAt(ms) {
  const d = new Date(ms);
  const h = d.getHours() % 12 || 12;
  return `${h}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** The clock time of a minute of the meeting. */
function clock(min) {
  return current.startedAt ? clockAt(current.startedAt + min * 60000) : `${min} min`;
}

// ---- The model the renderer draws --------------------------------------------

/** Chapters, from subjects: every visit in order, with a visit right after a
 *  visit to the same subject folded into it (the server does this too). */
function chaptersOf(map) {
  const subjects = (map && Array.isArray(map.subjects) ? map.subjects : []).filter(
    (s) => s && s.id && s.title && Array.isArray(s.visits) && s.visits.length
  );
  const order = new Map(subjects.map((s, i) => [s.id, i]));
  const visits = [];
  for (const s of subjects) for (const m of s.visits) visits.push({ m: Number(m) || 0, s });
  visits.sort((a, b) => a.m - b.m || order.get(a.s.id) - order.get(b.s.id));
  const out = [];
  for (const v of visits) {
    if (out.length && out[out.length - 1].s.id === v.s.id) continue;
    out.push(v);
  }
  out.forEach((v, i) => {
    v.back = out.slice(0, i).some((u) => u.s.id === v.s.id);
    v.earlier = out.slice(i + 1).some((u) => u.s.id === v.s.id);
  });
  return { chapters: out, byId: new Map(subjects.map((s) => [s.id, s])) };
}

const RANK = { d: 0, a: 1, q: 2, p: 3 }; // what a chapter shows first
const KEEP = { d: 3, a: 2, q: 2, p: 1 }; // what survives longest when space runs out

function pointsOf(subject) {
  const pts = (Array.isArray(subject.points) ? subject.points : [])
    .filter((p) => p && p.text)
    .map((p) => ({
      k: KIND[p.kind] || 'p',
      t: String(p.text),
      s: p.short ? String(p.short) : '',
      who: p.who ? String(p.who) : '',
      link: p.link ? String(p.link) : '',
      m: Number(p.at) || 0,
    }));
  // At most three, the most important first, then back in the order said.
  return pts
    .sort((a, b) => RANK[a.k] - RANK[b.k] || b.m - a.m)
    .slice(0, 3)
    .sort((a, b) => a.m - b.m);
}

// ---- Drawing -----------------------------------------------------------------

function pointHTML(p, short, byId) {
  const linked = p.link && byId.get(p.link);
  const text = short && p.s ? p.s : p.t;
  return `<div class="pt">${marker(p.k)}<div>${p.who ? `<b>${esc(p.who)}:</b> ` : ''}${esc(text)}${
    linked
      ? `<span class="rel"><svg viewBox="0 0 24 24" aria-hidden="true">${LINK_PATH}</svg>links to ${esc(linked.title)}</span>`
      : ''
  }</div></div>`;
}

function timelineHTML(chapters, ptsFor, cur, shortened, folded, byId) {
  const fold = folded
    ? `<div class="folded">${folded} earlier part${folded === 1 ? '' : 's'} not shown</div>`
    : '';
  const rows = chapters
    .map((v, i) => {
      if (i < folded) return '';
      const pts = ptsFor(i);
      const cls = ['ch', i === cur ? 'cur' : '', pts.length ? '' : 'sm', v.earlier ? 'old' : '']
        .filter(Boolean)
        .join(' ');
      const back = v.back
        ? `<svg class="back" viewBox="0 0 32 32" role="img" aria-label="back to">${BACK_PATH}</svg>`
        : '';
      return `<div class="${cls}"><div class="when"><span class="tm${i === cur ? ' cur' : ''}">${clock(
        v.m
      )}</span></div><div class="body"><div class="ttl">${back}${esc(v.s.title)}</div>${pts
        .map((p) => pointHTML(p, shortened.has(p), byId))
        .join('')}</div><span class="dot"></span></div>`;
    })
    .join('');
  return `<div class="A"><div class="rail"></div>${fold}${rows}</div>`;
}

function legendHTML() {
  const it = (k, t) => `<span>${marker(k, { named: false })}${t}</span>`;
  // A plain dot is a point and needs no key.
  return `${it('d', 'Decided')}${it('q', 'Open')}${it('a', 'Action')}<span><svg class="back" viewBox="0 0 32 32" aria-hidden="true">${BACK_PATH}</svg>Again</span>`;
}

/**
 * Draw the timeline, then let the screen's height decide what earns a line.
 * Ported from the board the owner chose, where it was checked at 15, 45 and
 * 90 minutes; the folding of whole chapters is the extra step a two-hour
 * meeting needs.
 */
function drawMap(map) {
  const { chapters, byId } = chaptersOf(map);
  const cur = chapters.length - 1;
  const unitPts = chapters.map((v) => (v.earlier ? [] : pointsOf(v.s)));
  const hidden = new Set();
  const shortened = new Set();
  let folded = 0;
  const ptsFor = (i) => unitPts[i].filter((p) => !hidden.has(p));
  const draw = () => {
    els.inner.innerHTML = timelineHTML(chapters, ptsFor, cur, shortened, folded, byId);
  };
  const fits = () => els.inner.offsetHeight <= els.body.clientHeight;

  draw();
  if (fits()) return;

  // Out of room. First, write points shorter: the older ones, then the
  // current chapter's.
  const cands = [];
  unitPts.forEach((pts, i) => {
    if (i !== cur) pts.forEach((p) => cands.push(p));
  });
  cands.sort((a, b) => KEEP[a.k] - KEEP[b.k] || a.m - b.m);
  const curPts = unitPts[cur] || [];
  for (const p of cands.concat(curPts)) {
    if (fits()) break;
    if (p.s) {
      shortened.add(p);
      draw();
    }
  }
  // Then leave out what matters least, oldest first: points, then actions
  // and open questions. Never the current chapter's.
  for (const p of cands) {
    if (fits()) break;
    if (KEEP[p.k] === 3) continue;
    hidden.add(p);
    draw();
  }
  // Then decisions and old chapters, decisions last. A chapter at the top that
  // shows no decision folds away first: a grey line of title is worth less
  // than a decision. Only then does the oldest decision go, which leaves its
  // chapter free to fold in turn. (Without this a 90-minute meeting kept four
  // title-only lines and dropped two of its five decisions; how much fits
  // depends on the typeface, so the order has to protect them, not the room.)
  const chapterOf = (p) => unitPts.findIndex((u) => u.includes(p));
  const showsDecision = (i) => ptsFor(i).some((p) => p.k === 'd');
  const decisions = cands.filter((p) => KEEP[p.k] === 3);
  while (!fits()) {
    if (folded < cur && !showsDecision(folded)) {
      folded += 1;
    } else {
      const d = decisions.find((p) => !hidden.has(p) && chapterOf(p) >= folded);
      if (d) hidden.add(d);
      else if (folded < cur) folded += 1;
      else break;
    }
    draw();
  }
  // Give back what fits, most important first, and never a lesser point
  // while a decision is still out.
  for (const tier of [3, 2, 1]) {
    let missed = false;
    const back = [...hidden]
      .filter((p) => KEEP[p.k] === tier && chapterOf(p) >= folded)
      .sort((a, b) => b.m - a.m);
    for (const p of back) {
      hidden.delete(p);
      draw();
      if (!fits()) {
        hidden.add(p);
        draw();
        missed = true;
      }
    }
    if (missed) break;
  }
  // Then the oldest chapters, newest of them first, if they fit again.
  while (folded > 0) {
    folded -= 1;
    draw();
    if (!fits()) {
      folded += 1;
      draw();
      break;
    }
  }
  for (const tier of [3, 2, 1]) {
    let missed = false;
    for (const p of [...shortened].filter((q) => KEEP[q.k] === tier && !hidden.has(q)).sort((a, b) => b.m - a.m)) {
      shortened.delete(p);
      draw();
      if (!fits()) {
        shortened.add(p);
        draw();
        missed = true;
      }
    }
    if (missed) break;
  }
}

// ---- Render ------------------------------------------------------------------

function hasMap() {
  const m = current.map;
  return Boolean(m && Array.isArray(m.subjects) && m.subjects.length);
}

function renderHeader() {
  const { live, startedAt, map, nextRebuildAt, now } = current;
  if (live && startedAt) {
    els.elapsed.textContent = `${Math.max(0, Math.floor((Date.now() - startedAt) / 60000))} min`;
  } else {
    els.elapsed.textContent = hasMap() ? 'Ended' : '';
  }
  // How fresh the map is. With the Now line showing, its own "as of" says
  // what is current, and this line gives way to the map.
  const nowShown = showNow && now && now.gist;
  if (hasMap() && !nowShown) {
    const next = live && nextRebuildAt ? ` · next about ${clockAt(nextRebuildAt)}` : '';
    els.rebuilt.textContent = `Map up to ${clock(map.upTo || 0)}${next}`;
  } else {
    els.rebuilt.textContent = '';
  }
}

function renderStatus() {
  const status = current.status || {};
  // Quiet by default: this hangs in a meeting room. Only the states that mean
  // "this is not working" get a line — and only once there is a map to keep
  // showing; before that, the body says it.
  const loud = status.state === 'error' || status.state === 'off' || status.state === 'waiting';
  if (!loud || !status.message || !hasMap()) {
    els.status.hidden = true;
    els.status.textContent = '';
    return;
  }
  els.status.hidden = false;
  els.status.textContent = status.message;
  els.status.dataset.state = status.state;
  els.status.setAttribute('aria-live', status.state === 'waiting' ? 'off' : 'polite');
}

function emptyMessage() {
  const status = current.status || {};
  if (status.state === 'off' && status.message) return status.message;
  if (status.state === 'error' && status.message) return status.message;
  if (current.live) {
    if (status.state === 'asking') return 'Building the map…';
    if (current.nextRebuildAt) {
      return `Listening. The first map appears about ${clockAt(current.nextRebuildAt)}.`;
    }
    return 'Listening. The first map appears a few minutes in.';
  }
  return 'The map appears here during a recording with Live transcript on.';
}

function renderNow() {
  const now = current.now;
  els.col.dataset.now = showNow ? 'on' : 'off';
  if (!now || !now.gist) {
    els.now.hidden = true;
    return;
  }
  els.now.hidden = false;
  els.nowTitle.textContent = now.title ? `Now · ${now.title}` : 'Now';
  els.nowAt.textContent = `as of ${clock(Number(now.atMin) || 0)}`;
  els.nowGist.textContent = now.gist;
}

function fitStage() {
  const scale = window.innerWidth / DESIGN_WIDTH;
  els.stage.style.transform = `scale(${scale})`;
  els.stage.style.height = `${window.innerHeight / scale}px`;
}

function render() {
  fitStage();
  renderHeader();
  renderStatus();
  renderNow();
  const has = hasMap();
  els.empty.hidden = has;
  els.legend.innerHTML = has ? legendHTML() : '';
  if (has) {
    drawMap(current.map);
  } else {
    els.inner.innerHTML = '';
    els.empty.textContent = emptyMessage();
  }
}

function applyState(payload) {
  if (!payload) return;
  current = { ...current, ...payload };
  render();
}

// ---- Save as PNG ---------------------------------------------------------------

function suggestedName() {
  const d = new Date();
  const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `meeting-map-${stamp}.png`;
}

/** The main process captures the window itself: the map is HTML now, so the
 *  picture is exactly what the TV showed, with the window controls hidden. */
async function savePng() {
  document.body.classList.add('is-capturing');
  let shot;
  try {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    shot = await api.mapCapture();
  } finally {
    document.body.classList.remove('is-capturing');
  }
  if (!shot || !shot.png) throw new Error('the window could not be captured');
  const picked = await api.pickSavePath(suggestedName());
  if (!picked || !picked.filePath) return;
  await api.saveBinaryFile(picked.filePath, shot.png);
}

// ---- Controls ------------------------------------------------------------------

function stored(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v !== '0';
  } catch {
    return fallback;
  }
}

function remember(key, on) {
  try {
    localStorage.setItem(key, on ? '1' : '0');
  } catch {
    // Not worth failing a click over.
  }
}

function setPin(pinned, { persist = true } = {}) {
  els.pin.setAttribute('aria-pressed', pinned ? 'true' : 'false');
  els.pin.classList.toggle('is-on', pinned);
  els.pin.title = pinned
    ? 'Keep this window above other windows (on)'
    : 'Keep this window above other windows (off)';
  if (api.mapPin) api.mapPin(pinned);
  if (persist) remember(PIN_KEY, pinned);
}

function setNow(on, { persist = true } = {}) {
  showNow = on;
  els.nowToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
  els.nowToggle.classList.toggle('is-on', on);
  if (persist) remember(NOW_KEY, on);
}

function init() {
  if (!els.col || !els.inner) return;

  setPin(stored(PIN_KEY, true), { persist: false });
  els.pin.addEventListener('click', () => setPin(els.pin.getAttribute('aria-pressed') !== 'true'));

  setNow(stored(NOW_KEY, true), { persist: false });
  els.nowToggle.addEventListener('click', () => {
    setNow(!showNow);
    render();
  });

  els.save.addEventListener('click', async () => {
    try {
      await savePng();
    } catch (err) {
      current = {
        ...current,
        status: { state: 'error', message: `Could not save the map: ${err.message}` },
      };
      renderStatus();
    }
  });
  els.close.addEventListener('click', () => {
    if (api.mapClose) api.mapClose();
  });

  let pending = 0;
  window.addEventListener('resize', () => {
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(render);
  });
  // The fit measures text, so it is redone once the AHMC faces have loaded:
  // a column fitted in the fallback font is fitted for the wrong letters.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(render);
  // The elapsed minutes in the header move on their own.
  setInterval(renderHeader, 20000);

  if (api.onMapState) api.onMapState(applyState);
  // The pull: a window opened mid-meeting draws at once.
  if (api.getMap) {
    api
      .getMap()
      .then(applyState)
      .catch(() => {
        /* the push fills it in */
      });
  }
  render();
}

init();
