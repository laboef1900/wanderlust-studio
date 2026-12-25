import { expect, test, type Page } from '@playwright/test';
import { startProvider, type LocalProvider } from './editor-ai-provider.js';
import { startStudio, type StudioFixture } from './fixture.js';

let studio: StudioFixture, provider: LocalProvider;
const baseUrl = (name: 'first' | 'second') => `${provider.origin}/${name}/v1`;
async function destination(page: Page, name: 'first' | 'second') {
  const response = await page.request.put(`${studio.base}/ai-providers/lm-studio`, {
    headers: { origin: studio.base }, data: { baseUrl: baseUrl(name) },
  });
  expect(response.status()).toBe(200);
}

test.beforeEach(async ({ page }) => {
  studio = await startStudio();
  provider = await startProvider(studio.base);
  expect((await studio.pool.query('SHOW server_version_num')).rows[0].server_version_num).toMatch(/^18\d{4}$/);
  await studio.pool.query("UPDATE site_language SET enabled_locales=ARRAY['de','en']");
  await studio.pool.query(`UPDATE posts SET omitted=false, title='Other locale', excerpt='Other excerpt',
    slug='other-story', country='Germany', body_markdown='Other manuscript.' WHERE translation_key=$1 AND locale='en'`, [studio.tk]);
  const allowed = [studio.base, studio.imageBase, provider.origin];
  await page.context().route(url => !allowed.includes(url.origin) || url.pathname.endsWith('/publish'), route => {
    provider.violations.push('Forbidden browser destination: ' + new URL(route.request().url()).pathname);
    return route.abort();
  });
  const editor = `/admin/editor.html?tk=${studio.tk}`;
  await page.goto(`${studio.base}/login?next=${encodeURIComponent(editor)}`);
  await page.getByLabel('Username', { exact: true }).fill(studio.username);
  await page.getByLabel('Password', { exact: true }).fill(studio.password);
  await page.getByLabel('Password', { exact: true }).press('Enter');
  await expect(page).toHaveURL(studio.base + editor);
  await expect(page.locator('#deTitle')).toHaveValue('Browser fixture');
  await destination(page, 'first');
});
test.afterEach(async () => {
  try { await provider?.close(); } finally { await studio?.close(); }
});

// Include both locales, shared data, images, slugs, IDs, publication state and save receipts.
const rows = async () => (await studio.pool.query('SELECT to_jsonb(p) AS row FROM posts p WHERE translation_key=$1 ORDER BY locale', [studio.tk])).rows.map(r => r.row);
const revisionCount = async () => (await studio.pool.query('SELECT id FROM post_revisions WHERE translation_key=$1', [studio.tk])).rowCount;
const manuscript = (page: Page, locale: string) => page.locator(`#${locale}MarkdownBody .CodeMirror`).evaluate(node =>
  (node as HTMLElement & { CodeMirror: { getValue(): string } }).CodeMirror.getValue());
async function fields(page: Page) {
  return Promise.all(['de', 'en'].map(async locale => ({ title: await page.locator(`#${locale}Title`).inputValue(),
    excerpt: await page.locator(`#${locale}Excerpt`).inputValue(), markdown: await manuscript(page, locale) })));
}
function monitor(page: Page) {
  const errors: string[] = [], aborted: string[] = [], http: number[] = [], writes: string[] = [], localInputs: string[] = [];
  const context = page.context();
  context.on('weberror', e => errors.push(e.error().name));
  context.on('console', msg => {
    if (msg.type() !== 'error' && msg.type() !== 'warning') return;
    if (msg.location().url.startsWith(provider.origin + '/') && /Failed to load resource.*503/.test(msg.text())) return;
    errors.push(msg.type() + ': ' + msg.text());
  });
  context.on('request', req => {
    const url = new URL(req.url());
    if (url.origin === studio.base && req.method() !== 'GET') {
      localInputs.push(req.postData() || '');
      if (/^\/posts(?:\/|$)/.test(url.pathname)) writes.push(`${req.method()} ${url.pathname}`);
    }
  });
  context.on('requestfailed', req => {
    const url = new URL(req.url()), why = req.failure()?.errorText;
    if (url.origin === provider.origin && why === 'net::ERR_ABORTED') aborted.push(url.pathname);
    else errors.push(`Failed ${url.pathname}: ${why}`);
  });
  context.on('response', res => {
    if (res.status() < 400) return;
    if (new URL(res.url()).origin === provider.origin) http.push(res.status());
    else errors.push(`HTTP ${res.status()} ${new URL(res.url()).pathname}`);
  });
  return { writes, localInputs, check(expectedAborts: number, statuses: number[]) {
    console.log(JSON.stringify({ providerRequests: provider.calls.length, cancelledRequests: aborted, providerErrors: http, unexpected: errors, draftWrites: writes.length }));
    expect(aborted).toHaveLength(expectedAborts);
    expect(http).toEqual(statuses);
    expect([...errors, ...provider.violations]).toEqual([]);
  } };
}

