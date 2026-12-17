import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, type APIResponse, type Locator, type Page } from '@playwright/test';
import sharp from 'sharp';
import { ui } from '../../site/src/i18n/ui.js';
import { pgPageStore } from '../src/pages.js';
import { pgPostStore } from '../src/posts.js';
import { publishBody } from '../test/publish-tokens.js';
import { startStudio, type StudioFixture } from './fixture.js';

let studio: StudioFixture;
test.beforeAll(async () => {
  studio = await startStudio();
  const pages = pgPageStore(studio.pool);
  for (const [key, title] of Object.entries({ contact: 'First contact', privacy: 'Privacy notice', legal: 'Legal notice' })) {
    await pages.save({ key, de: { locale: 'de', slug: key, title, bodyMarkdown: 'Server body', images: {} } });
  }
});
test.afterAll(async () => { await studio?.close(); });

async function openEditor(studio: StudioFixture, page: Page, path: string, ...expectedErrors: string[]) {
  const context = page.context(), errors: string[] = [], writes: string[] = [];
  await context.route(url => ![studio.base, studio.imageBase].includes(url.origin), route => route.abort());
  await page.goto(studio.base + '/login?next=/admin/pages.html');
  await page.getByLabel('Username', { exact: true }).fill(studio.username);
  const password = page.getByLabel('Password', { exact: true });
  await password.fill(studio.password);
  await password.press('Enter');
  await expect(page.getByRole('link', { name: 'Edit About' })).toBeVisible();
  await page.evaluate(async () => { await document.fonts.ready; });

  context.on('weberror', event => errors.push(event.error().name));
  context.on('console', msg => {
    if (['error', 'warning'].includes(msg.type())) console.warn(`Browser ${msg.type()}: ${msg.text()}`);
  });
  context.on('requestfailed', req => errors.push(`${req.failure()?.errorText} ${new URL(req.url()).pathname}`));
  context.on('response', res => {
    if (res.status() < 400) return;
    errors.push(`${res.status()} ${new URL(res.url()).pathname}`);
  });
  context.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET' && /^\/(pages|posts)(\/|$)/.test(path)) writes.push(`${req.method()} ${path}`);
  });
  await page.goto(studio.base + path);
  return (...expected: string[]) => {
    expect(writes).toEqual(expected);
    expect(errors).toEqual(expectedErrors);
  };
}

