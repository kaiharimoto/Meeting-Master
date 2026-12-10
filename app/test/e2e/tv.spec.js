'use strict';

// The TV screen page: the laptop runs the meeting-room TV window (display,
// full screen, the Who's-away layout) and keeps the Who's-away list.

const path = require('path');
const { pathToFileURL } = require('url');
const { test, expect } = require('@playwright/test');

const INDEX_URL = pathToFileURL(
  path.resolve(__dirname, '..', '..', 'src', 'renderer', 'index.html')
).href;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const displays = [
      { id: 1, name: 'Built-in Display', size: '2560 × 1600', primary: true, largest: false, current: true },
      { id: 2, name: 'Screen 2', size: '3840 × 2160', primary: false, largest: true, current: false },
    ];
    let st = { open: false, fullscreen: false, displayId: null, displays };
    window.__screenCalls = [];
    window.api = {
      getConfig: async () => ({ serverUrl: 'http://test', emailMode: 'home', pageSize: 'Letter', hasToken: true, configPath: '/dev/null' }),
      onJobProgress: () => () => {},
      mapOpen: async () => { st = { ...st, open: true, displayId: 1 }; return { ok: true }; },
      mapClose: async () => { st = { ...st, open: false, fullscreen: false }; return { ok: true }; },
      mapScreenState: async () => st,
      mapScreen: async (o) => {
        window.__screenCalls.push(o);
        st = { ...st, displayId: o.displayId ?? st.displayId, fullscreen: o.fullscreen ?? st.fullscreen };
        return st;
      },
      onMapScreen: () => () => {},
    };
  });
  await page.goto(`${INDEX_URL}#tv`);
});

test('Open on the TV goes full screen on the TV, not the laptop', async ({ page }) => {
  await expect(page.locator('#screen-tv')).toBeVisible();
  await expect(page.locator('#tv-status')).toHaveText('The TV window is closed.');
  await page.locator('#tv-open-btn').click();
  await expect(page.locator('#tv-status')).toContainText('Screen 2');
  await expect(page.locator('#tv-status')).toContainText('full screen');
  await expect(page.locator('#tv-fullscreen')).toBeChecked();
  expect(await page.evaluate(() => window.__screenCalls)).toEqual([{ displayId: 2, fullscreen: true }]);

  // Full screen off, from the laptop.
  await page.locator('#tv-fullscreen').uncheck();
  await expect(page.locator('#tv-status')).toContainText('in a window');
  // Back to the laptop's own display.
  await page.locator('#tv-display').selectOption('1');
  await expect(page.locator('#tv-status')).toContainText('Built-in Display');
});

test("the Who's-away layout is the map window's own setting", async ({ page }) => {
  await page.locator('#tv-layout-away').check();
  expect(await page.evaluate(() => localStorage.getItem('notation.room.v1'))).toBe('1');
  await page.locator('#tv-layout-away').uncheck();
  expect(await page.evaluate(() => localStorage.getItem('notation.room.v1'))).toBe('0');
});

test('after the first hour, the whole screen: on by default, only with the tracker', async ({ page }) => {
  await page.locator('#tv-layout-away').uncheck();
  await expect(page.locator('#tv-layout-full')).toBeDisabled();
  await page.locator('#tv-layout-away').check();
  await expect(page.locator('#tv-layout-full')).toBeEnabled();
  await expect(page.locator('#tv-layout-full')).toBeChecked();
  await page.locator('#tv-layout-full').uncheck();
  expect(await page.evaluate(() => localStorage.getItem('notation.room.full.v1'))).toBe('0');
  await page.locator('#tv-layout-full').check();
  expect(await page.evaluate(() => localStorage.getItem('notation.room.full.v1'))).toBe('1');
});

test('add, edit and remove a person', async ({ page }) => {
  await page.locator('#away-add-btn').click();
  await page.locator('#away-name').fill('Linda Nguyen');
  await page.locator('#away-position').fill('VP');
  await page.locator('#away-department').fill('HR');
  await page.locator('#away-start').fill('2099-12-23');
  await page.locator('#away-end').fill('2099-12-24');
  await page.locator('#away-save-btn').click();
  await expect(page.locator('.away-item')).toHaveCount(1);
  await expect(page.locator('.away-item')).toContainText('Linda Nguyen');
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('notation.away.v1')));
  expect(stored.data[0].dates).toEqual({ start: '2099-12-23', end: '2099-12-24' });

  await page.getByRole('button', { name: 'Edit Linda Nguyen' }).click();
  await page.locator('#away-end').fill('2099-12-31');
  await page.locator('#away-save-btn').click();
  await expect(page.locator('.away-item')).toContainText('Dec 23 – 31');

  await page.getByRole('button', { name: 'Remove Linda Nguyen' }).click();
  await expect(page.locator('.away-item')).toHaveCount(0);
});

