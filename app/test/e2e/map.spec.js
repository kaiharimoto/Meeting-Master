'use strict';

// The meeting map window (option A, Timeline), driven against the real
// renderer.
//
// map.html is a standalone page like mini.html, so this spec targets it
// directly and stubs the two halves of its contract: getMap() (the pull, on
// load) and onMapState (the push, thereafter).
//
// The viewport is the TV column itself — 576 x 1080, 30 % of a 1920 x 1080
// screen — so the sizes measured here are the sizes the room reads.

const path = require('path');
const { pathToFileURL } = require('url');
const { test, expect } = require('@playwright/test');

test.use({ viewport: { width: 576, height: 1080 } });

const MAP_URL = pathToFileURL(
  path.resolve(__dirname, '..', '..', 'src', 'renderer', 'map.html')
).href;

// 9:00 this morning, in the browser's (the host's) time zone.
const NINE = (() => {
  const d = new Date();
  d.setHours(9, 0, 0, 0);
  return d.getTime();
})();

const subject = (id, title, visits, ...points) => ({ id, title, visits, points });
const point = (kind, text, at, extra = {}) => ({ kind, text, at, short: '', who: '', link: '', ...extra });

/** The board's 90-minute meeting, as the server would hand it over. */
const NINETY = {
  subjects: [
    subject('cov', 'Holiday coverage', [0, 38],
      point('decided', 'Per-diem covers Dec 24 and 26', 41, { short: 'Dec 24, 26: per-diem' }),
      point('decided', 'Tom takes the Dec 25 night', 44, { short: 'Dec 25: Tom' })),
    subject('vac', 'Vacation requests', [8, 72],
      point('decided', 'Deputies approve if a manager is out', 16, { short: 'Deputies can approve' }),
      point('decided', 'Backlog cleared by Friday', 75)),
    subject('agy', 'Agency spend', [17, 63],
      point('point', '12% over budget', 19),
      point('decided', 'No new agency contracts this quarter', 66, { short: 'No new agency contracts', link: 'cov' })),
    subject('bdg', 'Badge-in system', [29],
      point('point', 'Goes live January 12', 31, { short: 'Live Jan 12' })),
    subject('trn', 'Patient transport', [47],
      point('point', 'ED-to-floor waits up to 3 hours', 50, { short: 'Waits up to 3 hours' }),
      point('open', 'Short of beds, or of porters?', 56, { short: 'Beds or porters?' }),
      point('action', 'track ED-to-floor times', 61, { short: 'track the waits', who: 'Priya' })),
    subject('nxt', 'Next steps', [82],
      point('action', 'night-shift training plan', 84, { short: 'training plan', who: 'Tom', link: 'bdg' }),
      point('point', 'Next meeting December 10', 88, { short: 'Next meeting Dec 10' })),
  ],
  upTo: 90,
};

const NOW = { subject: 'nxt', title: 'Next steps', gist: 'Owners and dates for each item', atMin: 90 };

function state(overrides = {}) {
  return {
    map: NINETY,
    now: NOW,
    status: { state: 'listening', message: '' },
    live: true,
    startedAt: NINE,
    nextRebuildAt: NINE + 100 * 60000,
    ...overrides,
  };
}

/** A two-hour meeting that changes subject every five minutes. */
function longMeeting() {
  const subjects = [];
  for (let i = 0; i < 24; i += 1) {
    subjects.push(subject(`s${i}`, `Subject number ${i}`, [i * 5],
      point('decided', `Decision ${i} that was agreed`, i * 5 + 2),
      point('point', `A figure that mattered in part ${i}`, i * 5 + 3)));
  }
  return { subjects, upTo: 120 };
}

async function boot(page, initial, { now = '' } = {}) {
  await page.addInitScript(
    ({ seed, nowPref }) => {
      if (nowPref) localStorage.setItem('meetingmaster.map.now.v1', nowPref);
      window.__mapCbs = [];
      window.__calls = { pin: [], nowWanted: [], capture: 0, saved: null };
      window.api = {
        getMap: async () => seed,
        onMapState: (cb) => {
          window.__mapCbs.push(cb);
          return () => {};
        },
        mapPin: async (on) => {
          window.__calls.pin.push(on);
          return { ok: true, pinned: on };
        },
        mapNowWanted: async (on) => {
          window.__calls.nowWanted.push(on);
          return { ok: true };
        },
        mapClose: async () => ({ ok: true }),
        mapCapture: async () => {
          window.__calls.capture += 1;
          window.__calls.capturing = document.body.classList.contains('is-capturing');
          return { ok: true, png: 'iVBORw0KGgo=' };
        },
        pickSavePath: async (name) => ({ filePath: `/tmp/${name}` }),
        saveBinaryFile: async (filePath, base64) => {
          window.__calls.saved = { filePath, base64 };
          return { ok: true };
        },
      };
    },
    { seed: initial, nowPref: now }
  );
  await page.goto(MAP_URL);
  // The page fits the column again when the AHMC faces arrive; measure after.
  await page.evaluate(() => document.fonts.ready);
}

function push(page, payload) {
  return page.evaluate((p) => window.__mapCbs.forEach((cb) => cb(p)), payload);
}

const chapterTitles = (page) =>
  page.locator('.ch .ttl').evaluateAll((els) => els.map((e) => e.textContent.trim()));

test('before the first rebuild it says when the map will appear', async ({ page }) => {
  await page.clock.install({ time: NINE + 60000 });
  await boot(page, state({ map: null, now: null, nextRebuildAt: NINE + 5 * 60000 }));
  await expect(page.locator('#map-empty')).toHaveText('Listening. The first map appears about 9:05.');
  await expect(page.locator('#map-legend')).toBeHidden();
});

test('a recording without live transcription says so, instead of an old map', async ({ page }) => {
  await boot(page, state({
    map: null,
    now: null,
    live: false,
    startedAt: 0,
    status: { state: 'off', message: 'The map needs live transcription. Turn on Live transcript before recording to build it.' },
  }));
  await expect(page.locator('#map-empty')).toContainText('Turn on Live transcript');
  await expect(page.locator('.ch')).toHaveCount(0);
});

test('the map arrives on load, and a push replaces it', async ({ page }) => {
  await boot(page, state());
  await expect(page.locator('.ch.cur .ttl')).toHaveText('Next steps');
  await push(page, state({
    map: { subjects: [subject('s1', 'Renewal quote', [0], point('decided', 'Hold the signature', 2))], upTo: 10 },
  }));
  await expect(page.locator('.ch')).toHaveCount(1);
  await expect(page.locator('.ch .ttl')).toHaveText('Renewal quote');
});

// A screen tall enough for every chapter: these two are about the order and
// the marks, not about what the fit lets go (that is the next test's).
const TALL = { width: 576, height: 1800 };

test('chapters run down the rail in time order, with clock times', async ({ page }) => {
  await page.setViewportSize(TALL);
  await boot(page, state());
  expect(await chapterTitles(page)).toEqual([
    'Holiday coverage', 'Vacation requests', 'Agency spend', 'Badge-in system',
    'Holiday coverage', 'Patient transport', 'Agency spend', 'Vacation requests', 'Next steps',
  ]);
  expect(await page.locator('.tm').allTextContents()).toEqual([
    '9:00', '9:08', '9:17', '9:29', '9:38', '9:47', '10:03', '10:12', '10:22',
  ]);
  // The latest chapter is the current one: its time is filled and its title larger.
  const cur = page.locator('.ch.cur');
  await expect(cur).toHaveCount(1);
  await expect(cur.locator('.ttl')).toHaveText('Next steps');
  await expect(cur.locator('.tm.cur')).toHaveText('10:22');
});

test('a return to a subject is marked, and its points move to the latest visit', async ({ page }) => {
  await page.setViewportSize(TALL);
  await boot(page, state());
  const rows = page.locator('.ch');
  // 9:00 Holiday coverage is an earlier visit: grey, no points.
  await expect(rows.nth(0)).toHaveClass(/old/);
  await expect(rows.nth(0).locator('.pt')).toHaveCount(0);
  // 9:38 is the return: a back arrow, and the coverage decisions are here.
  // (At 90 minutes the fit writes older points in their short form.)
  await expect(rows.nth(4).locator('svg.back')).toHaveAttribute('aria-label', 'back to');
  await expect(rows.nth(4).locator('.pt svg[aria-label="Decided"]')).toHaveCount(2);
  await expect(rows.nth(4)).toContainText('Dec 25');
});