// Hold only delivery: Fastify and Postgres have already handled the original request.
async function whileHeld(page: Page, url: string, trigger: () => Promise<void>, inspect: (res: APIResponse) => Promise<void>) {
  const release = Promise.withResolvers<void>();
  let response!: APIResponse;
  await page.route(url, async route => {
    response = await route.fetch();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    await trigger();
    await expect.poll(() => response?.status()).toBe(200);
    await inspect(response);
  }
  finally { release.resolve(); }
}

const title = (page: Page) => page.locator('#deTitle');
const source = (page: Page) => page.locator('#deMarkdownBody .CodeMirror');
const manuscript = (page: Page) => source(page).evaluate(node =>
  (node as HTMLElement & { CodeMirror: { getValue(): string } }).CodeMirror.getValue());
async function writeBody(page: Page, text: string) {
  await page.locator('#deMarkdownMode').click();
  await source(page).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(text);
  await expect.poll(() => manuscript(page)).toBe(text);
}
const records = (page: Page, resource: string) => page.evaluate(resource => Object.keys(localStorage)
  .filter(key => key.startsWith('swl:draft:u:') && key.includes(`:${resource}:`) && key.includes(':record:'))
  .map(key => {
    const { recordId, payload, recovery } = JSON.parse(localStorage.getItem(key)!);
    return { recordId, title: payload.de.title, body: payload.de.bodyMarkdown, attempts: recovery.attempts.length };
  }), resource);

async function fits(surface: Locator) {
  await expect(surface).toBeInViewport({ ratio: 1 });
  expect(await surface.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
}
async function savePage(page: Page) {
  await page.locator('#saveBtn').click();
  await expect(page.locator('#actionStatus')).toHaveText(`${ui.en['admin.build.page']} ${ui.en['admin.build.noBuild']}`);
  await expect(page.locator('#saveBtn')).toBeEnabled();
}
const storedPage = async (key: string) => (await studio.pool.query(
  "SELECT title, slug, body_markdown FROM pages WHERE key=$1 AND locale='de'", [key])).rows[0];

test('a slow page decision preserves the local copy; replacing edits with a revision takes fresh consent', async ({ page, context }) => {
  const path = '/admin/about.html?key=contact', put = 'PUT /pages/contact';
  const check = await openEditor(studio, page, path);
  await expect(title(page)).toHaveValue('First contact');
  await title(page).fill('Local contact');
  await page.locator('#deSlug').fill('local-contact');
  await writeBody(page, 'Local body');
  await expect.poll(() => records(page, 'page:contact')).toHaveLength(1);
  await page.close();

  const review = await context.newPage();
  await review.goto(studio.base + path);
  const prompt = review.getByRole('dialog', { name: 'Restore unsaved page changes?' });
  await expect(prompt.getByRole('button', { name: 'Restore' })).toBeFocused();
  const original = await records(review, 'page:contact');
  expect(original).toEqual([expect.objectContaining({ title: 'Local contact', body: 'Local body' })]);
  await delay(5250); // Keep the prompt open past DraftGuard's real five-second debounce.
  expect(await records(review, 'page:contact')).toEqual(original);
  await review.keyboard.press('Escape');
  await expect(prompt).toBeHidden();
  await review.reload();
  await expect(review.locator('#revisionsCard')).toBeVisible();
  await expect(prompt).toBeHidden();
  expect(await manuscript(review)).toBe('Server body');
  expect(await records(review, 'page:contact')).toEqual(original);

  const fresh = await context.newPage();
  await fresh.goto(studio.base + path);
  await fresh.getByRole('button', { name: 'Restore', exact: true }).press('Enter');
  await expect(fresh.locator('#actionStatus')).toContainText('Your local draft is back');
  await expect(title(fresh)).toHaveValue('Local contact');
  const slug = fresh.locator('#deSlug');
  await expect(slug).toHaveValue('local-contact');
  expect(await manuscript(fresh)).toBe('Local body');
  check();
  await title(fresh).fill('Second contact');
  await savePage(fresh);
  expect(await records(fresh, 'page:contact')).toEqual([]);
  const revision = fresh.getByRole('button', { name: /Restore the revision/ });
  await whileHeld(fresh, '**/pages/contact/revisions/*', () => revision.press('Enter'), async () => {
    await title(fresh).fill('Newer heading');
    await slug.fill('newer-contact');
    await writeBody(fresh, 'Newer body');
  });
  const decision = fresh.getByRole('dialog', { name: 'Load revision into the editor?' });
  await expect(decision).toHaveAccessibleDescription(/First contact.*unsaved changes.*for DE\. Nothing will be saved/);
  await expect(decision.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await fits(decision);
  await fresh.keyboard.press('Escape');
  await expect(decision).toBeHidden();
  await expect(source(fresh).locator('textarea')).toBeFocused();
  await expect(title(fresh)).toHaveValue('Newer heading');
  await expect(slug).toHaveValue('newer-contact');
  expect(await manuscript(fresh)).toBe('Newer body');
  await fresh.setViewportSize({ width: 320, height: 800 });
  // Opening the dialog blurs the still-focused input, delivering its native
  // change event. That's the same edit the author is about to review.
  for (const [field, value] of [[title(fresh), 'Typing a new heading'], [slug, 'typing-a-new-slug']] as const) {
    await whileHeld(fresh, '**/pages/contact/revisions/*', () => revision.click(), async () => {
      await field.fill(value);
      await expect(field).toBeFocused();
    });
    await expect(decision.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await fits(decision);
    await fresh.keyboard.press('Tab');
    await expect(decision.getByRole('button', { name: 'Load revision' })).toBeFocused();
    await fresh.keyboard.press('Enter');
    await expect(field).toBeFocused();
    await expect(title(fresh)).toHaveValue('First contact');
    await expect(slug).toHaveValue('contact');
    expect(await manuscript(fresh)).toBe('Server body');
  }
  expect(await storedPage('contact')).toEqual({ title: 'Second contact', slug: 'local-contact', body_markdown: 'Local body' });
  check(put);
  await fresh.locator('#previewBtn').click();
  await expect(fresh.locator('#actionError')).toContainText('Save your changes first');
  await savePage(fresh);
  expect(await storedPage('contact')).toEqual({ title: 'First contact', slug: 'contact', body_markdown: 'Server body' });
  check(put, put);
});

test('a profile conflict cannot dismiss an unseen About draft while the manuscript loads', async ({ page, context }) => {
  const path = '/admin/about.html';
  const check = await openEditor(studio, page, path, '409 /settings/identity');
  await expect(page.locator('#saveBtn')).toBeEnabled();
  await title(page).fill('Unpublished biography');
  await expect.poll(() => records(page, 'page:about')).toMatchObject([{ title: 'Unpublished biography' }]);
  const original = await records(page, 'page:about');

  const review = await context.newPage();
  const gear = review.locator('#deGear');
  const reload = review.getByRole('dialog', { name: 'Load saved equipment' });
  await whileHeld(review, '**/pages/about', async () => { await review.goto(studio.base + path); }, async () => {
    await gear.fill('Keep this lens');
    await page.locator('#deGear').fill('New camera');
    await page.locator('#deGearSave').click();
    await expect(page.locator('#deGearStatus')).toContainText('Equipment saved.');
    await review.locator('#deGearSave').click();
    await expect(review.locator('#deGearReload')).toBeFocused();
    await review.keyboard.press('Enter');
    await expect(reload).toBeVisible();
  });
  await expect(review.locator('#saveBtn')).toBeEnabled();
  await expect(reload).toBeVisible();
  await review.keyboard.press('Escape');
  // Escape hides the dialog before its queued close event releases the
  // equipment transaction. Only the settled editor can take a new answer.
  await expect(gear).toBeEnabled();
  const retry = review.getByRole('button', { name: 'Review local draft' });
  await expect(retry).toBeVisible();
  expect(await records(review, 'page:about')).toEqual(original);
  await retry.press('Enter');
  await review.getByRole('button', { name: 'Restore', exact: true }).press('Enter');
  await expect(title(review)).toHaveValue('Unpublished biography');
  await expect(gear).toHaveValue('Keep this lens');
  await expect(review.locator('#actionStatus')).toContainText('Your local draft is back');
  check();
});

test('navigation saved in another tab invalidates Delete until the new link is reviewed', async ({ page, context }) => {
  const check = await openEditor(studio, page, '/admin/about.html?key=privacy', '409 /pages/privacy'), del = 'DELETE /pages/privacy';
  await expect(title(page)).toHaveValue('Privacy notice');
  const remove = page.locator('#deleteBtn'), dialog = page.getByRole('dialog', { name: 'Delete page' });
  await remove.press('Enter');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expect(dialog).toContainText('Navigation items removed: None');
  await fits(dialog);
  const settings = await context.newPage();
  await settings.goto(studio.base + '/admin/settings.html#navigation');
  await settings.locator('#nav-add-legal').click();
  await settings.locator('#nav-legal-0-kind').selectOption('page');
  await settings.locator('#nav-legal-0-target').selectOption('privacy');
  await settings.locator('#nav-legal-0-label-de').fill('Datenschutz');
  await settings.locator('#navigationSave').click();
  await expect(settings.locator('#navigationStatus')).toContainText('Navigation saved.', { timeout: 60000 });
  const links = async () => (await studio.pool.query('SELECT config FROM site_nav')).rows[0].config.legal;
  const reviewed = [{ kind: 'page', target: 'privacy', label: { de: 'Datenschutz' } }];
  await dialog.getByRole('button', { name: 'Delete page' }).press('Enter');
  const error = page.getByRole('alert').filter({ hasText: 'Choose Delete again' });
  await expect(error).toBeVisible();
  await expect(remove).toBeFocused();
  await fits(error);
  expect((await storedPage('privacy')).title).toBe('Privacy notice');
  expect(await links()).toEqual(reviewed);
  check(del);
  await page.setViewportSize({ width: 320, height: 800 });
  await remove.press('Enter');
  await expect(dialog).toContainText('legal: Datenschutz');
  await fits(dialog);
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();
  check(del);
  await remove.press('Enter');
  await expect(dialog).toContainText('legal: Datenschutz');
  const confirm = dialog.getByRole('button', { name: 'Delete page' });
  await whileHeld(page, '**/pages/privacy', () => confirm.press('Enter'), async res => {
    expect((await res.json()).saved.navigation).toMatchObject([{ slot: 'legal', label: { de: 'Datenschutz' } }]);
  });
  await expect(page.locator('#pagesOutcome')).toContainText('Deleted draft “Privacy”');
  await expect(page.getByRole('link', { name: 'Create Privacy' })).toBeVisible();
  expect(await storedPage('privacy')).toBeUndefined();
  expect(await links()).toEqual([]);
  check(del, del);
});

test('typing while the conflict reload waits for GPX remains dirty and recoverable, without replay', async ({ page, context }) => {
  const endpoint = `/posts/${studio.tk}`, path = `/admin/editor.html?tk=${studio.tk}`, put = 'PUT ' + endpoint;
  const check = await openEditor(studio, page, path, `409 ${endpoint}`);
  const other = await context.newPage();
  await other.goto(studio.base + path);
  for (const tab of [page, other]) await expect(tab.locator('#gpxRouteStatus')).toHaveText('No route attached');
  await title(other).fill('Saved elsewhere');
  await other.locator('#saveDraft').click();
  await expect(other.locator('#draftSaveState')).toContainText('Draft saved at');
  await title(page).fill('Conflicting draft');
  await page.locator('#saveDraft').click();
  await page.getByText('Compare your draft with the stored version', { exact: true }).click();
  const load = page.getByRole('button', { name: 'Load stored version; keep local draft' });
  const copies = () => records(page, 'post:' + studio.tk);
  await whileHeld(page, studio.base + endpoint + '/route', () => load.click(), async () => {
    await expect(title(page)).toHaveValue('Saved elsewhere');
    await title(page).fill('Typing during refresh');
    await writeBody(page, 'A new paragraph');
    await expect(page.locator('#draftSaveState')).toHaveText('Unsaved changes');
    await expect.poll(copies).toHaveLength(2);
    expect(await copies()).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: 'Conflicting draft', attempts: 1 }),
      expect.objectContaining({ title: 'Typing during refresh', body: 'A new paragraph', attempts: 0 }),
    ]));
  });
  await expect(page.locator('#saveDraft')).toBeEnabled();
  await expect(page.locator('#draftSaveState')).toHaveText('Unsaved changes');
  await page.locator('#backToPosts').click();
  await expect(page.getByRole('dialog', { name: 'Unsaved changes' }).getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await page.close();
  const recovered = await context.newPage();
  await recovered.goto(studio.base + path);
  await recovered.getByRole('button', { name: 'Restore', exact: true }).press('Enter');
  await expect(recovered.locator('#actionStatus')).toContainText('Your local draft is back');
  await expect(title(recovered)).toHaveValue('Typing during refresh');
  expect(await manuscript(recovered)).toBe('A new paragraph');
  await expect(recovered.locator('#draftSaveState')).toHaveText('Unsaved changes');
  expect((await studio.pool.query("SELECT title, body_markdown FROM posts WHERE translation_key=$1 AND locale='de'", [studio.tk])).rows[0])
    .toEqual({ title: 'Saved elsewhere', body_markdown: 'Original story body.' });
  check(put, put);
});

