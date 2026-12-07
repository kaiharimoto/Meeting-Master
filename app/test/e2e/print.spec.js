'use strict';

// The meeting notes PDF (v0.26.0), as the owner settled it on 2026-12-07:
// layout A (brief first: the meeting in one paragraph and what was decided on
// page 1, the actions next, the meeting map on a page of its own, then the
// detail and the questions) with spacing B (hanging heads on a 22 pt grid).
// The design repo's docs/decisions/notation-pdf.md records the decision.
//
// print.html builds the pages itself at real paper size, so everything that
// makes the layout what it is can be measured here: which page each part
// lands on, the running heads, that every line of text starts on the 11 pt
// half-line grid, that no page overflows, and that the type scale in
// print.css is the one that renders.

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { test, expect } = require('@playwright/test');

const PRINT_URL = pathToFileURL(
  path.resolve(__dirname, '..', '..', 'src', 'renderer', 'print', 'print.html')
).href;
const CSS_PATH = path.resolve(__dirname, '..', '..', 'src', 'renderer', 'print', 'print.css');

const load = (name) =>
  JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', name), 'utf8'));

// The meeting the review boards used, with an overview and a map.
const notes = load('notesMeeting.json');
// An older-style meeting: no overview, no map. What src/main/pdf.js sends
// sets `transcript` explicitly, null unless "Include the transcript" was
// ticked, so the default document has no appendix.
const mockRaw = load('mockMeeting.json');
const mock = Object.assign({}, mockRaw, { transcript: null });

const { MARGIN_IN, PAPER_IN } = require('../../src/main/printChrome');

async function render(page, data) {
  await page.goto(PRINT_URL);
  return page.evaluate((d) => window.renderMeeting(d), data);
}

// What each page shows: its running head and its section headings.
function pagesOf(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('.page')).map((pg) => ({
      kick: pg.querySelector('.kick').textContent,
      heads: Array.from(pg.querySelectorAll('h2.h')).map((h) => h.childNodes[0].textContent.trim()),
      text: pg.textContent,
    }))
  );
}

// The live checks the spacing board ran, run on the real template.
function measure(page) {
  return page.evaluate(() => {
    const TEXT = 'h1.t, h2.h, .when, .lab, .overview, .prose, .src, .it > div, .plain li, ' +
      '.acts th, .acts td, .map .ttl, .map .pt, .legend, .qa .q, .qa .a, .qa .w, .chips span, .tr';
    const HALF = 14.671875;
    const off = [];
    const over = [];
    let lines = 0;
    let min = 99;
    document.querySelectorAll('.page').forEach((pg, i) => {
      const pin = pg.querySelector('.pin');
      const top0 = pin.getBoundingClientRect().top;
      pin.querySelectorAll(TEXT).forEach((e) => {
        if (e.closest('.mast')) return;
        if (!e.getClientRects().length) return; // not displayed: no line
        const cs = getComputedStyle(e);
        const y = e.getBoundingClientRect().top +
          (cs.display === 'table-cell' ? parseFloat(cs.paddingTop) : 0) - top0;
        const r = ((y % HALF) + HALF) % HALF;
        lines += 1;
        if (r > 0.75 && r < HALF - 0.75) off.push(`page ${i + 1}: ${e.className || e.tagName} at ${y.toFixed(2)}`);
      });
      const last = pin.lastElementChild;
      if (last.getBoundingClientRect().bottom - top0 > pin.getBoundingClientRect().height + 0.5) over.push(i + 1);
      pg.querySelectorAll('*').forEach((e) => {
        if (Array.from(e.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim())) {
          min = Math.min(min, parseFloat(getComputedStyle(e).fontSize));
        }
      });
    });
    return { lines, off, over, minPt: Math.round(min * 0.75 * 10) / 10 };
  });
}

// ---- Layout A --------------------------------------------------------------