test('every decision survives the fit at 90 minutes, and the column fits the TV', async ({ page }) => {
  await boot(page, state());
  const stats = await page.evaluate(() => {
    const body = document.getElementById('map-body');
    const inner = document.getElementById('map-inner');
    const decided = [...inner.querySelectorAll('.pt svg[aria-label="Decided"]')].length;
    let min = Infinity;
    document.querySelectorAll('.tv *').forEach((el) => {
      if (el.closest('svg')) return;
      if ([...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) {
        min = Math.min(min, parseFloat(getComputedStyle(el).fontSize));
      }
    });
    return { fits: inner.offsetHeight <= body.clientHeight, decided, min };
  });
  expect(stats.fits).toBe(true);
  expect(stats.decided).toBe(5);
  expect(stats.min).toBeGreaterThanOrEqual(24);
  // The current chapter keeps its points when it fits on its own.
  await expect(page.locator('.ch.cur .pt')).toHaveCount(2);
  // Who is doing what, and what is still open, outrank grey title-only
  // lines: the four first visits fold into one line before the open
  // question or Priya's action goes. The returns still carry a back arrow.
  await expect(page.locator('.pt svg[aria-label="Open question"]')).toHaveCount(1);
  await expect(page.locator('.pt svg[aria-label="Action"]')).toHaveCount(2);
  await expect(page.locator('.ch.old')).toHaveCount(0);
  await expect(page.locator('.folded > span[aria-hidden="true"]')).toHaveText(
    'Earlier, 9:00–9:38 · 4 subjects: Holiday coverage … Badge-in system'
  );
});

test('kinds read by shape and name, not colour alone; links name their subject', async ({ page }) => {
  await boot(page, state());
  const labels = await page.locator('.ch .pt > svg').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
  expect(labels).toContain('Decided');
  expect(labels).toContain('Action');
  await expect(page.locator('.ch.cur')).toContainText('Tom:');
  await expect(page.locator('.ch.cur .rel')).toHaveText('links to Badge-in system');
  // The key names the marks that made it onto the screen, and only those.
  const [drawn, key] = await page.evaluate(() => [
    ['d', 'q', 'a'].filter((k) => document.querySelector(`.pt > .mk-${k}`)),
    document.getElementById('map-legend').textContent,
  ]);
  expect(drawn).toEqual(['d', 'q', 'a']);
  expect(key).toBe('DecidedOpenActionBack to');
});

test('the key lists only the marks on screen', async ({ page }) => {
  // One subject, decisions only, never revisited: no Open, Action or Back to.
  const map = { subjects: [subject('a', 'Rota', [0], point('decided', 'Rota agreed', 2))], upTo: 10 };
  await boot(page, state({ map, now: null }));
  await expect(page.locator('#map-legend')).toHaveText('Decided');
  // Plain points need no key, so a map of only points has none at all.
  await push(page, state({ map: { subjects: [subject('a', 'Rota', [0], point('point', 'A figure', 2))], upTo: 10 }, now: null }));
  await expect(page.locator('#map-legend')).toBeHidden();
});

test('a two-hour meeting folds its oldest parts and still fits', async ({ page }) => {
  await boot(page, state({ map: longMeeting(), now: null }));
  const fits = await page.evaluate(() => {
    const body = document.getElementById('map-body');
    return document.getElementById('map-inner').offsetHeight <= body.clientHeight;
  });
  expect(fits).toBe(true);
  // What was folded is still named — the first subject (which idea came
  // first) and the last (the one leading into what is on screen), with how
  // many and when — and a screen reader hears every name.
  const fold = page.locator('.folded > span[aria-hidden="true"]');
  await expect(fold).toHaveText(/^Earlier, 9:00–\d+:\d\d · \d+ subjects: Subject number 0 … Subject number \d+$/);
  const [shown, spoken, firstShown] = await page.evaluate(() => [
    document.querySelector('.folded > span[aria-hidden="true"]').textContent,
    document.querySelector('.folded > .vh').textContent,
    document.querySelector('.ch .ttl').textContent.trim(),
  ]);
  const n = Number(/(\d+) subjects/.exec(shown)[1]);
  const last = /… (Subject number \d+)$/.exec(shown)[1];
  // The last folded subject is the one right before the first on screen.
  expect(Number(last.split(' ').pop()) + 1).toBe(Number(firstShown.split(' ').pop()));
  expect(spoken).toContain(Array.from({ length: n }, (_, i) => `Subject number ${i}`).join(', '));
  // The fold ends where the first chapter on screen begins.
  const firstTime = await page.locator('.ch .tm').first().textContent();
  expect(shown).toContain(`–${firstTime.trim()} `);
  // Clamped boxes have no padding, so a cut line cannot peek out below.
  const pads = await page.evaluate(() => ['.folded', '.mstat > span'].map((sel) => {
    const cs = getComputedStyle(document.querySelector(sel));
    return cs.paddingTop + cs.paddingBottom;
  }));
  expect(pads).toEqual(['0px0px', '0px0px']);
  await expect(page.locator('.ch.cur .ttl')).toHaveText('Subject number 23');
  await expect(page.locator('.ch.cur')).toContainText('Decision 23 that was agreed');
});

test('the header shows the minutes so far, and the Now line what is being said', async ({ page }) => {
  await page.clock.install({ time: NINE + 93 * 60000 });
  await boot(page, state());
  await expect(page.locator('#map-elapsed')).toHaveText('93 min');
  await expect(page.locator('#map-now-title')).toHaveText('Now · Next steps');
  await expect(page.locator('#map-now-at')).toHaveText('as of 10:30');
  await expect(page.locator('#map-now-gist')).toHaveText('Owners and dates for each item');
  // With the Now line up, its own "as of" says what is current.
  await expect(page.locator('#map-rebuilt')).toBeHidden();

  await push(page, state({ live: false }));
  await expect(page.locator('#map-elapsed')).toHaveText('Ended');
  // Found by review: after the meeting nothing said how far the map got.
  await expect(page.locator('#map-rebuilt')).toHaveText('Map up to 10:30');
});

test('turning the Now line off brings back how fresh the map is, and is remembered', async ({ page }) => {
  // 10:31, in the meeting: the next rebuild (10:40) is still ahead.
  await page.clock.install({ time: NINE + 91 * 60000 });
  await boot(page, state());
  const toggle = page.locator('#map-now-toggle');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#map-now')).toBeHidden();
  await expect(page.locator('#map-rebuilt')).toHaveText('Map up to 10:30 · next about 10:40');
  expect(await page.evaluate(() => localStorage.getItem('meetingmaster.map.now.v1'))).toBe('0');

  await page.reload();
  await expect(page.locator('#map-now-toggle')).toHaveAttribute('aria-pressed', 'false');
});

test('the status line only interrupts when something is actually wrong', async ({ page }) => {
  await boot(page, state());
  await expect(page.locator('#map-status')).toBeHidden();
  await push(page, state({ status: { state: 'asking', message: 'Rebuilding the map…' } }));
  await expect(page.locator('#map-status')).toBeHidden();
  await push(page, state({ status: { state: 'error', message: 'The last rebuild failed — timeout. Retrying in two minutes.' } }));
  await expect(page.locator('#map-status')).toHaveText(/last rebuild failed/);
  await expect(page.locator('#map-status')).toHaveAttribute('aria-live', 'polite');
  // …and the map it already had stays up. The line takes room, which comes
  // out of plain points and actions before decisions and open questions; and
  // whatever is left out is counted, never silently gone.
  await expect(page.locator('.ch.cur .ttl')).toHaveText('Next steps');
  await expect(page.locator('.folded')).toBeVisible();
  expect(await decisionsLeftOut(page, NINETY.subjects, ['decided', 'open'])).toEqual([]);
  await expect(page.locator('.pt svg[aria-label="Open question"]')).toHaveCount(1);
  const unshown = await page.locator('.unshown > span[aria-hidden="true"]').textContent();
  const counted = await page.evaluate(() => document.querySelectorAll('.pt svg[aria-label="Decided"]').length);
  expect(unshown).toBe(`Not shown, to fit: ${5 - counted} decided · 1 action`);
});

test('the pin toggles and reports itself to the main process', async ({ page }) => {
  await boot(page, state());
  const pin = page.locator('#map-pin');
  await expect(pin).toHaveAttribute('aria-pressed', 'true');
  await pin.click();
  await expect(pin).toHaveAttribute('aria-pressed', 'false');
  await pin.click();
  await expect(pin).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => window.__calls.pin)).toEqual([true, false, true]);
});

test('Save captures the window without its controls and saves a dated PNG', async ({ page }) => {
  await boot(page, state());
  await page.locator('.mh').hover();
  await page.locator('#map-save').click();
  await expect.poll(() => page.evaluate(() => window.__calls.saved)).not.toBeNull();
  const calls = await page.evaluate(() => window.__calls);
  expect(calls.capture).toBe(1);
  expect(calls.capturing).toBe(true);
  expect(calls.saved.filePath).toMatch(/meeting-map-\d{4}-\d{2}-\d{2}\.png$/);
  expect(calls.saved.base64).toBe('iVBORw0KGgo=');
  await expect(page.locator('body')).not.toHaveClass(/is-capturing/);
});

test('the column scales with the window, so a laptop window reads like the TV', async ({ page }) => {
  await page.setViewportSize({ width: 432, height: 810 });
  await boot(page, state());
  const scale = await page.locator('#map-stage').evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);
  expect(scale).toBeCloseTo(432 / 576, 3);
  // The same column as on the TV, smaller: the same chapters, every decision.
  expect(await chapterTitles(page)).toEqual([
    'Holiday coverage', 'Patient transport', 'Agency spend', 'Vacation requests', 'Next steps',
  ]);
  await expect(page.locator('.pt svg[aria-label="Decided"]')).toHaveCount(5);
});

test('the text scale setting reaches this window', async ({ page }) => {
  await boot(page, state({ map: { subjects: [subject('s1', 'Renewal quote', [0])], upTo: 5 } }));
  const size = () => page.locator('.ch .ttl').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const before = await size();
  await page.evaluate(() => document.documentElement.style.setProperty('--fs-scale', '1.25'));
  expect(await size()).toBeGreaterThan(before * 1.2);
});

test('the map stays light even for a laptop that once chose the dark theme', async ({ page }) => {
  // Notation is light only from v0.25.0; an old stored choice is ignored.
  await page.addInitScript(() => localStorage.setItem('meetingmaster.theme.v1', 'dark'));
  await boot(page, state());
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
  const bg = await page.locator('.tv').evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(bg).toBe('rgb(255, 255, 255)');
});

test('a window wider than the TV column gets longer lines, never fewer decisions', async ({ page }) => {
  // Scaling by width alone made a wide window show LESS of the meeting the
  // bigger it got: the type grew until the 90-minute map stopped fitting.
  // From v0.27.2 a landscape window is the TV, laid out as the whole screen.
  await page.setViewportSize({ width: 1600, height: 900 });
  await boot(page, state());
  await expect(page.locator('body')).toHaveClass(/\bfull\b/);
  const scale = await page.locator('#room-stage').evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);
  expect(scale).toBeCloseTo(900 / 1080, 3);
  // Every decision, in the timeline or the current subject on the right.
  await expect(page.locator('.pt:visible svg[aria-label="Decided"]')).toHaveCount(5);
  const fits = await page.evaluate(() => {
    const el = document.getElementById('map-inner');
    return el.scrollWidth <= el.clientWidth + 1;
  });
  expect(fits).toBe(true);
});

