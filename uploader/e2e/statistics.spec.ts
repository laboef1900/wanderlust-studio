import { expect, test } from '@playwright/test';
import { pgPostStore } from '../src/posts.js';
import { publishBody } from '../test/publish-tokens.js';
import { startStudio } from './fixture.js';

// Chromium's default automation UA is correctly classified as a bot. Use a normal
// browser identity for the anonymous reader, never the admin's cookie jar.
const userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

test('server counts remain independent of consent, private signals, admin traffic and beacon detail', async ({ browser, page }, info) => {
  const studio = await startStudio();
  const { base, pool, tk } = studio;
  const reader = await browser.newContext({ userAgent });
  try {
    const login = await page.request.post(base + '/login', { data: { username: studio.username, password: studio.password } });
    expect(login.ok()).toBe(true);
    const publish = await page.request.post(`${base}/posts/${tk}/publish`, {
      data: await publishBody(pgPostStore(pool), tk), timeout: 120_000,
    });
    expect(await publish.json()).toMatchObject({ build: { ok: true } });
    const publicPage = await reader.newPage();
    const posts: string[] = [];
    for (const tab of [publicPage, page]) tab.on('request', req => {
      if (req.method() === 'POST' && req.url().startsWith(base + '/api/analytics')) posts.push(req.url());
    });
    await publicPage.goto(base + '/');
    await page.goto(base + '/admin/');
    await page.getByRole('navigation').getByRole('link', { name: 'Statistics' }).click();
    const toggle = page.getByRole('button', { name: 'Turn tracking on' });
    await expect(toggle).toBeVisible();
    const save = page.waitForResponse(base + '/settings');
    await toggle.click();
    expect((await save).ok()).toBe(true);
    const statsURL = page.url();
    await page.goto(base + '/browser-story/');
    await publicPage.goto(base + '/?first=1');
    const panel = publicPage.locator('#statistics-consent');
    await expect(panel).toBeVisible();
    await panel.screenshot({ path: info.outputPath('consent-desktop.png') });
    await panel.locator('[data-choice=decline]').click();
    await publicPage.setViewportSize({ width: 390, height: 820 });
    for (const [path, route, status] of [['/browser-story/', '', 200], ['/old-alps/', '/404', 404]] as const) {
      const sent = publicPage.waitForResponse(base + '/api/analytics' + route, { timeout: 10_000 });
      const document = await publicPage.goto(base + path + '?utm_source=instagram&secret=discard');
      expect(document?.status()).toBe(status);
      if (status === 200) {
        await expect(panel).toBeHidden();
        expect(posts).toEqual([]);
        const before = await page.request.get(base + '/api/statistics?range=7d');
        expect(await before.json()).toMatchObject({
          traffic: { current: { views: 2, storyViews: 1, missing: 0 } },
          current: { views: 0, visitors: 0 }, broken: [],
        });
        await publicPage.locator('[data-statistics-settings] button').click();
        await panel.screenshot({ path: info.outputPath('consent-mobile.png') });
        await panel.locator('[data-choice=allow]').click();
      }
      const beacon = await sent;
      expect(beacon.status()).toBe(204);
      expect(beacon.request().headers().referer ?? '').not.toContain('secret');
      expect(beacon.request().postDataJSON()).toEqual({ path, referrer: null, utm_source: 'instagram', utm_medium: null, utm_campaign: null });
    }
    expect(posts).toEqual([base + '/api/analytics', base + '/api/analytics/404']);
    expect(await reader.cookies()).toEqual([]);
    const stats = await page.request.get(base + '/api/statistics?range=7d');
    expect(await stats.json()).toMatchObject({ current: { views: 1, visitors: 1 }, stories: [{ translationKey: tk, views: 1 }],
      traffic: { current: { views: 2, storyViews: 1, missing: 1 }, stories: [{ translationKey: tk, views: 1 }] },
      sources: [{ name: 'social', views: 1 }], broken: [{ path: '/old-alps/', count: 1 }] });
    await page.goto(statsURL);
    await expect(page.getByText('/old-alps/', { exact: true })).toBeVisible();
    for (const id of ['statsTrafficStories', 'statsStories']) {
      await expect(page.locator('#' + id).getByText('/browser-story/', { exact: true })).toBeVisible();
    }
    await expect(page.locator('#statsCoverage')).toContainText('50%');
    await expect(page.locator('#statsOverview')).toContainText('daily visitors, summed');
    for (const [name, width] of [['desktop', 1440], ['mobile', 390]] as const) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled' });
      await page.locator('#statsBroken').scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`${name}-breakdowns.png`), animations: 'disabled' });
      await page.locator('#statsRange').scrollIntoViewIfNeeded();
    }
    for (const range of ['30d', '12m']) {
      await page.locator('#statsRange').selectOption(range);
      await expect.poll(() => page.locator('#statsDaily tbody tr').count()).toBeGreaterThanOrEqual(range === '30d' ? 30 : 365);
      await expect(page.locator('#statsCsv')).toHaveAttribute('href', `/api/statistics.csv?range=${range}`);
    }
    await page.setViewportSize({ width: 320, height: 800 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.getByRole('img', { name: /chart/i })).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.locator('#statsChartSection').scrollIntoViewIfNeeded();
    await expect(page.locator('#statsChart .stats-col').last()).toBeInViewport({ ratio: 0.9 });
    await page.screenshot({ path: info.outputPath('year-dark.png'), animations: 'disabled' });
    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: /CSV/ }).click();
    expect((await download).suggestedFilename()).toBe('statistics-12m.csv');
    await page.goto(base + '/admin/');
    await expect(page.locator('#deskStatisticsBody')).toContainText('daily visitors, summed');
    await page.locator('#deskStatistics').scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('desk.png'), animations: 'disabled' });

    await publicPage.locator('[data-statistics-settings] button').click();
    await panel.locator('[data-choice=decline]').click();
    await publicPage.goto(base + '/?withdrawn=1');
    const noScript = await browser.newPage({ userAgent, javaScriptEnabled: false });
    try {
      await noScript.goto(base + '/browser-story/');
      await noScript.setExtraHTTPHeaders({ DNT: '1' });
      await noScript.goto(base + '/?private=1');
      await noScript.setExtraHTTPHeaders({ 'Sec-GPC': '1' });
      await noScript.goto(base + '/missing/');
    } finally { await noScript.close(); }
    const after = await page.request.get(base + '/api/statistics?range=7d');
    expect(await after.json()).toMatchObject({
      traffic: { current: { views: 4, storyViews: 2, missing: 1 } },
      current: { views: 1, visitors: 1 }, broken: [{ path: '/old-alps/', count: 1 }],
    });
    expect(posts).toEqual([base + '/api/analytics', base + '/api/analytics/404']);
  } finally {
    await reader.close();
    await studio.close();
  }
});