test('brief first: the paragraph and the decisions on page 1, the actions next, the map on its own page', async ({ page }) => {
  const result = await render(page, notes);
  const pages = await pagesOf(page);
  expect(result.pages).toBe(pages.length);

  // Page 1: the meeting, the paragraph, every decision.
  expect(pages[0].kick).toBe('Internal');
  expect(pages[0].text).toContain('Nursing Operations Weekly');
  expect(pages[0].text).toContain('Thursday, December 3, 2026');
  expect(pages[0].text).toContain('9:00–10:30 AM (90 min)');
  expect(pages[0].text).toContain('The meeting in one paragraph');
  expect(pages[0].text).toContain('Every holiday shift is now filled');
  expect(pages[0].heads).toEqual(['Decided']);
  for (const d of notes.summary.decisions) expect(pages[0].text).toContain(d.replace(/\*\*/g, ''));

  // The actions open page 2 (the cost of spacing B, chosen knowingly).
  expect(pages[1].heads[0]).toBe('Actions');
  expect(pages[1].kick).toBe('Actions');

  // The map always opens a page, and its running head says so.
  const mapAt = pages.findIndex((p) => p.heads.includes('The meeting map'));
  expect(mapAt).toBe(2);
  expect(pages[mapAt].kick).toBe('The meeting map');
  expect(pages[mapAt].heads[0]).toBe('The meeting map');

  // Then the detail, in the settled order, and the questions last.
  const order = pages.flatMap((p) => p.heads).filter((h, i, all) => all.indexOf(h) === i);
  expect(order).toEqual([
    'Decided', 'Actions', 'The meeting map', 'Still open', 'Key takeaways',
    'Insights to apply next time', 'Key figures', 'Topics', 'Questions and answers',
  ]);

  // Every page carries its number and the document's name.
  const feet = await page.locator('.foot').allTextContents();
  expect(feet).toHaveLength(pages.length);
  feet.forEach((f, i) => {
    expect(f).toContain(`Page ${i + 1} of ${pages.length}`);
    expect(f).toContain('Nursing Operations Weekly · December 3, 2026 · Made with Notation');
  });
});

test('a continued page says what it continues', async ({ page }) => {
  await render(page, notes);
  const pages = await pagesOf(page);
  const cont = await page.evaluate(() => Array.from(document.querySelectorAll('.page')).filter((pg) => {
    const h = pg.querySelector('.pin > .blk h2.h');
    return h && / continued$/.test(h.textContent.trim());
  }).map((pg) => ({ kick: pg.querySelector('.kick').textContent, head: pg.querySelector('.pin > .blk h2.h').childNodes[0].textContent.trim() })));
  expect(cont.length).toBeGreaterThan(0);
  for (const p of cont) {
    // The heading is repeated and marked "continued"; the running head names
    // the section, on one line (the longer form wrapped beside the lockup).
    expect(p.kick).toBe(p.head);
  }
  const kicks = await page.locator('.kick').evaluateAll((ks) => ks.map((k) => k.getBoundingClientRect().height));
  expect(Math.max(...kicks)).toBeLessThan(20);
});

// ---- Spacing B: the grid ----------------------------------------------------

for (const [name, data] of [['the boards’ meeting', notes], ['an older meeting', mock]]) {
  test(`every line starts on the half-line grid and no page overflows (${name})`, async ({ page }) => {
    await render(page, data);
    const m = await measure(page);
    expect(m.lines).toBeGreaterThan(40);
    expect(m.off).toEqual([]);
    expect(m.over).toEqual([]);
    expect(m.minPt).toBeGreaterThanOrEqual(10);
  });
}

test('headings hang in the left two columns and the content starts at 174 px', async ({ page }) => {
  await render(page, notes);
  const geo = await page.evaluate(() => {
    const pin = document.querySelector('.pin').getBoundingClientRect();
    const h = document.querySelector('h2.h').getBoundingClientRect();
    const it = document.querySelector('.it').getBoundingClientRect();
    return { h: h.left - pin.left, hw: h.width, it: it.left - pin.left, area: pin.width };
  });
  expect(geo.area).toBeCloseTo(672, 0); // 7 inches
  expect(geo.h).toBeCloseTo(0, 0);
  expect(geo.hw).toBeCloseTo(150, 0);
  expect(geo.it).toBeCloseTo(174, 0);
});

test('the paper is the paper, Letter or A4, and the type area a whole number of lines', async ({ page }) => {
  expect(MARGIN_IN).toEqual({ top: 0, bottom: 0, left: 0, right: 0 }); // the pages carry their own
  for (const [size, lines] of [['Letter', 28], ['A4', 30]]) {
    await render(page, Object.assign({}, notes, { pageSize: size }));
    const box = await page.evaluate(() => {
      const pg = document.querySelector('.page').getBoundingClientRect();
      const pin = document.querySelector('.pin').getBoundingClientRect();
      return { w: pg.width, h: pg.height, area: pin.height };
    });
    expect(box.w / 96).toBeCloseTo(PAPER_IN[size].width, 2);
    expect(box.h / 96).toBeCloseTo(PAPER_IN[size].height, 1);
    expect(box.area / 29.34375).toBeCloseTo(lines, 3);
    const m = await measure(page);
    expect(m.off).toEqual([]);
    expect(m.over).toEqual([]);
  }
});