test('the largest Text size still fits, and the times stay clear of the rail', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('meetingmaster.textscale.v1', '1.25'));
  await boot(page, state());
  const r = await page.evaluate(() => {
    const body = document.getElementById('map-body');
    const inner = document.getElementById('map-inner');
    const clash = [...document.querySelectorAll('.ch')].filter((ch) => {
      const tm = ch.querySelector('.tm').getBoundingClientRect();
      const dot = ch.querySelector('.dot').getBoundingClientRect();
      return tm.right > dot.left;
    }).length;
    return {
      fits: inner.offsetHeight <= body.clientHeight,
      clash,
      cur: document.querySelector('.ch.cur .ttl')?.textContent,
    };
  });
  expect(r.fits).toBe(true);
  expect(r.clash).toBe(0);
  expect(r.cur).toBe('Next steps');
});

test('a smaller Text size does not shrink the room\'s type below the board sizes', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('meetingmaster.textscale.v1', '0.9'));
  await boot(page, state());
  const min = await page.evaluate(() => {
    let m = Infinity;
    document.querySelectorAll('.tv *').forEach((el) => {
      if (el.closest('svg') || el.closest('.vh')) return;
      if ([...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) {
        m = Math.min(m, parseFloat(getComputedStyle(el).fontSize));
      }
    });
    return m;
  });
  expect(min).toBeGreaterThanOrEqual(24);
});

test('a current subject too long for the column keeps its newest points, not its oldest', async ({ page }) => {
  // Each subject shows at most three points (the board's rule), so only long
  // points at a large Text size can overflow the current chapter on its own.
  await page.addInitScript(() => localStorage.setItem('meetingmaster.textscale.v1', '1.25'));
  const long = (i) => `Decision ${i}: ` + 'with a great many words in it that wrap onto line after line of the column '.repeat(3).trim();
  await boot(page, state({
    map: {
      subjects: [
        subject('a', 'Opening', [0]),
        subject('b', 'One very long subject', [5],
          point('decided', long(1), 6), point('decided', long(2), 8), point('decided', long(3), 9)),
      ],
      upTo: 30,
    },
  }));
  const r = await page.evaluate(() => ({
    fits: document.getElementById('map-inner').offsetHeight <= document.getElementById('map-body').clientHeight,
    shown: [...document.querySelectorAll('.ch.cur .pt')].map((el) => el.textContent),
    tight: document.getElementById('map-inner').classList.contains('tight'),
    // Under the clamp no point is taller than its one line.
    tallest: Math.max(...[...document.querySelectorAll('.ch.cur .pt > div')].map((el) => el.getBoundingClientRect().height)),
    line: parseFloat(getComputedStyle(document.querySelector('.ch.cur .pt')).lineHeight),
  }));
  expect(r.fits).toBe(true);
  // Never a current subject with nothing under it: the newest decision stays,
  // and whatever is left out is the oldest.
  expect(r.shown.length).toBeGreaterThan(0);
  expect(r.shown.at(-1)).toContain('Decision 3:');
  const nums = r.shown.map((t) => Number(/Decision (\d):/.exec(t)[1]));
  expect(nums).toEqual([3, 2, 1].slice(0, nums.length).reverse());
  if (r.tight) expect(r.tallest).toBeLessThanOrEqual(r.line + 1);
  await expect(page.locator('.ch.cur .ttl')).toHaveText('One very long subject');
});

test('when even the current title will not fit, every line is clamped rather than cut off', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('meetingmaster.textscale.v1', '1.25'));
  const title = 'An absurdly long subject title '.repeat(14).trim();
  await boot(page, state({
    map: { subjects: [subject('b', title, [5], point('decided', 'Hold the signature', 6))], upTo: 30 },
    status: { state: 'error', message: 'The last rebuild failed — timeout. Retrying in two minutes.' },
  }));
  const r = await page.evaluate(() => ({
    fits: document.getElementById('map-inner').offsetHeight <= document.getElementById('map-body').clientHeight,
    tight: document.getElementById('map-inner').classList.contains('tight'),
  }));
  expect(r.tight).toBe(true);
  expect(r.fits).toBe(true);
});

test('after the meeting the Now line reads as the last thing discussed', async ({ page }) => {
  await boot(page, state({ live: false }));
  await expect(page.locator('#map-now-title')).toHaveText('Last discussed · Next steps');
  await expect(page.locator('#map-now')).toHaveAttribute('data-stale', 'ended');
});

test('a Now line the loop has not refreshed for a while stops claiming to be now', async ({ page }) => {
  await page.clock.install({ time: NINE + 92 * 60000 });
  await boot(page, state());
  await expect(page.locator('#map-now-title')).toHaveText('Now · Next steps');
  await expect(page.locator('#map-now')).not.toHaveAttribute('data-stale', /.+/);
  // Eight minutes with no fresh line: the header ticks on its own timer.
  await page.clock.runFor(6 * 60000);
  await expect(page.locator('#map-now-title')).toHaveText('Last heard · Next steps');
  await expect(page.locator('#map-now')).toHaveAttribute('data-stale', 'old');
});

test('the status line is one permanent live region, empty when all is well', async ({ page }) => {
  // A region that is unhidden and filled in the same task is not reliably
  // announced; one that exists from the start and changes its text is.
  await boot(page, state());
  const status = page.locator('#map-status');
  await expect(status).toHaveAttribute('role', 'status');
  await expect(status).toHaveText('');
  await push(page, state({ status: { state: 'error', message: 'The last rebuild failed — timeout.' } }));
  await expect(status).toHaveText(/last rebuild failed/);
  await push(page, state());
  await expect(status).toHaveText('');
  await expect(status).toBeHidden();
  await expect(page.locator('h1')).toHaveText('Meeting map');
});

test('when live transcription stops on its own, the map says it stopped', async ({ page }) => {
  await boot(page, state());
  const message = 'Live transcription stopped, so the map is no longer updating. The recording goes on.';
  await push(page, state({ live: false, status: { state: 'lost', message } }));
  // The meeting goes on; only the map has stopped.
  await expect(page.locator('#map-elapsed')).toHaveText('Map stopped');
  await expect(page.locator('#map-status')).toHaveText(message);
  // The last map stays up, and its Now line no longer claims to be current —
  // nor that the meeting is over.
  await expect(page.locator('.ch.cur .ttl')).toHaveText('Next steps');
  await expect(page.locator('#map-now-title')).toHaveText('Last heard · Next steps');
  await expect(page.locator('#map-now')).toHaveAttribute('data-stale', 'old');
});

test('a meeting that ends after the map stopped says so over the map, not a plain "Ended"', async ({ page }) => {
  // Found by review: the loop's message was built and never shown; the TV
  // read "Ended" and "Last discussed", as if the map covered the meeting.
  await boot(page, state());
  const message = 'The meeting has ended. Live transcription had stopped during it, so the map stopped updating then.';
  await push(page, state({ live: false, status: { state: 'stopped', message, early: true } }));
  await expect(page.locator('#map-elapsed')).toHaveText('Map stopped');
  await expect(page.locator('#map-status')).toHaveText(message);
  await expect(page.locator('#map-now-title')).toHaveText('Last heard · Next steps');
  // An ordinary end stays quiet: the header says it.
  await push(page, state({ live: false, status: { state: 'stopped', message: 'The meeting has ended.' } }));
  await expect(page.locator('#map-elapsed')).toHaveText('Ended');
  await expect(page.locator('#map-status')).toHaveText('');
  await expect(page.locator('#map-now-title')).toHaveText('Last discussed · Next steps');
});

test('before any map, a failure is said in a live region', async ({ page }) => {
  await boot(page, state({ map: null, now: null }));
  const empty = page.locator('#map-empty');
  await expect(empty).toHaveAttribute('role', 'status');
  await push(page, state({ map: null, now: null, live: false, status: { state: 'lost', message: 'Live transcription stopped.' } }));
  await expect(empty).toHaveText('Live transcription stopped.');
});

test('the Now line setting reaches the main process, on load and on every change', async ({ page }) => {
  // Off is a setting, not a hidden strip: the main process stops asking for it.
  await boot(page, state());
  expect(await page.evaluate(() => window.__calls.nowWanted)).toEqual([true]);
  await page.locator('#map-now-toggle').click();
  expect(await page.evaluate(() => window.__calls.nowWanted)).toEqual([true, false]);
});

test('window controls show a focus ring that is not the On colour', async ({ page }) => {
  await boot(page, state());
  await page.keyboard.press('Tab');
  const ring = await page.evaluate(() => {
    const cs = getComputedStyle(document.activeElement);
    return { id: document.activeElement.id, style: cs.outlineStyle, width: cs.outlineWidth, color: cs.outlineColor, offset: cs.outlineOffset };
  });
  expect(ring.id).toMatch(/^map-/);
  expect(ring).toMatchObject({ style: 'solid', width: '3px', color: 'rgb(26, 26, 24)', offset: '2px' });
});

// ---- Round-three regressions ------------------------------------------------------

/** For each chapter on screen, the decisions it holds that are not shown but
 *  would fit if they were, in their short form. The fit must leave none. */
function decisionsLeftOut(page, subjects, kinds = ['decided']) {
  return page.evaluate(([subs, kinds]) => {
    const body = document.getElementById('map-body');
    const inner = document.getElementById('map-inner');
    const out = [];
    for (const li of document.querySelectorAll('.ch:not(.old)')) {
      const title = li.querySelector('.ttl').textContent.trim();
      const s = subs.find((x) => x.title === title);
      if (!s) continue;
      const shown = [...li.querySelectorAll('.pt > div')].map((d) => d.textContent);
      for (const d of s.points.filter((p) => kinds.includes(p.kind))) {
        if (shown.some((x) => x.includes(d.text) || (d.short && x.includes(d.short)))) continue;
        const probe = document.createElement('div');
        probe.className = 'pt';
        probe.innerHTML = `<svg class="mk mk-d" viewBox="0 0 28 28"></svg><div>${d.short || d.text}</div>`;
        li.querySelector('.body').appendChild(probe);
        if (inner.offsetHeight <= body.clientHeight) out.push(`${title}: ${d.short || d.text}`);
        probe.remove();
      }
    }
    return out;
  }, [subjects, kinds]);
}

const setScale = (page, scale) =>
  page.addInitScript((s) => localStorage.setItem('meetingmaster.textscale.v1', s), String(scale));

