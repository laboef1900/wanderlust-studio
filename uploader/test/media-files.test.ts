import { describe, expect, it, beforeEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readdir, symlink } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import sharp from 'sharp';
import { deleteMedia, imageUsage, imageUsageBatch, listVariantFiles, VARIANT_FILE_RE } from '../src/media-files.js';
import { prepareBodyUsage } from '../src/media-body-usage.js';
import * as markdown from '../../site/src/lib/render-markdown.js';
import type { StoredJourney } from '../src/journeys.js';
import type { LanguageConfig } from '../src/language.js';
import type { PostUsageRow } from '../src/posts.js';
import type { PagePair } from '../src/pages.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'imgmedia-'));
});

async function put(rel: string, data: Buffer | string = 'x'): Promise<void> {
  const abs = join(dir, rel);
  await mkdir(join(abs, '..'), { recursive: true });
  await writeFile(abs, data);
}

describe('VARIANT_FILE_RE', () => {
  it('matches the {key}-{width}.{fmt} contract only', () => {
    expect(VARIANT_FILE_RE.test('hero-640.webp')).toBe(true);
    expect(VARIANT_FILE_RE.test('hero-1280.avif')).toBe(true);
    expect(VARIANT_FILE_RE.test('hero-1280.jpeg')).toBe(true);
    expect(VARIANT_FILE_RE.test('hero.webp')).toBe(false);
    expect(VARIANT_FILE_RE.test('hero-640.jpg')).toBe(false);
    expect(VARIANT_FILE_RE.test('notes.txt')).toBe(false);
  });
});

const SRC = 'https://img.example/trips/x/hero';

// Both locale rows of one post, as PostStore.usageRows() would report them.
function post(over: {
  tk?: string; title?: string; heroSrc?: string; body?: string; images?: Record<string, { width: number; height: number }>;
  source?: PostUsageRow['source'];
}): PostUsageRow[] {
  return (['de', 'en'] as const).map((locale) => ({
    translationKey: over.tk ?? 'p1',
    locale,
    source: over.source ?? 'working',
    slug: 'story',
    title: over.title ?? 'Titel',
    heroImage: { src: over.heroSrc ?? 'https://img.example/other/hero', width: 9, height: 9, alt: 'a' },
    bodyMarkdown: over.body ?? '## body',
    images: over.images ?? {},
  }));
}

function page(over: { key?: string; title?: string; body?: string; images?: Record<string, { width: number; height: number }> }): PagePair {
  const locale = (loc: 'de' | 'en') => ({
    locale: loc,
    title: over.title ?? 'About',
    bodyMarkdown: over.body ?? '',
    images: over.images ?? {},
  });
  return { key: over.key ?? 'about', de: locale('de'), en: locale('en') };
}

describe('imageUsage', () => {
  it('finds heroImage.src usage by exact match', () => {
    const refs = imageUsage(SRC, post({ tk: 'p1', title: 'Trip', heroSrc: SRC }), []);
    expect(refs).toEqual([{ kind: 'post', key: 'p1', title: 'Trip', published: false, working: true }]);
  });

  // #115: published snapshot rows protect the next build after a draft save.
  // Whether the active release still uses the photo is independent (#700).
  it('flags usage that survives only in the published snapshot', () => {
    const rows = [
      ...post({ tk: 'p1', title: 'Trip', heroSrc: 'https://img.example/other/new' }),
      ...post({ tk: 'p1', title: 'Trip', heroSrc: SRC, source: 'published' }),
    ];
    expect(imageUsage(SRC, rows, [])).toEqual([{ kind: 'post', key: 'p1', title: 'Trip', published: true, working: false }]);
    // Both copies referencing it: one ref, both flags — still one post.
    const both = [...post({ tk: 'p1', heroSrc: SRC }), ...post({ tk: 'p1', heroSrc: SRC, source: 'published' })];
    expect(imageUsage(SRC, both, [])).toEqual([expect.objectContaining({ key: 'p1', published: true, working: true })]);
  });

  it('counts a direct variant URL pasted as heroImage.src (copy-image-address)', () => {
    const refs = imageUsage(SRC, post({ heroSrc: `${SRC}-1280.webp` }), []);
    expect(refs).toHaveLength(1);
    // Prefix keys still don't match: hero vs hero2 / hero-2.
    expect(imageUsage(SRC, post({ heroSrc: `${SRC}2` }), [])).toHaveLength(0);
    expect(imageUsage(SRC, post({ heroSrc: `${SRC}-2` }), [])).toHaveLength(0);
  });

  it('finds usage via the images map keys, including direct variant URLs', () => {
    expect(imageUsage(SRC, post({ images: { [SRC]: { width: 1, height: 1 } } }), [])).toHaveLength(1);
    expect(imageUsage(SRC, post({ images: { [`${SRC}-640.webp`]: { width: 1, height: 1 } } }), [])).toHaveLength(1);
    expect(imageUsage(SRC, post({ images: { [`${SRC}-2`]: { width: 1, height: 1 } } }), [])).toHaveLength(0);
  });

  it('finds usage inside body markdown, but not prefix keys', () => {
    expect(imageUsage(SRC, post({ body: `![a](${SRC})` }), [])).toHaveLength(1);
    // hero2 and hero-2 are different keys — no false positive.
    expect(imageUsage(SRC, post({ body: `![a](${SRC}2)` }), [])).toHaveLength(0);
    expect(imageUsage(SRC, post({ body: `![a](${SRC}-2)` }), [])).toHaveLength(0);
  });

  it('counts a hand-written direct variant URL as usage', () => {
    expect(imageUsage(SRC, post({ body: `<img src="${SRC}-640.webp">` }), [])).toHaveLength(1);
    expect(imageUsage(SRC, post({ body: `<img src="${SRC}-640.jpeg">` }), [])).toHaveLength(1);
  });

  it('finds page usage too', () => {
    const refs = imageUsage(SRC, [], [page({ key: 'about', title: 'Über mich', body: `![x](${SRC})` })]);
    expect(refs).toEqual([{ kind: 'page', key: 'about', title: 'Über mich', published: true, working: true }]);
  });

  it('reports each post once even when both locales use the image', () => {
    expect(imageUsage(SRC, post({ tk: 'p9', heroSrc: SRC, body: `see ${SRC}` }), [])).toHaveLength(1);
  });

  it('sees usage in a stranded single-locale row', () => {
    // A crash between upsertDraft's two locale INSERTs leaves one row; the
    // row-based corpus must still report it (get() would return null).
    const deOnly = post({ tk: 'half', title: 'Halb', heroSrc: SRC }).slice(0, 1);
    expect(imageUsage(SRC, deOnly, [])).toEqual([{ kind: 'post', key: 'half', title: 'Halb', published: false, working: true }]);
  });

  it('returns [] when nothing references the src', () => {
    expect(imageUsage(SRC, post({}), [page({})])).toEqual([]);
  });
});