test('stale Markdown analysis leaves typing alone; a fresh link takes one Undo', async ({ page }) => {
  const check = await openEditor(studio, page, '/admin/about.html?key=legal');
  await expect(page.locator('#saveBtn')).toBeEnabled();
  await writeBody(page, 'Old selection');
  await page.keyboard.press('ControlOrMeta+a');
  await whileHeld(page, '**/internal-links/analyze', () => page.keyboard.press('Control+k'), async () => {
    await page.keyboard.insertText('New selection');
    await expect.poll(() => manuscript(page)).toBe('New selection');
  });
  await expect(page.locator('#actionStatus')).toContainText('Select the text again');
  await expect(page.locator('#internalLinkDialog')).toBeHidden();
  expect(await manuscript(page)).toBe('New selection');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Control+k');
  const address = page.locator('#internalLinkText');
  await expect(address).toBeFocused();
  await address.fill('https://example.org/');
  await address.press('Enter');
  await expect.poll(() => manuscript(page)).toBe('[New selection](https://example.org/)');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => manuscript(page)).toBe('New selection');
  check();
});

test('an expired session during draft consent cannot reveal or dismiss a private page copy', async ({ page, context }) => {
  const path = '/admin/about.html?key=legal';
  const list = '/pages/legal/revisions';
  const check = await openEditor(studio, page, path, `401 ${list}`, '503 /pages/legal');
  const stored = await storedPage('legal');
  await expect(title(page)).toHaveValue(stored.title);
  await title(page).fill('Private local heading');
  await expect.poll(() => records(page, 'page:legal')).toHaveLength(1);
  await page.close();

  const review = await context.newPage();
  let lists = 0;
  review.on('request', request => { if (request.url() === studio.base + list) lists++; });
  const restore = review.getByRole('button', { name: 'Restore', exact: true });
  const release = Promise.withResolvers<void>();
  await review.route(studio.base + list, async route => {
    await release.promise;
    // Only this suite's disposable database. Let Fastify refuse the real request.
    await studio.pool.query('DELETE FROM sessions');
    await route.continue();
  }, { times: 1 });
  await review.goto(studio.base + path);
  await expect(restore).toBeFocused();
  const original = await records(review, 'page:legal');
  const resume = review.getByText(ui.en['editor.chrome.writeResume'], { exact: true });
  release.resolve();
  await expect(resume).toBeVisible();
  await restore.press('Enter');
  await expect(restore).toBeHidden();
  await expect(title(review)).toHaveValue(stored.title);
  expect(await records(review, 'page:legal')).toEqual(original);

  // Renew this context's real session without navigating away from the paused editor.
  const login = await context.request.post(studio.base + '/login', {
    headers: { Origin: studio.base }, data: { username: studio.username, password: studio.password },
  });
  expect(login.ok()).toBe(true);
  // A pristine interrupted offer restarts the page load, not the dirty-form
  // probe. A failed restart must leave a reachable way to finish the offer.
  await review.route(studio.base + '/pages/legal', route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await resume.click();
  const again = review.getByRole('button', { name: ui.en['editor.chrome.writeCheckAgain'], exact: true });
  await expect(again).toBeVisible();
  await expect(again).toBeEnabled();
  expect(lists).toBe(1);
  expect(await records(review, 'page:legal')).toEqual(original);
  await whileHeld(review, '**/pages/legal', () => again.press('Enter'), async () => {
    // The old form is already visible. It must not send even an unchanged
    // PUT or create a new recovery candidate before the refreshed GET lands.
    const save = review.locator('#saveBtn');
    if (await save.isEnabled()) await save.click();
    expect(await records(review, 'page:legal')).toEqual(original);
    check();
  });
  await expect(restore).toBeFocused();
  await expect.poll(() => lists).toBe(2);
  await expect(again).toBeHidden();
  await restore.press('Enter');
  await expect(title(review)).toHaveValue('Private local heading');
  await expect(review.locator('#actionStatus')).toContainText('Your local draft is back');
  expect(await storedPage('legal')).toEqual(stored);
  check();
});

test('a German-only save leaves an English draft recoverable after English is re-enabled', async ({ page, context }) => {
  const check = await openEditor(studio, page, '/admin/pages.html', '409 /pages/contact', '409 /pages/contact');
  const path = studio.base + '/admin/about.html?key=contact';
  const switchLanguages = async (locales: string[]) => {
    const response = await context.request.put(studio.base + '/language', {
      headers: { Origin: studio.base }, data: { primary: 'de', locales }, timeout: 60_000,
    });
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ locales, build: { ok: true } });
  };
  const localCopies = () => page.evaluate(() => Object.keys(localStorage)
    .filter(key => key.startsWith('swl:draft:u:') && key.includes(':page:contact:') && key.includes(':record:'))
    .map(key => localStorage.getItem(key)));
  const bilingual = await context.newPage();
  await switchLanguages(['de', 'en']);
  try {
    await bilingual.goto(path);
    // Setup selects the primary tab after resolving the language catalogue.
    await expect(bilingual.locator('#saveBtn')).toBeEnabled();
    await bilingual.locator('#tabbtn-en').click();
    await bilingual.locator('#enTitle').fill('Local English heading');
    await expect.poll(localCopies).toHaveLength(1);
    const pristine = await context.newPage();
    await pristine.goto(path);
    const prompt = pristine.getByRole('dialog', { name: 'Restore unsaved page changes?' });
    await expect(prompt).toBeVisible();
    await pristine.keyboard.press('Escape');
    await expect(prompt).toBeHidden();
    const original = await localCopies();
    const pages = pgPageStore(studio.pool);
    const before = await pages.get('contact');
    await switchLanguages(['de']);
    await pristine.locator('#saveBtn').click();
    await expect(pristine.getByText(ui.en['editor.chrome.pagesScopeChanged'], { exact: true })).toBeVisible();
    await pristine.close();
    expect(await localCopies()).toEqual(original);
    const refusal = bilingual.waitForResponse(r => r.url() === studio.base + '/pages/contact' && r.request().method() === 'PUT');
    await bilingual.locator('#saveBtn').click();
    const response = await refusal;
    expect(response.status()).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'page_scope_changed' });
    await expect(bilingual.getByText(ui.en['editor.chrome.pagesScopeChanged'], { exact: true })).toBeVisible();
    await expect(bilingual.locator('#enTitle')).toHaveValue('Local English heading');
    expect(await pages.get('contact')).toEqual(before);
    await bilingual.close();
    // The original writer may refresh its own record on pagehide.
    const copies = await localCopies();
    expect(copies).toContainEqual(expect.stringContaining('Local English heading'));

    const german = await context.newPage();
    await german.goto(path);
    await expect(german.locator('#saveBtn')).toBeEnabled();
    await expect(german.locator('#tabbtn-en')).toBeHidden();
    await expect(german.getByRole('dialog')).toHaveCount(0);
    await title(german).fill('Neue deutsche Überschrift');
    await savePage(german);
    expect(await localCopies()).toEqual(copies);
    await german.close();

    await switchLanguages(['de', 'en']);
    const restored = await context.newPage();
    await restored.goto(path);
    await restored.getByRole('button', { name: 'Restore', exact: true }).press('Enter');
    await expect(restored.getByText('Compare your draft with the stored version', { exact: true })).toBeVisible();
    await restored.locator('#tabbtn-en').click();
    await expect(restored.locator('#enTitle')).toHaveValue('Local English heading');
    const pair = await pages.get('contact');
    expect(pair.de.title).toBe('Neue deutsche Überschrift');
    expect(pair.en.title).not.toBe('Local English heading');
    check('PUT /pages/contact', 'PUT /pages/contact', 'PUT /pages/contact');
  } finally {
    const mode = await context.request.get(studio.base + '/language');
    if ((await mode.json()).locales.includes('en')) await switchLanguages(['de']);
  }
});

