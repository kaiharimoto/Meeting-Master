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
// Then it FITS the column to the screen, because a TV cannot scroll (drawMap
// has the order and the reasons): older points are written shorter; then
// what matters least is left out, and the oldest chapters fold into one line
// as soon as they show nothing but a title; the current chapter's plain
// points go before older decisions (it always keeps one point), and
// decisions and open questions go last. Then what fits is given back, most
// important first
// — and while a decision or open question is still out, nothing lesser comes
// back, even if it would fit: an action shown where its decision is not says
// nothing was decided there. What stays out is counted on a line of its own.

import { startAwayBoard, relayout as relayoutAway } from './awayBoard.js';

const api = window.api || {};

const DESIGN_WIDTH = 576; // CSS px: the column on a 1920 px TV
const DESIGN_HEIGHT = 1080; // …and its height
const PIN_KEY = 'meetingmaster.map.pinned.v1';
const NOW_KEY = 'meetingmaster.map.now.v1';
// Room screen: who is away beside the map, as one 1920x1080 TV board.
const ROOM_KEY = 'notation.room.v1';
const ROOM_WIDTH = 1920;
// After the first hour the map takes the whole TV (the owner's call after the
// meeting of 2026-12-10): the meeting so far on the left, the subject being
// discussed now on the right. The TV screen page can turn it off ('0').
const FULL_KEY = 'notation.room.full.v1';
const FULL_AFTER_MIN = 60;
// The map alone (no tracker) on a landscape screen: the TV. It gets the
// whole-screen layout from the start (two timeline columns, the current
// subject on the right). A single column on a 16:9 TV left its right half
// empty — the owner's report of 2026-12-17. The laptop's own map window
// opens tall and narrow, so it keeps the single column.
const WIDE_ASPECT = 1.25;
const WIDE_MIN_PX = 1000;
// A Now line older than this reads as "Last heard", muted.
const STALE_NOW_MIN = 6;
// The main window's Text size and contrast (themeBoot.js has the contract).
const SCALE_KEY = 'meetingmaster.textscale.v1';
const CONTRAST_KEY = 'meetingmaster.contrast.v1';
const SCALES = [0.9, 1, 1.12, 1.25];

const els = {
  stage: document.getElementById('map-stage'),
  col: document.getElementById('map-col'),
  elapsed: document.getElementById('map-elapsed'),
  rebuilt: document.getElementById('map-rebuilt'),
  status: document.getElementById('map-status'),
  statusText: document.getElementById('map-status-text'),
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
  room: document.getElementById('map-room'),
  roomStage: document.getElementById('room-stage'),
  away: document.getElementById('away'),
  focus: document.getElementById('map-focus'),
};

let roomOn = false;
// The map alone on a landscape screen (see WIDE_ASPECT): laid out as the
// room's whole-screen map, without the tracker.
let wideOn = false;
// The whole-screen map: on from the first map after an hour, for the rest of
// that meeting. `fullFor` is the meeting it was turned on for.
let fullOn = false;
let fullFor = 0;

/** Does the map fit the room it has? In the column, by height; on the whole
 *  screen the timeline flows down two columns of a fixed height, and what
 *  does not fit makes a third, off to the right. */
function fitsNow() {
  if (fullOn) return els.inner.scrollWidth <= els.inner.clientWidth + 1;
  return els.inner.offsetHeight <= room();
}

let current = { map: null, now: null, status: null, live: false, startedAt: 0, nextRebuildAt: 0 };
let showNow = true;
// A message of the window's own (a failed save), shown on the status line
// for a while and then given back to the loop's status.
let notice = null;
// The first-map time the body has promised, per meeting: a quiet retry moves
// the loop's next ask later, and a promise that slips each time reads as a
// broken one. Kept at the earliest; once passed, "shortly".
let promised = { startedAt: 0, at: 0 };
const NOTICE_MS = 20000;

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
// What survives longest when space runs out. An open question ranks with the
// decisions: during the meeting, what is still open is as much the gist as
// what was settled, and the server already drops a question once answered.
// Ranked below them, an open question reached the TV in one 90-minute
// meeting in six (a 12-meeting simulation); level, in more than half, for a
// tenth of the decisions.
const KEEP = { d: 4, q: 4, a: 2, p: 1 };
// Decisions and open questions: what a chapter is worth keeping on screen for.
const TOP = 4;

