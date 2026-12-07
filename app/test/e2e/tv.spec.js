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