// ---- Type ------------------------------------------------------------------

test('the documented type scale is the type scale that renders', async ({ page }) => {
  await render(page, notes);
  const pt = (sel) =>
    page.locator(sel).first().evaluate((el) => Math.round(parseFloat(getComputedStyle(el).fontSize) * 0.75 * 10) / 10);
  expect(await pt('h1.t')).toBe(30);
  expect(await pt('h2.h')).toBe(20);
  expect(await pt('.overview')).toBe(16);
  expect(await pt('.map .ttl')).toBe(16);
  expect(await pt('.it')).toBe(14);
  expect(await pt('.qa .a')).toBe(14);
  expect(await pt('.acts td.who')).toBe(14);
  expect(await pt('.map .pt .at')).toBe(12);
  expect(await pt('.lab')).toBe(10);
  expect(await pt('.kick')).toBe(10);
  expect(await pt('.foot')).toBe(10);

  // The AHMC faces: Serif at Regular 400 for headings, Sans for the rest.
  const face = (sel) => page.locator(sel).first().evaluate((el) => {
    const s = getComputedStyle(el);
    return `${s.fontFamily.split(',')[0].replace(/"/g, '')} ${s.fontWeight}`;
  });
  expect(await face('h1.t')).toBe('AHMC Serif 400');
  expect(await face('h2.h')).toBe('AHMC Serif 400');
  expect(await face('.it')).toBe('AHMC Sans 400');
  const loaded = await page.evaluate(() =>
    document.fonts.check('16px "AHMC Sans"') && document.fonts.check('16px "AHMC Serif"'));
  expect(loaded).toBe(true);
});