describe('hosted photo identity across origins', () => {
  const imageBase = 'https://new.example/media';
  const old = 'http://old.example:3000/media';
  const key = 'trips/a/photo';
  const src = `${imageBase}/${key}`;
  const moved = `${old}/${key}`;
  const dims = { width: 800, height: 600 };
  const hero = (src: string) => ({ ...dims, src, alt: 'private portrait description' });

  it('combines both story versions, mapped inline/gallery photos, pages and journey versions by full key', () => {
    const rows = [
      ...post({ tk: 'both', heroSrc: moved }),
      ...post({ tk: 'both', source: 'published', heroSrc: src }),
      { ...post({ tk: 'title', source: 'published' })[0]!, titleImage: hero(moved) },
      ...post({ tk: 'inline', body: `![x](${moved})`, images: { [moved]: dims } }),
      ...post({ tk: 'gallery', body: '```gallery\n' + moved + '\n```', images: { [moved]: dims } }),
      ...post({ tk: 'map-only', images: { [`${moved}-640.jpeg?version=1#here`]: dims } }),
    ];
    const pages = [page({ images: { [moved]: dims } })];
    const locale = { title: 'Tour', intro: '', slug: 'tour', heroImage: hero(moved), omitted: false, publishedAt: null };
    const journey: StoredJourney = {
      id: 'j1', status: 'published', createdAt: new Date(0), updatedAt: new Date(0), publishedAt: new Date(0),
      members: [], hasUnpublishedChanges: true, de: locale, en: { ...locale, omitted: true },
      publishedSnapshot: { version: 1, members: [], locales: { de: { ...locale, heroImage: hero(src) } } },
    };
    const snapshotOnly = { ...journey, id: 'j2', de: { ...locale, heroImage: null }, en: { ...locale, heroImage: null },
      publishedSnapshot: { version: 1 as const, members: [], locales: { de: locale } } };
    const journeys = [journey, snapshotOnly, { ...snapshotOnly, id: 'j3', status: 'draft' as const }];
    const expected = [
      { kind: 'post', key: 'both', title: 'Titel', working: true, published: true },
      { kind: 'post', key: 'title', title: 'Titel', working: false, published: true },
      ...['inline', 'gallery', 'map-only'].map(key => ({ kind: 'post', key, title: 'Titel', working: true, published: false })),
      { kind: 'page', key: 'about', title: 'About', working: true, published: true },
      { kind: 'journey', key: 'j1', title: 'Tour', working: true, published: true },
      { kind: 'journey', key: 'j2', title: 'Tour', working: false, published: true },
      { kind: 'journey', key: 'j3', title: 'Tour', working: false, published: false },
    ];
    const batch = imageUsageBatch([src, `${src}-2`], rows, pages, journeys, { imageBase });
    expect(batch.get(src)).toEqual(expected);
    expect(batch.get(`${src}-2`)).toEqual([]);
    expect(imageUsage(src, rows, pages, journeys, { imageBase })).toEqual(expected);
  });

  it('does not invent mount prefixes or match nested, foreign, sibling or filename look-alikes', async () => {
    const other = [
      `${old}2/${key}`, `https://old.example/${key}`, `${old}/nested/${key}`,
      `${moved}/nested`, `${moved}2`, `${moved}-2`, `${moved}.jpg`, `${moved}-640.webp.bak`,
      `${moved}-640.webp2`, `${moved}-640.jpeg/extra`, `ftp://old.example/media/${key}`,
    ];
    const links = [
      moved, `https://new.example.evil/media/${key}`, `https://new.example@evil.example/media/${key}`,
      `https://evil.example/redirect?to=${src}`, `https://evil.example/${src}`, `${src}.png`, `${src}Upper`,
      `${src}-640.jpg`, `${src}-640.avif.jpg`, `${src}-640.webp-more`, `${src}/more`, `${src}-2`,
    ];
    const rows = post({
      heroSrc: other[0], images: Object.fromEntries(other.map(url => [url, dims])),
      body: links.map(url => `[link](${url}) ![x](${url})`).join('\n'),
    });
    const bodyKeys = await prepareBodyUsage(rows, [], imageBase, { primary: 'de', locales: ['de'] });
    expect(imageUsage(src, rows, [], [], { imageBase, bodyKeys })).toEqual([]);
    expect(imageUsageBatch([src], rows, [], [], { imageBase, bodyKeys }).get(src)).toEqual([]);
  });

  it.each(['avif', 'webp', 'jpeg'])('keeps unregistered current-host direct %s links with search and hash', format => {
    const rows = post({ body: `[photo](${src}-640.${format}?download=1#full)` });
    expect(imageUsage(src, rows, [], [], { imageBase })).toEqual([
      { kind: 'post', key: 'p1', title: 'Titel', working: true, published: false },
    ]);
  });

  it('keeps one private-data-free portrait ref per saved locale and one independent live ref', () => {
    const aboutPortrait = { de: hero(src), en: hero(moved) };
    const releaseKeys = new Set([key, 'another']);
    const de = { kind: 'portrait', key: 'de', working: true, published: false };
    const en = { ...de, key: 'en' };
    const live = { kind: 'release', working: false, published: false };
    const options = { imageBase, aboutPortrait, releaseKeys };
    expect(imageUsage(src, [], [], [], options)).toEqual([de, en, live]);
    expect(imageUsageBatch([src], [], [], [], options).get(src)).toEqual([de, en, live]);
    const replacement = `${imageBase}/new`;
    const changed = { de: hero(replacement), en: aboutPortrait.en };
    const batch = imageUsageBatch([src, replacement], [], [], [], { imageBase, aboutPortrait: changed });
    expect(batch.get(src)).toEqual([en]);
    expect(batch.get(replacement)).toEqual([de]);
    expect(imageUsage(src, [], [], [], { imageBase, aboutPortrait: {}, releaseKeys })).toEqual([live]);
    expect(imageUsage(src, [], [], [], { imageBase, aboutPortrait: {}, releaseKeys: new Set() })).toEqual([]);
  });
});

