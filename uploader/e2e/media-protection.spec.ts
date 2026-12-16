import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startStudio, type StudioFixture } from './fixture.js';

// The session and save receipts must not end up in a trace, even on failure.
test.use({ trace: 'off' });
let studio: StudioFixture;
test.beforeAll(async () => { studio = await startStudio({ Lake: '#287783', Valley: '#ac693a' }); });
test.afterAll(async () => { await studio?.close(); });

const portrait = { kind: 'portrait', key: 'de', working: true, published: false };
const live = { kind: 'release', working: false, published: false };
const itemUrl = (key: string) => `${studio.base}/media/items/${key}`;
const photoUrl = (key: string) => `${studio.imageBase}/${key}`;
const tile = (page: Page, key: string) => page.locator(`#grid [data-key="${key}"]`);
const remove = (page: Page) => page.getByRole('button', { name: 'Delete photo', exact: true });

async function inspect(page: Page, key: string, labels: string[]) {
  await page.goto(studio.base + '/admin/media.html');
  const cell = tile(page, key);
  if (labels.length) await expect(cell.locator('.media-cell__used')).toHaveText(`Used in: ${labels.join('; ')}`);
  else await expect(cell.locator('.media-cell__used')).toHaveCount(0);
  await cell.press('Enter');
  await expect(page.locator('#detail')).toBeFocused();
  // Wait for fresh item detail, not just the projection from the list.
  await expect(page.locator('#dVersions a').first()).toHaveAttribute('href', new RegExp('^' + RegExp.escape(photoUrl(key)) + '-'));
  await expect(page.locator('#dUsage li')).toHaveText(labels);
  if (!labels.length) return expect(remove(page)).toBeEnabled();
  await expect(remove(page)).toBeDisabled();
  for (const label of labels) await expect(remove(page)).toHaveAccessibleDescription(new RegExp(RegExp.escape(label)));
  await remove(page).scrollIntoViewIfNeeded();
  await expect(page.locator('#dUsage')).toBeInViewport();
  await expect(remove(page)).toBeInViewport();
  expect(await page.locator('html, #detail, #dUsage').evaluateAll(nodes => nodes.every(n => n.scrollWidth <= n.clientWidth))).toBe(true);
}

async function confirmDelete(page: Page, key: string) {
  await remove(page).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Delete this photo?' });
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  return async () => {
    const response = page.waitForResponse(r => r.url() === itemUrl(key) && r.request().method() === 'DELETE');
    await dialog.getByRole('button', { name: 'Delete', exact: true }).press('Enter');
    return response;
  };
}

async function savePortrait(page: Page, name: string, replacingLake = false) {
  await page.goto(studio.base + '/admin/about.html');
  const choose = page.locator('#dePortraitChoose');
  await expect(choose).toBeEnabled();
  await choose.press('Enter');
  const picker = page.getByRole('dialog', { name: 'Choose a photo' });
  if (replacingLake) await expect(picker.getByRole('option', { name: /Lake/ })).toContainText('Saved About portrait (DE); Live site');
  await picker.getByRole('option', { name }).press('Enter');
  await picker.getByRole('button', { name: 'Use this photo' }).press('Enter');
  await expect(choose).toBeFocused();
  await page.locator('#dePortraitAlt').fill(`Portrait at ${name}`);
  await page.locator('#dePortraitSave').click();
  await expect(page.locator('#dePortraitStatus')).toHaveText('Portrait saved.');
}

async function publish(page: Page, duringBuild?: () => Promise<void>) {
  await page.goto(`${studio.base}/admin/editor.html?tk=${studio.tk}`);
  await expect(page.locator('#deTitle')).toHaveValue('Browser fixture');
  await page.locator('#publishBtn').click();
  await expect(page.locator('#publishDialogConfirm')).toBeFocused();
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === `${studio.base}/posts/${studio.tk}/publish`, { timeout: 120_000 }),
    page.keyboard.press('Enter'),
    duringBuild?.(),
  ]);
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.published).toBe(true);
  return body.build;
}

async function served(page: Page, path: string, key: string, alt: string) {
  await page.goto(studio.base + path);
  const image = page.getByRole('img', { name: alt, exact: true });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  const src = await image.evaluate((img: HTMLImageElement) => img.currentSrc);
  expect(src.startsWith(photoUrl(key) + '-')).toBe(true);
}

async function files(key: string) {
  const dir = join(studio.root, 'images', 'fixtures');
  const names = (await readdir(dir)).filter(file => file.startsWith(basename(key) + '-')).sort();
  return Promise.all(names.map(async file => ({ file, bytes: await readFile(join(dir, file)) })));
}

