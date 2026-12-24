import { expect, test, type Locator, type Page, type Request } from '@playwright/test';
import { pgMediaStore } from '../src/media-store.js';
import { startStudio, type StudioFixture } from './fixture.js';

const sibling = 'Iceland 2024', child = 'Iceland/Reykjavik';
const tree = ['All photos', 'Iceland', 'Reykjavik', sibling];
let studio: StudioFixture;
test.beforeEach(async () => {
  studio = await startStudio();
  const media = pgMediaStore(studio.pool, { baseUrl: studio.imageBase });
  await media.createFolder(sibling);
  await media.createFolder(child);
});
test.afterEach(async () => { await studio?.close(); });

async function signIn(tab: Page) {
  await tab.getByLabel('Username', { exact: true }).fill(studio.username);
  const password = tab.getByLabel('Password', { exact: true });
  await password.fill(studio.password);
  await password.press('Enter');
  await expect(tab).toHaveURL(/\/admin\//);
}

// Delay only the request, never substitute its response. Release even on assertion failure.
async function hold(page: Page, matches: (url: URL) => boolean) {
  const gate = Promise.withResolvers<void>();
  await page.route(matches, async route => { await gate.promise; await route.continue(); }, { times: 1 });
  return { arrived: page.waitForRequest(req => matches(new URL(req.url()))), release: gate.resolve };
}

for (const [width, height] of [[1440, 1000], [390, 844]] as const) {
  test(`Media recovers in place, reconciles edits and moves, and opens the same picker folder at ${width}px`, async ({ page, context }, info) => {
    const library = studio.base + '/admin/media.html', config = studio.base + '/ai-config?purpose=caption';
    const errors: string[] = [], actions: string[] = [];
    await context.route('**/*', route => {
      if ([studio.base, studio.imageBase].includes(new URL(route.request().url()).origin)) return route.continue();
      errors.push('External request');
      return route.abort();
    });
    context.on('weberror', event => errors.push(event.error().name));
    context.on('console', msg => {
      if (!['error', 'warning'].includes(msg.type())) return;
      if (msg.location().url === config && /Failed to load resource.*401/.test(msg.text())) return;
      errors.push(`${msg.type()} at ${msg.location().lineNumber}`);
    });
    context.on('requestfailed', req => {
      // Login navigates on success and caption refusal stops at the status.
      // Chromium can cancel the unread body, but only after these exact headers arrived.
      const res = req.existingResponse();
      if (req.failure()?.errorText === 'net::ERR_ABORTED' && res && (
        (req.method() === 'POST' && req.url() === studio.base + '/login' && res.ok()) ||
        (req.method() === 'GET' && req.url() === config && res.status() === 401)
      )) return;
      const url = new URL(req.url());
      const resource = url.origin === studio.base ? url.pathname : req.resourceType();
      errors.push(`${req.method()} ${resource}: ${req.failure()?.errorText}`);
    });
    context.on('response', res => {
      if (res.status() >= 400 && !(res.url() === config && res.status() === 401)) {
        errors.push(`HTTP ${res.status()} ${new URL(res.url()).pathname}`);
      }
    });
    await page.setViewportSize({ width, height });
    await page.goto(studio.base + '/login?next=' + encodeURIComponent('/admin/media.html'));
    await signIn(page);
    page.on('request', req => {
      const path = new URL(req.url()).pathname;
      if (path === '/ai-config' || req.method() !== 'GET') actions.push(`${req.method()} ${path}`);
    });
    const capture = async (name: string, target: Locator) => {
      await target.scrollIntoViewIfNeeded();
      await expect(target).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`${name}-${width}.png`) });
    };
    const grid = page.getByRole('listbox', { name: 'Photos', exact: true });
    const tile = grid.getByRole('option');
    const title = page.getByRole('textbox', { name: 'Title', exact: true });
    const save = page.getByRole('button', { name: 'Save details', exact: true });
    const versions = /\/media\/items\/.+\?versions=1$/;
    const stored = 'SELECT title, folder FROM media';
    await expect(tile).toContainText('Mountain');
    if (width === 390) await page.getByText('Folders · All photos', { exact: true }).click();
    await expect(page.getByRole('button', { name: /^(All photos|Iceland|Reykjavik|Iceland 2024)$/ })).toHaveText(tree);
    await Promise.all([page.waitForResponse(versions), tile.press('Space')]);
    await expect(tile).toBeFocused();
    await title.fill('Harbour');

    for (const [index, name] of ['Suggest with AI', 'Generate details with AI'].entries()) {
      const opener = page.getByRole('button', { name, exact: true });
      // Invalidate only this fixture's session at the caption boundary, not during an earlier observation.
      await page.route(config, async route => {
        await studio.pool.query('DELETE FROM sessions');
        await route.continue();
      }, { times: 1 });
      const [refused] = await Promise.all([page.waitForResponse(config), opener.press('Enter')]);
      expect(refused.status()).toBe(401);
      const login = page.getByRole('link', { name: /sign in.*new tab/i });
      const resume = page.getByRole('button', { name: /^Resume/ });
      await expect(login).toBeVisible();
      await expect(page.getByText(/Session ended/i).first()).toBeVisible();
      await expect(page.getByText(/Could not suggest details|Could not load the photo-description settings/i)).toHaveCount(0);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      if (index === 1) await expect(opener).toBeFocused();
      await expect(page).toHaveURL(library);
      await expect(title).toHaveValue('Harbour');
      await expect(tile).toHaveAttribute('aria-selected', 'true');
      await capture(index ? 'bulk-expired' : 'suggest-expired', resume);
      const [tab] = await Promise.all([context.waitForEvent('page'), login.press('Enter')]);
      await signIn(tab);
      await tab.waitForLoadState('networkidle');
      await tab.close();
      await page.bringToFront();
      await expect(resume).toBeVisible();
      const [owner] = await Promise.all([page.waitForResponse(studio.base + '/auth/me'), page.waitForResponse(versions), resume.press('Enter')]);
      expect(owner.ok()).toBe(true);
      await expect(resume).toBeHidden();
      await expect(title).toBeFocused();
      await expect(title).toHaveValue('Harbour');
      await expect(tile).toHaveAttribute('aria-selected', 'true');
      expect(actions).toEqual(Array(index + 1).fill('GET /ai-config'));
    }

    const newer = page.getByText(/newer edits.*unsaved/i);
    const patch = await hold(page, url => url.pathname.startsWith('/media/items/') && !url.search);
    const list = await hold(page, url => url.pathname === '/media');
    try {
      await save.press('Enter');
      const request = await patch.arrived;
      expect(request.method()).toBe('PATCH');
      expect(request.postDataJSON().conditional).toEqual({ version: 1, patch: { title: 'Harbour' }, expect: { title: 'Mountain' } });
      await title.selectText();
      await page.keyboard.type('Harbour at dawn');
      patch.release();
      await list.arrived;
      await expect(newer).toBeVisible();
    } finally { patch.release(); list.release(); }
    await expect(tile).toContainText('Harbour');
    await expect(newer).toBeVisible();
    await expect(title).toHaveValue('Harbour at dawn');
    await expect(title).toBeFocused();
    expect(await title.evaluate((el: HTMLInputElement) => el.selectionStart)).toBe('Harbour at dawn'.length);
    await capture('newer-unsaved', newer);

    const moved = page.getByRole('status').filter({ hasText: /\bmoved\b.*\b1\b|\b1\b.*\bmoved\b/i });
    for (const folder of [sibling, child]) {
      await page.getByRole('combobox', { name: 'Move to' }).click();
      await page.getByRole('option', { name: folder, exact: true }).click();
      // All photos looks identical after moving. Wait for the old tile to retire, not just HTTP success.
      const old = await tile.elementHandle();
      const move = page.getByRole('button', { name: 'Move', exact: true });
      const [ack] = await Promise.all([page.waitForResponse(studio.base + '/media/move'), move.press('Enter')]);
      expect(await ack.json()).toMatchObject({ ok: true, moved: 1 });
      await old.waitForElementState('hidden');
      await expect(move).toBeFocused();
      await expect(tile).toHaveAttribute('aria-selected', 'true');
      await expect(moved).toBeVisible();
      await expect(page.getByText(/Folders observed at last check/)).toHaveCount(0);
      await expect(newer).toBeVisible();
      expect((await studio.pool.query(stored)).rows).toEqual([{ title: 'Harbour', folder }]);
    }
    await capture('moved', moved);
    const [second] = await Promise.all([page.waitForRequest(req => req.method() === 'PATCH'), save.press('Enter')]);
    expect(second.postDataJSON().conditional).toEqual({ version: 1, patch: { title: 'Harbour at dawn' }, expect: { title: 'Harbour' } });
    await expect(tile).toContainText('Harbour at dawn');
    await expect(newer).toBeHidden();
    await expect(save).toBeFocused();
    await capture('saved', page.getByText(/Details saved\./));
    expect((await studio.pool.query(stored)).rows).toEqual([{ title: 'Harbour at dawn', folder: child }]);
    expect(actions).toEqual(['GET /ai-config', 'GET /ai-config', `PATCH ${new URL(second.url()).pathname}`,
      'POST /media/move', 'POST /media/move', `PATCH ${new URL(second.url()).pathname}`]);

    await page.getByRole('button', { name: sibling }).press('Enter');
    await expect(tile).toHaveCount(0);
    const city = page.getByRole('button', { name: 'Reykjavik' });
    await city.press('Enter');
    await expect(tile).toContainText('Harbour at dawn');
    await expect(city).toBeFocused();
    await expect(city).toHaveAttribute('aria-current', 'true');
    await capture('library', city);
    await page.reload();
    await expect(page.getByText(`Folders · ${child}`, { exact: true })).toBeVisible();
    await expect(tile).toContainText('Harbour at dawn');
    const thumbnail = tile.locator('img');
    await thumbnail.scrollIntoViewIfNeeded();
    await expect(thumbnail).toBeVisible();
    await expect.poll(() => thumbnail.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);

    await page.goto(studio.base + '/admin/about.html');
    const choose = page.getByRole('region', { name: 'Portrait' }).getByRole('button', { name: 'Choose from library' });
    // Portrait is visible while its independent identity read still locks the button.
    await expect(choose).toBeEnabled();
    await choose.press('Enter');
    const picker = page.getByRole('dialog', { name: 'Choose a photo' });
    const folders = picker.getByRole('navigation', { name: 'Folders' });
    const summary = picker.locator('summary').filter({ hasText: 'Folders' });
    if (width === 390) await summary.click();
    await expect(folders.getByRole('button')).toHaveText(tree);
    await folders.getByRole('button', { name: sibling }).press('Enter');
    await expect(picker.getByText(/No ready photos/)).toBeVisible();
    if (width === 390) await summary.click();
    const pickCity = folders.getByRole('button', { name: 'Reykjavik' });
    await pickCity.press('Enter');
    const photo = picker.getByRole('option', { name: /Harbour at dawn/ });
    await expect(photo).toBeVisible();
    await expect(summary).toContainText(child);
    await expect(width === 390 ? summary : pickCity).toBeFocused();
    await photo.press('Space');
    const preview = page.getByRole('dialog', { name: 'Harbour at dawn' });
    await expect(preview).toBeVisible();
    await expect(preview.getByRole('button', { name: 'Close' })).toBeFocused();
    const previewImg = preview.locator('.media-viewer__stage img');
    await expect.poll(() => previewImg.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
    expect(await preview.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.keyboard.press('Space');
    await expect(preview).toBeHidden();
    await expect(photo).toBeFocused();
    await photo.press('Enter');
    await expect(photo).toHaveAttribute('aria-selected', 'true');
    await expect(photo).toBeFocused();
    expect(await picker.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await capture('picker', photo);
    await page.keyboard.press('Escape');
    await expect(choose).toBeFocused();
    expect(errors).toEqual([]);
  });
}

test('Move again does not reclaim focus while Save details is pending', async ({ page, context }) => {
  await context.route(url => ![studio.base, studio.imageBase].includes(url.origin), route => route.abort());
  await page.goto(studio.base + '/login?next=' + encodeURIComponent('/admin/media.html'));
  await signIn(page);
  const tile = page.getByRole('listbox', { name: 'Photos', exact: true }).getByRole('option', { name: /Mountain/ });
  await tile.press('Space');
  await page.getByRole('combobox', { name: 'Move to' }).click();
  await page.getByRole('option', { name: child, exact: true }).click();

  // Commit the first move, losing only its response. Wait for the lookup and
  // the clean panel's new folder before editing so the retry changes no field.
  const moveUrl = studio.base + '/media/move';
  await page.route(moveUrl, async route => {
    const response = await route.fetch({ maxRedirects: 0, timeout: 15_000 });
    try { expect(await response.json()).toMatchObject({ ok: true, moved: 1 }); }
    finally { await route.abort(); }
  }, { times: 1 });
  const [lookup] = await Promise.all([
    page.waitForResponse(studio.base + '/media/lookup'),
    page.getByRole('button', { name: 'Move', exact: true }).press('Enter'),
  ]);
  expect(await lookup.json()).toMatchObject({ items: [{ folder: child }] });
  await expect(page.getByRole('combobox', { name: 'Folder', exact: true })).toHaveText(child);
  await expect(tile).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Harbour');
  const again = page.getByRole('button', { name: 'Move again', exact: true });
  const save = page.getByRole('button', { name: 'Save details', exact: true });
  await page.getByRole('button', { name: 'Check again', exact: true }).press('Tab');
  await expect(again).toBeFocused();

  // Keep one interceptor registered: expiring the last one-shot handler can
  // make Playwright forward another in-flight route before its gate opens.
  const retry = Promise.withResolvers<void>(), patch = Promise.withResolvers<void>();
  const intercepted: { retry?: Request; patch?: Request } = {};
  await page.route(studio.base + '/media/**', async route => {
    const request = route.request();
    if (request.method() === 'POST' && request.url() === moveUrl) {
      intercepted.retry = request;
      await retry.promise;
    } else if (request.method() === 'PATCH' && request.url().startsWith(studio.base + '/media/items/')) {
      intercepted.patch = request;
      await patch.promise;
    }
    await route.continue();
  });
  try {
    await page.keyboard.press('Enter');
    await expect.poll(() => intercepted.retry?.method()).toBe('POST');
    await save.focus();
    await expect(save).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => intercepted.patch?.method()).toBe('PATCH');
    expect(intercepted.patch?.postDataJSON().conditional).toEqual({ version: 1, patch: { title: 'Harbour' }, expect: { title: 'Mountain' } });
    await expect(save).toBeDisabled();
    await expect(page.locator('body')).toBeFocused();

    // The disabled Save, not the retired retry button, now owns focus restoration.
    const old = await tile.elementHandle();
    retry.resolve();
    await old.waitForElementState('hidden');
    await expect(tile).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('status').filter({ hasText: '1 photo moved.' })).toBeVisible();
    await expect(page.getByText(/Folders observed at last check/)).toHaveCount(0);
    await expect(save).toBeDisabled();
    await expect(page.locator('body')).toBeFocused();
  } finally { retry.resolve(); patch.resolve(); }

  await expect(page.getByRole('option', { name: /Harbour/, selected: true })).toBeVisible();
  await expect(page.getByText(/Details saved\./)).toBeVisible();
  await expect(save).toBeFocused();
  expect((await studio.pool.query('SELECT title, folder FROM media')).rows).toEqual([{ title: 'Harbour', folder: child }]);
});