describe('saved body image aliases before promotion', () => {
  const imageBase = 'https://img.example';
  const language: LanguageConfig = { primary: 'de', locales: ['de'] };
  const row = (body: string) => post({ body })[1]!;
  const expected = { kind: 'post', key: 'p1', title: 'Titel', working: true, published: false };

  it('keeps no-space reference links but not URLs nested in foreign links', () => {
    const src = `${imageBase}/lake`;
    const rows = [row(`[download][photo]\n\n[photo]:${src}-640.webp`)];
    expect(imageUsage(src, rows, [])).toEqual([expected]);
    expect(imageUsageBatch([src], rows, []).get(src)).toEqual([expected]);
    const foreign = [row(`[download][photo]\n\n[photo]:https://foreign.example/redirect/${src}-640.webp`)];
    expect(imageUsage(src, foreign, [])).toEqual([]);
    expect(imageUsageBatch([src], foreign, []).get(src)).toEqual([]);
  });

  it('decodes mount and key once for saved images, registrations and raw links', async () => {
    const base = `${imageBase}/media`;
    const rows = [row([
      '![lake](/%6Dedia/%6Cake-640.webp?x=1#top)',
      `[download](${imageBase}/%6Dedia/file-640.jpeg)`,
      '![other](/%6Dedia2/other-640.webp)', '![double](/%256Dedia/double-640.webp)',
      '![double key](/media/%256Bey-640.webp)', '![foreign](//foreign.example/%6Dedia/foreign-640.webp)',
      '<img src="/media/wrong%2F%2Fkey-640.webp">',
    ].join('\n\n'))];
    rows[0]!.heroImage.src = 'https://old.example/%6Dedia/hero';
    const bodyKeys = await prepareBodyUsage(rows, [], base, language);
    expect(bodyKeys.get(rows[0]!)).toEqual(new Set(['lake', 'file']));
    const options = { imageBase: base, bodyKeys };
    const uses = ['lake', 'file', 'hero'];
    const urls = [...uses, 'other', 'double', 'key', 'foreign', 'wrong/key'].map(key => `${base}/${key}`);
    const batch = imageUsageBatch(urls, rows, [], [], options);
    for (const url of urls) {
      const refs = uses.includes(url.slice(base.length + 1)) ? [expected] : [];
      expect(batch.get(url), url).toEqual(refs);
      expect(imageUsage(url, rows, [], [], options), url).toEqual(refs);
    }
  });

  it('resolves sanitized downloads, compact references and pasted bases, not navigation or embedded URLs', async () => {
    const rows = [row([
      `<a href="${imageBase}/lake-640.webp&#63;download">Full</a>`,
      '<a HREF="&#47;root-640.jpeg&#35;part">Download</a>',
      '[relative](%6Cocal-640%2Ewebp?download#top)',
      '[compact][photo]', '[photo]:../%70hoto-1280.avif',
      '[network](//img.example/net-640.jpeg)', '[escaped](/esc\\-640.webp)',
      `Pasted: ${imageBase}/base.`, `[full](${imageBase}/absolute)`,
      '[next](next)', '[root slug](/place)', '[network slug](//img.example/visit)',
      '[not a variant](%256Dissed-640.webp)', '[other](//img.example.bad/other-640.webp)',
      `[external](//foreign.example/redirect?to=${imageBase}/query-640.webp)`,
      '[foreign][link]', `[link]://foreign.example/path/${imageBase}/nested-640.webp`,
      `<a href="//foreign.example/#(${imageBase}/fragment-640.webp)">Foreign</a>`,
      `<img src="//foreign.example/?q=&quot;${imageBase}/quoted-640.webp">`,
      `<a href="${imageBase}/trailing-640.webp!">Not an image</a>`,
      '`[sample](/sample-640.webp)`',
    ].join('\n\n'))];
    const uses = ['lake', 'root', 'en/story/local', 'en/photo', 'net', 'esc', 'base', 'absolute'];
    const others = ['en/story/next', 'place', 'visit', 'en/story/missed', 'other', 'query', 'nested', 'fragment',
      'quoted', 'trailing', 'sample'];
    const bodyKeys = await prepareBodyUsage(rows, [], imageBase, language);
    expect(bodyKeys.get(rows[0]!)).toEqual(new Set(uses));
    const options = { imageBase, bodyKeys };
    const urls = [...uses, ...others].map(key => `${imageBase}/${key}`);
    const batch = imageUsageBatch(urls, rows, [], [], options);
    for (const [index, src] of urls.entries()) {
      const refs = index < uses.length ? [expected] : [];
      expect(batch.get(src), src).toEqual(refs);
      expect(imageUsage(src, rows, [], [], options), src).toEqual(refs);
    }
  });

  it('distinguishes original local escapes lost by decodeURI, including reserved separators, across cache hits', async () => {
    const body = [
      '![lake](%6Cake-640.webp)', '![double](%256Doon-640.webp)',
      '![folder](dir%2Fphoto-640.avif)', '![other](dir%252Fother-640.avif)',
      '![literal percent](%252E%252E/away-640.jpeg)', '![control](%0Aline-640.webp)',
      '[double](%256Cink-640.webp)', '<img src="%2572aw-640.webp">',
      '<a href="dir%2Fsave-640.jpeg">Download</a>', '<a href="dir%252Fcopy-640.webp">Copy</a>',
    ].join('\n\n');
    const rows = [row(body), { ...row(body), slug: 'different' }];
    const bodyKeys = await prepareBodyUsage(rows, [], imageBase, language);
    for (const saved of rows) {
      expect(bodyKeys.get(saved)).toEqual(new Set(['lake', 'dir/photo', 'dir/save'].map(key => `en/${saved.slug}/${key}`)));
    }
  });

  it('keeps complete current-host literals without pulling a nested URL out of plain prose or markup', async () => {
    const src = `${imageBase}/lake`;
    for (const body of [
      `//outside.example/go?to=${src}-640.webp`, `//outside.example/#(${src})`,
      `[external](//outside.example/go?to=${src}-640.webp)`,
      `<a href="//outside.example/go?to=(${src}-640.webp)">Foreign</a>`,
      `<a href="/go?to=${src}">Redirect</a>`,
    ]) {
      const rows = [row(body)];
      const bodyKeys = await prepareBodyUsage(rows, [], imageBase, language);
      expect(imageUsage(src, rows, [], [], { imageBase, bodyKeys }), body).toEqual([]);
      expect(imageUsage(src, rows, []), body).toEqual([]);
    }
    for (const body of [`Photo: ${src}`, `See (${src}-640.webp).`, `Also <em>see</em> ${src}.`, `[unused]:${src}`]) {
      const rows = [row(body)];
      const bodyKeys = await prepareBodyUsage(rows, [], imageBase, language);
      expect(imageUsage(src, rows, [], [], { imageBase, bodyKeys }), body).toEqual([expected]);
    }
  });

  it('protects pasted bases and variants through Markdown emphasis and prose punctuation', async () => {
    const src = `${imageBase}/lake`;
    for (const body of [
      `**${src}-640.webp**`, `_${src}_`, `__${src}-640.jpeg__`, `~~${src}~~`,
      `Photo: *${src}-640.avif?download=1&v=2#full*.`, `See (${src}-640.webp).`,
      `Photo: “${src}-640.webp”.`, `Download: ${src}-640.webp, then save.`,
      `«${src}»`, `Photo: ${src}…`,
    ]) {
      const rows = [row(body)];
      const bodyKeys = await prepareBodyUsage(rows, [], imageBase, language);
      const options = { imageBase, bodyKeys };
      expect(imageUsage(src, rows, [], [], options), body).toEqual([expected]);
      expect(imageUsageBatch([src], rows, [], [], options).get(src), body).toEqual([expected]);
      expect(imageUsage(src, rows, []), body).toEqual([expected]);
    }
  });

  it('uses decoded GFM URLs even when no literal scheme or markup triggers the scan', async () => {
    const variant = `${imageBase}/lake-640.webp`;
    for (const prefix of [
      'https&#58;//', 'https&#x3A;//', 'https&colon;//', 'https:&sol;&sol;', '&#104;ttps://',
      'h&#116;tps:&#47;&#47;', 'https\\://', 'https:\\/\\/', 'https\\:\\/\\/',
    ]) {
      const paste = variant.replace('https://', prefix);
      expect(await markdown.renderMarkdown(paste), paste).toContain(`<a href="${variant}">`);
      const rows = [row(paste), row(`//outside.example/?to=${paste}`), row(`//outside.example/#**${paste}**`)];
      const bodyKeys = await prepareBodyUsage(rows, [], imageBase, language);
      expect(bodyKeys, paste).toEqual(new Map([[rows[0], new Set(['lake'])]]));
    }
  });

  it('keeps completed autolinks separate from inline annotations without joining new keys', async () => {
    const variant = `${imageBase}/lake-640.webp`;
    const annotated = `${variant}<sup>1</sup>`;
    expect(await markdown.renderMarkdown(annotated)).toContain(`<a href="${variant}">${variant}</a><sup>1</sup>`);
    const rows = [row([
      annotated, `${imageBase}/pier<sub>2</sub>`, `${imageBase}/peak<span>side</span>`,
      `${imageBase}/hill<strong>-640.webp</strong>`, `${imageBase}/cove<em>_</em>`,
      `<p>${imageBase}/raw-640.jpeg<sup>3</sup></p>`, `${imageBase}/<i>invented-640.avif</i>`,
      `//foreign.example/go?to=<em>${imageBase}/embedded-640.webp</em>`,
      `https://foreign.example/redirect?to=<strong>${imageBase}/query</strong>`,
      `https://foreign.example/dir/<em>${imageBase}/path</em>`,
      `https://foreign.example/#<i>${imageBase}/fragment</i>`,
      `${imageBase}/beach-640.avif<sup>1</sup>${imageBase}/bay-640.jpeg`,
      `<strong>${imageBase}/dune</strong><em>${imageBase}/coast</em>`,
    ].join('\n\n'))];
    const bodyKeys = await prepareBodyUsage(rows, [], imageBase, language);
    expect(bodyKeys.get(rows[0]!)).toEqual(new Set([
      'lake', 'pier', 'peak', 'hill', 'cove', 'raw', 'beach', 'bay', 'dune', 'coast',
    ]));
  });

  it('ends completed queries and fragments at inline annotations, even without whitespace', async () => {
    const beach = `${imageBase}/beach-640.avif`;
    const bay = `${imageBase}/bay-640.jpeg`;
    const rows = [
      row(`${beach}?download=1<sup>1</sup>${bay}`),
      row(`${beach}#view<span>caption</span>${bay}`),
      row(`<p>${beach}?download=1&amp;size=2#full<ins>${bay}</ins></p>`),
      row(`<strong>${beach}?download=1</strong><em>${bay}</em>`),
    ];
    const keys = await prepareBodyUsage(rows, [], imageBase, language);
    for (const saved of rows) expect(keys.get(saved), saved.bodyMarkdown).toEqual(new Set(['beach', 'bay']));
  });

  it('keeps a pending redirect target across inline formatting, not across an entire paragraph', async () => {
    const lake = `${imageBase}/lake-640.webp`;
    const bay = `${imageBase}/bay-640.jpeg`;
    const nested = [
      row(`<p>https://outside.example/?to=<ins>${lake}</ins></p>`),
      row(`<p>//outside.example/go/<code><kbd>${lake}</kbd></code></p>`),
      row(`<p>https://outside.example/#(<q>${lake}</q>)</p>`),
      row(`<p>//outside.example/?a=1&amp;to=<span><strike>${lake}</strike></span></p>`),
    ];
    const separate = [
      row(`<p>//outside.example/?to=<ins>${lake}</ins>${bay}</p>`),
      row(`<p>https://outside.example/?to=<sup>1</sup>${bay}</p>`),
      row(`<p>//outside.example/#<span>caption</span><em>${bay}</em></p>`),
      row(`<p>//outside.example/?to=<br>${bay}</p>`),
      row(`<p>//outside.example/?to=</p><p>${bay}</p>`),
      row(`<p>//outside.example/?to=<ins><a href="${bay}">Download</a></ins></p>`),
    ];
    const keys = await prepareBodyUsage([...nested, ...separate], [], imageBase, language);
    for (const saved of nested) expect(keys.has(saved), saved.bodyMarkdown).toBe(false);
    for (const saved of separate) expect(keys.get(saved), saved.bodyMarkdown).toEqual(new Set(['bay']));
  });

  it('recognizes a new URI after prose punctuation without losing path or scheme boundaries', async () => {
    const src = `${imageBase}/lake`;
    const variant = `${src}-640.webp`;
    const pastes = [
      `Foto—${variant}`, `Foto–${src}`, `Foto:${variant}?download=1#full`, `Foto;${src}!`,
      `Bild…${variant}—Ende`, `Foto：${src}。`, `【${variant}】`, `Bild→${src}←`,
      `Foto—**${variant}**`, `Foto—_${src}_`, `Foto:(${variant})`, `Foto—${src}…`,
    ];
    const others = [
      `app+${variant}`, `not.${variant}`, `x-${variant}`, `not${variant}`, `word_${variant}`,
      `relative/${variant}`, `/go?to=${variant}`, `redirect?to=(${variant})`, `#${variant}`,
      `//outside.example/—${variant}`, `https://outside.example/?to=—${variant}`,
      `//outside.example/?to=**${variant}**`, `//outside.example/#_${src}_`, `/go?to=~~${src}~~`,
      `//outside.example/#(${src})`, `Foto—${src}_`, `Foto—${src}-2`, `Foto—${src}/child`,
      `Foto—${variant}.bak`, `Foto—${variant}2`, `Foto—${variant}%2Fmore`, `Foto—${variant}-`,
    ];
    for (const body of [...pastes, ...others]) {
      const rows = [row(body)];
      const bodyKeys = await prepareBodyUsage(rows, [], imageBase, language);
      const refs = pastes.includes(body) ? [expected] : [];
      expect(imageUsageBatch([src], rows, [], [], { imageBase, bodyKeys }).get(src), body).toEqual(refs);
      expect(imageUsage(src, rows, []), body).toEqual(refs);
    }
  });

  it('preserves mounted registered keys without turning foreign prose into a registration', async () => {
    const base = `${imageBase}/media`;
    const old = 'http://old.example/media';
    const rows = [row(`Foto—${old}/lake-640.webp Foto—${base}/trips/pier`)];
    rows[0]!.images = { [`${old}/trips/lake`]: { width: 800, height: 600 } };
    const bodyKeys = await prepareBodyUsage(rows, [], base, language);
    const keys = ['trips/lake', 'trips/pier', 'lake', 'pier'];
    const urls = keys.map(key => `${base}/${key}`);
    const batch = imageUsageBatch(urls, rows, [], [], { imageBase: base, bodyKeys });
    expect([...batch.values()]).toEqual([[expected], [expected], [], []]);
  });

  it('keeps adjacent wrapped pastes distinct without extracting embedded URLs or stripping key underscores', async () => {
    const lake = `${imageBase}/lake-640.webp`;
    const rows = [row([
      `**${imageBase}/blue_lagoon-640.webp**,_${imageBase}/pier-640.avif_`,
      `(${imageBase}/shore-640.webp)(${imageBase}/sand-640.webp?size=large#full)`,
      `**${imageBase}/summit-640.webp?download=1****${imageBase}/peak-640.avif**`,
      `“${imageBase}/waves-640.jpeg”,“${imageBase}/sea-640.webp”`,
      `**https://outside.example/redirect?to=${lake}**`,
      `_//outside.example/#${lake}_`, `//outside.example/path/${lake}`,
      `**${imageBase}/cove-640.webp?redirect=${lake}#view**`,
      `${imageBase}/lake_`, `${imageBase}/lake-640.webp.bak`,
    ].join('\n\n'))];
    const bodyKeys = await prepareBodyUsage(rows, [], imageBase, language);
    expect(bodyKeys.get(rows[0]!)).toEqual(new Set([
      'blue_lagoon', 'pier', 'shore', 'sand', 'summit', 'peak', 'waves', 'sea', 'cove', 'lake_',
    ]));
  });

  it('distinguishes synthetic autolinks from authored destinations with identical visible URLs', async () => {
    const url = `${imageBase}/lake-640.webp`;
    const rows = [
      row(`**//outside.example/?to=${url}** and [some page](/page/)`),
      { ...row(`//outside.example/?to=[${url}](${url})`), translationKey: 'markdown' },
      { ...row(`//outside.example/?to=<a href="${url}">Download</a>`), translationKey: 'html' },
    ];
    const bodyKeys = await prepareBodyUsage(rows, [], imageBase, language);
    expect(imageUsage(`${imageBase}/lake`, rows, [], [], { imageBase, bodyKeys }))
      .toEqual([{ ...expected, key: 'markdown' }, { ...expected, key: 'html' }]);
  });

  it('protects surviving gallery elements and real srcset candidates, not escaped samples or query fragments', async () => {
    const rows = [row([
      '<pre><code class="language-gallery"><img src="/survives-640.webp">&lt;img src="/sample-640.webp"&gt;</code></pre>',
      '<picture><source srcset="https://foreign.example/photo?crop=1,/lake-640.webp 1x, /real-640.webp 2x"></picture>',
      `<img srcset="https://foreign.example/photo?copy=1,${imageBase}/nested-640.webp 1x">`,
    ].join('\n\n'))];
    const bodyKeys = await prepareBodyUsage(rows, [], imageBase, language);
    const options = { imageBase, bodyKeys };
    const photos = ['survives', 'real', 'sample', 'lake', 'nested'].map(key => `${imageBase}/${key}`);
    const batch = imageUsageBatch(photos, rows, [], [], options);
    for (const [index, src] of photos.entries()) {
      const refs = index < 2 ? [expected] : [];
      expect(batch.get(src), src).toEqual(refs);
      expect(imageUsage(src, rows, [], [], options), src).toEqual(refs);
    }
  });

  it('resolves sanitized Markdown and picture sources without treating foreign images or code as local', async () => {
    const rows = [row([
      '![root](/root-640.jpeg#part)', '![network](//img.example/net-640.avif?x=1)',
      '![relative](photo-640.webp)', '![encoded](/%65ncoded-640.webp)', '![escaped](/esc\\-640.webp)',
      '<picture><source srcset="/one-640.webp 1x, /two-1280.webp 2x"><img src="&#47;entity-640.jpeg"></picture>',
      '![foreign](//img.example.bad/foreign-640.webp)', '`![code](/code-640.webp)`',
    ].join('\n\n'))];
    const bodyKeys = await prepareBodyUsage(rows, [], imageBase, language);
    const keys = ['root', 'net', 'en/story/photo', 'encoded', 'esc', 'one', 'two', 'entity'];
    const urls = [...keys, 'foreign', 'code', 'photo'].map(key => `${imageBase}/${key}`);
    const batch = imageUsageBatch(urls, rows, [], [], { imageBase, bodyKeys });
    for (const url of urls) {
      const uses = keys.includes(url.slice(imageBase.length + 1)) ? [expected] : [];
      expect(batch.get(url), url).toEqual(uses);
      expect(imageUsage(url, rows, [], [], { imageBase, bodyKeys }), url).toEqual(uses);
    }
  });

  it('uses the snapshot slug, current draft slug, locale root and fixed or localized page routes independently', async () => {
    const body = '![x](here-640.webp)';
    const rows = [row(body), { ...row(body), source: 'published' as const, slug: 'old' }, { ...row(body), slug: '', translationKey: 'draft' }];
    const about = page({ body });
    const basic = page({ key: 'notes', body });
    basic.de.slug = 'notizen';
    basic.en.slug = 'notes';
    const pages = [about, basic];
    const check = async (mode: LanguageConfig) => {
      const bodyKeys = await prepareBodyUsage(rows, pages, imageBase, mode);
      return (path: string) => imageUsage(`${imageBase}/${path}here`, rows, pages, [], { imageBase, bodyKeys });
    };
    const de = await check(language);
    expect(de('en/old/')).toEqual([{ ...expected, working: false, published: true }]);
    expect(de('en/story/')).toEqual([expected]);
    expect(de('en/')).toEqual([{ ...expected, key: 'draft' }]);
    for (const path of ['uber-mich/', 'en/about-me/']) expect(de(path)).toMatchObject([{ kind: 'page', key: 'about' }]);
    for (const path of ['notizen/', 'en/notes/']) expect(de(path)).toMatchObject([{ kind: 'page', key: 'notes' }]);
    const en = await check({ primary: 'en', locales: ['en'] });
    expect(en('story/')).toEqual([expected]);
    expect(en('en/story/')).toEqual([]);
    expect(en('de/uber-mich/')).toMatchObject([{ kind: 'page', key: 'about' }]);
  });

  it('re-resolves cached sources against the current base and invalidates draft edits without a publication', async () => {
    const rows = [row('![draft](/mount/pic-640.webp)')];
    const lookup = async (base: string, key: string) => {
      const bodyKeys = await prepareBodyUsage(rows, [], base, language);
      return imageUsage(`${base}/${key}`, rows, [], [], { imageBase: base, bodyKeys });
    };
    expect(await lookup(imageBase, 'mount/pic')).toEqual([expected]);
    expect(await lookup(`${imageBase}/mount`, 'pic')).toEqual([expected]);
    expect(await lookup(`${imageBase}/mount2`, 'pic')).toEqual([]);
    rows[0]!.bodyMarkdown = '![draft](/mount/edit-640.webp)';
    expect(await lookup(imageBase, 'mount/pic')).toEqual([]);
    expect(await lookup(imageBase, 'mount/edit')).toEqual([expected]);
  });

  it('uses already cached photos before a miss can displace the next draft in an over-capacity scan', async () => {
    // Nine sources of almost 1 MiB each under UTF-16 accounting. The browser
    // resolves the long path segment away; every draft still owns a real key.
    const segment = 'x'.repeat(500 * 1024);
    const rows = Array.from({ length: 9 }, (_, i) => row(`<p><img src="/${segment}/../pressure-${i}-640.webp"></p>`));
    const render = vi.spyOn(markdown, 'renderMarkdownForUsage');
    try {
      async function scan() {
        render.mockClear();
        const keys = await prepareBodyUsage(rows, [], imageBase, language);
        for (const [i, saved] of rows.entries()) expect(keys.get(saved)).toEqual(new Set([`pressure-${i}`]));
        return render.mock.calls.length;
      }
      expect(await scan()).toBe(rows.length);
      for (const calls of [await scan(), await scan()]) {
        expect(calls).toBeGreaterThan(0);
        expect(calls).toBeLessThan(rows.length / 2);
      }
    } finally { render.mockRestore(); }
  });

  it('does not spend the source budget on long queries or fragments, or trim a space from the actual path', async () => {
    const padding = 'x'.repeat(980);
    const rows = Array.from({ length: 64 }, (_, i) => {
      const photos = Array.from({ length: 64 }, (_, j) =>
        `<img src="${imageBase}/photo-${i}-${j}-640.webp${j % 2 ? '?' : '#'}${padding}">`);
      return row(`<p>${photos.join('')}<img src="/other-640.webp ?download"></p>`);
    });
    const render = vi.spyOn(markdown, 'renderMarkdownForUsage');
    try {
      const first = await prepareBodyUsage(rows, [], imageBase, language);
      const repeat = await prepareBodyUsage(rows, [], imageBase, language);
      for (const [i, saved] of rows.entries()) {
        const photos = new Set(Array.from({ length: 64 }, (_, j) => `photo-${i}-${j}`));
        expect(first.get(saved)).toEqual(photos);
        expect(repeat.get(saved)).toEqual(photos);
      }
      expect(render).toHaveBeenCalledTimes(rows.length);
    } finally { render.mockRestore(); }
  });

  it('protects saved photos without logging author-supplied fence languages, including inactive English', async () => {
    const rows = post({}).map(saved => ({
      ...saved, bodyMarkdown: [
        `\`\`\`unpublished-${saved.locale}\n<img src="/sample-640.webp">\n\`\`\``,
        '![local](retained-640.webp)', '[download](/shared-640.jpeg)',
      ].join('\n\n'),
    }));
    const warn = vi.spyOn(console, 'warn');
    const error = vi.spyOn(console, 'error');
    try {
      const bodyKeys = await prepareBodyUsage(rows, [], imageBase, language);
      expect(bodyKeys.get(rows[0]!)).toEqual(new Set(['story/retained', 'shared']));
      expect(bodyKeys.get(rows[1]!)).toEqual(new Set(['en/story/retained', 'shared']));
      expect(imageUsage(`${imageBase}/en/story/retained`, rows, [], [], { imageBase, bodyKeys })).toEqual([expected]);
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); error.mockRestore(); }
  });

  it('propagates cold render failures, retries, and shares successful parses across concurrent scans', async () => {
    const rows = [row('plain text'), row('![retry](/retry-640.webp)')];
    const render = vi.spyOn(markdown, 'renderMarkdownForUsage').mockRejectedValueOnce(new Error('render failed'));
    try {
      const scan = () => prepareBodyUsage(rows, [], imageBase, language);
      await expect(scan()).rejects.toThrow('render failed');
      const [first, second] = await Promise.all([scan(), scan()]);
      for (const bodyKeys of [first, second]) {
        expect(imageUsage(`${imageBase}/retry`, rows, [], [], { imageBase, bodyKeys })).toEqual([expected]);
      }
      expect(render).toHaveBeenCalledTimes(2);
    } finally { render.mockRestore(); }
  });
});

