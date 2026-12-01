import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startStudio, type StudioFixture } from './fixture.js';

let studio: StudioFixture;
test.beforeAll(async () => { studio = await startStudio(); });
test.afterAll(async () => { await studio?.close(); });

const records = (page: Page) => page.evaluate(tk => Object.keys(localStorage)
  .filter(k => k.startsWith('swl:draft:u:') && k.includes(`:post:${tk}:`) && k.includes(':record:'))
  .map(k => JSON.parse(localStorage.getItem(k)!).savedAt as string).sort(), studio.tk);

test('acknowledged draft survives Back → Edit; only an actual unsaved edit needs recovery', async ({ page, context }, info) => {
  const endpoint = `${studio.base}/posts/${studio.tk}`;
  const requests: string[] = [], responses: number[] = [], consoleTypes: string[] = [], failures: string[] = [];
  const errors: string[] = [];
  context.on('console', msg => {
    if (['warning', 'error'].includes(msg.type())) consoleTypes.push(`${msg.type()}: ${msg.location().url === endpoint ? 'post endpoint' : msg.location().url ? 'other resource' : 'no URL'}`);
  });
  context.on('weberror', event => errors.push(event.error().name));
  context.on('request', req => { if (req.url() === endpoint && req.method() === 'PUT') requests.push(req.method()); });
  context.on('response', res => { if (res.url() === endpoint && res.request().method() === 'PUT') responses.push(res.status()); });
  context.on('requestfailed', req => failures.push(`${req.method()} ${new URL(req.url()).pathname.replaceAll(studio.tk, ':post')}: ${req.failure()?.errorText}`));
  await context.route('**/*', route => [studio.base, studio.imageBase].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  async function measure(p: Page, step: string, count: number) {
    const savedAt = await records(p);
    console.log(JSON.stringify({ step, count: savedAt.length, savedAt }));
    expect(savedAt).toHaveLength(count);
    for (const timestamp of savedAt) expect(timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  }
  const dbTitle = async () => (await studio.pool.query("SELECT title FROM posts WHERE translation_key=$1 AND locale='de'", [studio.tk])).rows[0]?.title;
  const posts = `${studio.base}/admin/posts.html`;
  await page.goto(studio.base + '/login?next=' + encodeURIComponent('/admin/posts.html'));
  await page.getByLabel('Username', { exact: true }).fill(studio.username);
  await page.getByLabel('Password', { exact: true }).fill(studio.password);
  await page.getByLabel('Password', { exact: true }).press('Enter');
  const edit = page.getByRole('link', { name: /^Edit / }).filter({ hasText: /^Edit$/ });
  await edit.click();
  const editor = page.url(), title = page.locator('#deTitle'), save = page.locator('#saveDraft');
  const status = page.locator('#draftSaveState'), dialog = (p: Page) => p.getByRole('dialog', { name: 'Restore unsaved draft?' });
  const original = await dbTitle(), changed = original + ' saved', local = changed + ' revision';
  await expect(title).toHaveValue(original);
  await measure(page, 'initial', 0);
  await page.goBack();
  await expect(page).toHaveURL(posts);
  await measure(page, 'clean leave', 0);
  await edit.click();
  await expect(title).toHaveValue(original);
  await expect(dialog(page)).toBeHidden();
  await title.fill(changed);
  // Delay delivery only: the original request still reaches Fastify and Postgres.
  const release = Promise.withResolvers<void>();
  await page.route(endpoint, async route => { await release.promise; await route.continue(); }, { times: 1 });
  await save.click();
  try {
    await expect(save).toBeDisabled();
    await expect(save).toHaveAccessibleName('Saving…');
    await expect(save).toHaveAttribute('aria-busy', 'true');
    await page.keyboard.press('Control+s');
  } finally { release.resolve(); }
  await expect(status).toHaveText(/^Draft saved at \d\d:\d\d\.$/);
  await expect(status).toHaveAttribute('aria-live', 'polite');
  await expect(save).toBeFocused();
  expect(await dbTitle()).toBe(changed);
  await page.locator('#editorCommandbar').screenshot({ path: info.outputPath('desktop-saved.png') });
  await measure(page, 'acknowledged', 0);
  await page.goBack();
  await expect(page).toHaveURL(posts);
  await measure(page, 'Back after save', 0);
  await edit.click();
  await expect(title).toHaveValue(changed);
  await save.click();
  await expect(status).toHaveText('No changes to save.');
  await measure(page, 'Edit after Back', 0);
  const writer = await context.newPage();
  await writer.goto(editor);
  await expect(writer.locator('#deTitle')).toHaveValue(changed);
  await writer.locator('#deTitle').press('Meta+s');
  await expect(writer.locator('#draftSaveState')).toHaveText('No changes to save.');
  expect(requests).toHaveLength(1);
  await writer.locator('#deTitle').fill(local);
  await expect.poll(async () => (await records(writer)).length).toBe(1);
  await measure(writer, 'genuine debounce', 1);
  await writer.close();
  await measure(page, 'dirty tab closed', 1);
  await page.reload();
  await expect(dialog(page).getByRole('button', { name: 'Keep for later' })).toBeFocused();
  // Hold the restore GET itself, not Save or a synthetic response. A shortcut
  // as soon as the manuscript appears must not be queued behind this read.
  const probeRelease = Promise.withResolvers<void>();
  await page.route(endpoint, async route => {
    try {
      expect(route.request().method()).toBe('GET');
      await probeRelease.promise;
    } finally { await route.continue(); }
  }, { times: 1 });
  try {
    await dialog(page).getByRole('button', { name: 'Restore', exact: true }).click();
    await expect(title).toHaveValue(local);
    await title.press('Control+s');
    await expect(save).toBeDisabled();
    await expect(save).toHaveAccessibleName('Checking…');
    await expect(save).toHaveAttribute('aria-busy', 'true');
    await expect(save).toHaveAccessibleDescription('Checking the restored draft against the server. You can keep editing.');
    await expect(page.locator('#actionStatus')).toHaveText('Nothing was sent. Choose Save draft again after the check.');
    await expect(title).toBeFocused();
    expect(requests).toHaveLength(1);
    await measure(page, 'early restore shortcut did not write', 1);
  } finally { probeRelease.resolve(); }
  await expect(page.locator('#actionStatus')).toContainText('Your local draft is back in the editor.');
  await expect(save).toBeEnabled();
  expect(requests).toHaveLength(1);
  expect(await dbTitle()).toBe(changed);
  await title.press('Control+s');
  await expect(save).toHaveAttribute('aria-busy', 'false');
  console.log(JSON.stringify({ step: 'restore shortcut', responses, errorVisible: await page.locator('#actionError').isVisible(), consoleTypes, errors }));
  await expect(status).toHaveText(/^Draft saved at \d\d:\d\d\.$/);
  await expect(title).toBeFocused();
  expect(await dbTitle()).toBe(local);
  await measure(page, 'adopted save', 0);
  await page.reload();
  await expect(title).toHaveValue(local);
  await expect(dialog(page)).toBeHidden();

  // A malformed permalink exercises a real server refusal, not a mocked response.
  const slug = page.getByLabel('Permalink (DE)'), originalSlug = await slug.inputValue();
  await slug.fill('not a valid slug');
  await save.click();
  await page.getByRole('button', { name: 'Change URL', exact: true }).click();
  const reason = page.locator('#actionError');
  await expect(reason).toContainText(/slug.*choose Save draft again/i);
  await expect(save).toBeEnabled();
  expect(await dbTitle()).toBe(local);
  await slug.fill(originalSlug);
  const corrected = local + ' corrected';
  await title.fill(corrected);
  await page.setViewportSize({ width: 320, height: 800 });
  await save.click();
  await expect(status).toHaveText(/^Draft saved at \d\d:\d\d\.$/);
  await expect(status).toBeInViewport();
  await expect(reason).toBeHidden();
  await expect(save).toBeFocused();
  await page.locator('#editorCommandbar').screenshot({ path: info.outputPath('phone-saved.png') });
  expect(await dbTitle()).toBe(corrected);
  await measure(page, 'corrected retry', 0);
  console.log(JSON.stringify({ requests: requests.length, responses, consoleTypes, failures, errors }));
  expect(responses).toEqual([200, 200, 400, 200]);
  expect(requests).toHaveLength(4);
  expect(errors).toEqual([]);
});

test('a full Chromium restart recovers only unacknowledged work from the same profile', async ({ playwright }) => {
  // This path and the fixture database are unique to this run. Closing the
  // persistent context shuts down its browser process; no storageState replay.
  const profile = await mkdtemp(join(tmpdir(), 'studio-draft-profile-'));
  const editor = `/admin/editor.html?tk=${studio.tk}`;
  let writes = 0;
  async function withProcess(run: (page: Page) => Promise<void>) {
    const context = await playwright.chromium.launchPersistentContext(profile);
    try {
      await context.route('**/*', route => [studio.base, studio.imageBase].includes(new URL(route.request().url()).origin)
        ? route.continue() : route.abort());
      context.on('request', req => { if (req.method() === 'PUT' && req.url() === `${studio.base}/posts/${studio.tk}`) writes++; });
      const page = context.pages()[0] || await context.newPage();
      const auth = await context.request.get(studio.base + '/auth/status');
      if ((await auth.json()).authenticated) await page.goto(studio.base + editor);
      else {
        await page.goto(studio.base + '/login?next=' + encodeURIComponent(editor));
        await page.getByLabel('Username', { exact: true }).fill(studio.username);
        await page.getByLabel('Password', { exact: true }).fill(studio.password);
        await page.getByLabel('Password', { exact: true }).press('Enter');
      }
      await expect(page).toHaveURL(studio.base + editor);
      await run(page);
    } finally { await context.close(); }
  }
  const saved = 'Restart: saved draft', local = 'Restart: local edit';
  try {
    await withProcess(async page => {
      const title = page.locator('#deTitle');
      await expect(title).not.toHaveValue('');
      await title.fill(saved);
      await expect.poll(() => records(page)).toHaveLength(1);
      await page.locator('#saveDraft').click();
      await expect(page.locator('#draftSaveState')).toHaveText(/^Draft saved at/);
      await expect.poll(() => records(page)).toHaveLength(0);
    });
    await withProcess(async page => {
      const title = page.locator('#deTitle');
      await expect(title).toHaveValue(saved);
      await page.locator('#saveDraft').click();
      await expect(page.locator('#draftSaveState')).toHaveText('No changes to save.');
      await expect(page.getByRole('dialog', { name: 'Restore unsaved draft?' })).toBeHidden();
      await title.fill(local);
      await expect.poll(() => records(page)).toHaveLength(1);
    });
    await withProcess(async page => {
      const dialog = page.getByRole('dialog', { name: 'Restore unsaved draft?' });
      await expect(dialog.getByRole('button', { name: 'Keep for later' })).toBeFocused();
      await dialog.getByRole('button', { name: 'Restore', exact: true }).click();
      await expect(page.locator('#deTitle')).toHaveValue(local);
      await expect(page.locator('#actionStatus')).toContainText('Your local draft is back in the editor.');
      expect(await records(page)).toHaveLength(1);
      expect((await studio.pool.query("SELECT title FROM posts WHERE translation_key=$1 AND locale='de'", [studio.tk])).rows[0]?.title).toBe(saved);
    });
    expect(writes).toBe(1);
  } finally { await rm(profile, { recursive: true, force: true }); }
});

test('an unfinished key fact survives a real save, Back to Posts, and reopening in another tab', async ({ page, context }, info) => {
  const editor = `${studio.base}/admin/editor.html?tk=${studio.tk}`;
  await page.goto(`${studio.base}/login?next=${encodeURIComponent(new URL(editor).pathname + new URL(editor).search)}`);
  await page.getByLabel('Username', { exact: true }).fill(studio.username);
  await page.getByLabel('Password', { exact: true }).fill(studio.password);
  await page.getByLabel('Password', { exact: true }).press('Enter');
  await expect(page).toHaveURL(editor);
  await page.locator('#deKeyFactsSummary').click();
  await page.locator('#deAddKeyFact').click();
  const value = '  Near the old station  ';
  await page.getByRole('textbox', { name: 'Key fact value (DE)' }).last().fill(value);
  await expect.poll(() => records(page)).toHaveLength(1);
  const writes: string[] = [];
  context.on('request', req => { if (req.method() === 'PUT' && req.url() === `${studio.base}/posts/${studio.tk}`) writes.push(req.postData()!); });
  await page.locator('#deTitle').fill('Saved apart from the unfinished fact');
  await page.locator('#saveDraft').click();
  await expect(page.locator('#draftSaveState')).toContainText('Unfinished details are local only.');
  expect(writes).toHaveLength(1);
  expect(writes[0]).not.toContain(value.trim());
  const stored = await studio.pool.query("SELECT title, key_facts FROM posts WHERE translation_key=$1 AND locale='de'", [studio.tk]);
  expect(stored.rows[0].title).toBe('Saved apart from the unfinished fact');
  expect(JSON.stringify(stored.rows[0].key_facts)).not.toContain(value.trim());
  await page.setViewportSize({ width: 320, height: 800 });
  await expect(page.locator('#draftSaveState')).toBeInViewport();
  await page.locator('#editorCommandbar').screenshot({ path: info.outputPath('phone-unfinished.png') });
  await page.locator('#backToPosts').click();
  const leave = page.getByRole('dialog', { name: 'Unsaved changes' });
  await expect(leave.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await leave.getByRole('button', { name: 'Save draft' }).click();
  await expect.poll(() => writes.length).toBe(2);
  await expect(page.locator('#draftSaveState')).toContainText('Unfinished details are local only.');
  await expect(page).toHaveURL(editor);
  const other = await context.newPage();
  await other.goto(editor);
  await other.getByRole('dialog', { name: 'Restore unsaved draft?' }).getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(other.locator('#actionStatus')).toContainText('Your local draft is back in the editor.');
  await other.locator('#deKeyFactsSummary').click();
  await expect(other.getByRole('textbox', { name: 'Key fact value (DE)' }).last()).toHaveValue(value);
  expect(writes).toHaveLength(2);
});

for (const provisional of ['', '  12 days?  ']) {
  test(`duplicate key fact with ${provisional ? 'a provisional' : 'an empty'} value blocks the write until both rows are recovered and resolved`, async ({ page, context }) => {
    const endpoint = `${studio.base}/posts/${studio.tk}`, editor = `${studio.base}/admin/editor.html?tk=${studio.tk}`;
    const fact = { Duration: '4 days' }, duplicateLabel = '  Duration ';
    await studio.pool.query("UPDATE posts SET key_facts=$2 WHERE translation_key=$1 AND locale='de'", [studio.tk, fact]);
    const stored = async () => (await studio.pool.query("SELECT title, key_facts, updated_at FROM posts WHERE translation_key=$1 AND locale='de'", [studio.tk])).rows[0];
    const before = await stored(), edit = `${before.title} (edited)`;
    const writes: string[] = [];
    context.on('request', req => {
      if (['PUT', 'POST'].includes(req.method()) && (req.url() === `${studio.base}/posts` || req.url().startsWith(endpoint))) writes.push(req.url());
    });
    await page.goto(`${studio.base}/login?next=${encodeURIComponent(`/admin/editor.html?tk=${studio.tk}`)}`);
    await page.getByLabel('Username', { exact: true }).fill(studio.username);
    await page.getByLabel('Password', { exact: true }).fill(studio.password);
    await page.getByLabel('Password', { exact: true }).press('Enter');
    await expect(page.locator('#deTitle')).toHaveValue(before.title);
    await page.locator('#deTitle').fill(edit);
    await page.locator('#deKeyFactsSummary').click();
    await page.locator('#deAddKeyFact').click();
    const labels = (p: Page) => p.getByRole('textbox', { name: 'Key fact label (DE)' });
    const values = (p: Page) => p.getByRole('textbox', { name: 'Key fact value (DE)' });
    await labels(page).nth(1).fill(duplicateLabel);
    await values(page).nth(1).fill(provisional);
    await page.locator('#saveDraft').click();
    const refusal = /Not saved:.*key facts \(DE\).*“Duration”.*Rename or remove one/;
    await expect(page.locator('#actionError')).toHaveText(refusal);
    await page.locator('#backToPosts').click();
    const leave = page.getByRole('dialog', { name: 'Unsaved changes' });
    await expect(leave.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await leave.getByRole('button', { name: 'Save draft' }).click();
    await expect(leave).toBeHidden();
    await expect(page).toHaveURL(editor);
    expect(await stored()).toEqual(before);
    expect(writes).toEqual([]);
    await expect.poll(() => records(page)).toHaveLength(1);
    await page.close();

    const reopened = await context.newPage();
    await reopened.goto(editor);
    await reopened.getByRole('dialog', { name: 'Restore unsaved draft?' }).getByRole('button', { name: 'Restore', exact: true }).click();
    await expect(reopened.locator('#actionStatus')).toContainText('Your local draft is back in the editor.');
    await expect(reopened.locator('#deTitle')).toHaveValue(edit);
    await reopened.locator('#deKeyFactsSummary').click();
    await expect(labels(reopened)).toHaveCount(2);
    await expect(labels(reopened).nth(0)).toHaveValue('Duration');
    await expect(values(reopened).nth(0)).toHaveValue('4 days');
    await expect(labels(reopened).nth(1)).toHaveValue(duplicateLabel);
    await expect(values(reopened).nth(1)).toHaveValue(provisional);
    expect(writes).toEqual([]);
    if (provisional) await labels(reopened).nth(1).fill('Estimate');
    else await reopened.getByRole('button', { name: 'Remove key fact' }).nth(1).click();
    await reopened.locator('#saveDraft').click();
    await expect(reopened.locator('#draftSaveState')).toHaveText(/^Draft saved at/);
    expect(writes).toEqual([endpoint]);
    expect(await stored()).toMatchObject({ title: edit, key_facts: provisional ? { ...fact, Estimate: provisional.trim() } : fact });
    await expect.poll(() => records(reopened)).toHaveLength(0);
  });
}
