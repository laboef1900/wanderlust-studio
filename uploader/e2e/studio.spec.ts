import { expect, test, type Route } from '@playwright/test';
import { startStudio, type StudioFixture } from './fixture.js';

let studio: StudioFixture;
test.beforeAll(async () => { studio = await startStudio(); });
test.afterAll(async () => { await studio?.close(); });
test.beforeEach(async ({ context }) => {
  // No external service participates; localhost still exercises the real image server.
  await context.route('**/*', route => {
    const origin = new URL(route.request().url()).origin;
    return origin === studio.base || origin === studio.imageBase ? route.continue() : route.abort();
  });
});

test('Site & backups identifies the running Studio only after Settings loads', async ({ page }, info) => {
  const path = '/admin/settings.html';
  await page.goto(studio.base + '/login?next=' + encodeURIComponent(path));
  await page.getByLabel('Username', { exact: true }).fill(studio.username);
  await page.getByLabel('Password', { exact: true }).fill(studio.password);
  const loading = page.waitForResponse(response => response.url() === studio.base + '/settings');
  await page.getByLabel('Password', { exact: true }).press('Enter');
  const response = await loading;
  expect(response.ok()).toBe(true);
  const { version, build } = (await response.json()).appInfo;
  const tab = page.getByRole('tab', { name: 'Site & backups' });
  await tab.click();
  const infoLine = page.locator('#appInfo');
  await expect(infoLine).toBeVisible();
  await expect(infoLine).toContainText('Studio version');
  await expect(infoLine.getByRole('definition')).toHaveText([version, build]);
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 850 });
    await expect(infoLine).toBeInViewport();
    await infoLine.getByText(build, { exact: true }).dblclick();
    expect(await page.evaluate(() => getSelection()?.toString().trim())).toBe(build);
    expect(await infoLine.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`settings-build-${width}.png`) });
  }
  await tab.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Publishing', exact: true })).toBeFocused();

  // A failed read is not evidence that this is a development build.
  await page.route(studio.base + '/settings', route => route.fulfill({ status: 503 }));
  await page.reload();
  await expect(page.locator('#settingsLoadStatus')).toContainText('Could not load settings');
  await expect(infoLine).toBeHidden();
});