describe('deleteMedia', () => {
  it('stops deleting files as soon as the storage guard latches read-only', async () => {
    await put('photo-640.avif');
    await put('photo-640.webp');
    await expect(deleteMedia(dir, 'photo', {
      isWritable: () => readdirSync(dir).length === 2,
    })).rejects.toMatchObject({ code: 'storage_read_only' });
    expect(await readdir(dir)).toHaveLength(1);
  });

  it('removes exactly the key\'s variant files, leaving prefix siblings alone', async () => {
    await put('trips/x/hero-640.webp');
    await put('trips/x/hero-640.avif');
    await put('trips/x/hero-1280.webp');
    await put('trips/x/hero-1280.jpeg');
    await put('trips/x/hero-2-640.webp');
    await put('trips/x/notes.txt');
    const removed = await deleteMedia(dir, 'trips/x/hero');
    expect(removed).toBe(4);
    const left = await readdir(join(dir, 'trips/x'));
    expect(left.sort()).toEqual(['hero-2-640.webp', 'notes.txt']);
  });

  it('removes a root-level key\'s files, also from a relative or trailing-slash storage directory', async () => {
    for (const storage of [dir, `${dir}/`, relative(process.cwd(), dir)]) {
      await put('photo-640.webp');
      await put('photo-orig.jpg');
      await put('photo-b-640.webp');
      expect(await deleteMedia(storage, 'photo')).toBe(2);
      expect(await readdir(dir)).toEqual(['photo-b-640.webp']);
    }
  });

  it('returns 0 for an unknown key and for a missing directory', async () => {
    await put('trips/x/hero-640.webp');
    expect(await deleteMedia(dir, 'trips/x/ghost')).toBe(0);
    expect(await deleteMedia(dir, 'nowhere/at/all')).toBe(0);
  });

  it('rejects unsafe keys (path traversal)', async () => {
    for (const bad of ['../evil', 'a//b', 'trips/../../etc/x', 'Evil', '/abs']) {
      await expect(deleteMedia(dir, bad)).rejects.toThrow(/key/i);
    }
  });

  it('refuses a trailing-slash key, which would otherwise delete the sibling key\'s files', async () => {
    await put('trips/x-640.webp');
    await put('trips/x-orig.jpg');
    await expect(deleteMedia(dir, 'trips/x/')).rejects.toThrow(/trailing slash/);
    expect((await readdir(join(dir, 'trips'))).sort()).toEqual(['x-640.webp', 'x-orig.jpg']);
  });
});