test('an old revision arriving while first Publish is pending cannot replace the locked slug', async ({ page }) => {
  const check = await openEditor(studio, page, '/admin/about.html?key=legal');
  const slug = page.locator('#deSlug');
  await expect(slug).toHaveValue('legal');
  await slug.fill('legal-notice');
  await title(page).fill('New legal notice');
  await savePage(page);
  const revision = page.getByRole('button', { name: /Restore the revision/ }).first();
  const dialog = page.getByRole('dialog');
  const publishPath = studio.base + '/pages/legal/publish';
  const proceed = Promise.withResolvers<void>();
  await page.route(publishPath, async route => {
    await proceed.promise;
    await route.continue();
  });
  const publish = page.waitForResponse(publishPath, { timeout: 120_000 });
  const detail = page.waitForResponse('**/pages/legal/revisions/*');
  try {
    await whileHeld(page, '**/pages/legal/revisions/*', () => revision.click(), async () => {
      await page.locator('#publishBtn').click();
      await Promise.all([
        page.waitForRequest(publishPath),
        dialog.getByRole('button', { name: 'Publish', exact: true }).click(),
      ]);
      await expect(slug).not.toBeEditable();
      await title(page).fill('Typing during publish');
    });
    expect((await detail).status()).toBe(200);
    await afterPaint(page);
    await expect(page.locator('#actionError')).toBeEmpty();
    await expect(dialog).toBeHidden();
  } finally { proceed.resolve(); }
  expect((await publish).status()).toBe(200);
  await page.unroute(publishPath);
  await expect(page.locator('#unpublishBtn')).toBeVisible();
  await expect(title(page)).toHaveValue('Typing during publish');
  await expect(slug).not.toBeEditable();
  await expect(slug).toHaveValue('legal-notice');
  expect(await storedPage('legal')).toMatchObject({ title: 'New legal notice', slug: 'legal-notice' });

  await revision.click();
  await dialog.getByRole('button', { name: 'Load revision' }).click();
  await expect(title(page)).toHaveValue('Legal notice');
  await expect(slug).toHaveValue('legal-notice');
  await page.locator('#saveBtn').click();
  const saved = page.waitForResponse(r => r.url() === studio.base + '/pages/legal' && r.request().method() === 'PUT',
    { timeout: 120_000 });
  await dialog.getByRole('button', { name: 'Save & rebuild' }).click();
  expect((await saved).status()).toBe(200);
  expect(await storedPage('legal')).toMatchObject({ title: 'Legal notice', slug: 'legal-notice' });
  check('PUT /pages/legal', 'POST /pages/legal/publish', 'PUT /pages/legal');
});

// Separate real Studio instances keep these sessions and revisions independent
// of the suite's other logins without weakening the production login limiter.
const interruption = test.extend<{ instance: StudioFixture }>({
  instance: async ({}, use) => {
    const instance = await startStudio();
    try { await use(instance); }
    finally { await instance.close(); }
  },
});

async function seedContact(studio: StudioFixture, scenario: string) {
  const pages = pgPageStore(studio.pool);
  for (const version of ['Earlier', 'Latest']) {
    await pages.save({ key: 'contact', de: { locale: 'de', slug: 'contact', title: `${version} ${scenario}`,
      bodyMarkdown: `${version} paragraph`, images: {} } });
  }
  return pages;
}

interruption('draft recovery reconciles a held page with first publication and later recreation', async ({ page, context, instance }) => {
  const pages = await seedContact(instance, 'publication');
  const path = '/admin/about.html?key=contact', endpoint = instance.base + '/pages/contact';
  const check = await openEditor(instance, page, path);
  await expect(title(page)).toHaveValue('Latest publication');
  const headers = { Origin: instance.base };
  const held = await context.newPage();
  const open = async (tab: Page) => { await tab.goto(instance.base + path, { waitUntil: 'domcontentloaded' }); };
  const restore = (tab: Page) => tab.getByRole('dialog').getByRole('button', { name: 'Restore', exact: true }).press('Enter');
  const rebase = async (tab: Page) => {
    await tab.getByText(ui.en['editor.chrome.writeCompare'], { exact: true }).click();
    await tab.getByRole('button', { name: ui.en['editor.chrome.writeRebase'] }).click();
  };
  await whileHeld(held, endpoint, () => open(held), async () => {
    const publish = await context.request.post(endpoint + '/publish', {
      headers, data: { updatedAt: (await pages.get('contact')).updatedAt }, timeout: 120_000,
    });
    expect((await publish.json()).saved.status).toBe('published');
    await open(page);
    await expect(page.locator('#unpublishBtn')).toBeVisible();
    await title(page).fill('Unsent live edit');
    await expect.poll(() => records(page, 'page:contact'), { timeout: 10000 }).toMatchObject([{ title: 'Unsent live edit' }]);
    await page.close();
  });
  await restore(held);
  await expect(title(held)).toHaveValue('Unsent live edit');
  await rebase(held);
  await expect(held.locator('#deSlug')).not.toBeEditable();
  await held.locator('#saveBtn').press('Enter');
  await expect(held.getByRole('dialog').getByRole('button', { name: 'Save & rebuild' })).toBeVisible();
  await held.keyboard.press('Escape');
  await expect(held.getByRole('dialog')).toBeHidden();
  expect((await pages.get('contact')).de.title).toBe('Latest publication');
  check();

  // A new browser context has no earlier draft. The held page is genuinely
  // live; a sibling deletes it before drafting the replacement at a new URL.
  const clean = await context.browser()!.newContext();
  try {
    const stale = await clean.newPage();
    const recheck = await openEditor(instance, stale, '/admin/pages.html', '404 /pages/contact/revisions', '503 /pages/contact');
    await expect(stale.getByRole('link', { name: 'Edit About' })).toBeVisible();
    const history = stale.waitForResponse(endpoint + '/revisions', { timeout: 120_000 });
    await whileHeld(stale, endpoint, () => open(stale), async () => {
      const { updatedAt, navigationUpdatedAt, languageUpdatedAt } = await (await clean.request.get(endpoint + '/deletion')).json();
      const deletion = await clean.request.delete(endpoint, {
        headers, data: { updatedAt, navigationUpdatedAt, languageUpdatedAt }, timeout: 120_000,
      });
      expect(deletion.status()).toBe(200);
      const draft = await clean.newPage();
      await open(draft);
      await expect(draft.locator('#saveBtn')).toBeEnabled();
      await title(draft).fill('Replacement');
      await draft.locator('#deSlug').fill('new-contact');
      await expect.poll(() => records(draft, 'page:contact'), { timeout: 10000 }).toMatchObject([{ title: 'Replacement' }]);
      await draft.close();
    });
    // The bootstrap still reports a published page, but it no longer has history.
    expect((await history).status()).toBe(404);
    await expect(stale.getByRole('dialog')).toBeVisible();
    await stale.route(endpoint, route => route.fulfill({ status: 503, json: {} }), { times: 1 });
    await restore(stale);
    await expect(stale.getByText(ui.en['editor.chrome.writeUnknown'], { exact: true })).toBeVisible();
    await expect(stale.locator('#deSlug')).toHaveValue('new-contact');
    await stale.getByRole('button', { name: ui.en['editor.chrome.writeCheckAgain'] }).press('Enter');
    await rebase(stale);
    await expect(stale.locator('#deSlug')).toBeEditable();
    await stale.close();
    const fresh = await clean.newPage();
    await open(fresh);
    await restore(fresh);
    await expect(fresh.locator('#deSlug')).toHaveValue('new-contact');
    await savePage(fresh);
    recheck('PUT /pages/contact');
    expect((await pages.get('contact')).de).toMatchObject({ slug: 'new-contact', title: 'Replacement' });
  } finally { await clean.close(); }
});

