// The room screen's left 70 %: who is away now and who leaves next, laid out
// at a 1920x1080 TV's real size (map.js scales the whole room) and read from
// the far end of a conference room.
//
// One calendar for every row, so bars compare down the screen; the Monday of
// this week on the left, today as an ink line. Names at 40 px, everything
// else at 24 px or more, as the meeting map beside it. When the list will not
// fit, the rows tighten once, and then the board turns pages on its own
// rather than shrinking the type: a page you wait twelve seconds for beats a
// name you cannot read.

import {
  load, STORE_KEY, board, axis, countdown, fmtRange, fmtLong, fmtDay, midnight,
} from './awayData.js';

const PAGE_MS = 12000;
const CROSS = '<svg viewBox="0 0 312 312" aria-hidden="true"><g><rect x="108" y="0" width="96" height="96"/><rect x="0" y="108" width="96" height="96"/><rect x="108" y="108" width="96" height="96"/><rect x="216" y="108" width="96" height="96"/><rect x="108" y="216" width="96" height="96"/></g></svg>';

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

let root = null;
let entries = [];
let page = 0;
let pages = 1;
let timer = 0;
let lastDay = '';
let clock = () => new Date();

function pct(n) {
  return `${n.toFixed(3)}%`;
}

function rowHTML(d, ax, today) {
  const sub = [d.e.position, d.e.department].filter(Boolean).map(esc).join(' · ');
  const later = d.start >= ax.hi;
  const left = ax.pct(d.start);
  const right = ax.pct(new Date(d.end.getFullYear(), d.end.getMonth(), d.end.getDate() + 1));
  const width = Math.max(0, right - left);
  const when = esc(fmtRange(d.start, d.end));
  const label = d.status === 'current'
    ? `<b>${esc(countdown(d))}</b>`
    : `<b>${when}</b><span>${esc(countdown(d))}</span>`;
  // The words go after the bar, or before it when the bar sits on the right
  // of the calendar and there is no room after it.
  // placeLabels() checks this against the real width once it is drawn.
  const side = later || right > 62 ? 'before' : 'after';
  const at = side === 'after' ? `left:calc(${pct(right)} + 14px)` : `right:calc(${pct(100 - left)} + 14px)`;
  const runsOn = d.end >= ax.hi && !later;
  const data = `data-l="${left.toFixed(3)}" data-r="${right.toFixed(3)}"`;
  return `<div class="arow${d.status === 'current' ? ' is-now' : ''}">
    <div class="who"><b>${esc(d.e.name)}</b>${sub ? `<span>${sub}</span>` : ''}</div>
    <div class="track">${later
    ? `<i class="bar is-later" style="left:calc(100% - 22px);width:22px"></i>`
    : `<i class="bar${runsOn ? ' runs-on' : ''}" style="left:${pct(left)};width:${pct(width)}"></i>`}
      <span class="lbl is-${side}" ${data} style="${at}">${label}</span>
    </div>
  </div>`;
}

function calendarHTML(ax, today) {
  // A Monday label that would sit under "Today" gives way to it.
  const todayAt = ax.pct(today);
  const ticks = ax.ticks
    .filter((t) => Math.abs(ax.pct(t) - todayAt) > 9)
    .map((t) => `<span class="tick" style="left:${pct(ax.pct(t))}">${esc(fmtDay(t))}</span>`).join('');
  const shades = ax.weekends.map((w) => `<i style="left:${pct(w.left)};width:${pct(w.width)}"></i>`).join('');
  const lines = ax.ticks.map((t) => `<i class="wk" style="left:${pct(ax.pct(t))}"></i>`).join('');
  return {
    axis: `<div class="aaxis"><div></div><div class="ticks">${ticks}<span class="today-k" style="left:${pct(ax.pct(today))}">Today</span></div></div>`,
    under: `<div class="acal"><div></div><div class="cal">${shades}${lines}<i class="today" style="left:${pct(ax.pct(today))}"></i></div></div>`,
  };
}