test('sign in, save/reload, recover an expired session, and publish through a keyboard-safe dialog', async ({ page, context }, info) => {
  const editor = `/admin/editor.html?tk=${studio.tk}`;
  await page.goto(studio.base + '/login?next=' + encodeURIComponent(editor));
  await page.getByLabel('Username', { exact: true }).fill(studio.username);
  await page.getByLabel('Password', { exact: true }).fill(studio.password);
  await page.getByLabel('Password', { exact: true }).press('Enter');
  await expect(page).toHaveURL(studio.base + editor);
  const title = page.locator('#deTitle');
  await expect(title).toHaveValue('Browser fixture');
  await title.fill('Browser saved story');
  const searchTitle = page.getByLabel('Google title (DE)', { exact: true });
  await expect(page.locator('#deSeoHeading')).toHaveText(/^Browser saved story – /);
  await searchTitle.fill('Sehenswürdigkeiten in Budapest: Tipps für 4 Tage');
  await expect(page.locator('#deSeoUrl')).toHaveText(studio.base + '/browser-story/');
  await expect(page.locator('#deSeoExcerpt')).toHaveText('A browser smoke story.');
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 850 });
    if (width === 375) await page.locator('#inspectorToggle').click();
    await page.locator('#deSeoHeading').scrollIntoViewIfNeeded();
    await expect(page.locator('#deSeoHeading')).toBeInViewport();
    await page.screenshot({ path: info.outputPath(`search-preview-${width}.png`) });
    if (width === 375) await page.keyboard.press('Escape');
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('#saveDraft').click();
  await expect.poll(async () => (await studio.pool.query("SELECT title FROM posts WHERE translation_key=$1 AND locale='de'", [studio.tk])).rows[0]?.title).toBe('Browser saved story');
  await page.reload();
  await expect(title).toHaveValue('Browser saved story');
  await expect(searchTitle).toHaveValue('Sehenswürdigkeiten in Budapest: Tipps für 4 Tage');

  await title.fill('Recovered unsaved story');
  await searchTitle.fill('Budapest & Berlin');
  // Expire the real session at the save boundary, not before Playwright can
  // click: background read refreshes can otherwise redirect ahead of the action.
  const savePath = studio.base + `/posts/${studio.tk}`;
  const expireOnSave = async (route: Route) => {
    if (route.request().method() === 'PUT') {
      await studio.pool.query('DELETE FROM sessions');
    }
    await route.continue();
  };
  await page.route(savePath, expireOnSave);
  const loginReady = page.waitForResponse(response => response.url() === studio.base + '/auth/status');
  await page.locator('#saveDraft').click();
  expect((await loginReady).status()).toBe(200);
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.unroute(savePath, expireOnSave);
  await page.getByLabel('Username', { exact: true }).fill(studio.username);
  await page.getByLabel('Password', { exact: true }).fill(studio.password);
  await page.getByLabel('Password', { exact: true }).press('Enter');
  await expect(page).toHaveURL(studio.base + editor);
  const restore = page.getByRole('dialog');
  await expect(restore).toBeVisible();
  await expect(restore).toHaveAccessibleName(/\S/);
  await restore.getByRole('button', { name: /restore/i }).click();
  await expect(title).toHaveValue('Recovered unsaved story');
  await expect(searchTitle).toHaveValue('Budapest & Berlin');
  expect((await studio.pool.query("SELECT title FROM posts WHERE translation_key=$1 AND locale='de'", [studio.tk])).rows[0]?.title).toBe('Browser saved story');
  await page.locator('#saveDraft').click();
  await expect.poll(async () => (await studio.pool.query("SELECT title FROM posts WHERE translation_key=$1 AND locale='de'", [studio.tk])).rows[0]?.title).toBe('Recovered unsaved story');

  await page.locator('#publishBtn').click();
  const dialog = page.locator('#publishDialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAccessibleName(/\S/);
  await expect(page.locator('#publishDialogConfirm')).toBeFocused();
  // Native modal inertness must prevent even programmatic background focus.
  await page.locator('#saveDraft').evaluate(button => button.focus());
  await expect(page.locator('#publishDialogConfirm')).toBeFocused();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    // Chromium can visit its browser chrome between tab cycles (activeElement
    // becomes body), but never an interactive control behind the modal.
    expect(await dialog.evaluate(node => node.contains(document.activeElement) || document.activeElement === document.body)).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page.locator('#publishBtn')).toBeFocused();
  await page.locator('#publishBtn').press('Enter');
  const published = page.waitForResponse(response => response.url().endsWith(`/posts/${studio.tk}/publish`) && response.request().method() === 'POST', { timeout: 120_000 });
  await page.locator('#publishDialogConfirm').click();
  expect((await published).status()).toBe(200);
  await expect(dialog).not.toBeVisible();
  const publicPage = await context.newPage();
  await publicPage.goto(studio.base + '/browser-story/');
  await expect(publicPage).toHaveTitle('Budapest & Berlin');
  await expect(publicPage.locator('meta[property="og:title"]')).toHaveAttribute('content', 'Recovered unsaved story');
  await expect(publicPage.getByRole('heading', { level: 1 })).toHaveText('Recovered unsaved story');
  await expect(publicPage.locator('main')).toContainText('Original story body.');
  await publicPage.screenshot({ path: info.outputPath('published-story.png'), fullPage: true });
});

test('a fresh editor offers only the other tab’s unsaved copy, with a safe keyboard default', async ({ page, context }) => {
  const editor = `/admin/editor.html?tk=${studio.tk}`;
  await page.goto(studio.base + '/login?next=' + encodeURIComponent(editor));
  await page.getByLabel('Username', { exact: true }).fill(studio.username);
  await page.getByLabel('Password', { exact: true }).fill(studio.password);
  await page.getByLabel('Password', { exact: true }).press('Enter');
  const title = page.locator('#deTitle');
  await expect(title).not.toHaveValue('');
  const stored = await title.inputValue();
  await title.fill(stored + ' local edit');
  const recordCount = () => page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('swl:draft:u:')).length);
  await expect.poll(recordCount, { timeout: 10_000 }).toBe(1);

  const reader = await context.newPage();
  await reader.setViewportSize({ width: 320, height: 700 });
  await reader.goto(studio.base + editor);
  const dialog = reader.getByRole('dialog', { name: 'Restore unsaved draft?' });
  await expect(dialog.getByRole('button', { name: 'Keep for later' })).toBeFocused();
  const discard = dialog.getByRole('button', { name: 'Discard this local copy' });
  await expect(discard).toBeInViewport();
  expect(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth)).toBe(true);
  await reader.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  expect(await recordCount()).toBe(1);
  await reader.reload();
  await expect(discard).toBeVisible();
  await discard.click();
  await expect(dialog).not.toBeVisible();
  // The dialog closes before the queued native close event applies the decision.
  await expect.poll(recordCount).toBe(0);
  await reader.reload();
  await expect(reader.locator('#deTitle')).toHaveValue(stored);
  await expect(dialog).not.toBeVisible();
});