for (const scale of [1, 1.12, 1.25]) {
  test(`no decision is left out that fits, at text size ${scale}, with an error line too`, async ({ page }) => {
    await setScale(page, scale);
    await boot(page, state());
    expect(await decisionsLeftOut(page, NINETY.subjects, ['decided', 'open'])).toEqual([]);
    await push(page, state({ status: { state: 'error', message: 'Map not updated — trying again in two minutes (the home server was too slow).' } }));
    expect(await decisionsLeftOut(page, NINETY.subjects, ['decided', 'open'])).toEqual([]);
    // …and at the larger sizes, the room a smaller key frees goes to them.
    await expect(page.locator('.pt svg[aria-label="Decided"]').first()).toBeVisible();
  });
}

// A case a reviewer's fuzz found: a chapter brought back from the fold came
// back as a bare title, its decisions still out, though they fitted.
const UNFOLD_CASE = {"subjects":[{"id":"s0","title":"T0 security vacation","visits":[0,65],"points":[{"kind":"decided","text":"vacation transport security security transport vacation","at":65,"short":"payroll security","who":"","link":""},{"kind":"action","text":"laundry coverage badge transport","at":66,"short":"","who":"Priya","link":""}]},{"id":"s1","title":"T1 badge audit coverage vacation","visits":[9],"points":[]},{"id":"s2","title":"T2 holiday badge training beds","visits":[15],"points":[{"kind":"decided","text":"payroll parking training payroll coverage","at":15,"short":"","who":"","link":""}]},{"id":"s3","title":"T3 payroll beds vacation","visits":[21],"points":[{"kind":"decided","text":"vacation payroll security audit laundry security","at":21,"short":"coverage audit","who":"","link":""},{"kind":"open","text":"beds security pharmacy security","at":22,"short":"beds payroll","who":"","link":""}]},{"id":"s4","title":"T4 security","visits":[29,92],"points":[{"kind":"point","text":"vacation beds coverage training security parking badge coverage payroll","at":92,"short":"badge coverage","who":"","link":""},{"kind":"decided","text":"audit coverage transport agency coverage transport beds badge coverage audit","at":93,"short":"badge security","who":"","link":""}]},{"id":"s5","title":"T5 vacation coverage","visits":[33],"points":[{"kind":"action","text":"transport transport beds audit pharmacy transport audit holiday","at":33,"short":"badge laundry","who":"Priya","link":""}]},{"id":"s6","title":"T6 laundry audit training pharmacy","visits":[39,61],"points":[{"kind":"action","text":"vacation transport badge parking agency agency laundry badge","at":61,"short":"","who":"Priya","link":""},{"kind":"point","text":"training laundry coverage pharmacy vacation","at":62,"short":"","who":"","link":""}]},{"id":"s7","title":"T7 security vacation audit","visits":[47],"points":[]},{"id":"s8","title":"T8 payroll parking parking coverage","visits":[50],"points":[{"kind":"action","text":"payroll beds holiday badge beds beds payroll badge training coverage","at":50,"short":"audit laundry","who":"Priya","link":""},{"kind":"point","text":"training badge vacation parking vacation transport","at":51,"short":"pharmacy agency","who":"","link":""}]},{"id":"s9","title":"T9 parking payroll laundry training","visits":[54,95],"points":[{"kind":"point","text":"badge coverage security vacation pharmacy agency audit pharmacy laundry","at":95,"short":"","who":"","link":""},{"kind":"open","text":"security holiday agency training audit pharmacy vacation","at":96,"short":"badge vacation","who":"","link":""},{"kind":"open","text":"holiday training coverage security audit payroll agency transport badge","at":97,"short":"","who":"","link":""}]},{"id":"s10","title":"T10 payroll beds agency","visits":[57],"points":[]},{"id":"s11","title":"T11 agency","visits":[62,83],"points":[]}],"upTo":137};
const UNFOLD_NOW = {"subject":"","title":"holiday training holiday audit","gist":"beds audit training transport laundry beds holiday holiday","atMin":67};

test('a chapter that unfolds brings its decisions back with it', async ({ page }) => {
  await setScale(page, 1.25);
  await boot(page, state({ map: UNFOLD_CASE, now: UNFOLD_NOW, startedAt: NINE, nextRebuildAt: 0 }));
  expect(await decisionsLeftOut(page, UNFOLD_CASE.subjects)).toEqual([]);
  const fits = await page.evaluate(() => document.getElementById('map-inner').offsetHeight <= document.getElementById('map-body').clientHeight);
  expect(fits).toBe(true);
});

/** Alternating between two subjects: every chapter after the first two is a
 *  return, so wherever the fold ends, it ends on one. */
function backAndForth() {
  const a = [];
  const b = [];
  for (let m = 0; m <= 100; m += 10) a.push(m);
  for (let m = 5; m <= 95; m += 10) b.push(m);
  return {
    subjects: [
      subject('a', 'Holiday coverage', a, point('decided', 'Per-diem covers Dec 24 and 26', 101)),
      subject('b', 'Vacation requests', b, point('open', 'Who approves when the manager is away?', 96)),
      subject('c', 'Patient transport', [110],
        point('point', 'ED-to-floor waits up to three hours on weekend nights', 111),
        point('open', 'Short of beds on the floors, or short of porters?', 113),
        point('action', 'track ED-to-floor times for two weeks', 115, { who: 'Priya' })),
    ],
    upTo: 118,
  };
}

test('the fold line names the chapter it ends on, a return included, and is never cut', async ({ page }) => {
  await boot(page, state({ map: backAndForth(), now: null }));
  const r = await page.evaluate(() => {
    const fold = document.querySelector('.folded');
    return {
      shown: fold.querySelector('span[aria-hidden="true"]').textContent,
      clamp: getComputedStyle(fold).webkitLineClamp,
      cut: fold.scrollHeight > fold.clientHeight + 1,
      firstOnScreen: document.querySelector('.ch .tm').textContent.trim(),
    };
  });
  expect(r.clamp).toBe('none');
  expect(r.cut).toBe(false);
  // The chapter before the first on screen is a return; the line says so.
  const [h, mm] = r.firstOnScreen.split(':').map(Number);
  const before = (h === 9 ? 0 : 60) + mm - 5;
  const subjectBefore = before % 10 === 0 ? 'Holiday coverage' : 'Vacation requests';
  expect(r.shown).toMatch(new RegExp(`^Earlier, 9:00–${r.firstOnScreen} · 2 subjects: Holiday coverage … back to ${subjectBefore}$`));
});

const LONG_TITLE = 'Holiday coverage for the emergency department xx'.slice(0, 48);
const LONG_GIST = 'Whether per-diem nurses can cover both the night of the 24th and the 26th'.slice(0, 72);

for (const scale of [1, 1.25]) {
  test(`a long subject in the Now line wraps inside the column, at text size ${scale}`, async ({ page }) => {
    await setScale(page, scale);
    await boot(page, state({ now: { subject: '', title: LONG_TITLE, gist: LONG_GIST, atMin: 90 } }));
    const r = await page.evaluate(() => {
      const now = document.getElementById('map-now');
      const right = Math.max(...[...now.querySelectorAll('*')].map((e) => e.getBoundingClientRect().right));
      const cut = (id) => {
        const e = document.getElementById(id);
        return e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1;
      };
      return {
        right,
        width: window.innerWidth,
        titleCut: cut('map-now-title'),
        gistCut: cut('map-now-gist'),
        fits: document.getElementById('map-inner').offsetHeight <= document.getElementById('map-body').clientHeight,
      };
    });
    expect(r.right).toBeLessThanOrEqual(r.width - 24 + 0.5);
    expect(r.titleCut).toBe(false);
    expect(r.gistCut).toBe(false);
    expect(r.fits).toBe(true);
  });
}

test('a failed save says so in plain words, refits the map, keeps focus, and clears', async ({ page }) => {
  await page.clock.install({ time: NINE + 92 * 60000 });
  await boot(page, state());
  await page.evaluate(() => {
    window.api.saveBinaryFile = async () => {
      throw new Error("EACCES: permission denied, open '/x/meeting-map.png'");
    };
  });
  await page.locator('#map-save').focus();
  await page.keyboard.press('Enter');
  const status = page.locator('#map-status');
  await expect(status).toHaveText('Could not save the map there: that folder does not allow it. Choose another folder.');
  await expect(page.locator('#map-save')).toBeFocused();
  const fits = () => page.evaluate(() => document.getElementById('map-inner').offsetHeight <= document.getElementById('map-body').clientHeight);
  expect(await fits()).toBe(true);
  await page.clock.runFor(21000);
  await expect(status).toHaveText('');
  expect(await fits()).toBe(true);
});

test('focus comes back to Save after a picture is taken', async ({ page }) => {
  await boot(page, state());
  await page.locator('#map-save').focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => window.__calls.saved)).not.toBeNull();
  await expect(page.locator('#map-save')).toBeFocused();
});

test('before the first map, a busy server is said, and a time already past is not promised', async ({ page }) => {
  await page.clock.install({ time: NINE + 8 * 60000 });
  await boot(page, state({ map: null, now: null, nextRebuildAt: NINE + 5 * 60000 }));
  const empty = page.locator('#map-empty');
  await expect(empty).toHaveText('Listening. The first map appears shortly.');
  const message = 'The home server is busy with other work — the map will start when it is free.';
  await push(page, state({ map: null, now: null, status: { state: 'waiting', message } }));
  await expect(empty).toHaveText(message);
});

test('the empty-state live region is not rewritten when nothing changed', async ({ page }) => {
  await page.clock.install({ time: NINE + 60000 });
  await boot(page, state({ map: null, now: null, nextRebuildAt: NINE + 5 * 60000 }));
  await page.evaluate(() => {
    window.__writes = 0;
    new MutationObserver((m) => (window.__writes += m.length)).observe(document.getElementById('map-empty'), {
      childList: true,
      characterData: true,
      subtree: true,
    });
  });
  for (let i = 0; i < 3; i += 1) await push(page, state({ map: null, now: null, nextRebuildAt: NINE + 5 * 60000 }));
  expect(await page.evaluate(() => window.__writes)).toBe(0);
});