test('the scale lives in six tokens, so it can only be changed in one place', async () => {
  const css = fs.readFileSync(CSS_PATH, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  expect(css).not.toMatch(/font-size:\s*[0-9]/);
  // Every font shorthand takes its size from a token.
  const shorthands = Array.from(css.matchAll(/\bfont:\s*([^;]+);/g)).map((m) => m[1]);
  expect(shorthands.length).toBeGreaterThan(20);
  for (const s of shorthands) expect(s, s).toMatch(/var\(--fs-[a-z]+\)/);
  const declared = Array.from(css.matchAll(/--fs-[a-z]+:\s*([\d.]+)pt/g)).map((m) => parseFloat(m[1]));
  expect(declared).toEqual([30, 20, 16, 14, 12, 10]);
});

// ---- The lockup ------------------------------------------------------------

test('the running head carries the AHMC lockup file, unchanged, beside the document name', async ({ page }) => {
  await render(page, notes);
  const brand = await page.evaluate(() => {
    const img = document.querySelector('.brand img.lockup');
    const r = img.getBoundingClientRect();
    return { src: img.getAttribute('src'), alt: img.alt, h: r.height, loaded: img.naturalWidth > 0,
      doc: document.querySelector('.brand .doc').textContent, svgs: document.querySelectorAll('.mast svg').length };
  });
  expect(brand.src).toBe('../brand/ahmc-horizontal-small.svg');
  expect(brand.alt).toBe('AHMC Healthcare');
  expect(brand.h).toBe(20);
  expect(brand.loaded).toBe(true);
  expect(brand.doc).toBe('Meeting notes');
  expect(brand.svgs).toBe(0); // never redrawn inline
  // The file is the design repo's, with its own colours (logo/README.md).
  const svg = fs.readFileSync(path.resolve(__dirname, '..', '..', 'src', 'renderer', 'brand', 'ahmc-horizontal-small.svg'), 'utf8');
  expect(svg).toContain('fill="#2349A0"');
  expect(svg).not.toContain('currentColor');
});

// ---- The map ---------------------------------------------------------------

test('the map says the notes’ decisions and actions in the notes’ own words', async ({ page }) => {
  await render(page, notes);
  const map = await page.evaluate(() => ({
    text: Array.from(document.querySelectorAll('.map')).map((m) => m.textContent).join(' '),
    chapters: Array.from(document.querySelectorAll('.map .ch:not(.more)')).map((c) => c.querySelector('.ttl').textContent),
    src: document.querySelector('.sec .src').textContent,
    decided: document.querySelectorAll('.map .pt svg[aria-label="Decided"]').length,
  }));
  // Every visit is a chapter, in time order, with "again" on a return.
  expect(map.chapters).toEqual([
    'Holiday coverage', 'Vacation requests', 'Agency spend', 'Badge-in system',
    'Holiday coverage again', 'Patient transport', 'Agency spend again', 'Vacation requests again', 'Next steps',
  ]);
  // The notes' wording replaced the live wording…
  expect(map.text).toContain('Tom takes the December 25 night.');
  expect(map.text).not.toContain('Tom takes the Dec 25 night');
  expect(map.text).toContain('Priya: Track ED-to-floor transport times.');
  // …a decision the notes do not have is left off, so the two never disagree…
  expect(map.text).not.toContain('Freeze overtime approvals');
  expect(map.decided).toBe(5);
  // …and one the map could not place is counted, not guessed.
  expect(map.text).not.toContain('holiday roster');
  expect(map.src).toContain('One item from the notes is not on it: the map could not tell when it was said.');
  // Links name the subject they lead to.
  expect(map.text).toContain('links to Holiday coverage');
  // The map's open question is what is still open.
  await expect(page.locator('.sec:has(h2:text-is("Still open")) .it')).toHaveText(
    ['Short of beds, or of porters? Patient transport · 9:56']);
});

test('no map: no map page, and nothing in its place', async ({ page }) => {
  await render(page, Object.assign({}, notes, { map: null }));
  const pages = await pagesOf(page);
  expect(pages.some((p) => p.heads.includes('The meeting map'))).toBe(false);
  expect(pages.some((p) => p.heads.includes('Still open'))).toBe(false);
  // A map with no usable subject is no map either.
  await render(page, Object.assign({}, notes, { map: { subjects: [{ title: '', visits: [] }] } }));
  expect((await pagesOf(page)).some((p) => p.heads.includes('The meeting map'))).toBe(false);
});

// ---- Older meetings ---------------------------------------------------------

test('a meeting from before the paragraph starts with what was decided', async ({ page }) => {
  await render(page, mock);
  const pages = await pagesOf(page);
  expect(pages[0].text).not.toContain('The meeting in one paragraph');
  expect(pages[0].heads[0]).toBe('Decided');
  expect(pages[0].text).toContain('Q3 Vendor Contract Review');
});

test('a legacy plain-string summary prints as paragraphs', async ({ page }) => {
  await render(page, Object.assign({}, mock, { summary: 'First paragraph.\n\nSecond **paragraph**.' }));
  await expect(page.locator('.prose')).toHaveText(['First paragraph.', 'Second paragraph.']);
  await expect(page.locator('.prose b')).toHaveText('paragraph');
});

test('no summary at all says so, quietly', async ({ page }) => {
  await render(page, Object.assign({}, mock, { summary: null }));
  await expect(page.locator('.prose.placeholder')).toHaveText('No AI summary was made for this meeting.');
});

// ---- Long content ------------------------------------------------------------

test('an answer longer than a page is cut at a word and carried on, whole', async ({ page }) => {
  const long = JSON.parse(JSON.stringify(notes));
  long.cards[2].answer = Array.from({ length: 140 }, (_, i) => `Sentence ${i} of a long answer, with **bold words** in it.`).join(' ');
  await render(page, long);
  const parts = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.qa'))
      .filter((q) => q.querySelector('.qn').textContent === 'Q3')
      .map((q) => ({ a: q.querySelector('.a').textContent, q: !!q.querySelector('.q'), w: !!q.querySelector('.w') })));
  expect(parts.length).toBeGreaterThan(2);
  expect(parts.map((p) => p.a).join(' ')).toBe(long.cards[2].answer.replace(/\*\*/g, ''));
  // The question heads the first part; the attribution ends the last.
  expect(parts.map((p) => p.q)).toEqual(parts.map((_, i) => i === 0));
  expect(parts.map((p) => p.w)).toEqual(parts.map((_, i) => i === parts.length - 1));
  const m = await measure(page);
  expect(m.off).toEqual([]);
  expect(m.over).toEqual([]);
  const pdf = await page.pdf({ printBackground: true, format: 'Letter', margin: { top: 0, right: 0, bottom: 0, left: 0 } });
  expect(pdf.length).toBeGreaterThan(20 * 1024);
});