function render() {
  if (!root) return;
  const now = clock();
  const today = midnight(now);
  lastDay = today.toDateString();
  const b = board(entries, today);
  const rows = [...b.now, ...b.next];
  const summary = [
    b.now.length ? `${b.now.length} away now` : 'Nobody away today',
    b.next.length ? `${b.next.length} coming up` : '',
  ].filter(Boolean).join(' · ');

  const head = `<header class="ah">
      <div class="abrand">${CROSS}<b>AHMC Healthcare</b></div>
      <div class="adate"><b>${esc(fmtLong(today))}</b><span class="atime">${esc(now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))}</span></div>
    </header>`;

  if (!rows.length) {
    root.innerHTML = `${head}<div class="atitle"><h2>Who’s away</h2></div>
      <p class="aempty">${entries.length ? 'Nobody is away or due to leave.' : 'No leave on the board yet. Add it on the Away screen in Notation.'}</p>`;
    pages = 1;
    return;
  }

  const ax = axis(rows, today);
  const cal = calendarHTML(ax, today);
  const group = (title, list, cls) => (list.length
    ? `<div class="agroup ${cls}">${title}</div>${list.map((d) => rowHTML(d, ax, today)).join('')}`
    : '');

  // Lay out every row, then measure: tighter rows once, then pages.
  const draw = (nowList, nextList, pg) => {
    root.innerHTML = `${head}
      <div class="atitle"><h2>Who’s away</h2><span class="asum">${esc(summary)}</span>${pg}</div>
      <div class="agrid">${cal.axis}<div class="abody">${cal.under}<div class="arows">
        ${group('Away now', nowList, 'g-now')}${group('Coming up', nextList, 'g-next')}
      </div></div></div>`;
  };
  // Words that would run off the right go before the bar, and the other way
  // round; measured, because "Leaves in 2 weeks" is wider than "Back Mon".
  const placeLabels = () => {
    for (const lbl of root.querySelectorAll('.lbl')) {
      const track = lbl.parentElement.getBoundingClientRect();
      const w = lbl.getBoundingClientRect().width;
      const l = (+lbl.dataset.l / 100) * track.width;
      const r = (+lbl.dataset.r / 100) * track.width;
      const roomAfter = track.width - r - 14;
      const roomBefore = l - 14;
      const after = lbl.classList.contains('is-after');
      const want = after
        ? (w <= roomAfter || roomAfter >= roomBefore ? 'after' : 'before')
        : (w <= roomBefore || roomBefore >= roomAfter ? 'before' : 'after');
      // Room on neither side: the dates stay, the countdown goes.
      if (w > Math.max(roomAfter, roomBefore)) lbl.classList.add('is-short');
      if (want === (after ? 'after' : 'before')) continue;
      lbl.classList.toggle('is-after', want === 'after');
      lbl.classList.toggle('is-before', want === 'before');
      lbl.style.left = want === 'after' ? `calc(${lbl.dataset.r}% + 14px)` : '';
      lbl.style.right = want === 'before' ? `calc(${100 - +lbl.dataset.l}% + 14px)` : '';
    }
  };
  const fits = () => {
    const body = root.querySelector('.abody');
    const list = root.querySelector('.arows');
    return !body || list.scrollHeight <= body.clientHeight + 1;
  };

  delete root.dataset.tight;
  draw(b.now, b.next, '');
  if (!fits()) {
    root.dataset.tight = '1';
    draw(b.now, b.next, '');
  }
  if (fits()) {
    pages = 1;
    page = 0;
    placeLabels();
    return;
  }

  // Pages: as many rows per page as fit, counted on the tight rows.
  const body = root.querySelector('.abody');
  const one = root.querySelector('.arow');
  const grp = root.querySelector('.agroup');
  const rowH = one ? one.getBoundingClientRect().height : 80;
  const grpH = grp ? grp.getBoundingClientRect().height : 40;
  const per = Math.max(1, Math.floor((body.clientHeight - 2 * grpH) / rowH));
  pages = Math.ceil(rows.length / per);
  if (page >= pages) page = 0;
  const slice = rows.slice(page * per, page * per + per);
  draw(
    slice.filter((d) => d.status === 'current'),
    slice.filter((d) => d.status !== 'current'),
    `<span class="apage">Page ${page + 1} of ${pages}</span>`,
  );
  placeLabels();
}

function tick() {
  if (!root) return;
  if (clock().toDateString() !== lastDay) {
    render();
    return;
  }
  const t = root.querySelector('.atime');
  if (t) t.textContent = clock().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function refresh() {
  entries = load();
  render();
}

/** Start the board in `el`. `now` is for tests. Safe to call once. */
export function startAwayBoard(el, { now } = {}) {
  root = el;
  if (typeof now === 'function') clock = now;
  refresh();
  window.addEventListener('storage', (e) => {
    if (e.key === null || e.key === STORE_KEY) refresh();
  });
  setInterval(tick, 20000);
  clearInterval(timer);
  timer = setInterval(() => {
    if (pages > 1) {
      page = (page + 1) % pages;
      render();
    }
  }, PAGE_MS);
}

/** Lay out again (the room was resized, or the faces loaded). */
export function relayout() {
  render();
}