interruption('a DE-only draft stays recoverable when published URLs prevent returning to DE-only', async ({ page, context, instance }) => {
  const pages = await seedContact(instance, 'single');
  const path = '/admin/about.html?key=contact';
  const check = await openEditor(instance, page, path);
  await expect(title(page)).toHaveValue('Latest single');
  await expect(page.locator('#tabbtn-en')).toBeHidden();
  await title(page).fill('Lokale Überschrift');
  await expect.poll(() => records(page, 'page:contact')).toMatchObject([{ title: 'Lokale Überschrift' }]);
  await page.close();

  const headers = { Origin: instance.base };
  const publication = await context.request.post(`${instance.base}/posts/${instance.tk}/publish`, {
    headers, data: await publishBody(pgPostStore(instance.pool), instance.tk), timeout: 120_000,
  });
  expect(await publication.json()).toMatchObject({ published: true, build: { ok: true } });
  const languages = (locales: string[]) => context.request.put(instance.base + '/language', {
    headers, data: { primary: 'de', locales }, timeout: 120_000,
  });
  expect(await (await languages(['de', 'en'])).json()).toMatchObject({ locales: ['de', 'en'], build: { ok: true } });
  const refused = await languages(['de']);
  expect(refused.status()).toBe(409);
  expect(await refused.json()).toMatchObject({ code: 'language_locale_published' });
  const english = { locale: 'en' as const, slug: 'contact', title: 'New English page', bodyMarkdown: 'English text', images: {} };
  await pages.save({ key: 'contact', de: (await pages.get('contact')).de, en: english });
  const review = await context.newPage();
  await review.goto(instance.base + path);
  const dialog = review.getByRole('dialog', { name: 'Restore unsaved page changes?' });
  await expect(dialog).toContainText('Load only the DE draft');
  await dialog.getByRole('button', { name: 'Restore', exact: true }).press('Enter');
  await expect(title(review)).toHaveValue('Lokale Überschrift');
  await review.locator('#tabbtn-en').click();
  await expect(review.locator('#enTitle')).toHaveValue(english.title);
  await expect(review.locator('#enRichBody')).toContainText(english.bodyMarkdown);
  await review.getByText('Compare your draft with the stored version', { exact: true }).click();
  await review.getByRole('button', { name: ui.en['editor.chrome.writeRebase'] }).click();
  check();
  await savePage(review);
  const pair = await pages.get('contact');
  expect(pair.en).toMatchObject(english);
  expect(pair.de.title).toBe('Lokale Überschrift');
  check('PUT /pages/contact');
});

interruption('a held translation cannot inherit a newer single-language draft token', async ({ page, context, instance }) => {
  const pages = await seedContact(instance, 'mixed');
  const path = '/admin/about.html?key=contact';
  const endpoint = instance.base + '/pages/contact';
  const check = await openEditor(instance, page, path, '404 /pages/contact', '503 /pages/contact');
  await expect(title(page)).toHaveValue('Latest mixed');
  await savePage(page);
  const languages = await context.request.put(instance.base + '/language', {
    headers: { Origin: instance.base }, data: { primary: 'de', locales: ['de', 'en'] }, timeout: 120_000,
  });
  expect(await languages.json()).toMatchObject({ locales: ['de', 'en'] });
  const older = await context.newPage();
  const retry = { name: ui.en['editor.chrome.writeCheckAgain'] };
  const stored = { name: ui.en['editor.chrome.writeUseStored'] };
  const english = { locale: 'en' as const, slug: 'contact', title: 'New translation', bodyMarkdown: 'New EN', images: {} };
  await whileHeld(older, endpoint, async () => {
    await older.goto(instance.base + path, { waitUntil: 'domcontentloaded' });
  }, async () => {
    await pages.save({ key: 'contact', de: (await pages.get('contact')).de, en: english });
    await page.getByRole('button', retry).click();
    await page.getByText(ui.en['editor.chrome.writeCompare'], { exact: true }).click();
    await page.getByRole('button', stored).click();
    await title(page).fill('New DE draft');
    await expect.poll(() => records(page, 'page:contact'), { timeout: 10000 }).toMatchObject([{ title: 'New DE draft' }]);
  });
  const restore = older.getByRole('dialog').getByRole('button', { name: 'Restore', exact: true });
  await expect(restore).toBeVisible();
  await older.route(endpoint, route => route.fulfill({ status: 404, json: {} }), { times: 1 });
  await restore.press('Enter');
  await expect(older.getByText(ui.en['editor.chrome.writeUnknown'], { exact: true })).toBeVisible();
  await older.getByRole('button', retry).press('Enter');
  await older.getByText(ui.en['editor.chrome.writeCompare'], { exact: true }).click();
  await expect(older.locator('.write-recovery table')).toContainText(english.bodyMarkdown);
  await expect(title(older)).toHaveValue('New DE draft');
  // A failed recheck cannot turn an older comparison into authority to write.
  await older.route(endpoint, route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await older.getByRole('button', retry).press('Enter');
  await expect(older.getByText(ui.en['editor.chrome.writeUnknown'], { exact: true })).toBeVisible();
  await expect(older.getByRole('button', stored)).toBeDisabled();
  await expect(older.getByRole('button', { name: ui.en['editor.chrome.writeRebase'] })).toBeDisabled();
  await older.locator('#saveBtn').press('Enter');
  const current = { ...english, title: 'Current translation', bodyMarkdown: 'Current EN' };
  await pages.save({ key: 'contact', de: (await pages.get('contact')).de, en: current });
  await older.getByRole('button', retry).press('Enter');
  await expect(older.locator('.write-recovery table')).toContainText(current.bodyMarkdown);
  await older.getByRole('button', stored).click();
  await older.locator('#tabbtn-en').click();
  await expect(older.locator('#enTitle')).toHaveValue(current.title);
  expect((await pages.get('contact')).en).toMatchObject(current);
  check('PUT /pages/contact');
});

interruption('a late Delete preview cannot take the keyboard from a newer Save', async ({ page, instance }) => {
  const pages = await seedContact(instance, 'keyboard');
  const check = await openEditor(instance, page, '/admin/about.html?key=contact');
  const remove = page.locator('#deleteBtn'), save = page.locator('#saveBtn');
  await expect(remove).toBeVisible();
  await remove.press('Enter');
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();

  const path = instance.base + '/pages/contact';
  const release = Promise.withResolvers<void>();
  await page.route(path, async route => {
    if (route.request().method() === 'PUT') await release.promise;
    await route.continue();
  });
  try {
    await whileHeld(page, path + '/deletion', () => remove.press('Enter'), async () => {
      await title(page).fill('Keep this heading');
      await Promise.all([page.waitForRequest(r => r.url() === path && r.method() === 'PUT'), save.press('Enter')]);
    });
    await expect(remove).toBeEnabled();
    await expect(save).toBeDisabled();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('body')).toBeFocused();
  } finally { release.resolve(); }
  await expect(save).toBeFocused();
  expect((await pages.get('contact')).de?.title).toBe('Keep this heading');
  check('PUT /pages/contact');
});