// Delay only the browser's actual backend request; never fulfill or substitute its response.
async function hold(page: Page, path: string) {
  const release = Promise.withResolvers<void>();
  await page.route(studio.base + path, async route => { await release.promise; await route.continue(); }, { times: 1 });
  return release.resolve;
}

test('translation exposes preparation, live inference and validation; abort, reopen and error leave both drafts intact', async ({ page }, info) => {
  const net = monitor(page), before = await rows(), original = await fields(page);
  const trigger = page.locator('#translateArticle'), run = page.locator('#translationRun'), spinner = page.locator('#translationRunSpinner');
  const content = page.locator('#translationContent'), status = page.locator('#translationStatus'), dialog = page.locator('#articleTranslationDialog');
  const open = async () => {
    await trigger.press('Enter');
    await expect(run).toBeEnabled();
    await expect(page.locator('#translationDestination')).toContainText(baseUrl('first'));
    await expect(spinner).toBeHidden();
  };
  await open();
  expect(provider.calls).toHaveLength(0);
  const releasePrepare = await hold(page, '/translation/prepare');
  const started = Date.now();
  try {
    await run.press('Enter');
    await expect(status).toContainText('No model has been contacted');
    await expect(content).toHaveAttribute('aria-busy', 'true');
    await expect(run).toBeDisabled();
    await expect(spinner).toBeVisible();
    expect(provider.calls).toHaveLength(0);
  } finally { releasePrepare(); }
  const first = await provider.call(1);
  await expect(status).toContainText('Translating to English');
  await expect(status).toHaveAttribute('aria-live', 'polite');
  expect(await status.evaluate(n => n.closest('[aria-busy="true"]') === null)).toBe(true);
  await expect(trigger).toHaveAttribute('aria-label', 'Translate with AI (in progress)');
  await expect(trigger.locator('.review-spinner')).toBeVisible();
  await expect(page.locator('#translationClose')).toBeFocused();
  await dialog.screenshot({ path: info.outputPath('desktop-active-translation.png') });
  console.log(JSON.stringify({ approvedAt: started, receivedAt: first.receivedAt, activeObservedAt: Date.now() }));
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAccessibleName('Translate with AI');
  await expect(page.locator('#actionStatus')).toContainText(/translation cancelled/i);
  await expect.poll(() => first.disconnected).toBe(true);

  await page.setViewportSize({ width: 320, height: 800 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open();
  const phoneControls = () => page.locator('#tabbtn-de, #tabbtn-en, #translateArticle').evaluateAll(nodes => nodes.map(n => {
    const r = n.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  }));
  const idle = await phoneControls();
  await run.press('Enter');
  const second = await provider.call(2);
  for (const indicator of [spinner, trigger.locator('.review-spinner')]) {
    await expect(indicator).toBeVisible();
    await expect(indicator).toHaveCSS('animation-name', 'none');
  }
  await dialog.screenshot({ path: info.outputPath('phone-reduced-motion-translation.png') });
  const active = await phoneControls();
  expect(active).toHaveLength(3);
  expect(active.slice(0, 2)).toEqual(idle.slice(0, 2));
  for (const [i, control] of active.entries()) {
    expect(control.left).toBeGreaterThanOrEqual(0);
    expect(control.right).toBeLessThanOrEqual(320);
    for (const other of active.slice(0, i)) {
      expect(control.left >= other.right || control.right <= other.left || control.top >= other.bottom || control.bottom <= other.top).toBe(true);
    }
  }
  second.reply('provider diagnostic not meant for the author', 503);
  await expect(status).toContainText('Translation could not complete');
  await expect(spinner).toBeHidden();
  await expect(content).toHaveAttribute('aria-busy', 'false');
  await expect(run).toBeFocused();
  await page.keyboard.press('Escape');
  await open();
  await run.press('Enter');
  const third = await provider.call(3);
  const releaseValidate = await hold(page, '/translation/validate');
  try {
    const slots = third.input.slots as { id: string; text: string }[];
    expect(third.input).toMatchObject({ sourceLocale: 'de', targetLocale: 'en' });
    third.reply(JSON.stringify({ translations: slots.map(s => ({ id: s.id, text: 'Translated ' + s.text })) }));
    await expect(status).toContainText('Checking the translation');
    await expect(content).toHaveAttribute('aria-busy', 'true');
    await expect(spinner).toBeVisible();
  } finally { releaseValidate(); }
  await expect(page.locator('#translationTitle')).toHaveValue('Translated Browser fixture');
  await expect(page.locator('#translationApply')).toBeDisabled();
  await expect(spinner).toBeHidden();
  await expect(content).toHaveAttribute('aria-busy', 'false');
  expect(await fields(page)).toEqual(original);
  const translated = {
    title: await page.locator('#translationTitle').inputValue(), excerpt: await page.locator('#translationExcerpt').inputValue(),
    markdown: await page.locator('#translationBody').inputValue(),
  };
  await page.locator('#translationReplace').check();
  await page.locator('#translationApply').press('Enter');
  expect(await fields(page)).toEqual([original[0], translated]);
  expect(await rows()).toEqual(before);
  await page.locator('#translationUndo').press('Enter');
  expect(await fields(page)).toEqual(original);
  expect(await rows()).toEqual(before);
  expect(await revisionCount()).toBe(0);
  expect(net.writes).toEqual([]);
  net.check(1, [503]);
});

test('translation discloses which image description will be cleared before consent', async ({ page }) => {
  const photo = (await rows())[0].hero_image;
  for (const [locale, heroAlt, titleAlt] of [['de', ' ', ''], ['en', 'Owner description', '']]) {
    await studio.pool.query('UPDATE posts SET hero_image=$1, title_image=$2 WHERE translation_key=$3 AND locale=$4',
      [{ ...photo, alt: heroAlt }, { ...photo, alt: titleAlt }, studio.tk, locale]);
  }
  await page.reload();
  await expect(page.locator('#enHeroAlt')).toHaveValue('Owner description');
  await page.locator('#translateArticle').press('Enter');
  await expect(page.locator('#translationDestination')).toContainText(baseUrl('first'));
  await page.locator('#translationRun').press('Enter');
  const call = await provider.call(1);
  call.reply(JSON.stringify({ translations: call.input.slots }));
  const descriptions = page.locator('#translationDetails dd span');
  await expect(descriptions).toHaveText(['None — the existing value will be removed.', 'None']);
  await expect(page.locator('#translationApply')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(page.locator('#enHeroAlt')).toHaveValue('Owner description');
});

test('translation reviews copied photos and details, then saves and reopens only the target draft', async ({ page }, info) => {
  const facts = { Dauer: '4 Tage', Strecke: 'Fast 15 km', Bevölkerung: '2′320′898', Lage: '+47.1234, -11.5678',
    'Route: Nord': 'Gesperrt', Route: 'Nord: Gesperrt' };
  await studio.pool.query(`UPDATE posts SET title_image = hero_image || $2::jsonb, key_facts=$3,
    hero_image = hero_image || $4::jsonb WHERE translation_key=$1 AND locale='de'`, [studio.tk,
    { alt: 'Gipfel aus "berg.jpg"', focus: { x: 72, y: 31 } }, facts, { alt: 'Am Berg', focus: { x: 15, y: 89 } }]);
  await studio.pool.query(`UPDATE posts SET title='', excerpt='', body_markdown='', country='France', key_facts='{"Owner":"Draft"}' WHERE translation_key=$1 AND locale='en'`, [studio.tk]);
  await page.reload();
  await expect(page.locator('#deTitleImageAlt')).toHaveValue('Gipfel aus "berg.jpg"');
  const guidance = page.locator('#countryCoordinatesStatus');
  await expect(guidance).toContainText('different countries');
  const net = monitor(page), before = await rows();
  const translations: Record<string, string> = { 'Browser fixture': 'Mountain diary', 'A browser smoke story.': 'An expedition.',
    'Original story body.': 'The mountain towered above us.', Deutschland: 'Germany', 'Am Berg': 'At the mountain',
    'Gipfel aus': 'Summit from', Dauer: 'Duration', Strecke: 'Distance', Fast: 'Almost', Bevölkerung: 'Population', Lage: 'Location',
    'Route: Nord': 'Route: North', Route: 'Route', Gesperrt: 'Closed', 'Nord: Gesperrt': 'North: Closed' };
  async function review(index: number) {
    await page.locator('#translateArticle').press('Enter');
    await expect(page.locator('#translationRun')).toBeEnabled();
    await page.locator('#translationRun').press('Enter');
    const call = await provider.call(index);
    const slots = call.input.slots as { id: string; text: string }[];
    expect(Object.keys(call.input).sort()).toEqual(['slots', 'sourceLocale', 'targetLocale']);
    expect(slots.map(s => s.text).sort()).toEqual(Object.keys(translations).sort());
    call.reply(JSON.stringify({ translations: slots.map(s => ({ id: s.id, text: translations[s.text] })) }));
    const review = page.locator('#translationDetails');
    await expect(review.locator('dd span[lang=en]')).toHaveText(['At the mountain', 'Summit from "berg.jpg"']);
    await expect(review.locator('dd[lang=en]').first()).toHaveText('Germany');
    for (const [label, value] of [['Distance', 'Almost 15 km'], ['Route: North', 'Closed'], ['Route', 'North: Closed']] as const) {
      const item = review.getByRole('listitem').filter({ has: page.getByText(label, { exact: true }) });
      await expect(item.getByRole('term')).toHaveText(['Label', 'Value']);
      await expect(item.getByRole('definition')).toHaveText([label, value]);
    }
    await expect(review.locator('dt[lang], dd:has(span)[lang]')).toHaveCount(0);
    await expect(page.locator('#translationApply')).toBeDisabled();
    await expect(page.locator('#translationReplace')).not.toBeChecked();
  }
  await review(1);
  await page.keyboard.press('Escape');
  expect(await rows()).toEqual(before);
  await review(2);
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const preview = page.locator('#translationDetails');
    await preview.scrollIntoViewIfNeeded();
    expect(await page.locator('#articleTranslationDialog').evaluate(n => n.scrollWidth <= n.clientWidth)).toBe(true);
    await page.locator('#articleTranslationDialog').screenshot({ path: info.outputPath(`translation-details-${width}.png`) });
  }
  await page.locator('#translationReplace').check();
  // A real DOM setter fails after country and fact controls have changed. Both
  // manuscript engines and the metadata controls must still show the old draft.
  await page.locator('#enHeroAlt').evaluate(el => {
    Object.defineProperty(el, 'value', { configurable: true, get() { return ''; },
      set() { Reflect.deleteProperty(el, 'value'); throw Error('Injected field failure'); } });
  });
  await page.locator('#translationApply').press('Enter');
  await expect(page.locator('#translationStatus')).toContainText('restored');
  await expect(page.locator('#enCountry')).toHaveValue('France');
  await expect(guidance).toContainText('different countries');
  await expect(page.locator('#enKeyFactsList .keyfact-label')).toHaveValue('Owner');
  expect(await manuscript(page, 'en')).toBe('');
  expect(await rows()).toEqual(before);
  await page.locator('#translationApply').press('Enter');
  await expect(page.locator('#enCountry')).toHaveValue('Germany');
  await expect(guidance).not.toContainText('different countries');
  expect(await rows()).toEqual(before);
  expect(net.writes).toEqual([]);
  await page.locator('#saveDraft').press('Enter');
  await expect(page.locator('#draftSaveState')).toContainText('Draft saved at');
  // The save also refreshes revisions and the audit; allow those requests to finish before navigation.
  await page.waitForLoadState('networkidle');
  await page.reload();
  await expect(page.locator('#deTitle')).toHaveValue('Browser fixture');
  await page.locator('#tabbtn-en').press('Enter');
  await expect(page.locator('#enTitle')).toHaveValue('Mountain diary');
  await expect(page.locator('#enHeroAlt')).toHaveValue('At the mountain');
  await expect(page.locator('#enTitleImageAlt')).toHaveValue('Summit from "berg.jpg"');
  const after = await rows();
  for (const [i, row] of after.entries()) {
    expect(row).toEqual({ ...before[i], ...(row.locale === 'en' ? {
      title: 'Mountain diary', excerpt: 'An expedition.', body_markdown: 'The mountain towered above us&#46;', country: 'Germany',
      hero_image: { ...before[0].hero_image, alt: 'At the mountain' },
      title_image: { ...before[0].title_image, alt: 'Summit from "berg.jpg"' },
      key_facts: { Duration: '4 Tage', Distance: 'Almost 15 km', Population: '2′320′898', Location: '+47.1234, -11.5678',
        'Route: North': 'Closed', Route: 'North: Closed' },
    } : {}), updated_at: expect.any(String), last_save_id: expect.any(String), last_save_by: expect.any(String) });
  }
  expect(await revisionCount()).toBe(1);
  expect(net.writes).toEqual([`PUT /posts/${studio.tk}`]);
  net.check(0, []);
});

const aspect = 'Verified station access', fact = 'Der Zugang liegt im Norden.', notes = 'Der Weg ist kurz.';
const findings = {
  title: { status: 'warn', critique: 'Name the station.', suggestions: ['Am Bahnhof'] },
  excerpt: { status: 'pass', critique: 'Clear.', suggestedExcerpt: 'Der kurze Weg zum Zug.' },
  headings: { status: 'pass', critique: 'Clear.' },
  practicalDetails: { status: 'warn', critique: 'Add access details.', missingAspects: [aspect] },
  altText: { status: 'pass', critique: 'Described.', missingImages: [] },
  internalLinks: { status: 'info', linkOpportunities: [] },
};

test('separate multi-turn questions from facts, redisclose before sending history, preview then explicitly apply and save only the DE body', async ({ page }, info) => {
  const net = monitor(page), before = await rows(), original = await fields(page);
  const q1 = 'Conversation-only question one?', q2 = 'Conversation-only question two?', q3 = 'Unsaved third question?';
  const reply1 = '<b>Literal reply</b> ' + 'Q'.repeat(400), reply2 = 'Conversation-only second reply.';
  const updated = `${original[0]!.markdown}\n\n${fact} ${notes}`;
  const question = page.locator('#reviewQuestion'), ask = page.locator('#reviewAsk'), cancel = page.locator('#reviewCancelAsk');
  const log = page.getByRole('log'), askStatus = page.locator('#reviewAskStatus'), update = page.getByRole('button', { name: 'Update article with AI' });
  const menu = page.locator('#editorActionsMenu summary'), follow = page.locator('#reviewFollowUp');
  await menu.press('Enter');
  await page.locator('#reviewStory').press('Enter');
  await expect(page.locator('#reviewDestination')).toContainText(baseUrl('first'));
  await page.locator('#runReview').press('Enter');
  (await provider.call(1)).reply(JSON.stringify(findings));
  await expect(page.locator('#reviewSemantic article')).toHaveCount(6);
  await expect(follow).toBeVisible();
  await expect(ask).toHaveAccessibleDescription(/earlier questions and replies.*Charges may apply/);
  await page.getByLabel(aspect).fill(fact);
  await page.getByLabel('Other verified facts for the article (optional)').fill(notes);
  await question.fill(q1);
  await question.press('Tab');
  await expect(ask).toBeFocused();
  await page.keyboard.press('Enter');
  const first = await provider.call(2);
  const story = { locale: 'de', ...original[0] };
  expect(first.input).toEqual({ story, findings, history: [], question: q1 });
  expect(first.payload).not.toHaveProperty('tools');
  expect(first.payload).not.toHaveProperty('response_format');
  first.reply(reply1);
  await expect(log.locator('dd')).toHaveText([q1, reply1]);
  await expect(log.locator('b,a')).toHaveCount(0);
  await expect(question).toBeFocused();
  await page.setViewportSize({ width: 320, height: 800 });
  await log.scrollIntoViewIfNeeded();
  for (const node of [log, follow, page.locator('.story-review__body'), page.locator('#storyReviewDialog')]) {
    expect(await node.evaluate(n => n.scrollWidth <= n.clientWidth)).toBe(true);
  }
  await page.screenshot({ path: info.outputPath('phone-follow-up.png') });

  await question.fill(q2);
  await destination(page, 'second');
  await ask.press('Enter');
  await expect(askStatus).toContainText('Nothing was sent');
  await expect(ask).toHaveAccessibleDescription(new RegExp('/second/v1'));
  expect(provider.calls).toHaveLength(2);
  await expect(question).toHaveValue(q2);
  await ask.press('Enter');
  const second = await provider.call(3);
  expect(second.path).toBe('/second/v1/chat/completions');
  expect(second.input).toEqual({ story, findings, history: [{ question: q1, reply: reply1 }], question: q2 });
  second.reply(reply2);
  await expect(log.locator('dd')).toHaveText([q1, reply1, q2, reply2]);
  await question.fill(q3);
  await ask.press('Enter');
  (await provider.call(4)).reply('', 503);
  await expect(askStatus).toContainText('No reply received');
  await expect(question).toHaveValue(q3);
  await ask.press('Enter');
  const pending = await provider.call(5);
  await expect(update).toBeDisabled();
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => pending.disconnected).toBe(true);
  await expect(askStatus).toContainText('Question cancelled');
  await expect(question).toBeFocused();
  await expect(question).toHaveValue(q3);
  await expect(log.locator('dd')).toHaveText([q1, reply1, q2, reply2]);
  await expect(page.getByLabel(aspect)).toHaveValue(fact);
  expect(await fields(page)).toEqual(original);
  expect(await rows()).toEqual(before);
  const markers = [q1, q2, q3, reply1, reply2];
  const storage = () => page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  const pendingStorage = await storage();
  for (const marker of markers) expect(pendingStorage).not.toContain(marker);

  // Update has its own earlier disclosure; accepting Ask is not consent to send facts.
  await update.press('Enter');
  await expect(update).toHaveAccessibleDescription(/\/second\/v1/);
  expect(provider.calls).toHaveLength(5);
  await update.press('Enter');
  const abandoned = await provider.call(6);
  await expect(ask).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel update' }).press('Enter');
  await ask.press('Enter');
  const newer = await provider.call(7);
  await expect.poll(() => abandoned.disconnected).toBe(true);
  await expect(update).toBeDisabled();
  await expect(page.locator('.review-update-preview__body')).toHaveCount(0);
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => newer.disconnected).toBe(true);
  await expect(question).toHaveValue(q3);
  await expect(page.getByLabel(aspect)).toHaveValue(fact);
  await expect(log.locator('dd')).toHaveText([q1, reply1, q2, reply2]);
  await update.press('Enter');
  const factual = await provider.call(8);
  expect(factual.input).toEqual({ ...story, practicalDetails: [{ aspect, answer: fact }], additionalNotes: notes });
  factual.reply(JSON.stringify({ markdown: updated }));
  await expect(page.locator('.review-update-preview__body')).toHaveValue(updated);
  await expect(page.locator('.review-update-diff')).toContainText(fact);
  expect(await fields(page)).toEqual(original);
  await page.locator('[data-review-action="applyMarkdown"]').press('Enter');
  await expect(follow).toBeHidden();
  await expect(log.locator('dd')).toHaveCount(0);
  expect(await fields(page)).toEqual([{ ...original[0], markdown: updated }, original[1]]);
  expect(await rows()).toEqual(before);
  expect(await revisionCount()).toBe(0);
  expect(net.writes).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  await page.locator('#saveDraft').press('Enter');
  await expect(page.locator('#draftSaveState')).toContainText('Draft saved at');
  await page.reload();
  await expect(page.locator('#deTitle')).toHaveValue(original[0]!.title);
  expect(await fields(page)).toEqual([{ ...original[0], markdown: updated }, original[1]]);
  await page.locator('#tabbtn-en').press('Enter');
  await expect(page.locator('#enTitle')).toBeVisible();
  await expect(page.locator('#enTitle')).toHaveValue(original[1]!.title);
  expect(await revisionCount()).toBe(1);
  // Save necessarily advances both rows' paired concurrency token and write receipt. No other exceptions.
  const after = await rows();
  expect(after).toHaveLength(2);
  for (const [index, row] of after.entries()) {
    expect(row).toEqual({ ...before[index], ...(row.locale === 'de' ? { body_markdown: updated } : {}),
      updated_at: expect.any(String), last_save_id: expect.any(String), last_save_by: expect.any(String) });
  }
  const persisted = JSON.stringify([after, net.localInputs, await storage()]);
  for (const marker of markers) expect(persisted).not.toContain(marker);
  expect(net.writes).toEqual([`PUT /posts/${studio.tk}`]);
  net.check(3, [503]);
});
