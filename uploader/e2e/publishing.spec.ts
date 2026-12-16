import { expect, test as base } from '@playwright/test';
import { startStudio, type StudioFixture } from './fixture.js';

const test = base.extend<{ studio: StudioFixture }>({
  studio: async ({ page, context }, use) => {
    const studio = await startStudio();
    const problems: string[] = [];
    try {
      await context.route('**/*', route => [studio.base, studio.imageBase].includes(new URL(route.request().url()).origin)
        ? route.continue() : route.abort());
      context.on('weberror', event => problems.push(event.error().name));
      context.on('requestfailed', request => {
        if (request.failure()?.errorText !== 'net::ERR_ABORTED') problems.push(new URL(request.url()).pathname);
      });
      context.on('response', response => {
        if (response.status() >= 400 && !(response.status() === 409 && response.url().endsWith('/publish'))) {
          problems.push(`${response.status()} ${new URL(response.url()).pathname}`);
        }
      });
      context.on('console', message => {
        if (message.type() !== 'error') return;
        const url = message.location().url;
        if (!(url.endsWith('/publish') && message.text().includes('409'))) problems.push(url || 'console error');
      });
      await page.goto(studio.base + '/login?next=/admin/journey-editor.html');
      await page.getByLabel('Username', { exact: true }).fill(studio.username);
      await page.getByLabel('Password', { exact: true }).fill(studio.password);
      await page.getByLabel('Password', { exact: true }).press('Enter');
      await expect(page.locator('#journeySave')).toBeEnabled();
      await use(studio);
      expect(problems).toEqual([]);
    } finally { await studio.close(); }
  },
});

test('only the confirmed journey reaches readers, and a failed rebuild keeps the last visible route', async ({ studio, page }, info) => {
  const title = page.locator('#journey-de-title'), slug = page.locator('#journey-de-slug');
  const review = page.locator('#publishDialog'), confirm = page.locator('#publishDialogConfirm');
  const publish = page.locator('#journeyPublish'), status = page.locator('#journeyStatus');
  const writes: string[] = [];
  page.on('request', request => {
    if (request.url().startsWith(studio.base + '/journey-admin') && request.method() !== 'GET') writes.push(request.method());
  });
  await title.fill('First route');
  await page.locator('#journey-de-intro').fill('A day in the hills.');
  await publish.press('Enter');
  await expect(review).toHaveAccessibleName(/publish/i);
  await expect(confirm).toBeDisabled();
  for (const width of [1440, 360]) {
    await page.setViewportSize({ width, height: 820 });
    expect(await review.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`review-${width}.png`) });
  }
  await review.getByRole('button', { name: /hero|photo/i }).first().press('Enter');
  const choose = page.getByRole('button', { name: 'Choose from library' });
  await expect(choose).toBeFocused();
  await choose.press('Enter');
  await page.getByRole('option', { name: /Mountain/ }).press('Enter');
  await page.getByRole('button', { name: 'Use this photo' }).press('Enter');
  await page.locator('#journey-de-alt').fill('A mountain');
  await publish.click();
  await expect(confirm).toBeDisabled();
  await review.getByRole('button', { name: /stor(y|ies)/i }).press('Enter');
  await expect(page.getByRole('combobox', { name: 'Choose a story' })).toBeFocused();
  await page.locator('#journeyAdd').click();
  await page.locator('#journeySave').click();
  await expect(status).toContainText('Draft saved');
  const draftUrl = page.url();
  const resource = `${studio.base}/journey-admin/${new URL(draftUrl).searchParams.get('id')}`;
  await title.fill('Reviewed route');
  await slug.fill('reviewed-route');
  const ask = async () => {
    await publish.click();
    await confirm.click();
    await expect(page.locator('#adminConfirmCancel')).toBeFocused();
  };
  await ask();
  await page.keyboard.press('Escape');
  await expect(status).toContainText('Unsaved');
  await expect(slug).toHaveValue('reviewed-route');
  await expect(title).toHaveValue('Reviewed route');
  expect(writes).toEqual(['POST']);
  expect(await (await page.request.get(resource)).json()).toMatchObject({ status: 'draft', de: { slug: 'first-route' } });

  // The photo disappeared after selection. Only publication requires a ready media row.
  await studio.pool.query("UPDATE media SET status='missing'");
  await ask();
  const refused = page.waitForResponse(resource + '/publish');
  await page.locator('#adminConfirmOk').click();
  expect((await refused).status()).toBe(409);
  await expect(page.locator('#journeyError')).toContainText('Draft saved. The CMS refused publication.');
  expect(await (await page.request.get(resource)).json()).toMatchObject({ status: 'draft', de: { slug: 'reviewed-route' } });
  await studio.pool.query("UPDATE media SET status='ready'");
  await title.fill('Final route');
  const published = page.waitForResponse(resource + '/publish', { timeout: 120_000 });
  await publish.click();
  await confirm.click();
  expect(await (await published).json()).toMatchObject({ saved: { status: 'published', de: { title: 'Final route' } }, build: { ok: true } });
  expect(writes).toEqual(['POST', 'PUT', 'POST', 'PUT', 'POST']);
  await expect(status).toContainText('Published in the CMS. The site was rebuilt and released.');
  await expect(page).toHaveURL(draftUrl);
  await page.reload();
  await expect(title).toHaveValue('Final route');
  await expect(slug).toHaveJSProperty('readOnly', true);
  const journey = studio.base + '/rundreisen/reviewed-route/';
  expect((await page.request.get(journey)).status()).toBe(404);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(studio.base + '/admin/posts.html');
  const member = page.getByRole('checkbox', { name: 'Select Browser fixture' });
  await member.check();
  await page.locator('#bulkPublish').click();
  const built = page.waitForResponse(studio.base + '/posts/bulk', { timeout: 120_000 });
  await page.locator('#adminConfirmOk').click();
  expect(await (await built).json()).toMatchObject({ succeeded: 1, build: { ok: true } });
  await expect(page.locator('#postsList .status-pill')).toHaveText('Live · DE: live; EN: not live');
  const live = await page.request.get(journey);
  expect(live.status()).toBe(200);
  const bytes = await live.text();
  expect(bytes).toContain('Final route');

  // Invalid snapshot input in this disposable database makes the real exporter fail closed.
  await studio.pool.query(`UPDATE site_identity SET localized='{"tagline":{"xx":"invalid"}}'`);
  await member.check();
  await page.locator('#bulkUnpublish').click();
  const failed = page.waitForResponse(studio.base + '/posts/bulk');
  await page.locator('#adminConfirmOk').click();
  expect(await (await failed).json()).toMatchObject({ succeeded: 1, build: { ok: false } });
  await expect(page.locator('#out')).toContainText(/failed/i);
  await expect(page.locator('#postsList .status-pill')).toContainText('still on the live site');
  await page.goto(studio.base + '/admin/journeys.html');
  await expect(page.locator('#journeyList')).toContainText('Final route');
  await expect(page.locator('#journeyList')).toContainText('DE: Currently ineligible for the next build.');
  expect(await (await page.request.get(journey)).text()).toBe(bytes);
  await studio.pool.query("UPDATE site_identity SET localized='{}'");
  await page.goto(studio.base + '/admin/settings.html#site');
  await page.locator('#rebuild').click();
  const rebuilt = page.waitForResponse(studio.base + '/rebuild', { timeout: 120_000 });
  await page.locator('#adminConfirmOk').click();
  expect(await (await rebuilt).json()).toMatchObject({ ok: true });
  expect((await page.request.get(journey)).status()).toBe(404);
});