interruption('a clean revision delivered during Delete does not turn into a new draft', async ({ page, instance }) => {
  await seedContact(instance, 'delete');
  const check = await openEditor(instance, page, '/admin/about.html?key=contact');
  const path = instance.base + '/pages/contact';
  const revision = page.getByRole('button', { name: /Restore the revision/ }).first();
  await expect(revision).toBeVisible();
  const release = Promise.withResolvers<void>();
  await page.route(path, async route => {
    if (route.request().method() === 'DELETE') await release.promise;
    await route.continue();
  });
  const deleted = page.waitForResponse(r => r.url() === path && r.request().method() === 'DELETE');
  const detail = page.waitForResponse('**/pages/contact/revisions/*');
  try {
    await whileHeld(page, '**/pages/contact/revisions/*', () => revision.press('Enter'), async () => {
      await page.locator('#deleteBtn').click();
      await Promise.all([page.waitForRequest(path),
        page.getByRole('dialog').getByRole('button', { name: 'Delete page' }).press('Enter')]);
    });
    expect((await detail).status()).toBe(200);
    await afterPaint(page);
    await expect(page.locator('#actionError')).toBeEmpty();
    await expect(title(page)).toHaveValue('Latest delete');
    expect(await manuscript(page)).toBe('Latest paragraph');
    expect(await records(page, 'page:contact')).toEqual([]);
    await title(page).fill('Real edit during Delete');
  } finally { release.resolve(); }
  expect((await deleted).status()).toBe(200);
  await expect(page.locator('#actionError')).toHaveText(ui.en['editor.chrome.pagesDeletedWithEdits']);
  await expect(title(page)).toHaveValue('Real edit during Delete');
  await expect.poll(() => records(page, 'page:contact')).toMatchObject([
    { title: 'Real edit during Delete', body: 'Latest paragraph' },
  ]);
  check('DELETE /pages/contact');
});

async function preparePhoto(page: Page, name: string, alt: string) {
  await page.locator('#dePhotoToggle').click();
  await page.locator('#deBodyImgFile').setInputFiles({ name, mimeType: 'image/png',
    buffer: await sharp({ create: { width: 320, height: 240, channels: 3, background: '#416486' } }).png().toBuffer() });
  await page.locator('#deBodyImgAlt').fill(alt);
  return page.locator('#deBodyImgUpload');
}

interruption('a delayed placement offer cannot take the keyboard from a pending Save', async ({ page, instance }) => {
  const pages = await seedContact(instance, 'save');
  const check = await openEditor(instance, page, '/admin/about.html?key=contact');
  await expect(title(page)).toHaveValue('Latest save');
  await page.locator('#deMarkdownMode').click();
  const upload = await preparePhoto(page, 'page.png', 'Coast');
  const save = page.locator('#saveBtn');
  const path = instance.base + '/pages/contact';
  const release = Promise.withResolvers<void>();
  const saved = page.waitForResponse(r => r.url() === path && r.request().method() === 'PUT');
  await page.route(path, async route => {
    await release.promise;
    await route.continue();
  });
  try {
    await whileHeld(page, instance.base + '/upload', () => upload.press('Enter'), async () => {
      await source(page).click();
      await page.keyboard.press('ControlOrMeta+a');
      await Promise.all([page.waitForRequest(path), save.press('Enter')]);
    });
    await expect(page.getByRole('button', { name: 'Insert uploaded photo' })).toBeVisible();
    await expect(save).toBeDisabled();
    await expect(page.locator('body')).toBeFocused();
  } finally { release.resolve(); }
  expect((await saved).status()).toBe(200);
  await expect(save).toBeFocused();
  expect((await pages.get('contact')).de?.bodyMarkdown).toEqual('Latest paragraph');
  expect(await manuscript(page)).toBe('Latest paragraph');
  check('PUT /pages/contact');
});

interruption('Escape from a Story URL change restores keyboard focus to Save', async ({ page, instance }) => {
  const check = await openEditor(instance, page, `/admin/editor.html?tk=${instance.tk}`);
  await expect(title(page)).toHaveValue('Browser fixture');
  await page.getByLabel('Permalink (DE)').fill('new-url');
  const save = page.locator('#saveDraft');
  await save.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Change this story’s URL?' });
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(save).toBeFocused();
  await expect(page.getByLabel('Permalink (DE)')).toHaveValue('new-url');
  check();
});

interruption('a Story Save shortcut takes precedence over an upload without moving focus', async ({ page, instance }) => {
  const check = await openEditor(instance, page, `/admin/editor.html?tk=${instance.tk}`, '503 /gallery/analyze');
  await expect(title(page)).toHaveValue('Browser fixture');
  await title(page).fill('Changed before upload');
  await page.locator('#deMarkdownMode').click();
  const upload = await preparePhoto(page, 'shortcut.png', 'Coast');
  await whileHeld(page, instance.base + '/upload', () => upload.press('Enter'), async () => {
    await expect(page.locator('body')).toBeFocused();
    const saved = page.waitForResponse(r => r.url() === `${instance.base}/posts/${instance.tk}` && r.request().method() === 'PUT');
    await page.keyboard.press('ControlOrMeta+s');
    expect((await saved).status()).toBe(200);
    await expect(page.locator('#saveDraft')).toBeEnabled();
    await page.route(instance.base + '/gallery/analyze', r => r.fulfill({ status: 503, json: {} }), { times: 1 });
  });
  await expect(page.getByRole('button', { name: 'Insert uploaded photo' })).toBeVisible();
  await expect(page.locator('body')).toBeFocused();
  check('PUT /posts/' + instance.tk);
});

for (const story of [false, true]) {
  interruption(`a pending ${story ? 'Story' : 'Page'} Save yields the keyboard to a newer upload`, async ({ page, instance }) => {
    if (!story) await seedContact(instance, 'focus');
    const endpoint = story ? `/posts/${instance.tk}` : '/pages/contact';
    const path = story ? `/admin/editor.html?tk=${instance.tk}` : '/admin/about.html?key=contact';
    const check = await openEditor(instance, page, path, ...(story ? ['503 /gallery/analyze'] : []));
    await expect(title(page)).toHaveValue(story ? 'Browser fixture' : 'Latest focus');
    await page.locator('#deMarkdownMode').click();
    const save = page.locator(story ? '#saveDraft' : '#saveBtn');
    const upload = await preparePhoto(page, 'newer.png', 'Coast');
    const release = Promise.withResolvers<void>();
    await page.route(instance.base + '/upload', async route => {
      await release.promise;
      await route.continue();
    });
    try {
      await whileHeld(page, instance.base + endpoint, () => save.press('Enter'), async () => {
        await Promise.all([page.waitForRequest(instance.base + '/upload'), upload.press('Enter')]);
      });
      await expect(save).toBeEnabled();
      await expect(page.locator('body')).toBeFocused();
      if (story) await page.route(instance.base + '/gallery/analyze', r => r.fulfill({ status: 503, json: {} }), { times: 1 });
    } finally { release.resolve(); }
    if (story) {
      await expect(page.getByRole('button', { name: 'Insert uploaded photo' })).toBeFocused();
      await page.keyboard.press('Enter');
    }
    await expect(source(page).locator('textarea')).toBeFocused();
    expect(await manuscript(page)).toContain('![Coast](');
    check('PUT ' + endpoint);
  });
}

