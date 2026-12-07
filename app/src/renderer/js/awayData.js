// Who's away: the data, shared by the operator's Away screen and the room
// screen on the TV. Pure functions plus a small localStorage store.
//
// Why localStorage: every renderer page is a file:// page of the same app, so
// they share one storage origin. The operator window writes, the room screen
// hears the 'storage' event and redraws: no IPC, and the list survives a
// restart (it lives in the app's own profile folder). Export/Import JSON is
// the backup, and reads the old vacation tracker's files as they are.
//
// Dates are 'YYYY-MM-DD' strings in storage and LOCAL midnights in memory:
// new Date('2026-12-28') is UTC midnight, which is the 27th anywhere west of
// Greenwich.

export const STORE_KEY = 'notation.away.v1';
export const DAY_MS = 86400000;

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];

// ---- dates ------------------------------------------------------------------

export function fromISO(s) {
  if (s instanceof Date) return midnight(s);
  const m = String(s || '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  // Reject 2026-02-31 and friends rather than rolling them into March.
  return d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] ? d : null;
}

export function iso(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
export const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
export const diffDays = (a, b) => Math.round((midnight(b) - midnight(a)) / DAY_MS);
const isWeekend = (d) => d.getDay() === 0 || d.getDay() === 6;

export const fmtDay = (d) => `${MON[d.getMonth()]} ${d.getDate()}`;
export const fmtLong = (d) => `${WEEKDAY[d.getDay()]}, ${MONTH[d.getMonth()]} ${d.getDate()}`;
export const fmtWeekday = (d) => `${WEEKDAY[d.getDay()].slice(0, 3)} ${MON[d.getMonth()]} ${d.getDate()}`;

/** "Dec 22 – 27", "Dec 28 – Jan 2", "Dec 11" (one day). */
export function fmtRange(start, end) {
  if (+start === +end) return fmtDay(start);
  if (start.getMonth() === end.getMonth() && start.getFullYear() === end.getFullYear()) {
    return `${fmtDay(start)} – ${end.getDate()}`;
  }
  return `${fmtDay(start)} – ${fmtDay(end)}`;
}

// ---- entries ----------------------------------------------------------------

let seq = 0;
function newId() {
  seq = (seq + 1) % 1000;
  return Date.now() * 1000 + seq;
}

const text = (v, max = 120) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * One entry, cleaned. Returns null when it cannot be shown (no name, no usable
 * start). Keeps the old tracker's shape so its files round-trip.
 */
export function normalizeEntry(e) {
  if (!e || typeof e !== 'object') return null;
  const name = text(e.name);
  const dates = e.dates && typeof e.dates === 'object' ? e.dates : {};
  const start = fromISO(dates.start != null ? dates.start : e.start);
  let end = fromISO(dates.end != null ? dates.end : e.end) || start;
  if (!name || !start) return null;
  if (end < start) end = start;
  const approved = fromISO(e.dateApproved);
  const id = Number.isFinite(+e.id) && +e.id > 0 ? +e.id : newId();
  return {
    id,
    name,
    position: text(e.position),
    department: text(e.department),
    dateApproved: approved ? iso(approved) : '',
    dates: { start: iso(start), end: iso(end) },
  };
}

/**
 * Read a file: the old tracker's { settings, data: [...] }, a bare array, or
 * our own export. Returns the clean entries and how many rows were unusable.
 */
export function fromJSON(raw) {
  let parsed;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw.replace(/^﻿/, '')) : raw;
  } catch {
    throw new Error('That file is not JSON.');
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && Array.isArray(parsed.data)
      ? parsed.data
      : parsed && Array.isArray(parsed.entries)
        ? parsed.entries
        : null;
  if (!list) throw new Error('No list of people in that file (expected a "data" list).');
  const entries = [];
  let skipped = 0;
  const ids = new Set();
  for (const row of list) {
    const e = normalizeEntry(row);
    if (!e) {
      skipped += 1;
      continue;
    }
    while (ids.has(e.id)) e.id = newId();
    ids.add(e.id);
    entries.push(e);
  }
  return { entries, skipped };
}

/** The old tracker's file shape, so either tool can open what the other saved. */
export function toJSON(entries) {
  return JSON.stringify({ settings: { source: 'Notation' }, data: entries }, null, 2);
}

/** Same person, same dates: a second paste of the same rows adds nothing. */
export function sameLeave(a, b) {
  return a.name.toLowerCase() === b.name.toLowerCase()
    && a.dates.start === b.dates.start && a.dates.end === b.dates.end;
}