// #570: the Versions list. The disk is the authoritative source for which
// variant files exist, so these run against real files with real headers.
describe('listVariantFiles', () => {
  /** A real image whose pixel size is unrelated to the width in its file name. */
  const image = (format: 'avif' | 'webp' | 'jpeg', width: number, height: number): Promise<Buffer> =>
    sharp({ create: { width, height, channels: 3, background: { r: 40, g: 80, b: 120 } } })
      .toFormat(format, format === 'avif' ? { effort: 0 } : {}).toBuffer();

  it('lists a modern set by width, then AVIF before WebP, with header height and file size', async () => {
    const files = {
      'hero-1280.webp': await image('webp', 128, 80),
      'hero-640.webp': await image('webp', 64, 40),
      'hero-1280.avif': await image('avif', 128, 80),
      'hero-640.avif': await image('avif', 64, 40),
    };
    for (const [name, bytes] of Object.entries(files)) await put(`trips/x/${name}`, bytes);
    // The private original, a temp from an interrupted write and an unrelated file are never variants.
    await put('trips/x/hero-orig.jpg', await image('jpeg', 300, 200));
    await put('trips/x/hero-640.webp.part-1a2b3c4d', 'partial');
    await put('trips/x/notes.txt');
    expect(await listVariantFiles(dir, 'trips/x/hero')).toEqual([
      { format: 'avif', width: 640, height: 40, bytes: files['hero-640.avif'].length },
      { format: 'webp', width: 640, height: 40, bytes: files['hero-640.webp'].length },
      { format: 'avif', width: 1280, height: 80, bytes: files['hero-1280.avif'].length },
      { format: 'webp', width: 1280, height: 80, bytes: files['hero-1280.webp'].length },
    ]);
  });

  it('lists a JPEG-only set, and orders AVIF, WebP, JPEG within one width', async () => {
    const jpeg = await image('jpeg', 64, 48);
    await put('library/2026/jpeg-640.jpeg', jpeg);
    await put('library/2026/jpeg-800.jpeg', jpeg);
    expect(await listVariantFiles(dir, 'library/2026/jpeg')).toEqual([
      { format: 'jpeg', width: 640, height: 48, bytes: jpeg.length },
      { format: 'jpeg', width: 800, height: 48, bytes: jpeg.length },
    ]);
    for (const format of ['jpeg', 'webp', 'avif'] as const) await put(`mixed-640.${format}`, await image(format, 64, 48));
    expect((await listVariantFiles(dir, 'mixed')).map((file) => file.format)).toEqual(['avif', 'webp', 'jpeg']);
  });

  it('lists exactly what exists for a partial set, and null height for a file it cannot read', async () => {
    const webp = await image('webp', 64, 40);
    await put('trips/x/hero-640.webp', webp);       // the encoder died after one file
    await put('trips/x/hero-1280.avif', 'truncated'); // present, but not an image
    expect(await listVariantFiles(dir, 'trips/x/hero')).toEqual([
      { format: 'webp', width: 640, height: 40, bytes: webp.length },
      { format: 'avif', width: 1280, height: null, bytes: 'truncated'.length },
    ]);
  });

  it('matches the exact base, never a sibling key sharing the prefix', async () => {
    await put('trips/x/hero-640.webp');
    await put('trips/x/hero-b-640.webp');
    await put('trips/x/hero-2-640.webp');
    await put('trips/x/hero-640-640.webp');
    const widths = async (key: string) => (await listVariantFiles(dir, key)).map((file) => file.width);
    expect(await widths('trips/x/hero')).toEqual([640]);
    expect(await widths('trips/x/hero-b')).toEqual([640]);
    expect(await widths('trips/x/hero-640')).toEqual([640]);
    expect(await widths('trips/x/her')).toEqual([]);
  });

  it('leaves out a name whose width does not round-trip into the public URL', async () => {
    await put('trips/x/hero-640.webp');
    await put('trips/x/hero-0640.webp');
    await put(`trips/x/hero-${'9'.repeat(25)}.webp`);
    expect((await listVariantFiles(dir, 'trips/x/hero')).map((file) => file.width)).toEqual([640]);
  });

  it('lists a root-level key, also from a relative or trailing-slash storage directory', async () => {
    const webp = await image('webp', 64, 40);
    await put('photo-640.webp', webp);
    await put('photo-b-1280.webp', webp);
    for (const storage of [dir, `${dir}/`, relative(process.cwd(), dir)]) {
      expect(await listVariantFiles(storage, 'photo')).toEqual([{ format: 'webp', width: 640, height: 40, bytes: webp.length }]);
    }
  });

  it('takes regular files only: a symlinked variant and a directory are skipped, never followed', async () => {
    await put('trips/x/hero-640.webp', await image('webp', 64, 40));
    // A full-size private file elsewhere, reachable only through the link.
    await put('private/secret-orig.jpg', await image('jpeg', 300, 200));
    await symlink(join(dir, 'private/secret-orig.jpg'), join(dir, 'trips/x/hero-1280.webp'));
    await mkdir(join(dir, 'trips/x/hero-1920.avif'));
    expect((await readdir(join(dir, 'trips/x'))).sort()).toEqual(['hero-1280.webp', 'hero-1920.avif', 'hero-640.webp']);
    expect((await listVariantFiles(dir, 'trips/x/hero')).map((file) => [file.format, file.width])).toEqual([['webp', 640]]);
  });

  it('rejects an unsafe key before any path is built or read', async () => {
    // `<dir>/file` is a regular file: a readdir reaching it would fail with
    // ENOTDIR, and one reaching `<dir>/outside` would find a variant. The
    // guard's own error proves neither path was ever touched.
    await put('file');
    await put('outside/hero-640.webp', await image('webp', 64, 40));
    const storage = join(dir, 'storage');
    await mkdir(storage);
    for (const bad of ['../file/hero', '../outside/hero', 'a//b', 'trips/../../etc/x', 'Evil', '/abs', 'a.b', 'k'.repeat(201), 'file/']) {
      await expect(listVariantFiles(storage, bad)).rejects.toThrow(/^unsafe storage key/);
    }
  });

  it('answers an empty list for a missing directory and for a key with no files', async () => {
    await put('trips/x/hero-640.webp');
    expect(await listVariantFiles(dir, 'nowhere/at/all')).toEqual([]);
    expect(await listVariantFiles(dir, 'trips/x/ghost')).toEqual([]);
    expect(await listVariantFiles(join(dir, 'no-such-storage'), 'hero')).toEqual([]);
  });

  it('throws every other storage error for the caller to report as unavailable', async () => {
    await put('trips'); // the key's directory is a file
    await expect(listVariantFiles(dir, 'trips/x/hero')).rejects.toMatchObject({ code: 'ENOTDIR' });
  });
});