interruption('repeated receipt checks hand off to Visual placement without reclaiming the next field', async ({ page, instance }) => {
  await seedContact(instance, 'photo');
  const check = await openEditor(instance, page, '/admin/about.html?key=contact', '503 /upload');
  await expect(title(page)).toHaveValue('Latest photo');
  const visual = page.locator('#deRichBody [contenteditable="true"]');
  const upload = await preparePhoto(page, 'visual.png', 'Coast');
  let sends = 0, reads = 0, src = '';
  await page.route(instance.base + '/upload', async route => {
    sends++;
    const response = await route.fetch();
    src = (await response.json()).src;
    await route.fulfill({ status: 503, json: {} });
  });
  await page.route('**/upload/receipts/*', async route => {
    // Neither the automatic nor first manual read carries a usable receipt.
    if (++reads <= 2) await route.fulfill({ json: {} });
    else await route.continue();
  });
  const retry = page.locator('#deBodyImgStatus + .form-actions button');
  await upload.press('Enter');
  await expect(retry).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => reads).toBe(2);
  await expect(retry).toBeFocused();
  await visual.click();
  await page.keyboard.press('End');
  await page.keyboard.type('X');
  await expect.poll(() => manuscript(page)).toBe('Latest paragraphX');
  await retry.press('Enter');
  const insert = page.getByRole('button', { name: 'Insert uploaded photo' });
  await expect(insert).toBeFocused();
  // Acceptance precedes background image processing. Place a ready photo
  // so the Visual preview can fetch the real thumbnail on its first paint.
  const thumbnail = `${src}-320.webp`;
  await expect.poll(async () => (await page.request.get(thumbnail)).headers()['content-type']).toBe('image/webp');
  await insert.evaluate(action => {
    const observer = new MutationObserver(() => {
      if (action.isConnected) return;
      observer.disconnect();
      queueMicrotask(() => document.getElementById('deTitle')!.focus());
    });
    observer.observe(action.parentElement!.parentElement!, { childList: true });
  });
  await page.keyboard.press('Enter');
  await expect(insert).toHaveCount(0);
  await afterPaint(page);
  await expect(title(page)).toBeFocused();
  await expect(visual.getByRole('img', { name: 'Coast' })).toHaveJSProperty('naturalWidth', 320);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Changed heading');
  await expect(title(page)).toHaveValue('Changed heading');
  expect(await manuscript(page)).toBe(`Latest paragraphX![Coast](${src})`);
  expect([sends, reads]).toEqual([1, 3]);
  check();
});

interruption('reselecting the same text during upload does not renew consent to replace it', async ({ page, instance }) => {
  await seedContact(instance, 'selection');
  const check = await openEditor(instance, page, '/admin/about.html?key=contact');
  await expect(title(page)).toHaveValue('Latest selection');
  await page.locator('#deMarkdownMode').click();
  const button = await preparePhoto(page, 'coast.png', 'Coast');
  const selected = () => source(page).evaluate(node =>
    (node as HTMLElement & { CodeMirror: { getSelection(): string } }).CodeMirror.getSelection());
  await source(page).click();
  await page.keyboard.press('ControlOrMeta+a');
  expect(await selected()).toBe('Latest paragraph');
  await whileHeld(page, instance.base + '/upload', () => button.press('Enter'), async () => {
    await source(page).locator('textarea').press('ArrowRight');
    expect(await selected()).toBe('');
    await page.keyboard.press('ControlOrMeta+a');
    expect(await selected()).toBe('Latest paragraph');
  });
  await expect(page.getByRole('button', { name: 'Insert uploaded photo' })).toBeVisible();
  expect(await selected()).toBe('Latest paragraph');
  await page.getByRole('button', { name: 'Dismiss', exact: true }).press('Enter');
  await expect(button).toBeEnabled();
  expect(await manuscript(page)).toBe('Latest paragraph');
  expect(await records(page, 'page:contact')).toEqual([]);
  check();
});

for (const delivery of ['upload', 'receipt'] as const) {
  interruption(`a delayed ${delivery} cannot replace the selection after a page revision`, async ({ page, instance }) => {
    const pages = await seedContact(instance, delivery);
    const receipt = delivery === 'receipt';
    const check = await openEditor(instance, page, '/admin/about.html?key=contact', ...(receipt ? ['503 /upload'] : []));
    await expect(title(page)).toHaveValue(`Latest ${delivery}`);
    await page.locator('#deMarkdownMode').click();
    const button = await preparePhoto(page, `coast-${delivery}.png`, 'Initial photo');
    let sends = 0;
    const upload = instance.base + '/upload';
    page.on('request', request => { if (request.url() === upload) sends++; });
    if (receipt) {
      // The file really landed. Only the response was lost.
      await page.route(upload, async route => {
        const accepted = await route.fetch();
        expect((await accepted.json()).state).toBe('accepted');
        await route.fulfill({ status: 503, json: {} });
      }, { times: 1 });
    }
    const paragraph = 'An entire newly written paragraph';
    const selection = () => source(page).evaluate(el =>
      (el as HTMLElement & { CodeMirror: { getSelection(): string } }).CodeMirror.getSelection());
    let src = '';
    await whileHeld(page, receipt ? '**/upload/receipts/*' : upload, () => button.click(), async response => {
      const body = await response.json();
      expect(body.state).toBe('accepted');
      src = (receipt ? body.result : body).src;
      await page.getByRole('button', { name: /Restore the revision/ }).first().click();
      await page.getByRole('button', { name: 'Load revision' }).click();
      await expect(title(page)).toHaveValue(`Earlier ${delivery}`);
      if (receipt) await page.setViewportSize({ width: 320, height: 800 });
      await writeBody(page, paragraph);
      await page.keyboard.press('ControlOrMeta+a');
      expect(await selection()).toBe(paragraph);
    });
    const insert = page.getByRole('button', { name: 'Insert uploaded photo' });
    await expect(insert).toBeVisible();
    await expect(source(page).locator('textarea')).toBeFocused();
    expect(await manuscript(page)).toBe(paragraph);
    expect(await selection()).toBe(paragraph);
    await insert.scrollIntoViewIfNeeded();
    await fits(insert);
    await insert.press('Enter');
    await expect(page.getByText(ui.en['editor.chrome.uploadCaretRequired'])).toBeVisible();
    expect(await selection()).toBe(paragraph);
    if (receipt) {
      await page.getByRole('button', { name: 'Dismiss', exact: true }).press('Enter');
    } else {
      await page.keyboard.press('ArrowRight');
      await insert.press('Enter');
      await expect.poll(() => manuscript(page)).toBe(`${paragraph}![Initial photo](${src})`);
      await page.keyboard.press('ControlOrMeta+z');
      await expect.poll(() => manuscript(page)).toBe(paragraph);
      await page.keyboard.press('ControlOrMeta+Shift+z');
    }
    await expect(insert).toHaveCount(0);
    await expect(button).toBeEnabled();
    const expected = receipt ? paragraph : `${paragraph}![Initial photo](${src})`;
    await expect.poll(() => manuscript(page)).toBe(expected);
    await savePage(page);
    const saved = (await pages.get('contact')).de;
    expect(saved?.bodyMarkdown).toBe(expected);
    expect(saved?.images).toEqual(receipt ? {} : { [src]: { width: 320, height: 240 } });
    expect(sends).toBe(1);
    check('PUT /pages/contact');
  });
}

