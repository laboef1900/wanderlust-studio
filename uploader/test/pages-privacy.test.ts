import { describe, expect, it } from 'vitest';
import { memoryLanguageStore } from '../src/language.js';
import { memoryPageStore, type PageError, type PagePair, type StoredPagePair } from '../src/pages.js';

const TEMPLATE = 'Operated by {{controller_name}}.';
const content = (locale: 'de' | 'en', bodyMarkdown = 'Plain text.', title = 'Privacy') =>
  ({ locale, title, bodyMarkdown, images: {}, slug: locale === 'de' ? 'datenschutz' : 'privacy' });
const privacy = (de = 'Plain text.', en = 'Plain text.'): PagePair => ({ key: 'privacy', de: content('de', de), en: content('en', en) });
const fixture = (config?: { primary: 'de' | 'en'; locales: ('de' | 'en')[] }) => {
  const language = memoryLanguageStore(config);
  return { language, pages: memoryPageStore(language, { imageOrigin: 'https://images.test' }) };
};
/** What `get` returns: a save's transient gallery diagnostics are never stored. */
const stored = ({ galleryWarnings: _warnings, ...rest }: StoredPagePair & { galleryWarnings?: unknown }) => rest;
const refusal = (locale: 'de' | 'en', field: string, line: number) => ({
  code: 'privacy_unresolved', locale, message: `${locale.toUpperCase()}: Replace the placeholder in the ${field}, line ${line}, before publishing.`,
});

describe('Privacy publication guard', () => {
  it('keeps unresolved markers saveable as a draft and refuses to publish them without disclosing the text', async () => {
    const { pages } = fixture();
    const draft = await pages.save(privacy('Intro\n\n{{#statistics}}', TEMPLATE));
    expect(draft.status).toBe('draft');
    const error = await pages.publish('privacy', draft.updatedAt!).catch((e: PageError) => e);
    expect(error).toMatchObject(refusal('de', 'body', 3));
    expect((error as PageError).message).not.toContain('statistics');
    expect(await pages.get('privacy')).toEqual(stored(draft));
    expect(await pages.listRevisions('privacy')).toEqual([]);
  });

  it('names the heading, then the first affected locale in order', async () => {
    const { pages } = fixture();
    await pages.save({ key: 'privacy', de: content('de', 'ok', 'Datenschutz [SITE_NAME]'), en: content('en', TEMPLATE) });
    await expect(pages.publish('privacy')).rejects.toMatchObject(refusal('de', 'heading', 1));
    await pages.save({ key: 'privacy', de: content('de') });
    await expect(pages.publish('privacy')).rejects.toMatchObject(refusal('en', 'body', 1));
  });

  it('allows a resolved page with real links, including uppercase labels and references', async () => {
    const { pages } = fixture();
    const body = 'See the [FAQ](/faq), the [FAQ][help] and [PDF].\n\n[help]: /faq\n[PDF]: /a.pdf';
    await pages.save(privacy(body, body));
    expect((await pages.publish('privacy')).status).toBe('published');
  });

  it('applies to live saves and keeps the stored page, history and live state unchanged on refusal', async () => {
    const { pages } = fixture();
    const first = await pages.save(privacy());
    const live = await pages.publish('privacy', first.updatedAt!);
    const revisions = await pages.listRevisions('privacy');
    await expect(pages.save(privacy('[CITY]'), live.updatedAt!)).rejects.toMatchObject(refusal('de', 'body', 1));
    await expect(pages.save({ key: 'privacy', en: content('en', 'a\n{{site_name}}') }, live.updatedAt!)).rejects.toMatchObject(refusal('en', 'body', 2));
    await expect(pages.save({ key: 'privacy', de: content('de', 'ok', '[TITLE]') }, live.updatedAt!)).rejects.toMatchObject(refusal('de', 'heading', 1));
    expect(await pages.get('privacy')).toEqual(stored(live));
    expect(await pages.listRevisions('privacy')).toEqual(revisions);
    // Unpublishing is containment, so it stays possible; the draft may then hold markers.
    const draft = await pages.unpublish('privacy', live.updatedAt!);
    await expect(pages.save(privacy(TEMPLATE), draft.updatedAt!)).resolves.toMatchObject({ status: 'draft' });
  });

  it('cannot be bypassed by restoring a revision that holds markers', async () => {
    const { pages } = fixture();
    const first = await pages.save(privacy(TEMPLATE));
    const clean = await pages.save(privacy(), first.updatedAt!);
    const live = await pages.publish('privacy', clean.updatedAt!);
    // Newest first: the draft that held the markers is the oldest revision.
    const marked = (await pages.listRevisions('privacy')).at(-1)!;
    const snapshot = (await pages.getRevision('privacy', marked.id))!.snapshot;
    expect(snapshot.de.bodyMarkdown).toBe(TEMPLATE);
    await expect(pages.save({ key: 'privacy', ...snapshot }, live.updatedAt!)).rejects.toMatchObject(refusal('de', 'body', 1));
    expect(await pages.get('privacy')).toEqual(stored(live));
  });

  it('does not extend to other page kinds', async () => {
    const { pages } = fixture();
    await pages.save({ key: 'contact', de: { ...content('de', TEMPLATE), slug: 'kontakt' }, en: { ...content('en', '[CITY]'), slug: 'contact' } });
    expect((await pages.publish('contact')).status).toBe('published');
  });

  it.each(['de', 'en'] as const)('ignores an unprepared inactive language until it is activated, then blocks activation naming it (%s-primary)', async (primary) => {
    const secondary = primary === 'de' ? 'en' : 'de';
    const { language, pages } = fixture({ primary, locales: [primary] });
    const first = await pages.save({ key: 'privacy', [primary]: content(primary) });
    const live = await pages.publish('privacy', first.updatedAt!);
    // Preparing the inactive language is a draft: markers stay saveable there.
    const prepared = await pages.save({ key: 'privacy', [secondary]: content(secondary, TEMPLATE) }, live.updatedAt!, { prepareLocale: secondary });
    expect(prepared[secondary].bodyMarkdown).toBe(TEMPLATE);
    const before = await language.get();
    const activate = () => language.update({ primary, locales: [primary, secondary] }, (mode) => pages.prepareActivation(mode));
    const error = await activate().catch((e: unknown) => e) as { code: string; blockers: { key: string; locale: string; reason: string }[] };
    expect(error.code).toBe('language_pages_incomplete');
    expect(error.blockers).toEqual([{ key: 'privacy', locale: secondary, field: 'content', reason: refusal(secondary, 'body', 1).message }]);
    expect(JSON.stringify(error.blockers)).not.toContain('controller_name');
    expect(await language.get()).toEqual(before);
    expect(await pages.get('privacy')).toEqual(stored(prepared));
    const fixed = await pages.save({ key: 'privacy', [secondary]: content(secondary) }, prepared.updatedAt!, { prepareLocale: secondary });
    expect(fixed[secondary].publishedAt).toBeNull();
    await activate();
    expect((await pages.get('privacy'))[secondary].publishedAt).toBeInstanceOf(Date);
  });

  it('guards live saves in a single-language install', async () => {
    const { pages } = fixture({ primary: 'de', locales: ['de'] });
    const first = await pages.save({ key: 'privacy', de: content('de') });
    const live = await pages.publish('privacy', first.updatedAt!);
    await expect(pages.save({ key: 'privacy', de: content('de', '[CITY]') }, live.updatedAt!)).rejects.toMatchObject(refusal('de', 'body', 1));
  });
});