for (const size of [{ width: 576, height: 1080 }, { width: 432, height: 810 }]) {
  test(`the window controls cover the wordmark, not the elapsed time (${size.width} px)`, async ({ page }) => {
    await page.setViewportSize(size);
    await boot(page, state());
    await page.locator('.mh').hover();
    const [ctl, el] = await page.evaluate(() =>
      ['.map-ctl', '#map-elapsed'].map((sel) => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return { l: r.left, r: r.right, t: r.top, b: r.bottom };
      })
    );
    const overlap = ctl.l < el.r && el.l < ctl.r && ctl.t < el.b && el.t < ctl.b;
    expect(overlap).toBe(false);
  });
}

test('the current chapter is marked for screen readers, and the controls are a group', async ({ page }) => {
  await boot(page, state());
  await expect(page.locator('.ch[aria-current="true"]')).toHaveCount(1);
  await expect(page.locator('.ch[aria-current="true"] .ttl')).toHaveText('Next steps');
  await expect(page.locator('.map-ctl')).toHaveAttribute('role', 'group');
});

test('the rail that joins the stops reads against white (3:1)', async ({ page }) => {
  await boot(page, state());
  const ratio = await page.locator('.rail').evaluate((el) => {
    const [r, g, b] = getComputedStyle(el).backgroundColor.match(/\d+/g).map(Number);
    const lin = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const L = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    return 1.05 / (L + 0.05);
  });
  expect(ratio).toBeGreaterThanOrEqual(3);
});

test('Text size and contrast changed in the main window reach an open map', async ({ page, context }) => {
  await boot(page, state());
  const size = () => page.locator('.ch.cur .ttl').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const before = await size();
  // Another window of the app, on the same file:// storage.
  const other = await context.newPage();
  await other.goto(MAP_URL);
  await other.evaluate(() => {
    localStorage.setItem('meetingmaster.textscale.v1', '1.25');
    localStorage.setItem('meetingmaster.contrast.v1', 'high');
  });
  await expect.poll(size).toBeGreaterThan(before * 1.2);
  expect(await page.evaluate(() => document.documentElement.dataset.contrast)).toBe('high');
  // The column is fitted again at the new size.
  const fits = await page.evaluate(() => document.getElementById('map-inner').offsetHeight <= document.getElementById('map-body').clientHeight);
  expect(fits).toBe(true);
  await other.evaluate(() => {
    localStorage.removeItem('meetingmaster.textscale.v1');
    localStorage.removeItem('meetingmaster.contrast.v1');
  });
  await expect.poll(size).toBe(before);
  expect(await page.evaluate(() => document.documentElement.dataset.contrast)).toBeUndefined();
});

// ---- Round-four regressions -------------------------------------------------------

test('what the fit leaves out is counted on a line of its own, and said in full', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('meetingmaster.textscale.v1', '1.25'));
  await boot(page, state());
  const r = await page.evaluate(() => {
    const line = document.querySelector('.unshown');
    const shown = (k) => document.querySelectorAll(`.pt svg[aria-label="${k}"]`).length;
    return {
      seen: line && line.querySelector('span[aria-hidden="true"]').textContent,
      heard: line && line.querySelector('.vh').textContent,
      decided: shown('Decided'),
      open: shown('Open question'),
      action: shown('Action'),
      fits: document.getElementById('map-inner').offsetHeight <= document.getElementById('map-body').clientHeight,
    };
  });
  expect(r.fits).toBe(true);
  // NINETY has five decisions, one open question and two actions.
  const parts = [];
  if (5 - r.decided) parts.push(`${5 - r.decided} decided`);
  if (1 - r.open) parts.push(`${1 - r.open} open`);
  if (2 - r.action) parts.push(`${2 - r.action} action${2 - r.action === 1 ? '' : 's'}`);
  expect(parts.length).toBeGreaterThan(0);
  expect(r.seen).toBe(`Not shown, to fit: ${parts.join(' · ')}`);
  expect(r.heard).toMatch(/^Not shown on screen, to fit: /);
  // Nothing left out at text size 1 with room to spare: no line at all.
  await page.evaluate(() => localStorage.setItem('meetingmaster.textscale.v1', '1'));
  await page.setViewportSize({ width: 576, height: 1800 });
  await push(page, state());
  await expect(page.locator('.unshown')).toHaveCount(0);
});

test('a plain point said just now gives way before a decision said an hour ago', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('meetingmaster.textscale.v1', '1.25'));
  await boot(page, state({ status: { state: 'error', message: 'Map not updated — trying again in two minutes (the home server was too slow).' } }));
  const r = await page.evaluate(() => ({
    cur: [...document.querySelectorAll('.ch.cur .pt > div')].map((d) => d.textContent),
    decided: document.querySelectorAll('.pt svg[aria-label="Decided"]').length,
  }));
  expect(r.decided).toBeGreaterThan(0);
  expect(r.cur.join(' ')).not.toContain('Next meeting');
  // The current chapter still says what is being settled.
  expect(r.cur.length).toBeGreaterThan(0);
});

test('the Now line says "back to" when the talk returned to a subject the map has not caught up with', async ({ page }) => {
  await page.clock.install({ time: NINE + 91 * 60000 });
  await boot(page, state({ now: { subject: 'cov', title: 'Holiday coverage', gist: 'Who covers New Year', atMin: 90 } }));
  await expect(page.locator('.ch.cur .ttl')).toHaveText('Next steps');
  await expect(page.locator('#map-now-title')).toHaveText('Now · back to Holiday coverage');
  // The subject the map highlights is just "Now"; one the map does not know
  // yet is new, not a return.
  await push(page, state());
  await expect(page.locator('#map-now-title')).toHaveText('Now · Next steps');
  // A subject the map does not have at all is new, not a return.
  await push(page, state({ now: { subject: '', title: 'Parking', gist: 'Staff lot closes', atMin: 90 } }));
  await expect(page.locator('#map-now-title')).toHaveText('Now · new: Parking');
});

test('"back to" and "new:" only for a Now line newer than the map it sits under', async ({ page }) => {
  // The last chapter (Next steps) starts at minute 82 and the map is as of 90.
  // A line from minute 81 about transport is older than both: the room did not
  // go back, the line is just older than the rebuild (the Now ask is skipped
  // while a rebuild holds the GPU).
  await page.clock.install({ time: NINE + 83 * 60000 });
  await boot(page, state({ now: { subject: 'trn', title: 'Patient transport', gist: 'Porter rota', atMin: 81 } }));
  await expect(page.locator('.ch.cur .ttl')).toHaveText('Next steps');
  await expect(page.locator('#map-now-title')).toHaveText('Now · Patient transport');
  // A subject the map does not name, from before the map was built: the map
  // has caught up with it, perhaps under another title. Not "new".
  await push(page, state({ now: { subject: '', title: 'Parking', gist: 'Staff lot closes', atMin: 85 } }));
  await expect(page.locator('#map-now-title')).toHaveText('Now · Parking');
});

test('a failed save before the first map still says so', async ({ page }) => {
  await boot(page, state({ map: null, now: null }));
  await page.evaluate(() => {
    window.api.mapCapture = async () => ({ ok: false });
  });
  await page.locator('#map-save').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#map-status')).toHaveText('Could not save the map: the window could not be captured.');
});

test('the first-map time never slips later: once passed, it says shortly', async ({ page }) => {
  await page.clock.install({ time: NINE + 60000 });
  await boot(page, state({ map: null, now: null, nextRebuildAt: NINE + 5 * 60000 }));
  const empty = page.locator('#map-empty');
  await expect(empty).toHaveText('Listening. The first map appears about 9:05.');
  // A quiet retry pushes the next ask back: the promise stays.
  await push(page, state({ map: null, now: null, nextRebuildAt: NINE + 7 * 60000 }));
  await expect(empty).toHaveText('Listening. The first map appears about 9:05.');
  await page.clock.runFor(5 * 60000);
  await push(page, state({ map: null, now: null, nextRebuildAt: NINE + 9 * 60000 }));
  await expect(empty).toHaveText('Listening. The first map appears shortly.');
  // A new meeting makes a new promise.
  await push(page, state({ map: null, now: null, startedAt: NINE + 6 * 60000, nextRebuildAt: NINE + 16 * 60000 }));
  await expect(empty).toHaveText('Listening. The first map appears about 9:16.');
});

test('a click does not keep the window controls up; keyboard focus does', async ({ page }) => {
  await boot(page, state());
  const ctl = page.locator('.map-ctl');
  // What holds them up once the pointer leaves the window: the click leaves
  // focus on the button, but not focus-visible.
  const held = () => ctl.evaluate((el) => el.matches(':has(:focus-visible)'));
  await page.locator('#map-pin').click();
  expect(await held()).toBe(false);
  await page.keyboard.press('Tab');
  expect(await held()).toBe(true);
});

test('in tight mode the current title gets its full length back when it fits, and no hidden line peeks', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('meetingmaster.textscale.v1', '1.25'));
  const long = (i) => `Decision ${i}: ` + 'with a great many words in it that wrap onto line after line of the column '.repeat(4).trim();
  await boot(page, state({
    map: {
      subjects: [subject('b', 'Weekend agency staffing for the surgical floors over the holidays', [5],
        point('decided', long(1), 6), point('decided', long(2), 8))],
      upTo: 30,
    },
  }));
  const r = await page.evaluate(() => {
    const inner = document.getElementById('map-inner');
    const ttl = document.querySelector('.ch.cur .ttl');
    return {
      tight: inner.classList.contains('tight'),
      fits: inner.offsetHeight <= document.getElementById('map-body').clientHeight,
      full: ttl.classList.contains('full'),
      cut: ttl.scrollHeight > ttl.clientHeight + 1,
      lh: getComputedStyle(ttl).lineHeight,
      fs: getComputedStyle(ttl).fontSize,
    };
  });
  expect(r.tight).toBe(true);
  expect(r.fits).toBe(true);
  // The title fits whole here, so it is not clamped.
  expect(r.full).toBe(true);
  expect(r.cut).toBe(false);
});

