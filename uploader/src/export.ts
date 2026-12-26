import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { galleryFencesToMdx, rewriteOutsideGalleries, unescapeAltText } from './body-content.js';
import { markdownImages } from './wp-content.js';
import { checkSlug, type HeroImage, type Locale, type PostLocale, type PostPair } from './posts.js';
import { validatePublicTrack, type PublicTrack } from '../public/gpx-public-track.js';
import { validatePublicStopRoute, type PublicStopRoute } from '../public/stop-route.js';
import type { PublishedTrackProjection } from './published-track.js';
import { analyzeGallerySource } from '../../site/src/lib/gallery-source.js';
import { galleryDiagnostics } from '../public/gallery-photo-line.js';

// One encoder for every quoted front-matter string. A value a YAML single-quoted
// scalar carries losslessly on one line keeps the historical bytes (a literal quote is
// doubled, never backslash-escaped; mirrors storage.ts). A line break (\n, \r, U+0085,
// U+2028, U+2029), another C0/C1 control other than tab, DEL, U+FEFF, U+FFFE/U+FFFF or an
// unpaired surrogate would be folded, mis-read as a `---` delimiter line, or rejected by a
// reader, so such a value is written double-quoted on one physical line with those
// characters and `"`/`\` escaped.
const NEEDS_DOUBLE_QUOTES = /[\u0000-\u0008\u000A-\u001F\u007F-\u009F\u2028\u2029\uFEFF\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const DOUBLE_QUOTE_ESCAPES = /["\\]|[\u0000-\u0008\u000A-\u001F\u007F-\u009F\u2028\u2029\uFEFF\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const hex = (code: number, width: number) => code.toString(16).toUpperCase().padStart(width, '0');

function q(s: string): string {
  if (!NEEDS_DOUBLE_QUOTES.test(s)) return `'${s.replace(/'/g, "''")}'`;
  return `"${s.replace(DOUBLE_QUOTE_ESCAPES, (c) => {
    if (c === '"') return '\\"';
    if (c === '\\') return '\\\\';
    const code = c.charCodeAt(0);
    return code <= 0xff ? `\\x${hex(code, 2)}` : `\\u${hex(code, 4)}`;
  })}"`;
}

// YAML implicit keys are limited to 1024 characters; a longer emitted key needs `? key`.
const MAX_IMPLICIT_KEY = 1024;

function keyFactYaml(label: string, value: string): string[] {
  const key = q(label);
  return key.length > MAX_IMPLICIT_KEY ? [`  ? ${key}`, `  : ${q(value)}`] : [`  ${key}: ${q(value)}`];
}

// JSON.stringify escapes C0 controls and unpaired surrogates but leaves the rest of what `q`
// escapes raw inside strings (DEL, C1 controls including U+0085, U+2028, U+2029, U+FEFF,
// U+FFFE/U+FFFF); escape them so every line break in the front matter is one this exporter
// wrote and no reader meets a character it may reject.
const json = (value: unknown) => JSON.stringify(value).replace(/[\u007F-\u009F\u2028\u2029\uFEFF\uFFFE\uFFFF]/g, (c) => `\\u${hex(c.charCodeAt(0), 4)}`);

function imageYaml(name: string, image: HeroImage): string[] {
  return [
    `${name}:`,
    `  src: ${q(image.src)}`,
    `  width: ${image.width}`,
    `  height: ${image.height}`,
    `  alt: ${q(image.alt)}`,
    ...(image.format === 'jpeg' ? ['  format: jpeg'] : []),
    ...(image.focus ? [`  focus: { x: ${image.focus.x}, y: ${image.focus.y} }`] : []),
  ];
}

/**
 * Turn markdown body images back into <BodyImage> tags using the images map,
 * and re-attach each ```gallery photo's dimensions/alt/caption to its line.
 * Without the gallery pass a backup would keep the fence text but lose every
 * gallery photo's metadata, and re-importing it would yield a gallery the
 * renderer skips entirely. Exact inverse of posts.ts `normalizeBodyImages`.
 *
 * The inline pass runs only OUTSIDE gallery fences (`rewriteOutsideGalleries`):
 * a gallery line's text — a `caption-override` above all — may read like an
 * inline image and must reach the backup byte-for-byte.
 */
async function bodyToMdx(p: PostLocale): Promise<string> {
  return rewriteOutsideGalleries(await galleryFencesToMdx(p.bodyMarkdown, p.images), async (text) => {
    let out = text;
    // `markdownImages` reads the label with its backslash escapes (posts.ts
    // writes `\[`/`\]` via `imageMarkdown`); a naive `[^\]]*` stopped at the
    // first escaped bracket and exported the photo without its dimensions.
    for (const img of await markdownImages(text)) {
      const dims = p.images[img.url];
      if (!dims) continue;
      // Escape &, ", <, > (& first) so posts.ts normalizeBodyImages can decode the exact
      // inverse — a raw '>' in alt would otherwise defeat its tag regex on paste-back.
      const escapedAlt = unescapeAltText(img.alt)
        .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const tag = `<BodyImage src="${img.url}" width={${dims.width}} height={${dims.height}} alt="${escapedAlt}"${dims.format === 'jpeg' ? ' format="jpeg"' : ''} />`;
      // Callback form: a string replacement would read `$&`/`$1` in the alt as tokens.
      out = out.replaceAll(img.full, () => tag);
    }
    return out;
  });
}

export async function renderPostToMdx(pair: PostPair, locale: Locale, track?: PublicTrack, stopRoute?: PublicStopRoute): Promise<string> {
  const p = locale === 'de' ? pair.de : pair.en;
  const s = pair.shared;
  const lines = [
    '---',
    `title: ${q(p.title)}`,
    ...(p.seoTitle ? [`seoTitle: ${q(p.seoTitle)}`] : []),
    `date: ${s.date}`,
    `country: ${q(p.country)}`,
    `countryCode: ${q(s.countryCode)}`,
    `region: ${q(s.region)}`,
    `translationKey: ${q(pair.translationKey)}`,
    `excerpt: ${q(p.excerpt)}`,
    ...imageYaml('heroImage', p.heroImage),
    ...(p.titleImage ? imageYaml('titleImage', p.titleImage) : []),
    `coordinates: { lat: ${s.coordinates.lat}, lng: ${s.coordinates.lng} }`,
  ];
  if (s.route) lines.push(`route: ${q(s.route)}`);
  // `via`/`profile` travel inside each stop object (#513).
  if (s.stops?.length) lines.push(`stops: ${json(s.stops)}`);
  if (track !== undefined) lines.push(`track: ${json(validatePublicTrack(track))}`);
  if (stopRoute !== undefined) lines.push(`stopRoute: ${json(validatePublicStopRoute(stopRoute))}`);
  // Zod has it as `featured: z.boolean().optional()` (site/src/content.config.ts):
  // absent = not the cover. Writing `featured: false` would be valid but would
  // change every existing backup file, so the key is omitted when unset.
  if (s.featured) lines.push('featured: true');
  if (p.keyFacts && Object.keys(p.keyFacts).length) {
    lines.push('keyFacts:');
    for (const [k, v] of Object.entries(p.keyFacts)) lines.push(...keyFactYaml(k, v));
  }
  const body = await bodyToMdx(p);
  // Trimming an unterminated gallery's last invalid photo line would destroy
  // retained whitespace. Invalid source is an opaque backup payload, not a
  // candidate for export's otherwise unchanged outer-whitespace convention.
  const invalid = galleryDiagnostics(await analyzeGallerySource(body)).length > 0;
  lines.push('---', '', invalid ? body : body.trim());
  if (!invalid) lines.push('');
  return lines.join('\n');
}

export async function exportPost(pair: PostPair, baseDir: string, projection: PublishedTrackProjection): Promise<string[]> {
  // Resolve and validate every artifact before the first filesystem write. A
  // legacy slug must not leave a partial backup behind, a later source-map
  // failure must not export half a pair, and a newly requested translation must
  // not inherit the primary's retained track.
  const track = projection.track === undefined ? undefined : validatePublicTrack(projection.track);
  const stopRoute = projection.stopRoute === undefined ? undefined : validatePublicStopRoute(projection.stopRoute);
  const locales = projection.language.locales.filter(locale => !pair[locale].omitted && pair[locale].slug !== '');
  for (const locale of locales) checkSlug(pair[locale].slug, locale);
  const artifacts: { locale: Locale; slug: string; content: string }[] = [];
  for (const locale of locales) {
    artifacts.push({
      locale,
      slug: pair[locale].slug,
      content: await renderPostToMdx(pair, locale, projection.locales.includes(locale) ? track : undefined,
        projection.locales.includes(locale) ? stopRoute : undefined),
    });
  }
  const out: string[] = [];
  for (const { locale, slug, content } of artifacts) {
    const dir = join(baseDir, 'trips', locale);
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${slug}.mdx`);
    await writeFile(path, content, 'utf8');
    out.push(path);
  }
  return out;
}

export async function exportAll(
  pairs: PostPair[],
  baseDir: string,
  readTrack: (translationKey: string) => Promise<PublishedTrackProjection>,
): Promise<string[]> {
  const out: string[] = [];
  for (const pair of pairs) {
    // The store validates the complete retained snapshot set, independently of
    // working-copy route edits, detachment, or newly requested translations.
    const track = await readTrack(pair.translationKey);
    out.push(...(await exportPost(pair, baseDir, track)));
  }
  return out;
}