interruption('Check again recovers revision history when the page read after login failed', async ({ page, context, instance }) => {
  const pages = await seedContact(instance, 'recovery');
  const read = instance.base + '/pages/contact', list = read + '/revisions';
  const release = Promise.withResolvers<void>();
  let lists = 0;
  page.on('request', request => { if (request.url() === list) lists++; });
  await page.route(list, async route => { await release.promise; await route.continue(); }, { times: 1 });
  const check = await openEditor(instance, page, '/admin/about.html?key=contact',
    '401 /pages/contact/revisions', 'net::ERR_CONNECTION_RESET /pages/contact', '404 /pages/contact');
  try {
    await expect(title(page)).toHaveValue('Latest recovery');
    await expect.poll(() => lists).toBe(1);
    await title(page).fill('Private edits');
    await context.clearCookies();
  } finally { release.resolve(); }
  const resume = page.getByText(ui.en['editor.chrome.writeResume'], { exact: true });
  await expect(resume).toBeVisible();
  const login = await context.request.post(instance.base + '/login', {
    headers: { Origin: instance.base }, data: { username: instance.username, password: instance.password },
  });
  expect(login.ok()).toBe(true);
  await page.route(read, route => route.abort('connectionreset'), { times: 1 });
  await Promise.all([page.waitForEvent('requestfailed', request => request.url() === read), resume.click()]);
  const again = page.getByText(ui.en['editor.chrome.writeCheckAgain'], { exact: true });
  await expect(again).toBeEnabled();
  expect(lists).toBe(1);
  await page.route(read, route => route.fulfill({ status: 404, json: {} }), { times: 1 });
  await Promise.all([page.waitForResponse(read), again.press('Enter')]);
  await expect(again).toBeVisible();
  await expect(again).toBeEnabled();
  expect(lists).toBe(1);
  await whileHeld(page, read, () => again.press('Enter'), async () => {
    expect(lists).toBe(1);
    await expect(title(page)).toHaveValue('Private edits');
  });
  const revision = page.getByRole('button', { name: /Restore the revision/ }).first();
  await expect(revision).toBeVisible();
  await revision.press('Enter');
  const decision = page.getByRole('dialog', { name: 'Load revision into the editor?' });
  await expect(decision).toHaveAccessibleDescription(/Earlier recovery.*unsaved changes/);
  await page.keyboard.press('Escape');
  await expect(decision).toBeHidden();
  await expect(title(page)).toHaveValue('Private edits');
  expect((await pages.get('contact')).de?.title).toBe('Latest recovery');
  expect(lists).toBe(2);
  check();
});

for (const field of ['deTitle', 'deBodyImgAlt', 'retry', 'initial', 'intervening']) {
  const initial = field === 'initial' || field === 'intervening';
  const fail = initial || field === 'retry';
  const scenario = fail ? `preserves keyboard ownership on analysis failure: ${field}`
    : `keeps typing in ${field} during gallery analysis`;
  interruption(`placing a Story photo ${scenario}`, async ({ page, instance }) => {
    const errors = fail ? ['503 /gallery/analyze'] : [];
    const check = await openEditor(instance, page, `/admin/editor.html?tk=${instance.tk}`, ...errors);
    await expect(title(page)).toHaveValue('Browser fixture');
    await page.locator('#deMarkdownMode').click();
    const original = await manuscript(page);
    const analysis = instance.base + '/gallery/analyze';
    if (initial) {
      await source(page).click();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.press('ArrowRight');
    }
    const button = await preparePhoto(page, 'story.png', 'First coast');
    const upload = instance.base + '/upload';
    let sends = 0, src = '';
    page.on('request', request => { if (request.url() === upload) sends++; });
    await whileHeld(page, upload, () => button.press('Enter'), async response => {
      src = (await response.json()).src;
      if (initial) {
        await page.route(analysis, route => route.fulfill({ status: 503, json: {} }), { times: 1 });
        if (field === 'intervening') await title(page).fill('Newer');
      } else {
        await source(page).click();
        await page.keyboard.press('ControlOrMeta+a');
      }
    });
    const insert = page.getByRole('button', { name: 'Insert uploaded photo' });
    await expect(insert).toBeVisible();
    if (!initial) await page.keyboard.press('ArrowRight');
    if (field === 'retry') {
      await page.route(analysis, route => route.fulfill({ status: 503, json: {} }), { times: 1 });
      await insert.press('Enter');
    }
    if (fail) {
      await expect(page.locator('#deBodyImgStatus')).toHaveText(ui.en['editor.gallery.analysisFailed']);
      await expect(insert).toBeEnabled();
      if (field === 'intervening') {
        await expect(title(page)).toBeFocused();
        await page.keyboard.type(' heading');
        await expect(title(page)).toHaveValue('Newer heading');
        await insert.focus();
      } else await expect(insert).toBeFocused();
      expect(await manuscript(page)).toBe(original);
      await page.keyboard.press('Enter');
      await expect(source(page).locator('textarea')).toBeFocused();
    } else {
      const input = page.locator('#' + field);
      await whileHeld(page, analysis, () => insert.press('Enter'), async () => {
        await expect(insert).toBeDisabled();
        await input.fill('Newer');
      });
      await expect(insert).toHaveCount(0);
      await expect(input).toBeFocused();
      await page.keyboard.type(' text');
      await expect(input).toHaveValue('Newer text');
    }
    expect(await manuscript(page)).toBe(`${original}![First coast](${src})`);
    expect(sends).toBe(1);
    check();
  });
}

async function afterPaint(page: Page) {
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

for (const choice of ['cancel', 'accept', 'move']) {
  interruption(`Visual revision consent preserves keyboard ownership: ${choice}`, async ({ page, instance }) => {
    await seedContact(instance, 'visual');
    const check = await openEditor(instance, page, '/admin/about.html?key=contact');
    const visual = page.locator('#deRichBody [contenteditable="true"]');
    const revision = page.getByRole('button', { name: /Restore the revision/ }).first();
    const dialog = page.getByRole('dialog', { name: 'Load revision into the editor?' });
    await expect(revision).toBeVisible();
    const before = await manuscript(page);
    await whileHeld(page, '**/pages/contact/revisions/*', () => revision.press('Enter'), async () => {
      await visual.click();
      await page.keyboard.type('X');
      await expect.poll(() => manuscript(page)).toContain('X');
      expect((await manuscript(page)).replace('X', '')).toBe(before);
    });
    const typed = await manuscript(page);
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    if (choice === 'move') {
      // Move to the heading immediately after remount, before even the first
      // animation frame. A deferred editor focus must not reclaim the keyboard.
      await visual.evaluate(previous => {
        const observer = new MutationObserver(() => {
          if (previous.isConnected) return;
          observer.disconnect();
          document.getElementById('deTitle')!.focus();
        });
        observer.observe(previous.parentElement!, { childList: true });
      });
    }
    if (choice === 'cancel') await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Load revision' }).press('Enter');
    await expect(dialog).toBeHidden();
    await expect.poll(() => manuscript(page)).toBe(choice === 'cancel' ? typed : 'Earlier paragraph');
    if (choice === 'move') {
      await afterPaint(page);
      await expect(title(page)).toBeFocused();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type('New heading');
      await expect(title(page)).toHaveValue('New heading');
      expect(await manuscript(page)).toBe('Earlier paragraph');
    } else if (choice === 'cancel') {
      // Undo the edit made during the read before typing anything else:
      // ProseMirror can group adjacent keystrokes into one history step.
      await expect(visual).toBeFocused();
      await page.keyboard.press('ControlOrMeta+z');
      await expect.poll(() => manuscript(page)).toBe('Latest paragraph');
    } else {
      await expect(visual).toBeFocused();
      await page.keyboard.type('Y');
      await expect.poll(() => manuscript(page)).toContain('Y');
      expect((await manuscript(page)).replace('Y', '')).toBe('Earlier paragraph');
      await page.keyboard.press('ControlOrMeta+z');
      await expect.poll(() => manuscript(page)).toBe('Earlier paragraph');
      await page.keyboard.press('ControlOrMeta+z');
      expect(await manuscript(page)).toBe('Earlier paragraph');
    }
    check();
  });
}