// ---- Transcript appendix (opt-in) -------------------------------------------

test('no transcript in the payload means no appendix', async ({ page }) => {
  await render(page, notes);
  await expect(page.locator('.tr')).toHaveCount(0);
  expect((await pagesOf(page)).some((p) => p.heads.includes('Transcript'))).toBe(false);
});

test('a transcript in the payload prints as a timestamped appendix, on its own page, last', async ({ page }) => {
  await render(page, Object.assign({}, mock, { transcript: mockRaw.transcript }));
  const lines = page.locator('.tr');
  await expect(lines).toHaveCount(mockRaw.transcript.segments.length);
  await expect(lines.first().locator('.tt')).toHaveText('0:00');
  await expect(lines.first().locator('.tx')).toContainText(mockRaw.transcript.segments[0].text.trim());
  const pages = await pagesOf(page);
  const at = pages.findIndex((p) => p.heads.includes('Transcript'));
  expect(at).toBeGreaterThan(0);
  expect(pages[at].heads[0]).toBe('Transcript');
  expect(pages[at].kick).toBe('Transcript');
  expect(pages.slice(at).every((p) => p.heads.every((h) => h === 'Transcript'))).toBe(true);
  expect(await page.locator('.tr .tx').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize) * 0.75)).toBeCloseTo(12, 1);
  const m = await measure(page);
  expect(m.off).toEqual([]);
});

test('an older meeting with only flat text still gets an appendix', async ({ page }) => {
  await render(page, Object.assign({}, mock, { transcript: { text: 'A transcript with no segments.' } }));
  await expect(page.locator('.tr .tx')).toHaveText('A transcript with no segments.');
  await expect(page.locator('.tr .tt')).toHaveText('');
});

test('a transcript of nothing but silence does not print an empty appendix', async ({ page }) => {
  await render(page, Object.assign({}, mock, { transcript: { text: '', segments: [{ start: 0, end: 2, text: '  ' }] } }));
  await expect(page.locator('.tr')).toHaveCount(0);
});

// ---- What the data may and may not become -------------------------------------

test('**markers** print as bold and never as literal asterisks', async ({ page }) => {
  await render(page, notes);
  for (const sel of ['.overview', '.it', '.acts td', '.plain li']) {
    await expect(page.locator(`${sel} b`).first(), `${sel} renders bold`).toHaveCount(1);
  }
  expect(await page.evaluate(() => document.body.innerText.includes('**'))).toBe(false);
});

test('the appendix is verbatim: asterisks in speech stay asterisks', async ({ page }) => {
  await render(page, Object.assign({}, mock, {
    transcript: { text: '', segments: [{ start: 0, end: 3, text: 'rated **five stars**' }] },
  }));
  const line = page.locator('.tr .tx').first();
  await expect(line).toHaveText('rated **five stars**');
  await expect(line.locator('b')).toHaveCount(0);
});

test('markup in the meeting is printed as text, never run', async ({ page }) => {
  const evil = '<img src=x onerror="window.__ran=1">';
  const data = JSON.parse(JSON.stringify(notes));
  data.details.title = evil;
  data.summary.decisions[0] = `${evil} **bold**`;
  data.cards[0].question = evil;
  data.map.subjects[0].title = evil;
  await render(page, data);
  expect(await page.evaluate(() => window.__ran)).toBeUndefined();
  expect(await page.locator('h1.t').textContent()).toBe(evil);
  expect(await page.locator('.pin img:not(.lockup)').count()).toBe(0);
});

// ---- Found by review, 2026-12-07 -----------------------------------------------

const clone = (x) => JSON.parse(JSON.stringify(x));

test('a long owner or due date wraps in its column; the actions table stays in the type area', async ({ page }) => {
  const data = clone(notes);
  data.summary.actionItems[0].owner = 'Bartholomew Featherstonehaugh-Smythe';
  data.summary.actionItems[0].due = 'Wednesday December 16, 2026';
  data.summary.actionItems[1].owner = 'Nursing leadership team';
  await render(page, data);
  const fit = await page.evaluate(() => {
    const t = document.querySelector('.acts').getBoundingClientRect();
    const pin = document.querySelector('.acts').closest('.pin').getBoundingClientRect();
    return { right: t.right - pin.right, due: document.querySelector('.acts td.due').textContent };
  });
  expect(fit.right).toBeLessThanOrEqual(0.5);
  expect(fit.due).toBe('Wednesday December 16, 2026');
  for (const size of ['Letter', 'A4']) {
    await render(page, Object.assign(clone(data), { pageSize: size }));
    expect((await measure(page)).over).toEqual([]);
  }
});

