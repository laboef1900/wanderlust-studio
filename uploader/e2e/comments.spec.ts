import { expect, test, type Page } from '@playwright/test';
import { startStudio } from './fixture.js';

test('a rule hit can be rescued, but only explicit approval publishes its literal text', async ({ page, context }, info) => {
  const studio = await startStudio();
  try {
    await context.route('**/*', route => {
      const origin = new URL(route.request().url()).origin;
      return origin === studio.base || origin === studio.imageBase ? route.continue() : route.abort();
    });
    async function inspect(view: Page, surface: string, anchor: string) {
      for (const width of [1280, 375]) {
        await view.setViewportSize({ width, height: 850 });
        await view.locator(anchor).scrollIntoViewIfNeeded();
        await expect.poll(() => view.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await view.screenshot({ path: info.outputPath(`${surface}-${width}.png`), animations: 'disabled' });
      }
      await view.setViewportSize({ width: 1280, height: 850 });
    }
    await page.goto(studio.base + '/login?next=/admin/settings.html');
    await page.getByLabel('Username', { exact: true }).fill(studio.username);
    await page.getByLabel('Password', { exact: true }).fill(studio.password);
    await page.getByLabel('Password', { exact: true }).press('Enter');
    await page.getByRole('tab', { name: 'Comments' }).click();
    await page.locator('#commentsEnabled').check();
    await page.locator('#commentSpamWords').fill('casino\nbacklink exchange');
    const saved = page.waitForResponse(res => res.url() === studio.base + '/settings' && res.request().method() === 'POST');
    await page.locator('#saveComments').click();
    expect((await saved).ok()).toBe(true);
    await expect(page.locator('#commentsEnabled')).toBeEnabled();
    await page.reload();
    await expect(page.locator('#commentSpamWords')).toHaveValue('casino\nbacklink exchange');
    await inspect(page, 'rules', '#commentSpamWords');
    await page.getByRole('tab', { name: 'AI models' }).click();
    await expect(page.getByRole('heading', { name: 'Comment check', exact: true })).toBeVisible();
    await expect(page.locator('#commentCheckEnabled')).not.toBeChecked();
    await expect(page.locator('#commentCheckProviderId')).toHaveValue('');
    await page.locator('#commentCheckAdvanced summary').click();
    await expect(page.locator('#commentCheckDailyLimit')).toHaveValue('100');
    await inspect(page, 'comment-check', '#commentCheckSection');

    await page.goto(studio.base + '/admin/editor.html?tk=' + studio.tk);
    await expect(page.locator('#deTitle')).toHaveValue('Browser fixture');
    await page.locator('#publishBtn').click();
    const published = page.waitForResponse(studio.base + `/posts/${studio.tk}/publish`, { timeout: 120_000 });
    await page.locator('#publishDialogConfirm').click();
    expect((await published).status()).toBe(200);
    const reader = await context.newPage();
    await reader.goto(studio.base + '/browser-story/#comments');
    const body = 'Casino <b>Bonus</b> https://example.org/';
    await reader.locator('#comments-author-name').fill('Martin');
    await reader.locator('#comments-body').fill(body);
    const submitted = reader.waitForResponse(studio.base + '/comments');
    await reader.locator('[data-comments-form] button[type="submit"]').click();
    expect((await submitted).status()).toBe(201);
    await expect(reader.locator('[data-comments-status]')).toBeVisible();
    await expect(reader.locator('[data-comments-list]')).not.toContainText(body);
    await inspect(reader, 'reader', '[data-comments-status]');

    await page.goto(studio.base + '/admin/comments.html');
    await page.locator('#statusFilter').selectOption('spam');
    await expect(page.getByText(body, { exact: true })).toBeVisible();
    await inspect(page, 'spam', '#spamNote');
    await page.getByRole('button', { name: 'Not spam', exact: true }).click();
    await expect(page.getByText(body, { exact: true })).not.toBeVisible();
    await page.locator('#statusFilter').selectOption('pending');
    await expect(page.getByText(body, { exact: true })).toBeVisible();
    await reader.reload();
    await expect(reader.locator('[data-comments-form]')).toBeVisible();
    await expect(reader.locator('[data-comments-list]')).not.toContainText(body);
    const approved = page.waitForResponse(res => res.url().endsWith('/status') && res.request().method() === 'POST');
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    expect((await approved).ok()).toBe(true);
    await reader.reload();
    await expect(reader.locator('[data-comments-list]')).toContainText(body);
    await expect(reader.locator('[data-comments-list] a, [data-comments-list] b')).toHaveCount(0);
  } finally {
    await studio.close();
  }
});
