import { expect, test as base, type BrowserContext, type Locator, type Page, type Request, type Response } from '@playwright/test';
import { setTimeout as delay } from 'node:timers/promises';
import type pg from 'pg';
import sharp from 'sharp';
import { pgPostStore } from '../src/posts.js';
import { pgUserStore } from '../src/users.js';
import { startStudio, type StudioFixture } from './fixture.js';

// Real-browser journey over the integrated result of epic #734: the status-only
// Media poll (#723), one-pass bulk results (#711), the point publication read
// (#713), the set-based Journeys list (#712), retained backup manifests (#728)
// and the per-snapshot navigation and map numbering of the built site (#714, #715).

type Expected = (status: number, url: URL) => boolean;

/**
 * Fails the test on page errors, console errors, failed requests, external
 * requests and 4xx/5xx responses, except the exact ones a step expects.
 */
async function guard(context: BrowserContext, studio: StudioFixture, problems: string[], expected: { current?: Expected }) {
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if ([studio.base, studio.imageBase].includes(url.origin)) return route.continue();
    problems.push(`external ${url.origin}`);
    return route.abort();
  });
  context.on('weberror', event => problems.push(`page error ${event.error().name}: ${event.error().message}`));
  context.on('requestfailed', request => {
    if (request.failure()?.errorText !== 'net::ERR_ABORTED') problems.push(`failed ${request.method()} ${new URL(request.url()).pathname}`);
  });
  context.on('response', response => {
    const url = new URL(response.url());
    if (response.status() >= 400 && !expected.current?.(response.status(), url)) problems.push(`${response.status()} ${url.pathname}`);
  });
  context.on('console', message => {
    if (message.type() !== 'error') return;
    const location = message.location().url;
    const status = /Failed to load resource: the server responded with a status of (\d+)/.exec(message.text());
    if (status && location && expected.current?.(Number(status[1]), new URL(location))) return;
    problems.push(`console ${location || 'error'}: ${message.text()}`);
  });
}

const test = base.extend<{ studio: StudioFixture; problems: string[]; expected: { current?: Expected } }>({
  expected: async ({}, use) => { await use({}); },
  problems: async ({}, use) => { await use([]); },
  studio: async ({ context, problems, expected }, use) => {
    const studio = await startStudio();
    try {
      await guard(context, studio, problems, expected);
      await use(studio);
      expect(problems).toEqual([]);
    } finally { await studio.close(); }
  },
});

async function signIn(page: Page, studio: StudioFixture, path: string, username = studio.username, password = studio.password) {
  await page.goto(studio.base + '/login?next=' + encodeURIComponent(path));
  await page.getByLabel('Username', { exact: true }).fill(username);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByLabel('Password', { exact: true }).press('Enter');
  await expect(page).toHaveURL(studio.base + path);
}

const noHorizontalOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

/** Tab from the current focus until `target` has it; fails when it is never reached. */
async function tabTo(page: Page, target: Locator, limit = 80) {
  for (let presses = 0; presses < limit && !await target.evaluate(el => el === document.activeElement); presses++) await page.keyboard.press('Tab');
  await expect(target).toBeFocused();
}

async function photo(name: string, background: string) {
  return { name, mimeType: 'image/png', buffer: await sharp({ create: { width: 900, height: 600, channels: 3, background } }).png().toBuffer() };
}

/**
 * Holds every processing → settled status write in this disposable database
 * until the test releases it, so "still processing" is a state the test owns
 * rather than a race with the encoder. Encoding itself runs unchanged; only
 * its final UPDATE waits on an advisory lock that this session holds.
 */
async function holdEncoding(pool: pg.Pool) {
  const session = await pool.connect();
  await session.query(`CREATE FUNCTION e2e_hold_encoding() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.status = 'processing' AND NEW.status IS DISTINCT FROM 'processing' THEN
        PERFORM pg_advisory_xact_lock_shared(734, 0);
        PERFORM pg_advisory_xact_lock_shared(734, hashtext(NEW.key));
      END IF;
      RETURN NEW;
    END $$`);
  await session.query('CREATE TRIGGER e2e_hold_encoding BEFORE UPDATE OF status ON media FOR EACH ROW EXECUTE FUNCTION e2e_hold_encoding()');
  return {
    closeGate: () => session.query('SELECT pg_advisory_lock(734, 0)'),
    openGate: () => session.query('SELECT pg_advisory_unlock(734, 0)'),
    hold: (key: string) => session.query('SELECT pg_advisory_lock(734, hashtext($1))', [key]),
    release: (key: string) => session.query('SELECT pg_advisory_unlock(734, hashtext($1))', [key]),
    /** Keys whose settling write is blocked on its own lock, i.e. whose encode has finished. */
    waiting: async () => (await session.query<{ key: string }>(`SELECT m.key FROM media m JOIN pg_locks l
      ON l.locktype = 'advisory' AND l.classid = 734 AND l.objsubid = 2 AND NOT l.granted
      AND l.objid::bigint = (hashtext(m.key)::bigint & 4294967295) ORDER BY m.key`)).rows.map(row => row.key),
    // Destroying the connection drops every advisory lock it still holds.
    end: () => session.release(true),
  };
}