test('a chapter longer than a page breaks between its points, and the legend stays off the footer', async ({ page }) => {
  const data = clone(notes);
  // Fourteen decisions about holiday coverage, each one the map heard in its
  // second visit: one chapter far taller than a page.
  data.summary.decisions = Array.from({ length: 14 }, (_, i) =>
    `Holiday coverage decision ${i + 1}: per-diem staff cover shift ${i + 1} on the unit for the holiday week.`);
  data.map.subjects.find((x) => x.id === 'cov').points = data.summary.decisions.map((t, i) => ({ kind: 'decided', text: t, at: 39 + (i % 7) }));
  for (const size of ['Letter', 'A4']) {
    await render(page, Object.assign(clone(data), { pageSize: size }));
    const m = await measure(page);
    expect(m.over).toEqual([]);
    expect(m.off).toEqual([]);
    const clash = await page.evaluate(() => Array.from(document.querySelectorAll('.page')).filter((pg) => {
      const leg = pg.querySelector('.legend');
      return leg && leg.getBoundingClientRect().bottom > pg.querySelector('.foot').getBoundingClientRect().top;
    }).length);
    expect(clash).toBe(0);
    // Every decision is printed, and a part that opens a page names its subject.
    const text = await page.evaluate(() => Array.from(document.querySelectorAll('.map')).map((x) => x.textContent).join(' '));
    for (let i = 1; i <= 14; i += 1) expect(text).toContain(`decision ${i}:`);
    const opening = await page.evaluate(() => Array.from(document.querySelectorAll('.map > .rail + .ch.more .ttl.cont'))
      .map((t) => getComputedStyle(t).display + ' ' + t.textContent));
    expect(opening.length).toBeGreaterThan(0);
    for (const o of opening) expect(o).toBe('block Holiday coverage continued');
  }
});

test('map times never run backwards, and a long "again" title keeps its marks and the grid', async ({ page }) => {
  const data = clone(notes);
  const sub = data.map.subjects.find((s) => s.id === 'agy');
  sub.title = 'Agency spend against the quarterly nursing budget and the overtime line';
  // A point said a minute before the subject's first visit.
  sub.points.push({ kind: 'point', text: 'Finance asked first', at: sub.visits[0] - 1 });
  await render(page, data);
  const times = await page.evaluate(() => Array.from(document.querySelectorAll('.map .ch:not(.more) .tm')).map((t) => t.textContent));
  const mins = times.map((t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; });
  expect(mins).toEqual(mins.slice().sort((a, b) => a - b));
  const again = await page.evaluate(() => Array.from(document.querySelectorAll('.map .ttl')).filter((t) => /again$/.test(t.textContent))
    .map((t) => ({ back: t.querySelector('.nb .back') !== null, end: t.querySelector('.nb:last-child .again') !== null })));
  for (const a of again) expect(a).toEqual({ back: true, end: true });
  expect((await measure(page)).off).toEqual([]);
});

test('the map heading puts its time span and subject count on lines of their own', async ({ page }) => {
  await render(page, notes);
  const n = await page.locator('h2.h:text-is("The meeting map") .n, h2.h:has-text("The meeting map") .n').first().innerHTML();
  expect(n.replace(/&nbsp;/g, ' ')).toBe('9:00–10:30<br>6 subjects');
});

test('names and dates break between words, never inside one', async ({ page }) => {
  const data = clone(notes);
  const owners = ['Bartholomew Featherstonehaugh-Smythe', 'Nursing leadership team', 'Jordan Montgomery-Clarke'];
  const dues = ['Wednesday December 16, 2026', 'September 30', 'End of month'];
  owners.forEach((o, i) => { data.summary.actionItems[i].owner = o; data.summary.actionItems[i].due = dues[i]; });
  for (const size of ['Letter', 'A4']) {
    await render(page, Object.assign(clone(data), { pageSize: size }));
    // Every line of a Who or By cell ends at a space or a hyphen, or at its end.
    const broken = await page.evaluate(() => Array.from(document.querySelectorAll('.acts td.who > div, .acts td.due > div')).flatMap((d) => {
      const t = d.firstChild; const r = document.createRange(); const bad = []; let top = null;
      for (let i = 0; i < t.length; i += 1) {
        r.setStart(t, i); r.setEnd(t, i + 1);
        const y = Math.round(r.getBoundingClientRect().top);
        if (top !== null && y !== top && !/[\s-]/.test(t.data[i - 1])) bad.push(t.data);
        top = y;
      }
      return bad;
    }));
    expect(broken).toEqual([]);
  }
  // A pasted link no column could hold still stays on the page.
  data.summary.actionItems[0].due = 'https://intranet.example/very/long/unbroken/path/to/a/page';
  await render(page, data);
  expect((await measure(page)).over).toEqual([]);
});