function pointsOf(subject) {
  const pts = (Array.isArray(subject.points) ? subject.points : [])
    .filter((p) => p && p.text)
    .map((p) => ({
      k: KIND[p.kind] || 'p',
      t: String(p.text),
      // A "short" form no shorter than the text saves nothing, and the fit
      // would count on room it never frees.
      s: p.short && String(p.short).length < String(p.text).length ? String(p.short) : '',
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

// Titles before a name, never a name themselves: "Prof. Okafor" is not named
// by "Prof. Lee signs off", nor "Sister Okafor" by "Sister Mary runs the ward
// round". Only those of three letters or more: the shorter ones ("Dr", "Mr",
// "Ms", "Mx") never pass the length filter below.
const HONORIFICS = new Set([
  'mrs', 'miss', 'prof', 'sir', 'dame', 'doctor', 'professor', 'sister', 'matron', 'nurse',
]);

/** Does the text already name the person? "Tom: Tom covers Dec 25" says it twice. */
function names(text, who) {
  // The name is what comes before a comma or a bracket ("Ana, charge nurse",
  // "Tom (ED)"). The whole of it, or any capitalised word of it of three
  // letters or more that is not a title: "Tom Smith" is named by "Tom covers
  // the Dec 25 night" as much as "Tom" is. Never a role word: "Ana, charge
  // nurse" is NOT named by "Night nurse cover", and dropping her name there
  // left the point with no owner at all.
  const name = who.split(/[,(;]/)[0].trim() || who;
  const parts = [name, ...name.split(/\s+/)
    .map((w) => w.replace(/[^\p{L}'-]/gu, ''))
    .filter((w) => w.length >= 3 && /^\p{Lu}/u.test(w) && !HONORIFICS.has(w.toLowerCase()))];
  return parts.some((part) => {
    const re = new RegExp(`(^|[^\\p{L}])${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'iu');
    return re.test(text);
  });
}

function pointHTML(p, short, byId, { link = true, full = false } = {}) {
  const linked = link && p.link && byId.get(p.link);
  const text = short && p.s ? p.s : p.t;
  const who = p.who && !names(text, p.who) ? `<b>${esc(p.who)}:</b> ` : '';
  return `<div class="pt">${marker(p.k)}<div${full ? ' class="full"' : ''}>${who}${esc(text)}${
    linked
      ? `<span class="rel"><svg viewBox="0 0 24 24" aria-hidden="true">${LINK_PATH}</svg>links to ${esc(linked.title)}</span>`
      : ''
  }</div></div>`;
}

/**
 * The line that stands for the folded chapters. It says how many subjects and
 * when, and names the first and the last of them: the first is "which idea
 * came first", the last is the chapter that leads into what is still on
 * screen. That is the last folded CHAPTER, not the last new subject: when the
 * meeting went back to an earlier subject just before the fold ends, that
 * return is what leads on. The line is never clamped — the fit measures it
 * like everything else — so neither name is ever cut. Screen readers get the
 * full list.
 */
function foldHTML(chapters, folded, compact = 0) {
  if (!folded) return '';
  const titles = [...new Set(chapters.slice(0, folded).map((v) => v.s.title))];
  const span = `${clock(chapters[0].m)}–${clock(chapters[folded].m)}`;
  const n = titles.length;
  const first = chapters[0].s.title;
  const lastCh = chapters[folded - 1];
  const last = lastCh.back ? `back to ${lastCh.s.title}` : lastCh.s.title;
  // Compact, when the names would run past three lines: the first is the one
  // the room asked for ("which ideas came first"); the last is on screen
  // just below, or named by the back arrow there. Past three lines even so,
  // no names: when and how many.
  const shown = compact === 2
    ? ''
    : compact === 1
    ? `from ${first}`
    : folded === 1
      ? first
      : folded === 2
        ? `${first} · ${last}`
        : `${first} … ${last}`;
  const count = n === 1 ? '' : ` · ${n} subjects`;
  const spoken = `Earlier, ${span}, ${n === 1 ? 'one subject' : `${n} subjects`}: ${titles.join(', ')}.`;
  return (
    `<p class="folded"><span aria-hidden="true">Earlier, ${esc(span)}${esc(count)}${shown ? `: ${esc(shown)}` : ''}</span>` +
    `<span class="vh">${esc(spoken)}</span></p>`
  );
}

/**
 * What the fit left out, counted, so a map that had to drop something says
 * so: a bare chapter title must not read as "nothing came of this". Words as
 * in the key; a screen reader hears them in full.
 */
function unshownHTML(n) {
  const parts = [];
  const spoken = [];
  const say = (count, short, one, many) => {
    if (!count) return;
    parts.push(`${count} ${short}`);
    spoken.push(`${count} ${count === 1 ? one : many}`);
  };
  say(n.d, 'decided', 'decision', 'decisions');
  say(n.q, 'open', 'open question', 'open questions');
  say(n.a, n.a === 1 ? 'action' : 'actions', 'action', 'actions');
  if (!parts.length) return '';
  return (
    `<p class="unshown"><span aria-hidden="true">Not shown, to fit: ${esc(parts.join(' · '))}</span>` +
    `<span class="vh">Not shown on screen, to fit: ${esc(spoken.join(', '))}.</span></p>`
  );
}

/**
 * The folded chapters as the meeting's own stretches, one line each, named by
 * the map model (MapStretch, from v0.27.0): the oldest part of the meeting
 * stays in order at a glance instead of becoming one "Earlier" line. Each
 * line has its time span, how many subjects, and what was decided, left open
 * and handed out there. '' when the map has no stretches (an older home
 * server), and foldHTML's one line stands instead.
 */
function stretchHTML(chapters, folded, stretches, unitPts) {
  if (!folded || !Array.isArray(stretches) || !stretches.length) return '';
  const starts = stretches
    .filter((st) => st && st.name)
    .map((st) => ({ at: Number(st.at) || 0, name: String(st.name) }))
    .sort((a, b) => a.at - b.at);
  if (!starts.length) return '';
  const groups = [];
  for (let i = 0; i < folded; i += 1) {
    let k = 0;
    while (k + 1 < starts.length && starts[k + 1].at <= chapters[i].m) k += 1;
    const last = groups[groups.length - 1];
    if (last && last.k === k) last.members.push(i);
    else groups.push({ k, members: [i] });
  }
  const rows = groups.map(({ k, members }) => {
    const first = chapters[members[0]];
    const end = chapters[members[members.length - 1] + 1];
    const titles = [...new Set(members.map((i) => chapters[i].s.title))];
    const n = { d: 0, q: 0, a: 0 };
    members.forEach((i) => (unitPts[i] || []).forEach((p) => {
      if (p.k in n) n[p.k] += 1;
    }));
    const counts = ['d', 'q', 'a'].filter((x) => n[x])
      .map((x) => `<span class="sc">${marker(x)}${n[x]}</span>`).join('');
    const span = `${clock(first.m)}–${clock(end ? end.m : first.m)}`;
    const many = titles.length === 1 ? '1 subject' : `${titles.length} subjects`;
    return `<li class="ch str"><div class="when"><span class="tm">${clock(first.m)}</span></div>` +
      `<div class="body"><p class="sname">${esc(starts[k].name)}</p>` +
      `<p class="sspan"><span>${esc(span)} · ${esc(many)}</span>${counts}</p>` +
      `<span class="vh">${esc(titles.join(', '))}.</span></div><span class="dot" aria-hidden="true"></span></li>`;
  }).join('');
  return `<ol class="strs">${rows}</ol>`;
}

function timelineHTML(v) {
  const { chapters, ptsFor, cur, shortened, folded, byId, unlinked, loose, compactFold, unshown, stretched } = v;
  const fold = stretched || foldHTML(chapters, folded, compactFold);
  const rows = chapters
    .map((c, i) => {
      if (i < folded) return '';
      const pts = ptsFor(i);
      const cls = ['ch', i === cur ? 'cur' : '', pts.length ? '' : 'sm', c.earlier ? 'old' : '']
        .filter(Boolean)
        .join(' ');
      // The highlighted time says "current" to the eye; this says it to a
      // screen reader.
      const curAttr = i === cur ? ' aria-current="true"' : '';
      const back = c.back
        ? `<svg class="back" viewBox="0 0 32 32" role="img" aria-label="back to">${BACK_PATH}</svg>`
        : '';
      return `<li class="${cls}"${curAttr}><div class="when"><span class="tm${i === cur ? ' cur' : ''}">${clock(
        c.m
      )}</span></div><div class="body"><h2 class="ttl${loose.has(`t${i}`) ? ' full' : ''}">${back}${esc(c.s.title)}</h2>${pts
        .map((p) => pointHTML(p, shortened.has(p), byId, { link: !unlinked.has(p), full: loose.has(p) }))
        .join('')}</div><span class="dot" aria-hidden="true"></span></li>`;
    })
    .join('');
  return `<div class="A"><div class="rail" aria-hidden="true"></div>${fold}<ol class="chs">${rows}</ol>${unshownHTML(unshown)}</div>`;
}

/**
 * The key, for the marks actually on screen after the fit: a key entry for a
 * mark nobody can see sends the eye looking for it. A plain dot is a point
 * and needs no key. The back arrow's word is the one a screen reader hears
 * on the map ("back to").
 */
function legendHTML(root) {
  const it = (k, t) => `<span>${marker(k, { named: false })}${t}</span>`;
  const drawn = (sel) => Boolean(root && root.querySelector(sel));
  let html = '';
  if (drawn('.pt > .mk-d')) html += it('d', 'Decided');
  if (drawn('.pt > .mk-q')) html += it('q', 'Open');
  if (drawn('.pt > .mk-a')) html += it('a', 'Action');
  if (drawn('.ttl .back')) {
    html += `<span><svg class="back" viewBox="0 0 32 32" aria-hidden="true">${BACK_PATH}</svg>Back to</span>`;
  }
  return html;
}

/** Every key entry there could be: the room the fit leaves for the key. */
function fullLegendHTML() {
  const it = (k, t) => `<span>${marker(k, { named: false })}${t}</span>`;
  return `${it('d', 'Decided')}${it('q', 'Open')}${it('a', 'Action')}<span><svg class="back" viewBox="0 0 32 32" aria-hidden="true">${BACK_PATH}</svg>Back to</span>`;
}

/**
 * Draw the timeline, then let the screen's height decide what earns a line.
 * Ported from the board the owner chose, where it was checked at 15, 45 and
 * 90 minutes; the folding of whole chapters is the extra step a two-hour
 * meeting needs.
 *
 * What gives way, first to last:
 *   1. Older points are written in their short form, then the current ones.
 *   2. Plain points are left out, oldest first.
 *   3. Actions, oldest first — but a chapter at the top that shows nothing
 *      but its title folds away before any of them goes. A grey line of title
 *      is worth less than who is doing what. Then the current chapter's
 *      plain points, keeping its most important point (a plain one only when
 *      it has nothing weightier).
 *   4. Decisions and open questions, oldest first, and with them the
 *      chapters they leave bare.
 *   5. Only if the current chapter alone is taller than the screen: first its
 *      "links to" notes, then its own points, keeping one; then every line is
 *      clamped, and lines are given back one by one, its title first.
 * The give-back undoes this in reverse: decisions and open questions, then
 * the folded chapters that hold them (with them — a chapter brought back
 * without what it decided would say nothing was decided there), then
 * actions, then bare chapters, then points, then links, then the full
 * wording. Whatever is still left out is counted on a line of its own.
 */
function drawMap(map, held = null) {
  const { chapters, byId } = chaptersOf(map);
  const cur = chapters.length - 1;
  const unitPts = chapters.map((v) => (v.earlier ? [] : pointsOf(v.s)));
  const home = new Map();
  unitPts.forEach((pts, i) => pts.forEach((p) => home.set(p, i)));
  const hidden = new Set();
  const shortened = new Set();
  const unlinked = new Set(); // points drawn without their "links to" note
  const loose = new Set(); // in tight mode, lines given back their full length
  let folded = 0;
  let tight = false;
  // A fit is kept between rebuilds (render): points are named by place, which
  // the same map always gives the same.
  const keyOf = (p) => `${home.get(p)}:${unitPts[home.get(p)].indexOf(p)}`;
  const byKey = new Map();
  unitPts.forEach((pts, i) => pts.forEach((p, j) => byKey.set(`${i}:${j}`, p)));
  const plan = () => ({
    hidden: [...hidden].map(keyOf),
    shortened: [...shortened].map(keyOf),
    unlinked: [...unlinked].map(keyOf),
    loose: [...loose].map((x) => (typeof x === 'string' ? x : `p${keyOf(x)}`)),
    folded,
    tight,
  });
  const ptsFor = (i) => unitPts[i].filter((p) => !hidden.has(p));
  // The stretch lines count what their chapters held; the "Not shown" line
  // then counts only what was left out of chapters still on screen.
  const stretched = () => stretchHTML(chapters, folded, map && map.stretches, unitPts);
  const unshown = (lines) => {
    const n = { d: 0, q: 0, a: 0 };
    unitPts.forEach((pts, i) =>
      pts.forEach((p) => {
        if (p.k in n && (i < folded ? !lines : hidden.has(p))) n[p.k] += 1;
      })
    );
    return n;
  };
  const draw = () => {
    const lines = stretched();
    const view = { chapters, ptsFor, cur, shortened, folded, byId, unlinked, loose, compactFold: 0, unshown: unshown(lines), stretched: lines };
    els.inner.innerHTML = timelineHTML(view);
    els.inner.classList.toggle('tight', tight);
    // Long titles ran the fold line to six lines of the smallest type, room
    // that came out of decisions. Past three lines it names only the first
    // subject: three is what first-and-last takes on the TV's column.
    const tooLong = () => {
      const fold = els.inner.querySelector('.folded');
      return fold && fold.offsetHeight > 3.5 * parseFloat(getComputedStyle(fold).lineHeight);
    };
    for (let level = 1; level <= 2 && !lines && tooLong(); level += 1) {
      els.inner.innerHTML = timelineHTML({ ...view, compactFold: level });
    }
  };
  const fits = fitsNow;
  if (held) {
    // The fit already made for this map, drawn again as it was.
    const put = (set, keys) => keys.forEach((k) => byKey.has(k) && set.add(byKey.get(k)));
    put(hidden, held.hidden);
    put(shortened, held.shortened);
    put(unlinked, held.unlinked);
    held.loose.forEach((x) => (x.startsWith('p') ? byKey.has(x.slice(1)) && loose.add(byKey.get(x.slice(1))) : loose.add(x)));
    folded = held.folded;
    tight = held.tight;
    draw();
    return plan();
  }
  /** Make a change; keep it if the column still fits, else undo it. */
  const attempt = (change, undo) => {
    change();
    draw();
    if (fits()) return true;
    undo();
    draw();
    return false;
  };
  const visible = (p) => home.get(p) >= folded;
  const hiddenOf = (tier) =>
    [...hidden].filter((p) => KEEP[p.k] === tier && visible(p)).sort((a, b) => b.m - a.m);

  draw();
  if (fits()) return plan();

  // The older chapters' points, least important and oldest first.
  const older = [];
  unitPts.forEach((pts, i) => {
    if (i !== cur) older.push(...pts);
  });
  older.sort((a, b) => KEEP[a.k] - KEEP[b.k] || a.m - b.m);
  const curPts = unitPts[cur] || [];

  // 1. Shorter wording.
  for (const p of older.concat(curPts)) {
    if (fits()) break;
    if (p.s) {
      shortened.add(p);
      draw();
    }
  }
  // 2 and 3. Older plain points, then older actions; a bare chapter at the
  // top folds before the next of these goes. (Open questions rank with
  // decisions, step 4.)
  const foldBare = () => {
    while (!fits() && folded < cur && ptsFor(folded).length === 0) {
      folded += 1;
      draw();
    }
  };
  for (const tier of [1, 2]) {
    for (const p of older.filter((q) => KEEP[q.k] === tier)) {
      if (tier === 2) foldBare();
      if (fits()) break;
      if (!visible(p)) continue;
      hidden.add(p);
      draw();
    }
  }
  foldBare();
  // The current chapter's plain points, all but the one it always keeps: a
  // figure said just now is worth less than a decision said an hour ago.
  const curKeep = [...curPts].sort((a, b) => KEEP[a.k] - KEEP[b.k] || a.m - b.m).at(-1);
  for (const p of curPts) {
    if (fits()) break;
    if (KEEP[p.k] !== 1 || p === curKeep) continue;
    hidden.add(p);
    draw();
  }
  // 4. Decisions and open questions, oldest first. A chapter at the top
  // that shows neither folds away before the next goes; once they are gone a
  // chapter folds in turn. (Without this a 90-minute meeting kept four
  // title-only lines and dropped two of its five decisions; how much fits
  // depends on the typeface, so the order has to protect them, not the room.)
  const showsTop = (i) => ptsFor(i).some((p) => KEEP[p.k] >= TOP);
  const top = older.filter((p) => KEEP[p.k] >= TOP);
  while (!fits()) {
    if (folded < cur && !showsTop(folded)) {
      folded += 1;
    } else {
      const d = top.find((p) => !hidden.has(p) && visible(p));
      if (d) hidden.add(d);
      else if (folded < cur) folded += 1;
      else break;
    }
    draw();
  }
  // 5. Last resort, when the current chapter alone is taller than the screen
  // (a large Text size, long points, a status line): its points go too,
  // least important first, and finally every line is clamped. A TV cannot
  // scroll, and a column cut off mid-line is worse than one that left a point
  // out. One point always stays: the newest of the most important. A current
  // subject with no points says nothing about what is being settled now, and
  // if that one point does not fit whole, the clamp below shortens it.
  const curHide = [...curPts].sort((a, b) => KEEP[a.k] - KEEP[b.k] || a.m - b.m);
  if (!fits()) {
    // Its "links to" notes first: a connection is worth less than the point
    // it hangs from.
    for (const p of curHide) {
      if (fits()) break;
      if (p.link && byId.get(p.link)) {
        unlinked.add(p);
        draw();
      }
    }
  }
  if (!fits()) {
    const keep = curHide.at(-1);
    for (const p of curHide) {
      if (fits()) break;
      if (p === keep) continue;
      hidden.add(p);
      draw();
    }
  }
  /** In tight mode, give lines back their full length one at a time: the
   *  current title, then the current points, most important first, then the
   *  rest. A clamp only where there is no room, never across the board. */
  const loosen = () => {
    if (!tight) return;
    const byWorth = (a, b) => KEEP[b.k] - KEEP[a.k] || b.m - a.m;
    const order = [`t${cur}`, ...ptsFor(cur).sort(byWorth)];
    for (let i = cur - 1; i >= folded; i -= 1) order.push(...ptsFor(i).sort(byWorth), `t${i}`);
    for (const x of order) {
      if (!loose.has(x)) attempt(() => loose.add(x), () => loose.delete(x));
    }
  };
  if (!fits()) {
    tight = true;
    draw();
  }

  // ---- The give-back, most important first --------------------------------
  /** Give back what fits, newest first; true if something did not. */
  const giveBack = (pts) => {
    let missed = false;
    for (const p of pts) {
      if (!attempt(() => hidden.delete(p), () => hidden.add(p))) missed = true;
    }
    return missed;
  };
  /** Unfold the newest folded chapter, bringing back its points of these
   *  tiers with it. */
  const unfoldOne = (tiers) => {
    const i = folded - 1;
    const back = unitPts[i].filter((p) => hidden.has(p) && tiers.includes(KEEP[p.k]));
    return attempt(
      () => {
        folded = i;
        back.forEach((p) => hidden.delete(p));
      },
      () => {
        folded = i + 1;
        back.forEach((p) => hidden.add(p));
      }
    );
  };
  const holdsTop = (i) => unitPts[i].some((p) => KEEP[p.k] >= TOP);
  /**
   * When points of a tier did not all fit back: fold the bare titles at the
   * top of the screen ONE AT A TIME (a bare title is worth less than a
   * decision, an action or a question, and the fold line still names the last
   * of them), trying that tier again after each. Titles folded after the last
   * one that brought something back come back: they bought nothing. True if
   * something of the tier is still out.
   *
   * One at a time because the run of bare titles can reach the very chapter
   * whose decision is out (it shows nothing, so it is bare): folding the whole
   * run hid the decision it was meant to bring back, the fold was undone,
   * and a 90-minute map kept four empty titles over one decision of four.
   */
  const foldBareFor = (tier) => {
    let kept = folded;
    while (folded < cur && ptsFor(folded).length === 0 && hiddenOf(tier).length > 0) {
      folded += 1;
      draw();
      const before = hidden.size;
      giveBack(hiddenOf(tier));
      if (hidden.size < before) kept = folded;
    }
    if (folded !== kept) {
      folded = kept;
      draw();
    }
    // Counted after the revert, so a decision in a chapter the fold took in
    // and gave back again is still counted as out.
    return hiddenOf(tier).length > 0;
  };
  const restore = () => {
    // Decisions and open questions first. While one is still out, nothing
    // lesser comes back: a chapter showing an action but not its decision
    // misleads.
    if (giveBack(hiddenOf(TOP)) && foldBareFor(TOP)) return;
    // Then folded chapters that hold decisions or open questions, with them —
    // and with any bare chapters between them and the screen, since a fold
    // only opens from its end.
    while (folded > 0) {
      let to = folded - 1;
      while (to > 0 && !holdsTop(to)) to -= 1;
      if (!holdsTop(to)) break;
      const from = folded;
      while (folded > to && unfoldOne([TOP]));
      if (folded > to) {
        // Not all the way to the decisions: bare titles alone are not worth
        // the room yet, so they fold again.
        folded = from;
        for (const p of unitPts.slice(to, from).flat()) if (KEEP[p.k] >= TOP) hidden.add(p);
        draw();
        break;
      }
    }
    // Then actions.
    if (giveBack(hiddenOf(2)) && foldBareFor(2)) return;
    // Then the rest of the folded chapters, each with everything above
    // points. One that cannot bring its actions stays folded — unless it holds
    // a decision or open question, which outranks everything still out; then
    // it comes back with those, and the unfolding stops there.
    while (folded > 0 && unfoldOne([TOP, 2]));
    if (folded > 0 && holdsTop(folded - 1) && unfoldOne([TOP])) return;
    // Then points.
    giveBack(hiddenOf(1));
  };
  loosen();
  restore();
  // Then the current chapter's links, and the full wording, in whatever room
  // is left; then any clamped line that now fits whole.
  for (const p of [...unlinked]) attempt(() => unlinked.delete(p), () => unlinked.add(p));
  for (const tier of [TOP, 2, 1]) {
    let missed = false;
    for (const p of [...shortened].filter((q) => KEEP[q.k] === tier && !hidden.has(q)).sort((a, b) => b.m - a.m)) {
      if (!attempt(() => shortened.delete(p), () => shortened.add(p))) missed = true;
    }
    if (missed) break;
  }
  loosen();
  return plan();
}

// ---- Render ------------------------------------------------------------------

function hasMap() {
  const m = current.map;
  return Boolean(m && Array.isArray(m.subjects) && m.subjects.length);
}

// Live transcription gave up during the meeting: now, or before the meeting
// ended. Either way the map is not the whole meeting.
function stoppedEarly() {
  const status = current.status || {};
  return status.state === 'lost' || (status.state === 'stopped' && Boolean(status.early));
}

function renderHeader() {
  const { live, startedAt, map, nextRebuildAt, now } = current;
  const lost = stoppedEarly();
  if (live && startedAt) {
    els.elapsed.textContent = `${Math.max(0, Math.floor((Date.now() - startedAt) / 60000))} min`;
  } else if (hasMap()) {
    // Live transcription giving up is not the meeting ending: the meeting
    // goes on, only the map has stopped.
    els.elapsed.textContent = lost ? 'Map stopped' : 'Ended';
  } else {
    els.elapsed.textContent = '';
  }
  // How fresh the map is. With the Now line showing, its own "as of" says
  // what is current, and this line gives way to the map — until the meeting
  // ends: then it says how far the map got, because the last minutes may
  // not be on it.
  const nowShown = showNow && now && now.gist;
  if (hasMap() && (!nowShown || !live)) {
    // A time already past (a rebuild in flight, slow through Google Drive)
    // reads as a promise broken; it says what is happening instead.
    let next = '';
    if (live && nextRebuildAt > Date.now()) next = ` · next about ${clockAt(nextRebuildAt)}`;
    else if (live && (current.status || {}).state === 'asking') next = ' · updating now';
    // Stopped, with the minutes since the last rebuild still on their way.
    else if (!live && (current.status || {}).closing) next = ' · adding the last minutes';
    els.rebuilt.textContent = `Map up to ${clock(map.upTo || 0)}${next}`;
  } else {
    els.rebuilt.textContent = '';
  }
}

function renderStatus() {
  const status = notice && Date.now() < notice.until ? notice : current.status || {};
  // Quiet by default: this hangs in a meeting room. Only the states that mean
  // "this is not working" get a line — and only once there is a map to keep
  // showing; before that, the body says it.
  // So is a meeting that ended after the map had stopped, or whose last
  // minutes could not be added (`short`): "Ended" alone would read as a map
  // of the whole meeting.
  const loud = ['error', 'off', 'waiting', 'lost'].includes(status.state) ||
    (status.state === 'stopped' && Boolean(status.early || status.short));
  // The element is a permanent live region (map.html) and only its text
  // changes: unhiding a region and filling it in the same task is not
  // reliably announced. Empty, CSS takes it out of the layout.
  // A notice (a failed save) is an answer to something someone just did, so
  // it shows with or without a map.
  const shown = status === notice || (loud && hasMap());
  const text = shown && status.message ? status.message : '';
  if (els.statusText.textContent !== text) els.statusText.textContent = text;
  els.status.dataset.state = text ? status.state : '';
}

function emptyMessage() {
  const status = current.status || {};
  if (['off', 'error', 'lost', 'waiting', 'stopped'].includes(status.state) && status.message) return status.message;
  if (current.live) {
    if (status.state === 'asking') return 'Building the map…';
    if (promised.startedAt !== current.startedAt) promised = { startedAt: current.startedAt, at: 0 };
    if (current.nextRebuildAt && (!promised.at || current.nextRebuildAt < promised.at)) {
      promised.at = current.nextRebuildAt;
    }
    // A time already past would read as a promise broken.
    if (promised.at > Date.now()) {
      return `Listening. The first map appears about ${clockAt(promised.at)}.`;
    }
    return promised.at
      ? 'Listening. The first map appears shortly.'
      : 'Listening. The first map appears a few minutes in.';
  }
  return 'The map appears here during a recording with Live transcript on.';
}

/**
 * The whole screen's right-hand side: the subject being discussed now, large,
 * with every point the map holds for it written out in full. The timeline on
 * the left leaves that chapter out (CSS), so it is said once.
 */
function renderFocus() {
  if (!els.focus) return;
  const { chapters, byId } = chaptersOf(current.map);
  const c = fullOn ? chapters[chapters.length - 1] : null;
  els.focus.hidden = !c;
  if (!c) {
    els.focus.innerHTML = '';
    return;
  }
  const others = chapters.filter((v) => v.s.id === c.s.id && v !== c).map((v) => clock(v.m));
  const back = c.back
    ? `<svg class="back" viewBox="0 0 32 32" role="img" aria-label="back to">${BACK_PATH}</svg>`
    : '';
  els.focus.innerHTML =
    `<p class="fk">Discussing since ${esc(clock(c.m))}</p>` +
    `<h2 class="ft">${back}${esc(c.s.title)}</h2>` +
    (others.length ? `<p class="fa">Also at ${esc(others.join(', '))}</p>` : '') +
    pointsOf(c.s).map((p) => pointHTML(p, false, byId)).join('');
}

/** Turn the whole-screen map on once the meeting is an hour old, with a new
 *  map (so the screen changes once, with the map), or at most five minutes
 *  later if no map arrives. Off again for a new meeting or with the room. */
function decideFull({ withMap = false } = {}) {
  let want = false;
  try {
    want = localStorage.getItem(FULL_KEY) !== '0';
  } catch {
    want = true;
  }
  const started = current.startedAt;
  wideOn = !roomOn && window.innerWidth >= WIDE_MIN_PX &&
    window.innerWidth / Math.max(1, window.innerHeight) >= WIDE_ASPECT;
  // The stage and the whole-screen styles are the room's; the tracker
  // itself stays hidden while `full` is on.
  document.body.classList.toggle('room', roomOn || wideOn);
  if (wideOn) {
    fullOn = true;
  } else if (!roomOn || !want || !started) {
    fullOn = false;
  } else if (fullFor !== started) {
    fullOn = false;
    // Only during the meeting: a map from a meeting that has ended stays as
    // it was left.
    const age = (Date.now() - started) / 60000;
    if (current.live && hasMap() && (age >= FULL_AFTER_MIN + 5 || (withMap && age >= FULL_AFTER_MIN))) {
      fullOn = true;
      fullFor = started;
    }
  } else {
    fullOn = true;
  }
  document.body.classList.toggle('full', fullOn);
}

function renderNow() {
  const now = current.now;
  els.col.dataset.now = showNow ? 'on' : 'off';
  if (!now || !now.gist) {
    els.now.hidden = true;
    return;
  }
  els.now.hidden = false;
  // After the meeting it is the last thing discussed, not "now"; and a line
  // the loop has not refreshed for a while (the server failing, or a long
  // silence) stops looking like the present.
  const at = Number(now.atMin) || 0;
  const elapsed = current.startedAt ? (Date.now() - current.startedAt) / 60000 : at;
  // Live transcription stopping is not the meeting ending: the meeting goes
  // on, and this is only the last thing the map heard.
  const lost = stoppedEarly();
  const ended = !current.live && !lost;
  const stale = ended || lost || elapsed - at > STALE_NOW_MIN;
  // "Last heard", not "Earlier": the folded line at the top of the map
  // already says Earlier, and means something else.
  const label = ended ? 'Last discussed' : stale ? 'Last heard' : 'Now';
  // The map highlights its newest chapter. When the talk has gone back to an
  // earlier subject the map has not caught up with yet, say so: otherwise
  // the line and the highlight name two different subjects with no reason.
  // Only when the line is NEWER than what it is compared with: a line from
  // minute 81 under a map whose last chapter starts at 82 is not the room
  // going back, just a line older than the rebuild (the Now ask can be
  // skipped while a rebuild holds the GPU).
  const { chapters } = chaptersOf(current.map);
  const last = chapters[chapters.length - 1];
  const back = now.subject && last && at >= last.m && last.s.id !== now.subject &&
    chapters.some((c) => c.s.id === now.subject);
  // A subject the map has not caught up with yet (the server names no map
  // subject for it): say it is new, or the line and the highlighted chapter
  // name two different subjects for up to ten minutes with no reason. Not
  // when the map was built after the line: it has caught up, perhaps under
  // another title.
  const fresh = !now.subject && chapters.length > 0 && !stale &&
    at >= (Number(current.map.upTo) || 0) &&
    !chapters.some((c) => c.s.title.toLowerCase() === String(now.title || '').toLowerCase());
  let title = now.title || '';
  if (title && back) title = `back to ${title}`;
  else if (title && fresh) title = `new: ${title}`;
  els.nowTitle.textContent = title ? `${label} · ${title}` : label;
  els.nowAt.textContent = `as of ${clock(at)}`;
  els.nowGist.textContent = now.gist;
  if (stale) els.now.dataset.stale = ended ? 'ended' : 'old';
  else delete els.now.dataset.stale;
}

/**
 * Scale the TV column to the window. By the SMALLER of the two ratios, so a
 * window wider than the TV's 576:1080 gets longer lines rather than taller
 * type — scaling by width alone made a wide window show less of the meeting
 * the bigger it got.
 */
function fitStage() {
  if (roomOn || wideOn) {
    // The whole room is one stage at the TV's real size: the map column keeps
    // its 576 px and the Away board takes the rest. A screen wider than 16:9
    // gives the board longer rows; a narrower one, a shorter calendar.
    const s = Math.min(window.innerWidth / ROOM_WIDTH, window.innerHeight / DESIGN_HEIGHT);
    els.stage.style.transform = '';
    els.stage.style.width = '';
    els.stage.style.height = '';
    els.roomStage.style.transform = `scale(${s})`;
    els.roomStage.style.width = `${window.innerWidth / s}px`;
    els.roomStage.style.height = `${window.innerHeight / s}px`;
    return;
  }
  if (els.roomStage) {
    els.roomStage.style.transform = '';
    els.roomStage.style.width = '';
    els.roomStage.style.height = '';
  }
  const scale = Math.min(window.innerWidth / DESIGN_WIDTH, window.innerHeight / DESIGN_HEIGHT);
  els.stage.style.transform = `scale(${scale})`;
  els.stage.style.width = `${window.innerWidth / scale}px`;
  els.stage.style.height = `${window.innerHeight / scale}px`;
}

/**
 * Fit the map and its key together. The key lists only the marks on screen,
 * but which marks make it depends on the room the key leaves. So: fit with
 * room for the whole key, shrink the key to what was drawn, and fit again in
 * the room that freed — at a large Text size the whole key is a second row,
 * which is a decision's worth of room. If the second fit draws a mark the
 * smaller key lacks and the column no longer fits with it, the first fit
 * stands; it is known to fit.
 */
function fitWithKey(map) {
  const fits = fitsNow;
  let plan = drawMap(map);
  const first = legendHTML(els.inner);
  els.legend.innerHTML = first;
  plan = drawMap(map);
  const second = legendHTML(els.inner);
  if (second === first) return { plan, legend: first };
  els.legend.innerHTML = second;
  if (fits()) return { plan, legend: second };
  els.legend.innerHTML = fullLegendHTML();
  plan = drawMap(map);
  const third = legendHTML(els.inner);
  els.legend.innerHTML = third;
  return { plan, legend: third };
}

// ---- Holding still -------------------------------------------------------------
//
// Between rebuilds nothing on the map moves (the board's promise). The fit
// measures the room left under the header and above the Now line, and that
// room changes every couple of minutes — a longer Now line, a status line
// coming and going — so fitting afresh on each of those swapped decisions in
// and out of the screen while the map itself had not changed. So a fit is
// kept until the map, the window, the Text size, the contrast or the faces
// change, and is only redone when what it shows would no longer fit.
//
// A fit made afresh sets aside room for the tallest Now line this meeting
// has had, so a Now line moves the map only the first time one that tall
// arrives — once or twice a meeting — and never back. Room set aside for a
// Now line taller than any yet (three gist lines, say) would hold still from
// the start, but it was room taken from decisions in every meeting, to spare
// a move most meetings make once.

let reserve = 0; // px the fit sets aside below what it measures
let held = null; // { key, plan, legend }
let tallest = { key: '', px: 0 }; // the tallest Now line in this frame

function room() {
  return els.body.clientHeight - reserve;
}

/** Everything but the map and the lines around it: a change here is a new
 *  fit, and a new count of the tallest Now line. */
function frameKey() {
  const root = document.documentElement;
  return JSON.stringify([
    window.innerWidth,
    window.innerHeight,
    root.style.getPropertyValue('--fs-scale'),
    root.dataset.contrast || '',
    document.fonts ? document.fonts.status : '',
    showNow,
    current.startedAt,
    roomOn,
    wideOn,
    fullOn,
  ]);
}

function fitHeld(map) {
  const frame = frameKey();
  const key = JSON.stringify([frame, map]);
  const nowPx = els.now.hidden ? 0 : els.now.offsetHeight;
  if (tallest.key !== frame) tallest = { key: frame, px: 0 };
  tallest.px = Math.max(tallest.px, nowPx);
  if (held && held.key === key) {
    els.legend.innerHTML = held.legend;
    reserve = 0;
    drawMap(map, held.plan);
    if (fitsNow()) return;
  }
  // The Now line spans the foot of the whole screen, below both halves: no
  // room to set aside in the timeline's height there.
  reserve = current.live && !fullOn ? tallest.px - nowPx : 0;
  const fitted = fitWithKey(map);
  reserve = 0;
  held = { key, ...fitted };
}

function render() {
  decideFull();
  fitStage();
  if (roomOn && !fullOn) relayoutAway();
  renderFocus();
  renderHeader();
  renderStatus();
  renderNow();
  const has = hasMap();
  els.empty.hidden = has;
  els.legend.innerHTML = has ? fullLegendHTML() : '';
  if (has) {
    fitHeld(current.map);
  } else {
    held = null;
    els.inner.innerHTML = '';
    // A live region: rewriting the same words would say them again.
    const message = emptyMessage();
    if (els.empty.textContent !== message) els.empty.textContent = message;
  }
}

function applyState(payload) {
  if (!payload) return;
  const newMap = payload.map && payload.map !== current.map;
  current = { ...current, ...payload };
  if (newMap) decideFull({ withMap: true });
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

/** A failed save, in words for the room rather than the file system's. */
function saveFailure(err) {
  const raw = String((err && err.message) || err || '');
  if (/EACCES|EPERM|EROFS/.test(raw)) return 'Could not save the map there: that folder does not allow it. Choose another folder.';
  if (/ENOSPC/.test(raw)) return 'Could not save the map: the disk is full.';
  if (/ENOENT/.test(raw)) return 'Could not save the map: that folder no longer exists. Choose another folder.';
  if (/captured/.test(raw)) return 'Could not save the map: the window could not be captured.';
  return 'Could not save the map. Try again, or choose another folder.';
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
  // Off is a setting, not just a hidden strip: the main process stops asking
  // the home server for the line, which frees the GPU for the map itself.
  if (api.mapNowWanted) api.mapNowWanted(on);
  if (persist) remember(NOW_KEY, on);
}

/** Room layout (who is away beside the map) on or off. With `screen`, the
 *  map's own button, the main process also puts the window full screen on
 *  the TV (the largest display), or brings it back. The operator's TV panel
 *  sets the two separately. */
function setRoom(on, { persist = true, screen = false } = {}) {
  roomOn = Boolean(on);
  document.body.classList.toggle('room', roomOn);
  if (els.room) {
    els.room.setAttribute('aria-pressed', roomOn ? 'true' : 'false');
    els.room.classList.toggle('is-on', roomOn);
  }
  if (persist) remember(ROOM_KEY, roomOn);
  if (screen && api.mapRoom) api.mapRoom(roomOn).catch(() => {});
}

/** The same reading of the two settings as themeBoot.js. */
function applyAppearance() {
  const root = document.documentElement;
  let contrast = null;
  let scale = NaN;
  try {
    contrast = localStorage.getItem(CONTRAST_KEY);
    scale = parseFloat(localStorage.getItem(SCALE_KEY));
  } catch {
    // Unavailable storage: keep what themeBoot set.
    return;
  }
  if (contrast === 'high') root.dataset.contrast = 'high';
  else delete root.dataset.contrast;
  if (SCALES.includes(scale) && scale !== 1) root.style.setProperty('--fs-scale', String(scale));
  else root.style.removeProperty('--fs-scale');
}

function init() {
  if (!els.col || !els.inner) return;

  setPin(stored(PIN_KEY, true), { persist: false });
  els.pin.addEventListener('click', () => setPin(els.pin.getAttribute('aria-pressed') !== 'true'));

  setNow(stored(NOW_KEY, true), { persist: false });

  if (els.away) startAwayBoard(els.away);
  setRoom(stored(ROOM_KEY, false), { persist: false });
  if (els.room) {
    els.room.addEventListener('click', () => {
      setRoom(!roomOn, { screen: true });
      render();
    });
  }
  // Esc leaves full screen, as it does anywhere; the layout stays as chosen.
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && api.mapScreen) api.mapScreen({ fullscreen: false }).catch(() => {});
  });
  els.nowToggle.addEventListener('click', () => {
    setNow(!showNow);
    render();
  });

  els.save.addEventListener('click', async () => {
    try {
      await savePng();
    } catch (err) {
      console.warn('[map] save failed:', err);
      notice = { state: 'error', message: saveFailure(err), until: Date.now() + NOTICE_MS };
      // The whole render, not just the status line: the line takes room from
      // the map, which has to be fitted again.
      render();
      setTimeout(() => {
        notice = null;
        render();
      }, NOTICE_MS + 50);
    } finally {
      // Hiding the controls for the picture took focus off the button; a
      // keyboard user carries on from where they were.
      els.save.focus();
    }
  });
  els.close.addEventListener('click', () => {
    if (api.mapClose) api.mapClose();
  });

  // Text size and contrast are set in the main window. themeBoot.js applies
  // them before the first paint; a change made while this window is open
  // arrives as a storage event, and the TV follows it without reopening.
  window.addEventListener('storage', (e) => {
    // The operator's TV panel turns the Who's-away layout on and off from
    // the main window.
    if (e.key === FULL_KEY) {
      // Turned off: back to the tracker now. Turned on past the hour: now.
      fullFor = 0;
      decideFull({ withMap: true });
      render();
      return;
    }
    if (e.key === ROOM_KEY) {
      const want = stored(ROOM_KEY, false);
      if (want !== roomOn) {
        setRoom(want, { persist: false });
        render();
      }
      return;
    }
    if (e.key !== null && e.key !== SCALE_KEY && e.key !== CONTRAST_KEY) return;
    applyAppearance();
    render();
  });

  let pending = 0;
  window.addEventListener('resize', () => {
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(render);
  });
  // The fit measures text, so it is redone once the AHMC faces have loaded:
  // a column fitted in the fallback font is fitted for the wrong letters.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(render);
  // The elapsed minutes in the header move on their own, and so does the age
  // of the Now line.
  setInterval(() => {
    renderHeader();
    const before = els.nowTitle.textContent;
    renderNow();
    // "Now" turning into "Last heard" can rewrap the line, and the map
    // below was fitted to the height it had.
    const wasFull = fullOn;
    decideFull();
    if (els.nowTitle.textContent !== before || fullOn !== wasFull) render();
  }, 20000);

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