test('a fold line with long titles is cut down to the first subject past three lines', async ({ page }) => {
  const title = (i) => `Subject ${i} about the holiday rota for the emergency department nurses and porters`;
  const subjects = [];
  for (let i = 0; i < 24; i += 1) {
    subjects.push(subject(`s${i}`, title(i), [i * 5], point('decided', `Decision ${i} that was agreed`, i * 5 + 2)));
  }
  await boot(page, state({ map: { subjects, upTo: 120 }, now: null }));
  const r = await page.evaluate(() => {
    const fold = document.querySelector('.folded');
    return {
      shown: fold.querySelector('span[aria-hidden="true"]').textContent,
      spoken: fold.querySelector('.vh').textContent,
      lines: fold.offsetHeight / parseFloat(getComputedStyle(fold).lineHeight),
    };
  });
  expect(r.shown).toMatch(/^Earlier, 9:00–\d+:\d\d · \d+ subjects(: from Subject 0 about the holiday rota.*)?$/);
  expect(r.lines).toBeLessThanOrEqual(3.5);
  // A screen reader still hears every name.
  expect(r.spoken).toContain('Subject 1 about the holiday rota');
});

// ---- The fit, fuzzed --------------------------------------------------------------
// Random server-shaped maps, text sizes, window sizes, a Now line and a status
// line; after each render, what any fit must hold. A reviewer's fuzz found a
// chapter showing an action while its decision was out (seed 130); these
// checks are what catch that class of thing.

function rng(seed) {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 4294967296;
  };
}
const FUZZ_WORDS = ('coverage vacation agency badge transport beds parking payroll training audit pharmacy laundry ' +
  'security catering linen radiology night shift nurses porter backlog quote renewal budget rota manager ' +
  'deputy approve contracts quarter January Friday December floor waits hours weekend emergency department').split(' ');
const fuzzWords = (r, n) => Array.from({ length: n }, () => FUZZ_WORDS[Math.floor(r() * FUZZ_WORDS.length)]).join(' ');
const fuzzCut = (text, limit) => (text.length <= limit ? text : `${text.slice(0, limit).split(' ').slice(0, -1).join(' ') || text.slice(0, limit)}…`);

function fuzzMap(r) {
  const nSub = 1 + Math.floor(r() * 16);
  const upTo = 10 + Math.floor(r() * 130);
  const nCh = Math.min(24, nSub + Math.floor(r() * (24 - nSub + 1)));
  const seq = Array.from({ length: nSub }, (_, i) => i);
  while (seq.length < nCh) {
    const sIdx = Math.floor(r() * nSub);
    const first = seq.indexOf(sIdx);
    seq.splice(first + 1 + Math.floor(r() * (seq.length - first)), 0, sIdx);
  }
  const chs = seq.filter((x, i) => i === 0 || seq[i - 1] !== x);
  const minutes = [];
  let m = 0;
  for (let i = 0; i < chs.length; i += 1) {
    minutes.push(m);
    m += 1 + Math.floor(r() * Math.max(1, upTo / chs.length));
  }
  const subjects = [];
  for (let i = 0; i < nSub; i += 1) {
    const visits = chs.map((x, j) => (x === i ? minutes[j] : null)).filter((x) => x !== null);
    if (!visits.length) continue;
    const latest = visits.at(-1);
    const points = [];
    for (let k = Math.floor(r() * 4); k > 0; k -= 1) {
      const kind = ['decided', 'action', 'open', 'point'][Math.floor(r() * 4)];
      points.push({
        kind,
        text: fuzzCut(fuzzWords(r, 2 + Math.floor(r() * 11)), 90),
        short: r() < 0.6 ? fuzzCut(fuzzWords(r, 1 + Math.floor(r() * 4)), 36) : '',
        who: kind === 'action' && r() < 0.8 ? ['Priya', 'Tom', 'Dev'][Math.floor(r() * 3)] : '',
        link: '',
        at: latest + Math.floor(r() * 3),
      });
    }
    subjects.push({ id: `s${i + 1}`, title: fuzzCut(`T${i} ${fuzzWords(r, 1 + Math.floor(r() * 5))}`, 48), visits, points });
  }
  for (const sub of subjects) {
    for (const p of sub.points) {
      if (r() < 0.15) {
        const o = subjects[Math.floor(r() * subjects.length)];
        if (o.id !== sub.id) p.link = o.id;
      }
    }
  }
  return { subjects, upTo: Math.max(upTo, m) };
}

const FUZZ_SEEDS = [15, 89, 100, 124, 130, 133, 193, 194, 209, 301, 351, ...Array.from({ length: 29 }, (_, i) => 1000 + i)];

test('the fit keeps its rules on forty random maps', async ({ page }) => {
  test.setTimeout(120000);
  const problems = [];
  await boot(page, state({ map: null, now: null }));
  for (const seed of FUZZ_SEEDS) {
    const r = rng(seed);
    const map = fuzzMap(r);
    const scale = [1, 1, 1.12, 1.25][Math.floor(r() * 4)];
    const size = [{ width: 576, height: 1080 }, { width: 432, height: 810 }, { width: 900, height: 1080 }, { width: 576, height: 800 }][Math.floor(r() * 4)];
    const now = r() < 0.85 ? { subject: '', title: fuzzWords(r, 2), gist: fuzzCut(fuzzWords(r, 2 + Math.floor(r() * 10)), 72), atMin: map.upTo } : null;
    const status = r() < 0.25
      ? { state: 'error', message: 'Map not updated — trying again in two minutes (the home server was too slow).' }
      : { state: 'listening', message: '' };
    await page.setViewportSize(size);
    await page.evaluate((x) => localStorage.setItem('meetingmaster.textscale.v1', x), String(scale));
    await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'meetingmaster.textscale.v1' })));
    await push(page, state({ map, now, status, startedAt: NINE, nextRebuildAt: NINE + (map.upTo + 10) * 60000 }));
    await page.waitForTimeout(20);
    const found = await page.evaluate((subjects) => {
      const out = [];
      const inner = document.getElementById('map-inner');
      if (inner.offsetHeight > document.getElementById('map-body').clientHeight) out.push('the column does not fit');
      const KIND = { decided: 'd', open: 'q', action: 'a', point: 'p' };
      const byTitle = new Map(subjects.map((x) => [x.title, x]));
      const count = (root, k) => root.querySelectorAll(`.pt > .mk-${k}`).length;
      for (const li of document.querySelectorAll('.ch:not(.old)')) {
        const sub = byTitle.get(li.querySelector('.ttl').textContent.trim());
        if (!sub) continue;
        const has = (k) => sub.points.filter((p) => KIND[p.kind] === k).length;
        const topOut = count(li, 'd') < has('d') || count(li, 'q') < has('q');
        if (topOut && count(li, 'a') + count(li, 'p') > 0) out.push(`${sub.title}: a lesser point shows while a decision or open question is out`);
        if (li.classList.contains('cur') && sub.points.length && !li.querySelector('.pt')) out.push(`${sub.title}: the current chapter shows no point`);
      }
      // The count line says exactly what is not on screen.
      const total = (k) => subjects.reduce((n, x) => n + x.points.filter((p) => KIND[p.kind] === k).length, 0);
      const miss = { d: total('d') - count(document, 'd'), q: total('q') - count(document, 'q'), a: total('a') - count(document, 'a') };
      const parts = [];
      if (miss.d) parts.push(`${miss.d} decided`);
      if (miss.q) parts.push(`${miss.q} open`);
      if (miss.a) parts.push(`${miss.a} action${miss.a === 1 ? '' : 's'}`);
      const line = document.querySelector('.unshown > span[aria-hidden="true"]');
      const said = line ? line.textContent : '';
      const want = parts.length ? `Not shown, to fit: ${parts.join(' · ')}` : '';
      if (said !== want) out.push(`count line "${said}", expected "${want}"`);
      // The key names exactly the marks on screen.
      const drawn = [['d', 'Decided'], ['q', 'Open'], ['a', 'Action']].filter(([k]) => count(document, k)).map(([, w]) => w).join('');
      const key = document.getElementById('map-legend').textContent;
      if (key.replace('Back to', '') !== drawn) out.push(`key "${key}" for marks "${drawn}"`);
      return out;
    }, map.subjects);
    for (const f of found) problems.push(`seed ${seed} (text ${scale}, ${size.width}×${size.height}): ${f}`);
  }
  expect(problems).toEqual([]);
});

// ---- Round 5 ------------------------------------------------------------------

test('between rebuilds the map holds still: a Now line moves it only when taller than any before', async ({ page }) => {
  await page.clock.install({ time: NINE + 119 * 60000 });
  const nowLine = (gist) => ({ subject: 's23', title: 'Subject number 23', gist, atMin: 118 });
  await boot(page, state({ map: longMeeting(), now: nowLine('Owners and dates'), nextRebuildAt: NINE + 125 * 60000 }));
  const snap = () => page.evaluate(() => document.getElementById('map-inner').innerHTML);
  const fits = () => page.evaluate(() =>
    document.getElementById('map-inner').offsetHeight <= document.getElementById('map-body').clientHeight);
  const first = await snap();
  expect(await fits()).toBe(true);
  // Ten ordinary Now lines, one to three lines long. The map moves only when
  // a Now line taller than any before needs the room — and never back.
  const gists = [
    'Yes',
    'Who covers the twenty-fifth',
    'Owners and dates for each item, and who checks them',
    'Porters or beds',
    'The night rota is agreed except for the twenty-sixth',
    'Training plan for the night shift',
    'Agency spend is twelve percent over budget this quarter',
    'Badge-in goes live in January',
    'Next meeting',
    'Who covers the night of the twenty-fifth, and who covers the night after it',
  ];
  const nowHeight = () => page.evaluate(() => document.getElementById('map-now').offsetHeight);
  let tallest = await nowHeight();
  let before = first;
  let moves = 0;
  for (const g of gists) {
    await push(page, { now: nowLine(g) });
    const h = await nowHeight();
    const after = await snap();
    if (h <= tallest) expect(after, `after "${g}"`).toBe(before);
    else if (after !== before) moves += 1;
    tallest = Math.max(tallest, h);
    before = after;
    expect(await fits()).toBe(true);
  }
  expect(moves).toBeLessThanOrEqual(2);
  // A rebuild is when the map changes: fitted afresh.
  const next = longMeeting();
  next.subjects[23].points.push(point('decided', 'One more decision', 119));
  next.upTo = 125;
  await push(page, { map: next });
  expect(await snap()).not.toBe(before);
  expect(await fits()).toBe(true);
});