test('saved portraits and migrated heroes stay protected until their replacements are actually served', async ({ page, context }, info) => {
  const { base, pool, tk } = studio;
  const keys = (await pool.query<{ title: string; key: string }>('SELECT key, title FROM media')).rows;
  const keyOf = (title: string) => keys.find(row => row.title === title)!.key;
  const lake = keyOf('Lake'), mountain = keyOf('Mountain'), valley = keyOf('Valley');
  const original = new Map([[lake, await files(lake)], [mountain, await files(mountain)]]);
  for (const entries of original.values()) {
    expect(entries.some(e => e.file.endsWith('-orig.png'))).toBe(true);
    expect(entries.some(e => /-\d+\.webp$/.test(e.file))).toBe(true);
  }
  const errors: string[] = [];
  await context.route('**/*', route => {
    const origin = new URL(route.request().url()).origin;
    return origin === base || origin === studio.imageBase ? route.continue() : route.abort();
  });
  context.on('weberror', e => errors.push(e.error().name));
  context.on('console', msg => {
    if (!['warning', 'error'].includes(msg.type())) return;
    if (msg.location().url === itemUrl(lake) && /Failed to load resource.*409/.test(msg.text())) return;
    errors.push(`${msg.type()} at ${msg.location().url.split('?')[0]}`);
  });
  context.on('requestfailed', r => {
    const url = new URL(r.url()), reason = r.failure()?.errorText;
    // Login immediately navigates on 200. The editor cancels its background
    // observations on writes and pagehide. Never exempt image or Media failures.
    if (reason === 'net::ERR_ABORTED' && url.origin === base && (
      (r.method() === 'POST' && url.pathname === '/login') ||
      (r.method() === 'GET' && [`/posts/${tk}`, '/rebuild/status'].includes(url.pathname))
    )) return;
    errors.push(`${url.pathname}: ${reason}`);
  });
  context.on('response', r => {
    if (r.status() < 400 || (r.status() === 409 && r.request().method() === 'DELETE' && r.url() === itemUrl(lake))) return;
    errors.push(`${r.status()} ${new URL(r.url()).pathname}`);
  });

  await page.goto(base + '/login?next=/admin/media.html');
  await page.getByLabel('Username', { exact: true }).fill(studio.username);
  await page.getByLabel('Password', { exact: true }).fill(studio.password);
  await page.getByLabel('Password', { exact: true }).press('Enter');
  await expect(page).toHaveURL(base + '/admin/media.html');
  const api = context.request;
  const status = async () => (await api.get(base + '/rebuild/status', { failOnStatusCode: true })).json();
  await expect.poll(async () => (await status()).last?.result, { timeout: 120_000 }).toBe('succeeded');
  const storedPortrait = async () => (await pool.query("SELECT localized->'aboutPortrait' AS portrait FROM site_identity")).rows[0].portrait;
  const heroes = async () => (await pool.query(`SELECT hero_image->>'src' AS working, published_snapshot->'hero_image'->>'src' AS published
    FROM posts WHERE translation_key=$1 AND locale='de'`, [tk])).rows[0];
  const rebuild = async () => {
    const response = await api.post(base + '/rebuild', { timeout: 120_000, failOnStatusCode: true });
    const result = await response.json();
    expect(result.ok).toBe(true);
    return result.release;
  };
  const refuse = async (key: string, usedIn: object[]) => {
    const refusal = await api.delete(itemUrl(key));
    expect(refusal.status()).toBe(409);
    expect((await refusal.json()).usedIn).toEqual(usedIn);
    expect(await files(key)).toEqual(original.get(key));
  };

  // A real second tab saves the portrait while the irreversible dialog is open.
  await inspect(page, lake, []);
  const confirm = await confirmDelete(page, lake);
  const editor = await context.newPage();
  await savePortrait(editor, 'Lake');
  const rejected = await confirm();
  expect(rejected.status()).toBe(409);
  expect((await rejected.json()).usedIn).toEqual([portrait]);
  await expect(page.locator('#out')).toContainText('Photo not deleted');
  await expect(remove(page)).toBeDisabled();
  await expect(remove(page)).toHaveAccessibleDescription(/Saved About portrait \(DE\).*Save portrait/);
  expect(await files(lake)).toEqual(original.get(lake));
  const oldLake = photoUrl(lake), oldMountain = photoUrl(mountain);
  expect(await storedPortrait()).toMatchObject({ de: { src: oldLake } });
  expect(await publish(editor)).toMatchObject({ ok: true });
  // Real phone reader: the optional map disclosure stays closed. The fixture
  // serves photos, not the separately provisioned basemap archive.
  await editor.setViewportSize({ width: 390, height: 844 });
  await served(editor, '/uber-mich/', lake, 'Portrait at Lake');
  await served(editor, '/browser-story/', mountain, 'Mountain');
  await editor.close();
  await page.goto('about:blank');

  await studio.migrateImageHost();
  expect(photoUrl(lake)).not.toBe(oldLake);
  const active = await rebuild();
  expect(await storedPortrait()).toMatchObject({ de: { src: oldLake } });
  expect(await heroes()).toEqual({ working: oldMountain, published: oldMountain });
  const reader = await context.newPage();
  await reader.setViewportSize({ width: 390, height: 844 });
  await served(reader, '/uber-mich/', lake, 'Portrait at Lake');
  await reader.screenshot({ path: info.outputPath('public-portrait.png') });
  await served(reader, '/browser-story/', mountain, 'Mountain');
  const story = { kind: 'post', key: tk, title: 'Browser fixture', working: true, published: true };
  await inspect(page, mountain, ['Story: Browser fixture (Working copy, published snapshot)', 'Live site']);
  await refuse(mountain, [story, live]);
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 850 });
    await inspect(page, lake, ['Saved About portrait (DE)', 'Live site']);
    await page.screenshot({ path: info.outputPath(`portrait-${width}.png`) });
  }
  await refuse(lake, [portrait, live]);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await savePortrait(page, 'Valley', true);
  expect(await storedPortrait()).toMatchObject({ de: { src: photoUrl(valley) } });
  await refuse(lake, [live]);
  await page.locator('#dePortraitRemove').click();
  await expect(page.locator('#dePortraitChoose')).toBeFocused();
  await page.locator('#dePortraitSave').click();
  await expect(page.locator('#dePortraitStatus')).toContainText('Portrait removed.');
  expect(await storedPortrait()).toEqual({});
  await inspect(page, valley, []);
  await savePortrait(page, 'Valley');

  // Use the normal conditional draft endpoint, without fetching the obsolete
  // image host for an editor preview. Both fixture images are 640 x 480.
  const postUrl = `${base}/posts/${tk}`;
  const post = await (await api.get(postUrl, { failOnStatusCode: true })).json();
  const saved = await api.put(postUrl, { data: { ...post, saveId: randomUUID(), expectedOwnerId: post.ownerUserId,
    de: { ...post.de, heroImage: { ...post.de.heroImage, src: photoUrl(valley), alt: 'Valley' } } } });
  expect(saved.status()).toBe(200);
  expect(await heroes()).toEqual({ working: photoUrl(valley), published: oldMountain });
  await inspect(page, mountain, ['Story: Browser fixture (published snapshot)', 'Live site']);
  await refuse(mountain, [{ ...story, working: false }, live]);

  // Hold snapshot capture, not the publishing transaction. Reserve the next
  // temporary link name so the real Astro build finishes but cannot flip current.
  const gate = await pool.connect();
  try {
    await gate.query('BEGIN');
    await gate.query('LOCK TABLE site_identity_assets IN ACCESS EXCLUSIVE MODE');
    const failed = await publish(page, async () => {
      await expect.poll(async () => (await status()).running?.attemptId).toMatch(/^\d+-\d+-\d+$/);
      const { running } = await status();
      await mkdir(join(studio.root, 'site', `.current.${running.attemptId}`));
      expect(await heroes()).toEqual({ working: photoUrl(valley), published: photoUrl(valley) });
      const busy = await api.delete(itemUrl(mountain));
      expect(busy.status()).toBe(409);
      expect((await busy.json()).error).toMatch(/retry after the build/);
      await gate.query('ROLLBACK');
    });
    expect(failed).toMatchObject({ ok: false, code: 'release_write_failed', liveRelease: active });
  } finally {
    gate.release(true);
  }
  await served(reader, '/browser-story/', mountain, 'Mountain');
  await served(reader, '/uber-mich/', lake, 'Portrait at Lake');
  for (const key of [mountain, lake]) {
    await inspect(page, key, ['Live site']);
    await expect(remove(page)).toHaveAccessibleDescription(/rebuild the site/);
    await refuse(key, [live]);
  }
  await page.screenshot({ path: info.outputPath('release-only.png') });

  expect(await rebuild()).not.toBe(active);
  await served(reader, '/browser-story/', valley, 'Valley');
  await served(reader, '/uber-mich/', valley, 'Portrait at Valley');
  for (const key of [mountain, lake]) {
    await inspect(page, key, []);
    const confirmRemoval = await confirmDelete(page, key);
    // Retirement already removes the tile and announces success. Let the
    // subsequent list and folder reads finish before navigating away.
    const responses = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'GET' && r.url().startsWith(base + '/media?')),
      page.waitForResponse(r => r.request().method() === 'GET' && r.url() === base + '/media/folders'),
      confirmRemoval(),
    ]);
    for (const response of responses) {
      expect(response.status()).toBe(200);
      expect(await response.finished()).toBeNull();
    }
    await expect(page.locator('#out')).toHaveText('Photo deleted.');
    await expect(tile(page, valley)).toBeFocused();
    await expect(tile(page, key)).toHaveCount(0);
    expect(await files(key)).toEqual([]);
    expect((await pool.query('SELECT key FROM media WHERE key=$1', [key])).rowCount).toBe(0);
  }
  await inspect(page, valley, ['Story: Browser fixture (Working copy, published snapshot)', 'Saved About portrait (DE)', 'Live site']);
  await page.screenshot({ path: info.outputPath('replacement.png') });
  expect(errors).toEqual([]);
});