test('an end before the start is refused, in words', async ({ page }) => {
  await page.locator('#away-add-btn').click();
  await page.locator('#away-name').fill('Someone');
  await page.locator('#away-start').fill('2099-12-23');
  await page.locator('#away-end').fill('2099-12-20');
  await page.locator('#away-save-btn').click();
  await expect(page.locator('#away-form-error')).toHaveText('The last day is before the first.');
});

test('paste rows from a spreadsheet, preview, add', async ({ page }) => {
  await page.locator('#away-paste-btn').click();
  await page.locator('#away-paste-text').fill(
    'Name\tTitle\tDept\tStart\tEnd\nLinda Nguyen\tVP\tHR\t12/23/2099\t12/24/2099\nRobert Chen\tCOO\tSGVMC\t1/5/2100\t1/9/2100\n'
  );
  await expect(page.locator('#away-paste-add')).toHaveText('Add 2 people');
  await page.locator('#away-paste-add').click();
  await expect(page.locator('.away-item')).toHaveCount(2);
});

test("import the old tracker's JSON", async ({ page }) => {
  const json = JSON.stringify({ data: [
    { id: 7, name: 'Dr. Diana Chao', position: 'CORP Physician', department: 'UM', dateApproved: '2099-11-02', dates: { start: '2099-12-22', end: '2099-12-27' } },
  ] });
  await page.locator('#away-import-file').setInputFiles({ name: 'vacation.json', mimeType: 'application/json', buffer: Buffer.from(json) });
  await expect(page.locator('.away-item')).toHaveCount(1);
  await expect(page.locator('.away-item')).toContainText('Dr. Diana Chao');
});

test.describe('fix the meeting map', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      let map = { upTo: 20, subjects: [{ id: 's1', title: 'Prya renewal', visits: [2], points: [
        { kind: 'decided', text: 'Accept the Kaiser Permanenty quote', at: 5 }] }] };
      let terms = [];
      const listeners = [];
      window.__edits = [];
      Object.assign(window.api, {
        getMap: async () => ({ map }),
        onMapState: (cb) => { listeners.push(cb); return () => {}; },
        mapEdit: async (e) => {
          window.__edits.push(e);
          const s = map.subjects[0];
          if (e.field === 'title') s.title = e.text;
          else if (e.remove) s.points.splice(e.index, 1);
          else s.points[e.index].text = e.text;
          listeners.forEach((cb) => cb({ map }));
          return { ok: true };
        },
        mapTerms: async (method, list) => {
          if (method === 'POST') terms = terms.concat(list);
          if (method === 'PUT') terms = list;
          return { terms };
        },
      });
    });
    await page.reload();
  });

  test('a fixed name changes the map and is remembered for later meetings', async ({ page }) => {
    await page.getByRole('button', { name: 'Edit Accept the Kaiser Permanenty quote' }).click();
    await page.locator('#mapedit-input').fill('Accept the Kaiser Permanente quote');
    await expect(page.locator('#mapedit-learn')).toContainText('Permanenty → Permanente');
    await page.locator('[data-save]').click();
    await expect(page.locator('.mapedit-point')).toContainText('Accept the Kaiser Permanente quote');
    await expect(page.locator('.terms-item')).toContainText('Permanenty → Permanente');
    expect(await page.evaluate(() => window.__edits)).toEqual([
      { subject: 's1', field: 'point', text: 'Accept the Kaiser Permanente quote', index: 0 },
    ]);
  });

  test('unticked, the fix stays in this meeting only', async ({ page }) => {
    await page.getByRole('button', { name: 'Edit the title Prya renewal' }).click();
    await page.locator('#mapedit-input').fill('Priya renewal');
    await page.locator('#mapedit-remember').uncheck();
    await page.locator('#mapedit-input').press('Enter');
    await expect(page.locator('.mapedit-title')).toContainText('Priya renewal');
    await expect(page.locator('.terms-item')).toHaveCount(0);
  });

  test('spellings can be added and forgotten by hand', async ({ page }) => {
    await page.locator('#terms-wrong').fill('Chow');
    await page.locator('#terms-right').fill('Chao');
    await page.locator('#terms-add').click();
    await expect(page.locator('.terms-item')).toContainText('Chow → Chao');
    await page.getByRole('button', { name: 'Forget Chow' }).click();
    await expect(page.locator('.terms-item')).toHaveCount(0);
  });
});