export function merge(existing, incoming) {
  const out = existing.slice();
  let added = 0;
  for (const e of incoming) {
    if (out.some((x) => sameLeave(x, e))) continue;
    out.push(e);
    added += 1;
  }
  return { entries: out, added, duplicates: incoming.length - added };
}

// ---- store ------------------------------------------------------------------

export function load(storage = globalThis.localStorage) {
  try {
    const raw = storage && storage.getItem(STORE_KEY);
    if (!raw) return [];
    return fromJSON(raw).entries;
  } catch {
    return [];
  }
}

export function save(entries, storage = globalThis.localStorage) {
  const clean = entries.map(normalizeEntry).filter(Boolean);
  storage.setItem(STORE_KEY, JSON.stringify({ version: 1, savedAt: new Date().toISOString(), data: clean }));
  return clean;
}

// ---- what the board shows ---------------------------------------------------

/** The first working day after `end`: someone off Friday is back Monday. */
export function backOn(end) {
  let d = addDays(end, 1);
  while (isWeekend(d)) d = addDays(d, 1);
  return d;
}

export function decorate(e, today) {
  const start = fromISO(e.dates.start);
  const end = fromISO(e.dates.end) || start;
  let status = 'upcoming';
  if (today > end) status = 'past';
  else if (today >= start) status = 'current';
  return {
    e,
    start,
    end,
    days: diffDays(start, end) + 1,
    status,
    untilStart: diffDays(today, start),
    back: backOn(end),
    sinceEnd: diffDays(end, today),
  };
}

/**
 * The board, in the order a passer-by needs it: who is out now (back soonest
 * first), then who leaves next. Finished leave is not on the TV.
 */
export function board(entries, today) {
  const all = entries.map((e) => decorate(e, today)).filter((d) => d.start);
  const byName = (a, b) => a.e.name.localeCompare(b.e.name);
  const now = all.filter((d) => d.status === 'current').sort((a, b) => a.end - b.end || byName(a, b));
  const next = all.filter((d) => d.status === 'upcoming').sort((a, b) => a.start - b.start || byName(a, b));
  const past = all.filter((d) => d.status === 'past').sort((a, b) => b.end - a.end || byName(a, b));
  return { now, next, past };
}

/** "Back Mon Dec 29", "Leaves in 2 weeks", "Leaves tomorrow". */
export function countdown(d) {
  if (d.status === 'current') return `Back ${fmtWeekday(d.back)}`;
  if (d.status === 'past') return `Back since ${fmtDay(d.back)}`;
  const n = d.untilStart;
  if (n === 1) return 'Leaves tomorrow';
  if (n < 14) return `Leaves in ${n} days`;
  if (n < 63) return `Leaves in ${Math.round(n / 7)} weeks`;
  return `Leaves ${fmtDay(d.start)}`;
}

/**
 * One calendar shared by every row, so bars compare down the screen. It opens
 * three days before today, so today is a line you can see rather than the
 * left edge, runs at least four weeks, stretches to the last leave it has to
 * show, and never past thirteen weeks: beyond that a day is too thin to read
 * from across the room, and a bar running off the edge says "later" well
 * enough. Ticks fall on Mondays.
 */
export function axis(rows, today, { lead = 3, minWeeks = 4, maxWeeks = 6 } = {}) {
  const lo = addDays(today, -lead);
  let hi = addDays(lo, minWeeks * 7);
  for (const d of rows) {
    const after = addDays(d.end, 1);
    if (after > hi) hi = after;
  }
  const weeks = Math.min(maxWeeks, Math.max(minWeeks, Math.ceil(diffDays(lo, hi) / 7)));
  hi = addDays(lo, weeks * 7);
  const total = diffDays(lo, hi);
  const pct = (d) => Math.min(100, Math.max(0, (diffDays(lo, d) / total) * 100));
  const ticks = [];
  for (let d = addDays(lo, (8 - lo.getDay()) % 7); d < hi; d = addDays(d, 7)) ticks.push(d);
  const weekends = [];
  for (let i = 0; i < total; i += 1) {
    const d = addDays(lo, i);
    if (d.getDay() === 6 || (i === 0 && d.getDay() === 0)) {
      const days = d.getDay() === 6 ? Math.min(2, total - i) : 1;
      weekends.push({ left: pct(d), width: (days / total) * 100 });
    }
  }
  return { lo, hi, total, weeks, ticks, weekends, pct };
}