test('a status line that costs the map room takes it once, and its going moves nothing back', async ({ page }) => {
  await page.clock.install({ time: NINE + 119 * 60000 });
  await boot(page, state({
    map: longMeeting(),
    now: { subject: 's23', title: 'Subject number 23', gist: 'Owners and dates', atMin: 118 },
    nextRebuildAt: NINE + 125 * 60000,
  }));
  const snap = () => page.evaluate(() => document.getElementById('map-inner').innerHTML);
  const first = await snap();
  const busy = { state: 'waiting', message: 'The home server is busy with other work — the map will update when it is free.' };
  await push(page, { status: busy });
  const during = await snap();
  // The line needs room the map was using (else this test proves nothing).
  expect(during).not.toBe(first);
  expect(await page.evaluate(() =>
    document.getElementById('map-inner').offsetHeight <= document.getElementById('map-body').clientHeight)).toBe(true);
  // Retries, Now lines and the line going: no swapping back and forth.
  await push(page, { status: busy });
  await push(page, { now: { subject: 's23', title: 'Subject number 23', gist: 'Yes', atMin: 119 } });
  expect(await snap()).toBe(during);
  await push(page, { status: { state: 'listening', message: '' } });
  expect(await snap()).toBe(during);
});

test('a Now line on a subject the map has not caught up with says it is new', async ({ page }) => {
  await page.clock.install({ time: NINE + 91 * 60000 });
  await boot(page, state({ now: { subject: '', title: 'Flu vaccination compliance', gist: 'Rates by unit', atMin: 90 } }));
  await expect(page.locator('#map-now-title')).toHaveText('Now · new: Flu vaccination compliance');
  // A subject the map has, under its own title, is not new.
  await push(page, { now: { subject: '', title: 'Next steps', gist: 'Owners and dates', atMin: 90 } });
  await expect(page.locator('#map-now-title')).toHaveText('Now · Next steps');
});

test('with the Now line off, the header never promises a time already past', async ({ page }) => {
  await page.clock.install({ time: NINE + 101 * 60000 });
  await boot(page, state({ nextRebuildAt: NINE + 100 * 60000, status: { state: 'asking', message: 'Rebuilding the map…' } }), { now: '0' });
  await expect(page.locator('#map-rebuilt')).toHaveText('Map up to 10:30 · updating now');
  await push(page, { status: { state: 'error', message: 'Map not updated — trying again in two minutes (home server not reachable).' } });
  await expect(page.locator('#map-rebuilt')).toHaveText('Map up to 10:30');
  await push(page, { nextRebuildAt: NINE + 103 * 60000 });
  await expect(page.locator('#map-rebuilt')).toHaveText('Map up to 10:30 · next about 10:43');
});

test('after Stop the header says the last minutes are being added, then how far the map got', async ({ page }) => {
  await boot(page, state({ live: false, nextRebuildAt: 0, status: { state: 'stopped', message: 'The meeting has ended.', closing: true } }));
  await expect(page.locator('#map-elapsed')).toHaveText('Ended');
  await expect(page.locator('#map-rebuilt')).toHaveText('Map up to 10:30 · adding the last minutes');
  await push(page, { map: { ...NINETY, upTo: 94 }, status: { state: 'stopped', message: 'The meeting has ended.' } });
  await expect(page.locator('#map-rebuilt')).toHaveText('Map up to 10:34');
  // It could not be added: said over the map. The meeting did end, so the
  // header still says so; only the map stopped short ("Map stopped" is for
  // live transcription giving up DURING the meeting).
  await push(page, { status: { state: 'stopped', short: true,
    message: 'The meeting has ended. Its last minutes could not be added to the map (home server not reachable).' } });
  await expect(page.locator('#map-status')).toContainText('Its last minutes could not be added');
  await expect(page.locator('#map-elapsed')).toHaveText('Ended');
});

test('a meeting that ended with no map says why, not to turn on Live transcript', async ({ page }) => {
  await boot(page, state({
    map: null, now: null, live: false, startedAt: 0,
    status: { state: 'stopped', message: 'The meeting ended before a map could be built (home server not reachable).' },
  }));
  await expect(page.locator('#map-empty')).toHaveText('The meeting ended before a map could be built (home server not reachable).');
});

// ---- Round 6 ------------------------------------------------------------------

test('empty titles fold one at a time to bring a decision back, never the whole run at once', async ({ page }) => {
  // Found by review: a 90-minute meeting that ends with the chair recapping
  // each subject. At the largest Text size the run of title-only chapters
  // under the fold reached the chapter whose decision was out; folding the
  // whole run hid that decision too, so the fold was undone, and the room saw
  // four empty titles over one decision of four.
  const S = (id, title, visits, ...points) => ({ id, title, visits, points });
  const P = (kind, text, at, x = {}) => ({ kind, text, at, short: '', who: '', link: '', ...x });
  const recap = { upTo: 90, subjects: [
    S('s1', 'Holiday coverage', [0, 80], P('decided', 'Per-diem pool covers Dec 24 nights', 9, { short: 'Per-diem: Dec 24' }), P('action', 'Post the holiday grid by Friday', 12, { who: 'Kim', short: 'Grid by Friday' })),
    S('s2', 'Vacation approvals', [15, 82], P('decided', 'Deputies approve when the manager is out', 20, { short: 'Deputies approve' })),
    S('s3', 'Agency spend', [28, 84], P('point', 'Agency spend 12% over budget', 30, { short: '12% over' }), P('decided', 'No new agency contracts this quarter', 36, { short: 'No new contracts' })),
    S('s4', 'Patient transport', [42, 86], P('decided', 'Hire two night porters', 50, { short: 'Two night porters' }), P('action', 'Track ED-to-floor times weekly', 52, { who: 'Priya', short: 'Track waits' })),
    S('s5', 'Sepsis bundle compliance', [58], P('point', 'Compliance fell to 71% in October', 60, { short: '71% in Oct' }), P('open', 'Is the order set the problem?', 66, { short: 'Order set?' })),
    S('s6', 'Next steps', [72, 88], P('point', 'Next meeting December 10', 74, { short: 'Next: Dec 10' })),
  ] };
  await page.addInitScript(() => localStorage.setItem('meetingmaster.textscale.v1', '1.25'));
  await page.clock.install({ time: NINE + 92 * 60000 });
  await boot(page, state({
    map: recap,
    now: { subject: 's6', title: 'Next steps', gist: 'Owners and dates for each item', atMin: 89 },
  }));
  const seen = await page.evaluate(() => {
    const inner = document.getElementById('map-inner');
    const shown = [...document.querySelectorAll('.ch:not(.old)')];
    const firstShown = shown.find((li) => !li.classList.contains('cur'));
    return {
      fits: inner.offsetHeight <= document.getElementById('map-body').clientHeight,
      decided: inner.querySelectorAll('.pt > .mk-d').length,
      unshown: (document.querySelector('.unshown > span[aria-hidden="true"]') || {}).textContent || '',
      topIsBare: !!firstShown && !firstShown.querySelector('.pt'),
    };
  });
  expect(seen.fits).toBe(true);
  expect(seen.decided).toBeGreaterThanOrEqual(3);
  // While a decision is out, the line under the fold is not an empty title:
  // that title is worth less than the decision, so it folds first.
  if (/decided/.test(seen.unshown)) expect(seen.topIsBare).toBe(false);
});

test('a point that already names its owner does not name them twice', async ({ page }) => {
  const P = (kind, text, at, who) => ({ kind, text, at, short: '', who, link: '' });
  await boot(page, state({
    map: { upTo: 20, subjects: [{ id: 's1', title: 'Holiday coverage', visits: [0], points: [
      P('decided', 'Tom covers the Dec 25 night', 3, 'Tom'),
      P('action', 'Post the holiday grid', 6, 'Kim'),
      // Found by review: a full name never matched its first name in the text.
      P('action', 'Ana drafts the January rota', 8, 'Ana Ruiz'),
    ] }, { id: 's2', title: 'Night orders', visits: [9], points: [
      // Three to a subject, as the map holds them.
      P('decided', 'Patel signs the transfer forms', 9, 'Dr. Patel'),
      // Found by review: a role word in the owner counted as her name, so
      // the point showed with no owner at all.
      P('action', 'Draft the night nurse cover', 10, 'Lena, charge nurse'),
      P('action', 'Dr. Lee reviews the night orders', 11, 'Dr. Okafor'),
    ] }, { id: 's3', title: 'Teaching rounds', visits: [12], points: [
      // A title of three letters or more is still not a name.
      P('action', 'Prof. Lee chairs the teaching round', 13, 'Prof. Okafor'),
      // ...and spelled out (found by review, round 10).
      P('action', 'Sister Mary runs the ward round', 14, 'Sister Okafor'),
    ] }] },
    now: null,
  }));
  const texts = await page.locator('.ch .pt').evaluateAll((els) => els.map((e) => e.textContent.trim()));
  expect(texts).toContain('Tom covers the Dec 25 night');
  expect(texts).toContain('Kim: Post the holiday grid');
  expect(texts).toContain('Ana drafts the January rota');
  expect(texts).toContain('Patel signs the transfer forms');
  expect(texts).toContain('Lena, charge nurse: Draft the night nurse cover');
  expect(texts).toContain('Dr. Okafor: Dr. Lee reviews the night orders');
  expect(texts).toContain('Prof. Okafor: Prof. Lee chairs the teaching round');
  expect(texts).toContain('Sister Okafor: Sister Mary runs the ward round');
});

