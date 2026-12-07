'use strict';

// Notation is light only (AHMC: ink and Delft on white). Until v0.25.0 this
// file tested a dark theme that followed the OS and a toggle; both are gone,
// and these tests make sure neither comes back by accident.

const path = require('path');
const { pathToFileURL } = require('url');
const { test, expect } = require('@playwright/test');

const INDEX_URL = pathToFileURL(
  path.resolve(__dirname, '..', '..', 'src', 'renderer', 'index.html')
).href;

const API_STUB = () => {
  window.api = {
    getConfig: async () => ({
      serverUrl: 'http://test',
      emailMode: 'home',
      pageSize: 'Letter',
      hasToken: true,
      configPath: '/dev/null',
    }),
    onJobProgress: () => () => {},
  };
};

test('opens light on a dark OS, with no theme toggle to find', async ({ browser }) => {
  const context = await browser.newContext({ colorScheme: 'dark' });
  const page = await context.newPage();
  await page.addInitScript(API_STUB);
  await page.goto(INDEX_URL);

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('#theme-toggle-btn')).toHaveCount(0);
  const bg = await page.locator('body').evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(bg).toBe('rgb(255, 255, 255)');

  await context.close();
});

test('a laptop that had chosen dark before Notation opens light', async ({ browser }) => {
  const context = await browser.newContext({ colorScheme: 'light' });
  const page = await context.newPage();
  await page.addInitScript(() => localStorage.setItem('meetingmaster.theme.v1', 'dark'));
  await page.addInitScript(API_STUB);
  await page.goto(INDEX_URL);

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  // The command palette no longer offers a dark mode either.
  await page.keyboard.press('Control+k');
  await expect(page.locator('#palette-modal')).toBeVisible();
  await page.keyboard.type('dark mode');
  await expect(page.getByText('Toggle dark mode')).toHaveCount(0);

  await context.close();
});

test('the interface is set in AHMC Sans, headings in AHMC Serif at Regular', async ({ page }) => {
  await page.addInitScript(API_STUB);
  await page.goto(INDEX_URL);
  await page.evaluate(() => document.fonts.ready);
  const body = await page.locator('body').evaluate((el) => getComputedStyle(el).fontFamily);
  expect(body).toMatch(/^"AHMC Sans"/);
  const h = await page.locator('.screen-title').first().evaluate((el) => {
    const cs = getComputedStyle(el);
    return { family: cs.fontFamily, weight: cs.fontWeight };
  });
  expect(h.family).toMatch(/^"AHMC Serif"/);
  expect(h.weight).toBe('400');
  // And the faces actually load from the bundle, not a fallback.
  expect(await page.evaluate(() => document.fonts.check('16px "AHMC Sans"'))).toBe(true);
  expect(await page.evaluate(() => document.fonts.check('16px "AHMC Serif"'))).toBe(true);
});

test('the sidebar names the product and the organisation', async ({ page }) => {
  await page.addInitScript(API_STUB);
  await page.goto(INDEX_URL);
  await expect(page).toHaveTitle('Notation');
  await expect(page.locator('.sidebar-brand .brand-name')).toContainText('Notation');
  await expect(page.locator('.sidebar-brand img.brand-lockup')).toHaveAttribute('src', 'brand/ahmc-horizontal-small.svg');
  await expect(page.locator('.sidebar-brand .brand-org')).toHaveCount(0);
});