test('a decision or task longer than a page is cut at a word and carried on, whole', async ({ page }) => {
  const words = Array.from({ length: 700 }, (_, i) => `word${i}`).join(' ');
  for (const which of ['decision', 'action']) {
    const data = clone(notes);
    if (which === 'decision') data.summary.decisions[1] = words;
    else data.summary.actionItems[1].task = words;
    await render(page, data);
    const m = await measure(page);
    expect(m.over).toEqual([]);
    const text = await page.evaluate(() => Array.from(document.querySelectorAll('.page')).map((p) => p.textContent).join(' '));
    for (const w of ['word0 ', 'word350 ', 'word699']) expect(text).toContain(w);
    // The carried-on part has no second mark.
    const marks = await page.evaluate(() => Array.from(document.querySelectorAll('.carried svg')).map((s) => getComputedStyle(s).visibility));
    expect(marks.length).toBeGreaterThan(0);
    expect(new Set(marks)).toEqual(new Set(['hidden']));
  }
});

test('a title too long for two lines steps down, and the decisions stay on page 1', async ({ page }) => {
  const data = clone(notes);
  data.details.title = 'Nursing operations weekly: holiday staffing, agency spend and patient transport';
  data.details.attendees = Array.from({ length: 16 }, (_, i) =>
    `${['Dana Okafor', 'Tom Reyes', 'Priya Natarajan', 'Alice Chen', 'Marcus Lee', 'Jordan Whitfield-Alvarez'][i % 6]} ${i}`);
  let o = data.summary.overview;
  while (o.length < 760) o += ' ' + data.summary.overview;
  data.summary.overview = o.slice(0, 700).slice(0, o.slice(0, 700).lastIndexOf('.') + 1);
  for (const size of ['Letter', 'A4']) {
    await render(page, Object.assign(clone(data), { pageSize: size }));
    expect(await page.locator('h1.t').evaluate((h) => h.classList.contains('long'))).toBe(true);
    const first = await page.locator('.page').first().textContent();
    expect(first).toContain('The meeting in one paragraph');
    expect(first).toContain('Decided');
    expect((await measure(page)).off).toEqual([]);
  }
  // The board's ordinary title keeps the title size.
  await render(page, notes);
  expect(await page.locator('h1.t').evaluate((h) => h.classList.contains('long'))).toBe(false);
});

test('an emphasis marker without its pair is dropped, not printed', async ({ page }) => {
  const data = clone(notes);
  data.summary.overview = 'The plan was **approved. Alice ships it.';
  await render(page, data);
  expect(await page.locator('.overview').textContent()).toBe('The plan was approved. Alice ships it.');
});

test('the action columns are one size for the whole document, and a short date keeps to one line', async ({ page }) => {
  await render(page, notes);
  // The board's sample: "Mon Dec 7" and "Priya Natarajan" each on one line.
  const lines = await page.evaluate(() => Array.from(document.querySelectorAll('.acts td.who > div, .acts td.due > div'))
    .map((d) => Math.round(d.getBoundingClientRect().height / 29.34375)));
  expect(Math.max(...lines)).toBe(1);
  // A long list over several pages: every page's table has the same columns.
  const data = clone(notes);
  data.summary.actionItems = Array.from({ length: 24 }, (_, i) => ({
    task: `Task ${i + 1}: follow up on the staffing plan for unit ${i + 1} with the charge nurse and report back.`,
    owner: ['Dana Okafor', 'Priya Natarajan', 'Tom Reyes'][i % 3], due: ['Dec 10', 'Mon Dec 7', 'Jan 5'][i % 3], priority: 'normal',
  }));
  await render(page, data);
  const widths = await page.evaluate(() => Array.from(document.querySelectorAll('.acts')).map((t) =>
    Array.from(t.querySelectorAll('thead th')).map((th) => Math.round(th.getBoundingClientRect().width)).join(',')));
  expect(widths.length).toBeGreaterThan(1);
  expect(new Set(widths).size).toBe(1);
  // A link as an owner leaves What its room, and the Urgent mark whole.
  const odd = clone(notes);
  odd.summary.actionItems[0].owner = 'https://intranet.example/teams/nursing-operations/holiday-coverage';
  await render(page, odd);
  const what = await page.locator('.acts thead th').nth(1).evaluate((th) => th.getBoundingClientRect().width);
  expect(what).toBeGreaterThanOrEqual(132);
  const badge = await page.locator('.acts .hi').first().evaluate((b) => b.getClientRects().length);
  expect(badge).toBe(1);
});