interface StatusRound { request: Request; keys: string[]; answer?: { key: string; status?: string }[]; answeredAt?: number }
/** The parts of a CDP `Runtime.StackTrace` the read attribution needs. */
interface Stack { description?: string; callFrames: { functionName: string; url: string }[]; parent?: Stack }
interface ItemRead { path: string; at: number; stack: Stack[] }

/**
 * True when the read was started by PublicationRefresh's own 30 s timer: an
 * async segment created by setTimeout inside its `schedule()`. Async stacks
 * make the cause of each item read visible instead of guessing from timing.
 */
const periodic = (read: ItemRead) => read.stack.some(segment => segment.description === 'setTimeout'
  && segment.callFrames[0]?.functionName === 'schedule' && segment.callFrames[0].url.endsWith('/admin/publication-refresh.js'));
const startedBy = (read: ItemRead, name: string) => read.stack.some(segment => segment.callFrames.some(frame => frame.functionName === name));

/**
 * Records every encoding poll and every item read of one Media tab, with when
 * and why each read started. Call it before the tab opens Media: a timer only
 * carries its async origin when it was scheduled after tracking was enabled.
 */
async function recordMedia(page: Page, studio: StudioFixture) {
  const rounds: StatusRound[] = [];
  const reads: ItemRead[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === studio.base && request.method() === 'POST' && url.pathname === '/media/status') rounds.push({ request, keys: request.postDataJSON().keys });
  });
  page.on('response', async response => {
    const round = rounds.find(r => r.request === response.request());
    if (!round || !response.ok()) return;
    round.answer = (await response.json()).items;
    round.answeredAt = Date.now();
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Debugger.enable');
  await cdp.send('Debugger.setAsyncCallStackDepth', { maxDepth: 32 });
  await cdp.send('Network.enable');
  cdp.on('Network.requestWillBeSent', event => {
    const url = new URL(event.request.url);
    if (url.origin !== studio.base || event.request.method !== 'GET' || !url.pathname.startsWith('/media/items/')) return;
    const stack: Stack[] = [];
    for (let segment: Stack | undefined = event.initiator.stack; segment; segment = segment.parent) stack.push(segment);
    reads.push({ path: url.pathname.slice('/media/items/'.length) + url.search, at: Date.now(), stack });
  });
  return { rounds, reads, paths: () => reads.map(read => read.path) };
}

test('Media polls encoding in one status request per round and settles tiles and the open photo in place', async ({ studio, page, browser, expected }, info) => {
  const gate = await holdEncoding(studio.pool);
  let author: BrowserContext | undefined;
  try {
    await gate.closeGate();
    const media = await recordMedia(page, studio);
    await signIn(page, studio, '/admin/media.html');
    const grid = page.getByRole('listbox', { name: 'Photos', exact: true });
    await expect(grid.getByRole('option')).toHaveCount(1);
    await page.getByRole('button', { name: 'Upload photos' }).click();
    await page.locator('#fileInput').setInputFiles(await Promise.all([
      photo('aurora.png', '#5b7f95'), photo('basalt.png', '#3d3a36'), photo('cinder.png', '#a4532e'),
    ]));
    await expect(page.locator('#uploadQueue')).toContainText('3 of 3 uploaded');
    const rows = (await studio.pool.query<{ key: string }>("SELECT key FROM media WHERE status='processing' ORDER BY key")).rows;
    const keys = rows.map(row => row.key);
    expect(keys).toHaveLength(3);
    for (const key of keys) await gate.hold(key);
    await gate.openGate();
    // Two photos encode at once (ENCODE_CONCURRENCY); the third starts only after
    // one of them settles, so the first to release must be one already waiting.
    await expect.poll(gate.waiting).toHaveLength(2);
    const first = (await gate.waiting())[0]!;
    const tile = (key: string) => grid.locator(`[data-key="${key}"]`);
    const badge = (key: string) => tile(key).locator('.media-cell__badge');

    // Panel closed: once all three are listed, every round asks for all of them in
    // one request, and no item is read. The first round can start (3 s after the
    // first listing with a processing tile) before a later upload is listed.
    const complete = () => media.rounds.findIndex(round => round.keys.length === keys.length);
    await expect.poll(() => complete() < 0 ? 0 : media.rounds.slice(complete()).filter(round => round.answer).length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    for (const round of media.rounds.slice(0, complete())) expect(keys).toEqual(expect.arrayContaining(round.keys));
    for (const round of media.rounds.slice(complete())) {
      expect(round.keys.toSorted()).toEqual(keys);
      if (round.answer) expect(round.answer.map(item => [item.key, item.status])).toEqual(round.keys.map(key => [key, 'processing']));
    }
    expect(media.paths()).toEqual([]);
    await expect(page.locator('#detail')).toBeHidden();
    for (const key of keys) await expect(badge(key)).toHaveText('processing');
    // Full rounds have run since the last upload was listed; from here every tile is the one on screen.
    const nodes = Object.fromEntries(await Promise.all(keys.map(async key => [key, await tile(key).elementHandle()] as const)));
    // A full reload would drop this marker; in-place updates keep it.
    await page.evaluate(() => { document.documentElement.dataset.e2eSamePage = 'true'; });
    const inPlace = (key: string) => tile(key).evaluate((node, original) => node === original && node.isConnected, nodes[key]!);

    await gate.release(first);
    await expect(badge(first)).toHaveCount(0);
    await expect(tile(first).locator('img')).toHaveAttribute('src', /.+/);
    expect(await inPlace(first)).toBe(true);
    await expect(page.locator('#out')).toHaveText('1 photo ready.');
    await expect.poll(() => media.rounds.at(-1)?.keys.toSorted()).toEqual(keys.filter(key => key !== first));
    expect(media.paths()).toEqual([]);

    // Open a photo that is still processing and type into it while it finishes.
    await expect.poll(gate.waiting).toEqual(keys.filter(key => key !== first));
    const [opened, last] = keys.filter(key => key !== first) as [string, string];
    const versionsRead = `${opened}?versions=1`;
    await Promise.all([page.waitForResponse(response => response.url() === `${studio.base}/media/items/${versionsRead}`), tile(opened).press('Space')]);
    await expect(tile(opened)).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#dVersions')).toHaveText('Versions appear once encoding finishes.');
    // Selecting redraws the grid; from here on a settling tile must keep its node.
    for (const key of [opened, last]) nodes[key] = await tile(key).elementHandle();
    const title = page.getByRole('textbox', { name: 'Title', exact: true });
    await title.click();
    await page.keyboard.type('Shore at dusk');
    const roundsBeforeFlip = media.rounds.length;
    const releasedAt = Date.now();
    await gate.release(opened);
    await expect(badge(opened)).toHaveCount(0);
    await expect(page.locator('#dVersions .media-versions li')).not.toHaveCount(0);
    await expect(title).toHaveValue('Shore at dusk');
    await expect(title).toBeFocused();
    expect(await title.evaluate((input: HTMLInputElement) => input.selectionStart)).toBe('Shore at dusk'.length);
    await expect(tile(opened)).toHaveAttribute('aria-selected', 'true');
    expect(await inPlace(opened)).toBe(true);
    await expect(page.getByText('Unsaved changes — Save details to keep them.')).toBeVisible();
    // Exactly one versions read follows the flip, counted until the next answered
    // round (the last photo alone, 3 s later). A read the panel's own 30 s timer
    // started is not caused by the flip and is left out by its initiator.
    // Wait for the round whose stored answer reports the flip; the answer is recorded after its body is read.
    const flipRound = () => media.rounds.findIndex((round, index) => index >= roundsBeforeFlip && round.answer?.some(item => item.key === opened && item.status === 'ready'));
    await expect.poll(flipRound).toBeGreaterThanOrEqual(roundsBeforeFlip);
    const flip = flipRound();
    await expect.poll(() => media.rounds[flip + 1]?.answeredAt).toBeDefined();
    expect(media.rounds[flip + 1]!.keys).toEqual([last]);
    const closedAt = media.rounds[flip + 1]!.answeredAt!;
    const afterFlip = media.reads.filter(read => read.at > releasedAt && read.at <= closedAt && !periodic(read));
    expect(afterFlip.map(read => read.path)).toEqual([versionsRead]);
    expect(startedBy(afterFlip[0]!, 'refreshDetailAfterStatus')).toBe(true);

    await gate.release(last);
    await expect(badge(last)).toHaveCount(0);
    expect(await inPlace(last)).toBe(true);
    await expect.poll(() => media.rounds.at(-1)?.answer?.map(item => [item.key, item.status])).toEqual([[last, 'ready']]);
    await expect(title).toHaveValue('Shore at dusk');
    await expect(title).toBeFocused();
    // The last photo settled while the panel showed another: never a read for it.
    expect(media.paths().every(path => path.startsWith(opened + '?'))).toBe(true);
    await expect(page.locator('html')).toHaveAttribute('data-e2e-same-page', 'true');
    await page.screenshot({ path: info.outputPath('media-settled.png') });

    // A non-admin author polls the same way, at phone width, while a tile processes.
    const username = 'browser-author', password = crypto.randomUUID() + crypto.randomUUID();
    await pgUserStore(studio.pool).create({ username, password, isAdmin: false });
    author = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const authorProblems: string[] = [];
    await guard(author, studio, authorProblems, expected);
    const phone = await author.newPage();
    await gate.closeGate();
    const own = await recordMedia(phone, studio);
    await signIn(phone, studio, '/admin/media.html', username, password);
    const phoneGrid = phone.getByRole('listbox', { name: 'Photos', exact: true });
    await expect(phoneGrid.getByRole('option')).toHaveCount(4);
    await phone.getByRole('button', { name: 'Upload photos' }).click();
    await phone.locator('#fileInput').setInputFiles([await photo('delta.png', '#2f6f4f')]);
    await expect(phone.locator('#uploadQueue')).toContainText('1 of 1 uploaded');
    const delta = (await studio.pool.query<{ key: string }>("SELECT key FROM media WHERE status='processing'")).rows.map(row => row.key);
    expect(delta).toHaveLength(1);
    const deltaTile = phoneGrid.locator(`[data-key="${delta[0]}"]`);
    await expect(deltaTile.locator('.media-cell__badge')).toHaveText('processing');
    await expect.poll(() => own.rounds.find(round => round.answer)?.answer).toEqual([{
      key: delta[0], status: 'processing', error: null, thumbSrc: null, fullSrc: null, variantBytes: expect.any(Number),
    }]);
    expect(own.rounds.every(round => JSON.stringify(round.keys) === JSON.stringify(delta))).toBe(true);
    expect(own.paths()).toEqual([]);
    expect(await noHorizontalOverflow(phone)).toBe(true);
    await phone.screenshot({ path: info.outputPath('media-author-processing-390.png') });

    // Keyboard only: Tab reaches Upload and the grid; arrows reach the processing
    // tile, which opens its details (the reads from here on are the panel's own).
    await tabTo(phone, phone.getByRole('button', { name: 'Upload photos' }));
    await tabTo(phone, phoneGrid.getByRole('option').first());
    for (let step = 0; step < 5 && !await deltaTile.evaluate(el => el === document.activeElement); step++) await phone.keyboard.press('ArrowRight');
    await expect(deltaTile).toBeFocused();
    await expect(deltaTile).toHaveAttribute('aria-selected', 'true');
    const deltaRead = `${delta[0]}?versions=1`;
    await expect.poll(() => own.paths().at(-1)).toBe(deltaRead);
    await expect(phone.locator('#dVersions')).toHaveText('Versions appear once encoding finishes.');
    expect(await noHorizontalOverflow(phone)).toBe(true);
    const deltaNode = await deltaTile.elementHandle();
    const openedAt = Date.now();
    await gate.openGate();
    await expect(deltaTile.locator('.media-cell__badge')).toHaveCount(0);
    expect(await deltaTile.evaluate((node, original) => node === original, deltaNode)).toBe(true);
    await expect(deltaTile).toBeFocused();
    await expect.poll(() => own.rounds.at(-1)?.answer?.[0]?.status).toBe('ready');
    await expect(phone.locator('#out')).toHaveText('1 photo ready.');
    await expect(phone.locator('#dVersions .media-versions li')).not.toHaveCount(0);
    const authorFlip = own.reads.filter(read => read.at > openedAt && !periodic(read));
    expect(authorFlip.map(read => read.path)).toEqual([deltaRead]);
    expect(startedBy(authorFlip[0]!, 'refreshDetailAfterStatus')).toBe(true);
    expect(await noHorizontalOverflow(phone)).toBe(true);
    expect(authorProblems).toEqual([]);
  } finally {
    await author?.close();
    gate.end();
  }
});

/**
 * Counts full table-body replacements (a childList record that removes the
 * rows) during one bulk action: from the moment the action disables Select
 * all, through the response, to the render that ends the action and re-enables
 * it. A background refresh that lands while the confirmation is still open is
 * not part of the action and is not counted. Later renders need another
 * network read, so they land in a later observer batch.
 */
async function observeRows(page: Page) {
  await page.locator('#postsList').evaluate(body => {
    const selectAll = document.querySelector<HTMLInputElement>('#selectAll')!;
    let replaced = 0, started = false, mutating = false;
    const observer = new MutationObserver(records => {
      for (const record of records) {
        if (record.target === selectAll) started = true;
        else if (started && record.removedNodes.length) replaced++;
      }
      if (selectAll.disabled) mutating = true;
      else if (mutating) {
        observer.disconnect();
        body.dataset.e2eReplaced = String(replaced);
      }
    });
    observer.observe(body, { childList: true });
    observer.observe(selectAll, { attributes: true, attributeFilter: ['disabled'] });
  });
  return async () => {
    const body = page.locator('#postsList');
    await expect(body).toHaveAttribute('data-e2e-replaced', /^\d+$/, { timeout: 60_000 });
    const replaced = Number(await body.getAttribute('data-e2e-replaced'));
    await body.evaluate(node => { delete node.dataset.e2eReplaced; });
    return replaced;
  };
}

// Posts copy as the list shows it in this German-only fixture.
const LIVE = 'Live · DE: live; EN: not live', DRAFT = 'Draft';
const SELECTED_FOUR = '4 selected · 3 outside current view · Limit: 100', SELECTED_ONE = '1 selected · 0 outside current view · Limit: 100';
const rebuilt = ' The site was rebuilt and released\\. The live site is serving the version built [^\\n]+';
const PUBLISHED_ONE = new RegExp('^Publish in the CMS: 1 succeeded, 0 failed\\.' + rebuilt + '$');
const PUBLISHED_MIXED = new RegExp('^Publish in the CMS: 3 succeeded, 1 failed\\.' + rebuilt + '\\n  · Forest Edge — German: excerpt required$');

const route = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="e2e" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Loop</name><trkseg>
${Array.from({ length: 12 }, (_, i) => `<trkpt lat="${(47.5 + i * 0.01).toFixed(4)}" lon="${(11.2 + i * 0.012).toFixed(4)}"><ele>${600 + i * 5}</ele></trkpt>`).join('\n')}
</trkseg></trk></gpx>`;

test('stories, bulk results, journeys, backups and the built site keep their observable results', async ({ studio, page, expected }, info) => {
  test.setTimeout(360_000);
  const posts = pgPostStore(studio.pool);
  const fixture = await posts.get(studio.tk);
  expect(fixture).not.toBeNull();
  const hero = { ...fixture!.de.heroImage, alt: 'Mountain view' };
  const seed = async (title: string, slug: string, date: string, lat: number, excerpt = 'A seeded story.') => (await posts.upsertDraft({
    translationKey: '', status: 'draft', shared: { date, countryCode: 'AT', region: 'europe', coordinates: { lat, lng: 13 } },
    de: { locale: 'de', slug, title, excerpt, country: 'Österreich', bodyMarkdown: 'Seeded story body.', images: {}, heroImage: hero },
    en: { locale: 'en', omitted: true, slug: '', title: '', excerpt: '', country: '', bodyMarkdown: '', images: {}, heroImage: { src: '', width: 0, height: 0, alt: '' } },
  })).translationKey;
  for (const [title, slug, date, lat] of [
    ['Alpine Lake', 'alpine-lake', '2026-02-01', 47.1], ['Coastal Walk', 'coastal-walk', '2026-03-01', 47.2],
    ['Desert Night', 'desert-night', '2026-04-01', 47.3], ['Estuary Light', 'estuary-light', '2026-05-01', 47.4],
  ] as const) await seed(title, slug, date, lat);
  // Incomplete on purpose: publishing it fails validation inside a bulk run.
  const forest = await seed('Forest Edge', 'forest-edge', '2026-06-01', 47.5, '');

  // ---- #713: one story's status, from the point read -----------------------
  const editorPath = `/admin/editor.html?tk=${studio.tk}`;
  // Every story read and write the editor makes; a body the browser discarded
  // because its page navigated away cannot be read and is not counted.
  const storyResponses: { method: string; path: string; publication: { availability: string; status?: string } }[] = [];
  page.on('response', async (response: Response) => {
    const url = new URL(response.url());
    if (url.origin !== studio.base || !/^\/posts\/[^/]+(\/publish)?$/.test(url.pathname) || !response.ok() || url.pathname === '/posts/bulk') return;
    const body = await response.json().catch(() => null);
    if (body) storyResponses.push({ method: response.request().method(), path: url.pathname, publication: body.publication });
  });
  const opened = page.waitForResponse(response => response.url() === `${studio.base}/posts/${studio.tk}` && response.request().method() === 'GET');
  await signIn(page, studio, editorPath);
  expect((await (await opened).json()).publication).toMatchObject({ availability: 'available', status: 'draft' });
  const state = page.locator('#publicationState');
  await expect(state).not.toBeEmpty();
  const draftState = await state.textContent();

  // Attach a GPX route so a later backup also has a route archive to list. This
  // fixture installs no basemap, so the preview map's basemap read answers 503.
  expected.current = (status, url) => status === 503 && url.pathname === '/map/basemap.pmtiles';
  await page.locator('#gpxRouteDetails > summary').click();
  await page.locator('#gpxImportOpen').click();
  await page.locator('#gpxFile').setInputFiles({ name: 'loop.gpx', mimeType: 'application/gpx+xml', buffer: Buffer.from(route) });
  const attach = page.locator('#gpxAttach');
  await expect(attach).toBeEnabled();
  const attached = page.waitForResponse(response => response.url() === `${studio.base}/posts/${studio.tk}/route` && response.request().method() === 'PUT');
  await attach.click();
  expect((await attached).status()).toBe(200);
  await expect(page.locator('#gpxRouteStatus')).not.toHaveText('No route attached');
  expected.current = undefined;

  const title = page.locator('#deTitle');
  await title.fill('Browser saved story');
  const saved = page.waitForResponse(response => response.url() === `${studio.base}/posts/${studio.tk}` && response.request().method() === 'PUT');
  await page.locator('#saveDraft').click();
  expect((await (await saved).json()).publication).toMatchObject({ availability: 'available', status: 'draft' });
  await expect(state).toHaveText(draftState!);
  await page.locator('#publishBtn').click();
  const published = page.waitForResponse(response => response.url() === `${studio.base}/posts/${studio.tk}/publish`, { timeout: 120_000 });
  await page.locator('#publishDialogConfirm').click();
  const publishBody = await (await published).json();
  expect(publishBody).toMatchObject({ published: true, build: { ok: true }, publication: { availability: 'available', status: 'published' } });
  await expect(state).not.toHaveText(draftState!);
  const liveState = await state.textContent();
  // Only the reloaded page's read: anything the old page still had in flight is discarded.
  let reloaded = false;
  page.once('framenavigated', () => { reloaded = true; });
  const reread = page.waitForResponse(response => reloaded && response.url() === `${studio.base}/posts/${studio.tk}` && response.request().method() === 'GET');
  await page.reload();
  expect((await (await reread).json()).publication).toMatchObject({ availability: 'available', status: 'published' });
  await expect(title).toHaveValue('Browser saved story');
  await expect(state).toHaveText(liveState!);
  expect(storyResponses.length).toBeGreaterThanOrEqual(4);
  for (const response of storyResponses) expect(response.publication.availability, `${response.method} ${response.path}`).toBe('available');

  // ---- #711: bulk results applied in one pass ------------------------------
  await page.goto(studio.base + '/admin/posts.html');
  const rows = page.locator('#postsList tr');
  await expect(rows).toHaveCount(6);
  const search = page.locator('#fSearch'), all = page.locator('#selectAll'), bar = page.locator('#bulkBar'), out = page.locator('#out');
  const select = (name: string) => page.getByRole('checkbox', { name: 'Select ' + name, exact: true });
  const edit = (name: string) => page.locator('#postsList .action-link', { hasText: 'Edit' }).and(page.getByRole('link', { name: 'Edit ' + name, exact: true }));
  const pill = (name: string) => rows.filter({ has: page.getByRole('link', { name: 'Edit ' + name, exact: true }) }).locator('.status-pill');
  const bulk = async (action: 'Publish' | 'Delete', count: number) => {
    const settled = await observeRows(page);
    await page.locator('#bulk' + action).focus();
    const response = page.waitForResponse(studio.base + '/posts/bulk', { timeout: 120_000 });
    await page.keyboard.press('Enter');
    if (action === 'Delete') {
      await page.locator('#adminConfirmTyped').fill('DELETE');
      await page.locator('#adminConfirmTyped').press('Enter');
    } else await page.locator('#adminConfirmOk').click();
    const body = await (await response).json();
    expect(body.results).toHaveLength(count);
    return { body, replaced: await settled() };
  };

  // A batch of one: full success, the bar goes and focus moves to the story.
  await search.fill('Alpine');
  await select('Alpine Lake').check();
  const one = await bulk('Publish', 1);
  expect(one.body).toMatchObject({ succeeded: 1, failed: 0, build: { ok: true } });
  await expect(edit('Alpine Lake')).toBeFocused();
  await expect(bar).toBeHidden();
  await expect(out).toHaveText(PUBLISHED_ONE);
  await expect(pill('Alpine Lake')).toHaveText(LIVE);

  // A batch of four, selected across filters, with one story that cannot publish.
  for (const name of ['Coastal', 'Desert', 'Estuary', 'Forest']) {
    await search.fill(name);
    await all.check();
  }
  await expect(page.locator('#bulkCount')).toHaveText(SELECTED_FOUR);
  const four = await bulk('Publish', 4);
  expect(four.body).toMatchObject({ succeeded: 3, failed: 1, build: { ok: true } });
  expect(four.body.results.filter((result: { ok: boolean }) => !result.ok)).toEqual([expect.objectContaining({ key: forest, ok: false })]);
  // The redraw budget does not grow with the batch.
  expect(one.replaced).toBeGreaterThan(0);
  expect(four.replaced).toBe(one.replaced);
  // The failed story stays selected, so the bar and its trigger keep the focus.
  await expect(page.locator('#bulkPublish')).toBeFocused();
  await expect(bar).toBeVisible();
  await expect(page.locator('#bulkCount')).toHaveText(SELECTED_ONE);
  await expect(select('Forest Edge')).toBeChecked();
  await expect(out).toHaveText(PUBLISHED_MIXED);
  await search.fill('');
  await expect(rows).toHaveCount(6);
  for (const name of ['Coastal Walk', 'Desert Night', 'Estuary Light']) {
    await expect(select(name)).not.toBeChecked();
    await expect(pill(name)).toHaveText(LIVE);
  }
  await expect(pill('Forest Edge')).toHaveText(DRAFT);

  // Phone width with a selection: nothing scrolls sideways; the bar is reachable by keyboard.
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await noHorizontalOverflow(page)).toBe(true);
  expect(await bar.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await select('Forest Edge').focus();
  await tabTo(page, page.locator('#bulkPublish'));
  await tabTo(page, page.locator('#bulkDelete'));
  await page.screenshot({ path: info.outputPath('posts-selection-390.png') });
  await page.setViewportSize({ width: 1440, height: 1000 });

  // Delete the failed story and one published neighbour; focus goes to the next remaining row.
  await select('Estuary Light').check();
  const order = await page.locator('#postsList .post-title-link').evaluateAll(links => links.map(link => link.textContent ?? ''));
  const removed = ['Forest Edge', 'Estuary Light'];
  const first = order.findIndex(name => removed.includes(name));
  const next = order.slice(first + 1).find(name => !removed.includes(name)) ?? order.slice(0, first).reverse().find(name => !removed.includes(name));
  const deleted = await bulk('Delete', 2);
  expect(deleted.body).toMatchObject({ succeeded: 2, failed: 0, build: { ok: true } });
  await expect(edit(next!)).toBeFocused();
  await expect(bar).toBeHidden();
  await expect(out).toHaveText(new RegExp('^Delete in the CMS: 2 succeeded, 0 failed\\.' + rebuilt + '$'));
  await expect(rows).toHaveCount(4);
  expect(await page.locator('#postsList .post-title-link').evaluateAll(links => links.map(link => link.textContent))).toEqual(order.filter(name => !removed.includes(name)));
  for (const name of ['Browser saved story', 'Alpine Lake', 'Coastal Walk', 'Desert Night']) await expect(pill(name)).toHaveText(LIVE);
  expect((await studio.pool.query("SELECT title FROM posts WHERE locale='de' AND status='published' ORDER BY date")).rows.map(row => row.title))
    .toEqual(['Browser saved story', 'Alpine Lake', 'Coastal Walk', 'Desert Night']);

  // ---- #712: the Journeys list ---------------------------------------------
  await page.goto(studio.base + '/admin/journey-editor.html');
  await page.locator('#journey-de-title').fill('Northern loop');
  await page.locator('#journey-de-intro').fill('Two lakes and a coast.');
  await page.getByRole('button', { name: 'Choose from library' }).click();
  await page.getByRole('option', { name: /Mountain/ }).click();
  await page.getByRole('button', { name: 'Use this photo' }).click();
  await page.locator('#journey-de-alt').fill('A mountain');
  for (const name of ['Alpine Lake', 'Coastal Walk']) {
    await page.getByRole('combobox', { name: 'Choose a story' }).click();
    await page.getByRole('option', { name: new RegExp('^' + name) }).click();
    await page.locator('#journeyAdd').click();
  }
  await page.locator('#journeySave').click();
  await expect(page.locator('#journeyStatus')).toContainText('Draft saved');
  const journeyPublished = page.waitForResponse(response => /\/journey-admin\/[^/]+\/publish$/.test(response.url()), { timeout: 120_000 });
  await page.locator('#journeyPublish').click();
  await page.locator('#publishDialogConfirm').click();
  expect(await (await journeyPublished).json()).toMatchObject({ saved: { status: 'published', de: { title: 'Northern loop' } }, build: { ok: true } });
  await page.goto(studio.base + '/admin/journey-editor.html');
  await page.locator('#journey-de-title').fill('Southern draft');
  await page.locator('#journeySave').click();
  await expect(page.locator('#journeyStatus')).toContainText('Draft saved');

  const listed = page.waitForResponse(studio.base + '/journey-admin');
  await page.goto(studio.base + '/admin/journeys.html');
  const { journeys } = await (await listed).json();
  expect(journeys.map((journey: { titles: { de: string }; status: string; memberCount: number; live: { de: boolean } }) =>
    [journey.titles.de, journey.status, journey.memberCount, journey.live.de])).toEqual([
    ['Southern draft', 'draft', 0, false],
    ['Northern loop', 'published', 2, true],
  ]);
  const journeyRows = page.locator('#journeyList .journey-row');
  await expect(journeyRows).toHaveCount(2);
  await expect(journeyRows.locator('.journey-row__title a')).toHaveText(['Southern draft', 'Northern loop']);
  await expect(journeyRows.locator('.status-pill')).toHaveText(['Draft', 'Published']);
  // A published journey with a live member has no "currently ineligible" note.
  await expect(journeyRows.nth(1)).not.toContainText('Currently ineligible');
  await expect(journeyRows.locator('.journey-row__count')).toHaveText(['Stories: 0', 'Stories: 2']);

  // ---- #728: the backup listing stays the same across reads ----------------
  const backups = () => page.waitForResponse(response => response.url() === studio.base + '/backups' && response.request().method() === 'GET');
  let loaded = backups();
  await page.goto(studio.base + '/admin/settings.html#site');
  const before = await (await loaded).json();
  const backupNow = page.locator('#backupNow');
  await backupNow.focus();
  const ran = page.waitForResponse(response => response.url() === studio.base + '/backups' && response.request().method() === 'POST', { timeout: 120_000 });
  loaded = backups();
  await page.keyboard.press('Enter');
  expect((await ran).ok()).toBe(true);
  const after = await (await loaded).json();
  const added = after.files.filter((file: { name: string }) => !before.files.some((old: { name: string }) => old.name === file.name));
  expect(added).toHaveLength(1);
  expect(after.routeArchives.length).toBeGreaterThan(0);
  await expect(backupNow).toBeFocused();
  const listing = { files: after.files, imageArchives: after.imageArchives, routeArchives: after.routeArchives };
  const shown = await page.locator('#backupFiles, #imageArchives, #routeArchives').allTextContents();
  expect(shown.join(' ')).toContain(added[0].name);
  // Deliberate wait, tied to the manifest index's two-second rule: a dump read
  // within two seconds of its change time is read again on the next call. Past
  // that, the first view below records a trusted entry and the later views are
  // served from the index instead of decoding the dumps again.
  await delay(2_200);
  for (let view = 1; view <= 3; view++) {
    loaded = backups();
    await page.reload();
    const again = await (await loaded).json();
    expect({ files: again.files, imageArchives: again.imageArchives, routeArchives: again.routeArchives }, `view ${view}`).toEqual(listing);
    expect(again.state.lastError ?? null).toBeNull();
    await expect(page.locator('#backupFiles')).toContainText(added[0].name);
    for (const archive of listing.routeArchives) await expect(page.locator('#routeArchives')).toContainText(archive.name);
    expect(await page.locator('#backupFiles, #imageArchives, #routeArchives').allTextContents()).toEqual(shown);
    await expect(page.locator('#backupStatus')).toContainText('The last backup succeeded at');
  }

  // ---- #714, #715: the served site ------------------------------------------
  // The story's route map and the overview map ask for a basemap this fixture
  // does not install (404). Nothing else on the served site may fail.
  const basemap: Expected = (status, url) => status === 404 && url.pathname === '/map/basemap.pmtiles';
  expected.current = basemap;
  const header = (target: Page) => target.locator('header nav').first().getByRole('link');
  await page.goto(studio.base + '/');
  const current = page.locator('header nav a[aria-current="page"]');
  await expect(current).toHaveCount(1);
  // The stories builtin (`/#stories`) is the home page's own link.
  await expect(current).toHaveAttribute('href', '/#stories');
  await expect(current).toHaveText('Reiseberichte');
  const navHrefs = await header(page).evaluateAll(links => links.map(link => link.getAttribute('href')));
  await page.goto(studio.base + '/browser-story/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Browser saved story');
  await expect(page.locator('header nav a[aria-current]')).toHaveCount(0);
  expect(await header(page).evaluateAll(links => links.map(link => link.getAttribute('href')))).toEqual(navHrefs);

  expected.current = (status, url) => basemap(status, url) || (status === 404 && url.pathname === '/no-such-page/');
  const missing = await page.goto(studio.base + '/no-such-page/');
  expect(missing?.status()).toBe(404);
  expected.current = basemap;
  expect(await header(page).evaluateAll(links => links.map(link => link.getAttribute('href')))).toEqual(navHrefs);
  await expect(page.locator('header nav a[aria-current]')).toHaveCount(0);

  const mapHref = navHrefs.find(href => href !== null && /karte|map/.test(href));
  expect(mapHref).toBeDefined();
  await page.goto(studio.base + mapHref!);
  await expect(page.locator('header nav a[aria-current="page"]')).toHaveAttribute('href', mapHref!);
  const geojson: { features: { properties: { number: number } }[] } = JSON.parse(await page.locator('#map').getAttribute('data-geojson') ?? '{}');
  const pins = geojson.features.map(pin => pin.properties.number);
  expect(pins).toEqual([4, 3, 2, 1]);
  // Each ledger row carries its pin's index and number; the oldest story is N°01.
  const ledger = await page.locator('[data-map-entry]').evaluateAll(entries => entries.map(entry => ({
    index: Number(entry.getAttribute('data-pin-index')), label: entry.querySelector('button')?.textContent?.trim(), title: entry.querySelector('a')?.textContent?.trim(),
  })));
  expect(ledger.toSorted((a, b) => a.index - b.index)).toEqual([
    { index: 0, label: 'N°04', title: 'Desert Night' },
    { index: 1, label: 'N°03', title: 'Coastal Walk' },
    { index: 2, label: 'N°02', title: 'Alpine Lake' },
    { index: 3, label: 'N°01', title: 'Browser saved story' },
  ]);
  await page.screenshot({ path: info.outputPath('map.png'), fullPage: true });
});
