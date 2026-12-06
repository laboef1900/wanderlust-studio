import { expect, test, type Page } from '@playwright/test';
import { ui } from '../../site/src/i18n/ui.js';
import { startStudio, type StudioFixture } from './fixture.js';

let studio: StudioFixture;
test.beforeAll(async ({ request }) => {
  studio = await startStudio();
  const login = await request.post(studio.base + '/login', { data: { username: studio.username, password: studio.password } });
  expect(login.ok()).toBe(true);
  const rebuild = await request.post(studio.base + '/rebuild', { timeout: 120_000 });
  expect(rebuild.ok()).toBe(true);
  expect(await rebuild.json()).toMatchObject({ ok: true });
});
test.afterAll(async () => { await studio?.close(); });

const select = (page: Page, locale: 'de' | 'en') => page.getByRole('combobox', { name: ui[locale]['theme.label'], exact: true });
const canvas = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

for (const [path, locale] of [['/login', 'en'], ['/', 'de']] as const) {
  test(`system, explicit appearance and storage failure on ${path}`, async ({ page, context, browser }) => {
    // A damaged or obsolete stored choice is not an explicit override.
    await page.goto(studio.base + path);
    await page.evaluate(() => localStorage.setItem('wanderlust.appearance', 'broken'));
    await page.emulateMedia({ colorScheme: 'light' });
    await page.reload();
    const control = select(page, locale);
    await expect(control).toHaveValue('system');
    const light = await canvas(page);
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => canvas(page)).not.toBe(light);
    const dark = await canvas(page);
    const plain = await browser.newContext({ javaScriptEnabled: false, colorScheme: 'dark' });
    try {
      const noJs = await plain.newPage();
      await noJs.goto(studio.base + path);
      await expect(select(noJs, locale)).toHaveCount(0);
      await expect.poll(() => canvas(noJs)).toBe(dark);
    } finally { await plain.close(); }
    await control.focus();
    await page.keyboard.press(ui[locale]['theme.light'].charAt(0).toLowerCase());
    await expect(control).toHaveValue('light');
    await expect.poll(() => canvas(page)).toBe(light);
    await page.addInitScript(() => {
      const observer = new MutationObserver(() => {
        if (!document.body) return;
        performance.mark('appearance-at-body', { detail: document.documentElement.dataset.appearance ?? 'system' });
        observer.disconnect();
      });
      observer.observe(document, { childList: true, subtree: true });
    });
    await page.reload();
    expect(await page.evaluate(() => performance.getEntriesByName('appearance-at-body').map(mark => (mark as PerformanceMark).detail))).toEqual(['light']);
    await expect(control).toHaveValue('light');
    await expect.poll(() => canvas(page)).toBe(light);

    const peer = await context.newPage();
    await peer.goto(studio.base + path);
    await select(peer, locale).selectOption('dark');
    await expect(control).toHaveValue('dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect.poll(() => canvas(page)).toBe(dark);
    await control.selectOption('system');
    await expect(select(peer, locale)).toHaveValue('system');
    await expect.poll(() => canvas(page)).toBe(light);
    expect(await page.evaluate(() => localStorage.getItem('wanderlust.appearance'))).toBeNull();
    await peer.close();

    await page.addInitScript(() => Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Storage blocked', 'SecurityError'); } }));
    await page.reload();
    await expect(control).toHaveValue('system');
    await control.selectOption('dark');
    await expect.poll(() => canvas(page)).toBe(dark);
    await control.selectOption('system');
    await expect.poll(() => canvas(page)).toBe(light);
  });
}

test('software notices retain localized controls, persisted overrides and script-free links', async ({ browser, page }) => {
  const noJs = await browser.newContext({ javaScriptEnabled: false, colorScheme: 'dark' });
  const plain = await noJs.newPage();
  try {
    for (const prefix of ['/admin/legal', '/legal']) {
      for (const locale of ['de', 'en'] as const) {
        const url = `${studio.base}${prefix}/${locale}.html`;
        await page.goto(url);
        const control = select(page, locale);
        await control.selectOption('dark');
        const dark = await canvas(page);
        await page.reload();
        await expect(control).toHaveValue('dark');
        await expect.poll(() => canvas(page)).toBe(dark);
        await plain.goto(url);
        await expect(select(plain, locale)).toHaveCount(0);
        await expect(plain.getByRole('heading', { level: 1 })).toBeVisible();
        await expect.poll(() => canvas(plain)).toBe(dark);
        const license = plain.locator('a[href="LICENSE.txt"]');
        await license.click();
        await expect(plain.locator('body')).toContainText('GNU AFFERO GENERAL PUBLIC LICENSE');
      }
    }
  } finally { await noJs.close(); }
});