test('hidden selections count toward the cap and only the corrected set is deleted', async ({ studio, page }, info) => {
  // Clone the fixture pair into disposable drafts with distinct keys and no shared slug.
  await studio.pool.query(`INSERT INTO posts (id, translation_key, locale, slug, title, date, country, country_code,
      region, excerpt, hero_image, coordinates, body_markdown, omitted)
    SELECT gen_random_uuid(), 'extra-' || n, locale, '', 'Extra ' || n, date, country, country_code,
      region, excerpt, hero_image, coordinates, body_markdown, omitted
    FROM posts CROSS JOIN generate_series(1, 100) n WHERE translation_key=$1`, [studio.tk]);
  const requests: string[][] = [];
  page.on('request', req => { if (req.url() === studio.base + '/posts/bulk') requests.push(req.postDataJSON().keys); });
  await page.goto(studio.base + '/admin/posts.html');
  await expect(page.locator('#postsList tr')).toHaveCount(101);
  const filter = page.locator('#fSearch'), all = page.locator('#selectAll');
  await filter.fill('Extra');
  await all.check();
  await expect(page.locator('#bulkDelete')).toBeEnabled();
  await filter.fill('Browser fixture');
  await all.check();
  const bar = page.locator('#bulkBar');
  await expect(bar).toContainText('101');
  await expect(bar).toContainText('100 outside');
  for (const action of ['Publish', 'Unpublish', 'Delete']) await expect(page.locator('#bulk' + action)).toBeDisabled();
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(page.locator('#clearSelection')).toBeInViewport();
  expect(await bar.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('bulk-limit.png') });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(requests).toEqual([]);
  await all.uncheck();
  await page.locator('#bulkDelete').click();
  const typed = page.locator('#adminConfirmTyped');
  await typed.fill('DELETE');
  const deleted = page.waitForResponse(studio.base + '/posts/bulk');
  await typed.press('Enter');
  expect(await (await deleted).json()).toMatchObject({ succeeded: 100, failed: 0 });
  expect(requests).toHaveLength(1);
  expect(requests[0]!.sort()).toEqual(Array.from({ length: 100 }, (_, i) => `extra-${i + 1}`).sort());
  await page.reload();
  await expect(page.getByRole('link', { name: 'Edit Browser fixture' }).filter({ hasText: 'Browser fixture' })).toBeVisible();
  expect((await studio.pool.query('SELECT DISTINCT translation_key FROM posts')).rows).toEqual([{ translation_key: studio.tk }]);
});
