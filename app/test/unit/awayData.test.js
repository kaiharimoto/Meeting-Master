'use strict';

// The Who's-away list behind the TV room screen: the old tracker's JSON reads
// in unchanged, the board sorts itself by today, and the calendar stays short
// enough to read from the back of the room.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');

const mod = (rel) => import(pathToFileURL(path.resolve(__dirname, '../../src/renderer/js', rel)).href);

// The shape the owner's old tracker exported (vacation_data_1.json).
const OLD = {
  settings: { theme: 'light' },
  data: [
    { id: 1, name: 'Dr. Diana Chao', position: 'CORP Physician', department: 'UM', dateApproved: '2026-11-02', dates: { start: '2026-12-22', end: '2026-12-27' }, minimized: false },
    { id: 2, name: 'Herbert Villafuerte', position: 'CEO', department: 'GMC CEO', dateApproved: '2026-11-10', dates: { start: '2026-12-28', end: '2026-12-31' } },
    { id: 3, name: 'Long Gone', position: '', department: '', dateApproved: '', dates: { start: '2026-10-01', end: '2026-10-05' } },
    { id: 4, name: '', dates: { start: '2026-12-01' } },
  ],
};

test("the old tracker's export reads in, and a broken row is counted, not fatal", async () => {
  const d = await mod('awayData.js');
  const { entries, skipped } = d.fromJSON(JSON.stringify(OLD));
  assert.equal(entries.length, 3);
  assert.equal(skipped, 1);
  assert.deepEqual(entries[0].dates, { start: '2026-12-22', end: '2026-12-27' });
  // …and goes back out in the same shape.
  const back = JSON.parse(d.toJSON(entries));
  assert.ok(Array.isArray(back.data) && back.data[0].dates.start === '2026-12-22');
});

test('the board: away now, coming up, ended; back on the next weekday', async () => {
  const d = await mod('awayData.js');
  const { entries } = d.fromJSON(OLD);
  const today = new Date(2026, 11, 23); // Wed Dec 23
  const b = d.board(entries, today);
  assert.deepEqual(b.now.map((x) => x.e.name), ['Dr. Diana Chao']);
  assert.deepEqual(b.next.map((x) => x.e.name), ['Herbert Villafuerte']);
  assert.deepEqual(b.past.map((x) => x.e.name), ['Long Gone']);
  // Ends Sunday the 27th: back Monday the 28th.
  assert.equal(d.countdown(b.now[0]), 'Back Mon Dec 28');
  assert.equal(d.countdown(b.next[0]), 'Leaves in 5 days');
});

test('merging an import twice adds nothing the second time', async () => {
  const d = await mod('awayData.js');
  const { entries } = d.fromJSON(OLD);
  const once = d.merge([], entries);
  const twice = d.merge(once.entries, d.fromJSON(OLD).entries);
  assert.equal(twice.added, 0);
  assert.equal(twice.duplicates, 3);
});

test('the calendar is capped at six weeks, whatever is booked', async () => {
  // Thirteen weeks of Monday labels collided on the TV ("Dec 28Jan 4").
  const d = await mod('awayData.js');
  const today = new Date(2026, 11, 16);
  const far = d.decorate(d.normalizeEntry({ name: 'Far', dates: { start: '2027-03-01', end: '2027-03-05' } }), today);
  const ax = d.axis([far], today);
  assert.equal(ax.weeks, 6);
  assert.ok(ax.ticks.length <= 6);
});

test('pasted spreadsheet rows become entries', async () => {
  const p = await mod('awayParse.js');
  const today = new Date(2026, 11, 7);
  const text = 'Name\tTitle\tDept\tStart\tEnd\nLinda Nguyen\tVP\tHR\t12/23/2026\t12/24/2026\n';
  const a = p.analyse(text, today);
  const recs = p.build(a.rows, a.roles, today).filter((r) => r.ok);
  assert.equal(recs.length, 1);
  const e = p.toEntry(recs[0], 1);
  assert.equal(e.name, 'Linda Nguyen');
  assert.deepEqual(e.dates, { start: '2026-12-23', end: '2026-12-24' });
});