describe('imageUsageBatch', () => {
  it('matches imageUsage across posts, pages, variant suffixes, and boundary-adjacent keys', () => {
    const base = 'https://img.example';
    const posts: PostUsageRow[] = [
      {
        translationKey: 'tk-1', locale: 'de', source: 'working', title: 'One',
        slug: 'one',
        heroImage: { src: `${base}/trips/a/hero`, width: 800, height: 600, alt: '' },
        bodyMarkdown: `Inline ![x](${base}/trips/a/inline-640.webp) and sibling ${base}/trips/a/hero-2`,
        images: {},
      },
      {
        translationKey: 'tk-1', locale: 'de', source: 'published', title: 'One',
        slug: 'one',
        heroImage: { src: `${base}/trips/a/hero`, width: 800, height: 600, alt: '' },
        bodyMarkdown: 'No inline anymore',
        images: {},
      },
    ];
    const pages = [{
      key: 'about',
      de: { locale: 'de' as const, title: 'Über mich', bodyMarkdown: `![About](${base}/about/me)`, images: {} },
      en: { locale: 'en' as const, title: 'About', bodyMarkdown: '', images: {} },
    }];
    const srcs = [
      `${base}/trips/a/hero`,
      `${base}/trips/a/hero-2`,
      `${base}/trips/a/inline`,
      `${base}/trips/a/her`,
      `${base}/about/me`,
    ];
    const batch = imageUsageBatch(srcs, posts, pages);
    for (const src of srcs) {
      expect(batch.get(src), src).toEqual(imageUsage(src, posts, pages));
    }
  });
});