test('manual save feedback stays visible and keeps keyboard focus on desktop and phone', async ({ page }) => {
  await page.goto(studio.base + '/login?next=' + encodeURIComponent(`/admin/editor.html?tk=${studio.tk}`));
  await page.getByLabel('Username', { exact: true }).fill(studio.username);
  await page.getByLabel('Password', { exact: true }).fill(studio.password);
  await page.getByLabel('Password', { exact: true }).press('Enter');
  const title = page.locator('#deTitle'), status = page.locator('#draftSaveState'), button = page.locator('#saveDraft');
  await expect(title).not.toHaveValue('');
  const original = await title.inputValue();
  let writes = 0;
  page.on('request', req => { if (req.method() === 'PUT' && req.url() === studio.base + '/posts/' + studio.tk) writes++; });
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await button.press('Enter');
    await expect(status).toHaveText('No changes to save.');
    await expect(status).toBeInViewport();
    await expect(button).toBeFocused();
    const writing = `${original} ${width}`;
    await title.fill(writing);
    await title.press('Control+s');
    await expect(status).toHaveText(/^Draft saved at \d\d:\d\d\.$/);
    await expect(title).toBeFocused();
    await expect(status).toBeInViewport();
    const row = await status.boundingBox(), tools = await page.locator('.editor-commandbar__tools').boundingBox();
    expect(row!.x + row!.width).toBeLessThanOrEqual(width);
    expect(row!.y + row!.height).toBeLessThanOrEqual(tools!.y + 1);
    expect((await studio.pool.query("SELECT title FROM posts WHERE translation_key=$1 AND locale='de'", [studio.tk])).rows[0]?.title).toBe(writing);
  }
  expect(writes).toBe(2);
});

test('rendered admin fields have nonempty accessible names after initialization', async ({ page }) => {
  await page.goto(studio.base + '/login');
  await page.getByLabel('Username', { exact: true }).fill(studio.username);
  await page.getByLabel('Password', { exact: true }).fill(studio.password);
  await page.getByLabel('Password', { exact: true }).press('Enter');
  await expect(page).toHaveURL(/\/admin\//);
  for (const name of ['editor', 'about', 'settings', 'posts', 'media', 'users', 'import', 'index']) {
    await page.goto(studio.base + `/admin/${name}.html` + (name === 'editor' ? `?tk=${studio.tk}` : ''));
    await expect(page.locator('.cms-user-name')).toHaveText(studio.username);
    const fields = page.locator('input:not([type="hidden"]):visible, textarea:visible, select:visible');
    for (const field of await fields.all()) await expect(field, `${name}: ${await field.getAttribute('id')}`).toHaveAccessibleName(/\S/);
  }
});

test('the Studio account menu controls the Markdown writing surface as well as shell chrome', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  const editor = `/admin/editor.html?tk=${studio.tk}`;
  await page.goto(studio.base + '/login?next=' + encodeURIComponent(editor));
  const appearance = page.getByRole('combobox', { name: 'Appearance', exact: true });
  await appearance.selectOption('dark');
  await page.getByLabel('Username', { exact: true }).fill(studio.username);
  await page.getByLabel('Password', { exact: true }).fill(studio.password);
  await page.getByLabel('Password', { exact: true }).press('Enter');
  await expect(page).toHaveURL(studio.base + editor);
  await page.locator('#deMarkdownMode').click();
  const manuscript = page.locator('#deMarkdownBody .CodeMirror');
  const workspace = page.locator('.cms-workspace');
  const darkPaper = await workspace.evaluate(el => getComputedStyle(el).backgroundColor);
  await expect(manuscript).toHaveCSS('background-color', darkPaper);
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await page.locator('#cmsAccountMenu summary').press('Enter');
  await expect(appearance).toHaveValue('dark');
  await page.keyboard.press('Tab');
  await expect(appearance).toBeFocused();
  await appearance.press('s');
  await expect(appearance).toHaveValue('system');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
  await expect(manuscript).not.toHaveCSS('background-color', darkPaper);
});