test('each spelled-out title before a name is a title, not the name', async ({ page }) => {
  // Found by review (round 11): only "Sister" was held by a test, so
  // dropping any other title from HONORIFICS failed nothing. Each one read
  // as the owner's name hides the owner of a point that names someone else.
  const P = (kind, text, at, who) => ({ kind, text, at, short: '', who, link: '' });
  await boot(page, state({
    map: { upTo: 20, subjects: [{ id: 's1', title: 'Ward walk', visits: [0], points: [
      P('action', 'Doctor Mary signs the night orders', 2, 'Doctor Okafor'),
      P('action', 'Professor Lee chairs the audit', 3, 'Professor Okafor'),
      P('action', 'Matron Ruth walks the ward', 4, 'Matron Okafor'),
    ] }, { id: 's2', title: 'Drug fridge', visits: [6], points: [
      P('action', 'Nurse Ruth checks the drug fridge', 7, 'Nurse Okafor'),
    ] }] },
    now: null,
  }));
  const texts = await page.locator('.ch .pt').evaluateAll((els) => els.map((e) => e.textContent.trim()));
  expect(texts).toContain('Doctor Okafor: Doctor Mary signs the night orders');
  expect(texts).toContain('Professor Okafor: Professor Lee chairs the audit');
  expect(texts).toContain('Matron Okafor: Matron Ruth walks the ward');
  expect(texts).toContain('Nurse Okafor: Nurse Ruth checks the drug fridge');
});

test("only the owner's name, before a comma and capitalised, names them", async ({ page }) => {
  // Found by review (round 10): neither rule was held by a test. "Ward"
  // after the comma, or a lowercase "pharmacy", is no name, and reading
  // either as one left the point with no owner at all.
  const P = (kind, text, at, who) => ({ kind, text, at, short: '', who, link: '' });
  await boot(page, state({
    map: { upTo: 20, subjects: [{ id: 's1', title: 'Pharmacy stock', visits: [0], points: [
      P('action', 'Post the Ward 5 rota', 3, 'Kim, Ward Manager'),
      P('action', 'Check the pharmacy stock', 4, 'Raj from pharmacy'),
    ] }] },
    now: null,
  }));
  const texts = await page.locator('.ch .pt').evaluateAll((els) => els.map((e) => e.textContent.trim()));
  expect(texts).toContain('Kim, Ward Manager: Post the Ward 5 rota');
  expect(texts).toContain('Raj from pharmacy: Check the pharmacy stock');
});

// The owner's meeting of 2026-12-10: on the room screen the map column grew
// to its content's height (the grid row was unbounded), so the fit always
// found room, nothing folded, and each new chapter went in below the TV's
// edge — the map looked frozen. The column is the screen's height, and the
// current chapter is on it.
test('on the room screen a long meeting is fitted to the TV, newest chapter in view', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.addInitScript(() => localStorage.setItem('notation.room.v1', '1'));
  await boot(page, state({ map: longMeeting(), now: null }));
  await expect(page.locator('body')).toHaveClass(/room/);
  const col = await page.locator('#map-col').boundingBox();
  expect(col.height).toBeLessThanOrEqual(1080);
  const cur = await page.locator('.ch.cur').boundingBox();
  expect(cur.y + cur.height).toBeLessThanOrEqual(1080);
  await expect(page.locator('.ch.cur .ttl')).toHaveText('Subject number 23');
  const fit = await page.evaluate(() => ({
    body: document.getElementById('map-body').clientHeight,
    inner: document.getElementById('map-inner').offsetHeight,
  }));
  expect(fit.inner).toBeLessThanOrEqual(fit.body);
});

// ---- v0.27.0: named stretches, and the whole screen after the first hour ----

/** The two-hour meeting with the stretches the map model named. */
function namedMeeting() {
  const m = longMeeting();
  m.stretches = [0, 20, 40, 60, 80, 100].map((at, i) => ({ at, name: `Stretch number ${i + 1}` }));
  return m;
}

test('a long meeting folds into its named stretches, one line each, in order', async ({ page }) => {
  await boot(page, state({ map: namedMeeting(), now: null }));
  const names = await page.locator('.strs .sname').allTextContents();
  expect(names.length).toBeGreaterThan(1);
  expect(names[0]).toBe('Stretch number 1');
  // In order, each once.
  expect([...new Set(names)]).toEqual(names);
  expect(names).toEqual([...names].sort());
  // No single "Earlier" line beside them.
  await expect(page.locator('.folded')).toHaveCount(0);
  // The stretch lines count their decisions; the "Not shown" line does not
  // count them again.
  const counted = await page.locator('.strs .sc').allTextContents();
  expect(counted.length).toBeGreaterThan(0);
  const unshown = await page.locator('.unshown').count() ? await page.locator('.unshown span[aria-hidden]').textContent() : '';
  const folded = await page.locator('.strs li').count();
  expect(unshown).not.toMatch(new RegExp(`${folded * 1} decided`));
  // The current chapter is still on screen.
  await expect(page.locator('.ch.cur .ttl')).toHaveText('Subject number 23');
});

test('a map without stretches (an older home server) still folds into one line', async ({ page }) => {
  await boot(page, state({ map: longMeeting(), now: null }));
  await expect(page.locator('.folded')).toHaveCount(1);
  await expect(page.locator('.strs')).toHaveCount(0);
});

async function bootRoom(page, minutes, { full = null } = {}) {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.clock.install({ time: NINE + minutes * 60000 });
  await page.addInitScript((f) => {
    localStorage.setItem('notation.room.v1', '1');
    if (f !== null) localStorage.setItem('notation.room.full.v1', f);
  }, full);
}

test('for the first hour the room screen keeps who is away beside the map', async ({ page }) => {
  await bootRoom(page, 50);
  await boot(page, state({ map: namedMeeting() }));
  await expect(page.locator('body')).not.toHaveClass(/\bfull\b/);
  await expect(page.locator('#away')).toBeVisible();
  await expect(page.locator('#map-focus')).toBeHidden();
});

test('after the first hour the map takes the whole screen, the current subject on the right', async ({ page }) => {
  await bootRoom(page, 75);
  await boot(page, state({ map: namedMeeting(), now: null }));
  await expect(page.locator('body')).toHaveClass(/\bfull\b/);
  await expect(page.locator('#away')).toBeHidden();
  const col = await page.locator('#map-col').boundingBox();
  expect(col.width).toBeGreaterThan(1900);
  const focus = page.locator('#map-focus');
  await expect(focus.locator('.ft')).toHaveText('Subject number 23');
  // Said once: the timeline leaves the current chapter to the right side.
  await expect(page.locator('.ch.cur')).toBeHidden();
  // The timeline fits its two columns: nothing runs off to the right.
  const fit = await page.evaluate(() => {
    const el = document.getElementById('map-inner');
    return el.scrollWidth <= el.clientWidth + 1;
  });
  expect(fit).toBe(true);
  // Nothing under the board's 24 px.
  const min = await page.evaluate(() => ([...document.querySelectorAll('#map-col *')]
    .filter((e) => e.offsetParent && !e.closest('.vh') && [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()))
    .map((e) => [parseFloat(getComputedStyle(e).fontSize), e.className + ':' + e.textContent.slice(0, 30)])
    .sort((a, b) => a[0] - b[0])[0]));
  expect(min[0], min[1]).toBeGreaterThanOrEqual(24);
});

test('the TV screen page can keep the tracker beside the map after the hour', async ({ page }) => {
  await bootRoom(page, 75, { full: '0' });
  await boot(page, state({ map: namedMeeting() }));
  await expect(page.locator('body')).not.toHaveClass(/\bfull\b/);
  await expect(page.locator('#away')).toBeVisible();
});

test('the header stands on one baseline: lockup lettering, product name and minutes', async ({ page }) => {
  await bootRoom(page, 75);
  await boot(page, state({ map: namedMeeting() }));
  const y = await page.evaluate(() => {
    const img = document.querySelector('.mh .lockup').getBoundingClientRect();
    const base = (el) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      const box = r.getBoundingClientRect();
      const cs = getComputedStyle(el);
      // The text's baseline: its box bottom less the face's descent.
      const c = document.createElement('canvas').getContext('2d');
      c.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const m = c.measureText(el.textContent);
      return box.top + (box.height + m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2;
    };
    return { lockup: img.bottom, name: base(document.querySelector('.mh .brand b')), minutes: base(document.getElementById('map-elapsed')) };
  });
  expect(Math.abs(y.name - y.lockup)).toBeLessThanOrEqual(2);
  expect(Math.abs(y.minutes - y.lockup)).toBeLessThanOrEqual(2);
});

// ---- v0.27.2: the map alone on the TV uses the whole screen ----

test('the map alone on a landscape TV uses the whole screen from the start', async ({ page }) => {
  // The owner's report: with the tracker off, one column on the left and
  // the right half of the TV empty.
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.clock.install({ time: NINE + 30 * 60000 });
  await page.addInitScript(() => localStorage.setItem('notation.room.v1', '0'));
  await boot(page, state({ map: namedMeeting() }));
  await expect(page.locator('body')).toHaveClass(/\bfull\b/);
  await expect(page.locator('#away')).toBeHidden();
  await expect(page.locator('#map-focus .ft')).toHaveText('Subject number 23');
  const box = await page.locator('#map-col').boundingBox();
  expect(box.width).toBeGreaterThan(1900);
});

test('the map window on the laptop, tall and narrow, keeps its single column', async ({ page }) => {
  await page.setViewportSize({ width: 576, height: 1000 });
  await page.addInitScript(() => localStorage.setItem('notation.room.v1', '0'));
  await boot(page, state({ map: namedMeeting() }));
  await expect(page.locator('body')).not.toHaveClass(/\bfull\b/);
  await expect(page.locator('body')).not.toHaveClass(/\broom\b/);
});

test('on the whole screen both timeline columns start on the same line', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.addInitScript(() => localStorage.setItem('notation.room.v1', '0'));
  await boot(page, state({ map: namedMeeting(), now: null }));
  const tops = await page.evaluate(() => {
    const inner = document.getElementById('map-inner');
    const mid = inner.getBoundingClientRect().left + inner.clientWidth / 2;
    const lines = [...inner.querySelectorAll('.ttl, .sname, .pt, li')]
      .filter((e) => e.offsetParent && !e.closest('.vh'))
      .map((e) => e.getBoundingClientRect());
    const top = (rs) => Math.min(...rs.map((r) => r.top));
    return { left: top(lines.filter((r) => r.left < mid)), right: top(lines.filter((r) => r.left >= mid)) };
  });
  expect(Number.isFinite(tops.right)).toBe(true);
  expect(Math.abs(tops.left - tops.right)).toBeLessThanOrEqual(4);
});