test('a decision longer than a page starts under its heading on page 1, after the short ones', async ({ page }) => {
  const data = clone(notes);
  data.summary.decisions = ['Short decision first.', Array.from({ length: 450 }, (_, i) => `word${i}`).join(' '), 'After the huge one.'];
  await render(page, data);
  const first = await page.locator('.page').first().textContent();
  expect(first).toContain('Decided');
  expect(first).toContain('Short decision first.');
  expect(first).toContain('word0 ');
  expect((await measure(page)).over).toEqual([]);
});

// ---- Found by review, round 4 -------------------------------------------------

const brokenInside = (page) => page.evaluate(() => Array.from(document.querySelectorAll('.acts td.who > div, .acts td.due > div')).flatMap((d) => {
  const t = d.firstChild; const r = document.createRange(); const bad = []; let top = null;
  if (/^https?:/.test(t.data)) return bad; // a link is broken wherever it must be
  for (let i = 0; i < t.length; i += 1) {
    r.setStart(t, i); r.setEnd(t, i + 1);
    const y = Math.round(r.getBoundingClientRect().top);
    if (top !== null && y !== top && !/[\s-]/.test(t.data[i - 1])) bad.push(t.data);
    top = y;
  }
  return bad;
}));

test('numeric dates stay whole in their tabular figures', async ({ page }) => {
  const data = clone(notes);
  ['12/31/2026', '11/12/2026', '10/10/2010', '2026-12-10'].forEach((d, i) => { data.summary.actionItems[i].due = d; });
  data.summary.actionItems.forEach((a) => { a.owner = 'Al'; });
  for (const size of ['Letter', 'A4']) {
    await render(page, Object.assign(clone(data), { pageSize: size }));
    expect(await brokenInside(page)).toEqual([]);
  }
});

test('links in Who and By do not make a long surname break, on A4 either', async ({ page }) => {
  const data = clone(notes);
  data.summary.actionItems[0].owner = 'https://intranet.example/teams/nursing-operations/holiday-coverage';
  data.summary.actionItems[0].due = 'https://intranet.example/calendar/2026/12/16/holiday-coverage';
  data.summary.actionItems[1].owner = 'Bartholomew Featherstonehaugh-Smythe';
  data.summary.actionItems[1].due = 'Wednesday December 16, 2026';
  for (const size of ['Letter', 'A4']) {
    await render(page, Object.assign(clone(data), { pageSize: size }));
    expect(await brokenInside(page)).toEqual([]);
    expect((await measure(page)).over).toEqual([]);
  }
});

test('a first decision longer than a page starts under its heading on page 1, in one piece per page', async ({ page }) => {
  const data = clone(notes);
  data.summary.decisions = [Array.from({ length: 1500 }, (_, i) => `word${i}`).join(' '), 'After the huge one.'];
  await render(page, data);
  const perPage = await page.evaluate(() => Array.from(document.querySelectorAll('.page')).map((pg) =>
    pg.querySelectorAll('.sec:has(h2.h) .it, .blk .it').length));
  const first = await page.locator('.page').first().textContent();
  expect(first).toContain('Decided');
  expect(first).toContain('word0 ');
  // Never two parts of the one decision on the same page.
  const parts = await page.evaluate(() => Array.from(document.querySelectorAll('.page')).map((pg) =>
    Array.from(pg.querySelectorAll('.it')).filter((it) => /word\d/.test(it.textContent)).length));
  expect(Math.max(...parts)).toBe(1);
  expect(perPage.length).toBeGreaterThan(2);
  expect((await measure(page)).over).toEqual([]);
});
