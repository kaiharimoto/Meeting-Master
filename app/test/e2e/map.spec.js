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
  await expect(page.locator('.ch')).toHaveCount(9);
  await push(page, state({
    map: { subjects: [subject('s1', 'Renewal quote', [0], point('decided', 'Hold the signature', 2))], upTo: 10 },
  }));
  await expect(page.locator('.ch')).toHaveCount(1);
  await expect(page.locator('.ch .ttl')).toHaveText('Renewal quote');
});

test('chapters run down the rail in time order, with clock times', async ({ page }) => {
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
  // The current chapter never loses a point to the fit.
  await expect(page.locator('.ch.cur .pt')).toHaveCount(2);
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
  expect(drawn).toEqual(['d', 'a']); // the open question is the first thing the fit lets go
  expect(key).toBe('DecidedActionBack to');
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
});

test('turning the Now line off brings back how fresh the map is, and is remembered', async ({ page }) => {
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
  // out of the oldest title-only chapters, never out of what was decided.
  await expect(page.locator('.ch.cur .ttl')).toHaveText('Next steps');
  await expect(page.locator('.folded')).toBeVisible();
  await expect(page.locator('.pt svg[aria-label="Decided"]')).toHaveCount(5);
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
  await expect(page.locator('.ch')).toHaveCount(9);
});

test('the text scale setting reaches this window', async ({ page }) => {
  await boot(page, state({ map: { subjects: [subject('s1', 'Renewal quote', [0])], upTo: 5 } }));
  const size = () => page.locator('.ch .ttl').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const before = await size();
  await page.evaluate(() => document.documentElement.style.setProperty('--fs-scale', '1.25'));
  expect(await size()).toBeGreaterThan(before * 1.2);
});

test('the map stays light in the dark app theme', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('meetingmaster.theme.v1', 'dark'));
  await boot(page, state());
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  const bg = await page.locator('.tv').evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(bg).toBe('rgb(255, 255, 255)');
});

test('a window wider than the TV column gets longer lines, never fewer decisions', async ({ page }) => {
  // Scaling by width alone made a wide window show LESS of the meeting the
  // bigger it got: the type grew until the 90-minute map stopped fitting.
  await page.setViewportSize({ width: 1600, height: 900 });
  await boot(page, state());
  const scale = await page.locator('#map-stage').evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);
  expect(scale).toBeCloseTo(900 / 1080, 3);
  await expect(page.locator('.pt svg[aria-label="Decided"]')).toHaveCount(5);
  const fits = await page.evaluate(() =>
    document.getElementById('map-inner').offsetHeight <= document.getElementById('map-body').clientHeight);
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
  await expect(page.locator('#map-now-title')).toHaveText('Earlier · Next steps');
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
  await expect(page.locator('#map-elapsed')).toHaveText('Stopped');
  await expect(page.locator('#map-status')).toHaveText(message);
  // The last map stays up, and its Now line no longer claims to be current.
  await expect(page.locator('.ch.cur .ttl')).toHaveText('Next steps');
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
