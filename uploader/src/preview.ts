// Server-side draft preview: renders a post (draft or published) through the
// SAME markdown, layout-split, and image pipelines the site build uses, so the
// author sees what publish would produce — without touching the public site.
//
// @ai-context The cross-tree imports below reach into site/src/lib on purpose:
// the runtime executes via tsx with both trees present (/app/uploader and
// /app/site in the image — see the repo-root Dockerfile), and reusing
// renderMarkdownWithHeadings + transformBodyImages + storySections +
// resizeBodyImages guarantees build/preview parity, including the
// sanitize-then-inject <picture> XSS defense. Their deps
// (@astrojs/markdown-satteri, unified, rehype-*) resolve from site/node_modules,
// so typecheck/tests here need `npm ci` in site/ too (CI does this).
import { setImmediate } from 'node:timers/promises';
import { renderMarkdown, renderMarkdownWithHeadings, type MarkdownHeading } from '../../site/src/lib/render-markdown.js';
import {
  BASIC_PAGE_BODY_SIZES,
  STORY_BODY_SIZES,
  STORY_OPENING_SIZES,
  resizeBodyImages,
  transformBodyImages,
  type GalleryMetadata,
} from '../../site/src/lib/body-images.js';
import { SHIKI_CSS } from '../../site/src/lib/shiki-classes.js';
import { focusPosition, sourceFormats, srcset, fallbackSrc } from '../../site/src/lib/images.js';
import { coordsLabel, dateLabel } from '../../site/src/lib/format.js';
import { STAMP_INKS, regionShape, stampStyle } from '../../site/src/lib/stamp.js';
import { storySections } from '../../site/src/lib/story-opening.js';
import type { HeroImage, Locale, PostPair, PostShared } from './posts.js';
import { outstandingDetails } from '../public/expedition-details.js';
import type { StoredPagePair } from './pages.js';
import { ui } from '../../site/src/i18n/ui.js';

export interface PreviewRenderOptions {
  /** Whether the companion locale exists and is enabled, to render the language link. */
  otherLocaleAvailable?: boolean;
  /** Whether a GPX track is attached to this story (route caption is GPX-only, #512). */
  hasGpxTrack?: boolean;
}

// @ai-warning: several fields escaped here (hero.alt, keyFacts labels/values,
// coordinate/date strings) are typed as string but come from untyped jsonb
// columns, and draft saves only run validateDraft (title + slug) — so a draft
// may carry a non-string value where a string belongs. `.replaceAll` only
// exists on strings, so coerce first (mirrors the width/height guard in
// heroHtml); otherwise a non-string alt/keyFact would throw a TypeError and
// 500 the whole preview.
function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Parse a YYYY-MM-DD trip date to local midnight (mirrors postgres-loader.ts),
 * rejecting calendar rollovers (e.g. 2024-02-31) and UTC-shifting fallbacks.
 */
function parseLocalDate(raw: unknown): Date | undefined {
  if (typeof raw !== 'string') return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(2000, 0, 1);
  d.setFullYear(year, month - 1, day);
  if (Number.isNaN(d.getTime()) || d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
    return undefined;
  }
  return d;
}

/** Suppress hero alt only when it repeats the story title (mirrors trips.ts:heroAltOf). */
function resolvedHeroAlt(hero: HeroImage, isTitleImage: boolean, title: string): string {
  const rawAlt = String(hero.alt ?? '');
  if (isTitleImage) return rawAlt;
  return rawAlt.trim().toLowerCase() === String(title ?? '').trim().toLowerCase() ? '' : rawAlt;
}

/** Hero <picture> mirroring StoryHero.astro + RemoteImage.astro; empty for the draft '' placeholder. */
function heroHtml(hero: HeroImage | undefined, isTitleImage: boolean, title: string): string {
  if (!hero || typeof hero.src !== 'string' || hero.src.trim() === '') return '';
  // @ai-warning: heroImage is typed {width,height: number} but comes from the
  // posts.hero_image jsonb column, and draft saves only run validateDraft
  // (title + slug) — so width/height may be ANY JSON value here, including a
  // hostile string. Coerce to positive integers (mirrors validateForPublish)
  // before they reach the markup; the strings around them are escapeHtml'd,
  // but width/height are emitted as bare attribute values.
  const width = Number.isInteger(hero.width) && hero.width > 0 ? hero.width : 0;
  const height = Number.isInteger(hero.height) && hero.height > 0 ? hero.height : 0;
  if (width === 0 || height === 0) return '';
  if (hero.format !== undefined && hero.format !== 'jpeg') return '';
  const safeHero: HeroImage = { ...hero, width, height };
  const aspect = width / height;
  const sizes = `(max-width: 639px) 100vw, max(100vw, clamp(${240 * aspect}px, ${36 * aspect}vh, ${400 * aspect}px))`;
  // `.hero img` crops with `object-fit: cover` from `sm` upward, so the focal
  // point changes what the author sees here too. `focusPosition` does its own
  // clamping and returns undefined for an untouched centre, so nothing
  // untrusted reaches the attribute and pre-focus posts emit none.
  const focus = focusPosition(safeHero);
  const style = focus ? ` style="${escapeHtml(focus)}"` : '';
  const alt = resolvedHeroAlt(safeHero, isTitleImage, title);
  const sources = sourceFormats(safeHero)
    .map((format) => `    <source type="image/${format}" srcset="${escapeHtml(srcset(safeHero, format))}" sizes="${escapeHtml(sizes)}">`)
    .join('\n');
  return `<div class="hero"><picture>
${sources}
    <img src="${escapeHtml(fallbackSrc(safeHero))}" alt="${escapeHtml(alt)}" width="${width}" height="${height}" loading="eager" fetchpriority="high" decoding="async"${style}>
  </picture></div>`;
}

// Drawn plane path mirrored from site/src/components/Stamp.astro.
const STAMP_PLANE =
  'M12 2.2 14 9.2 22 13.2 22 15.1 14 13.6 13.1 19.8 16 21.9 16 22.9 12 21.9 8 22.9 8 21.9 10.9 19.8 10 13.6 2 15.1 2 13.2 10 9.2 Z';
const UNIQUE_STAMP_INKS = [...new Set(STAMP_INKS)];
const STAMP_VARIANT_CSS = [
  ...UNIQUE_STAMP_INKS.map((ink, idx) => `.stamp--ink-${idx} { --ink: ${ink}; }`),
  ...Array.from({ length: 11 }, (_, i) => i - 5).map((deg) => `.stamp--rot-${deg < 0 ? `n${-deg}` : deg} { --rot: ${deg}deg; }`),
].join('\n  ');

/** Arrival stamp SVG mirroring site/src/components/Stamp.astro. */
function stampHtml(countryCode: string, country: string, date: Date, region: string, locale: Locale): string {
  const code = String(countryCode ?? '').trim().toUpperCase();
  if (!code) return '';
  const shape = regionShape(String(region ?? ''));
  const { ink, border, rotation } = stampStyle(code);
  const inkIdx = Math.max(0, UNIQUE_STAMP_INKS.indexOf(ink as (typeof STAMP_INKS)[number]));
  const rotKey = rotation < 0 ? `n${-rotation}` : String(rotation);
  const stampClass = `stamp stamp--ink-${inkIdx} stamp--rot-${rotKey}`;
  const name = String(country ?? '').trim().toUpperCase();
  const status = ui[locale]['story.stamp'];
  const pad = (n: number) => String(n).padStart(2, '0');
  const when = `${pad(date.getDate())} ${pad(date.getMonth() + 1)} ${date.getFullYear()}`;
  const dashAttr = border === 'dashed' ? ' stroke-dasharray="5 3"' : '';
  const idSuffix = code.replace(/[^A-Z0-9]/g, '') || 'XX';
  const topId = `stamp-top-${idSuffix}`;
  const botId = `stamp-bot-${idSuffix}`;

  const svg = shape === 'circle'
    ? `<svg class="${stampClass}" viewBox="0 0 100 100" width="86" height="86" aria-hidden="true" role="presentation">
      <defs>
        <path id="${topId}" d="M 16,50 A 34,34 0 0 1 84,50" fill="none" />
        <path id="${botId}" d="M 18,50 A 32,32 0 0 0 82,50" fill="none" />
      </defs>
      <circle cx="50" cy="50" r="46" fill="none" stroke="currentColor" stroke-width="2"${dashAttr} />
      ${border === 'double' ? '<circle cx="50" cy="50" r="40" fill="none" stroke="currentColor" stroke-width="1" />' : ''}
      <text font-size="9" letter-spacing="1.2" fill="currentColor">
        <textPath href="#${topId}" startOffset="50%" text-anchor="middle">${escapeHtml(name)}</textPath>
      </text>
      <text font-size="6.5" letter-spacing="2" fill="currentColor">
        <textPath href="#${botId}" startOffset="50%" text-anchor="middle">★ ${escapeHtml(status)} ★</textPath>
      </text>
      <path d="${STAMP_PLANE}" fill="currentColor" transform="translate(43 28.5) scale(0.583)" />
      <text x="50" y="60" text-anchor="middle" font-size="12" font-weight="800" fill="currentColor">${escapeHtml(when)}</text>
    </svg>`
    : `<svg class="${stampClass}" viewBox="0 0 124 72" width="124" height="72" aria-hidden="true" role="presentation">
      <rect x="3" y="3" width="118" height="66" fill="none" stroke="currentColor" stroke-width="2"${dashAttr} />
      ${border === 'double' ? '<rect x="7" y="7" width="110" height="58" fill="none" stroke="currentColor" stroke-width="1" />' : ''}
      <circle cx="20" cy="19" r="10" fill="none" stroke="currentColor" stroke-width="1" />
      <text x="20" y="22" text-anchor="middle" font-size="8" font-weight="800" fill="currentColor">${escapeHtml(code)}</text>
      <path d="${STAMP_PLANE}" fill="currentColor" transform="translate(97 11.5) scale(0.583)" />
      <text x="64" y="42" text-anchor="middle" font-size="8.5" letter-spacing="1.2" fill="currentColor">${escapeHtml(name)}</text>
      <text x="64" y="60" text-anchor="middle" font-size="13" font-weight="800" fill="currentColor">${escapeHtml(when)}</text>
    </svg>`;

  return `<div class="story-hero__stamp">${svg}</div>`;
}

/** Table of contents disclosure mirroring site/src/components/Toc.astro. */
function tocHtml(headings: readonly MarkdownHeading[], locale: Locale, open: boolean): string {
  const items = headings.filter((h) => h.depth === 2);
  if (items.length <= 1) return '';
  const label = ui[locale]['story.toc'];
  const list = items
    .map((h) => `<li><a href="#${escapeHtml(encodeURIComponent(h.slug))}">${escapeHtml(h.text)}</a></li>`)
    .join('\n          ');
  return `<details id="story-contents" class="story-contents"${open ? ' open' : ''}>
      <summary>${escapeHtml(label)}</summary>
      <nav aria-label="${escapeHtml(label)}">
        <ul>
          ${list}
        </ul>
      </nav>
    </details>`;
}

/** Full-width key facts card mirroring site/src/components/KeyFacts.astro. */
function keyFactsHtml(facts: Record<string, string> | undefined, country: string, locale: Locale): string {
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) return '';
  const entries = Object.entries(facts);
  if (entries.length === 0) return '';
  const label = [ui[locale]['story.keyFactsAbout'], String(country ?? '').trim()].filter(Boolean).join(' ');
  const rows = entries
    .map(([key, value]) => `<div class="keyfacts__row"><dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd></div>`)
    .join('\n      ');
  return `<section class="story-keyfacts" aria-label="${escapeHtml(label)}">
    <dl class="keyfacts">
      ${rows}
    </dl>
  </section>`;
}

/** Valid reader-visible (non-via, named) stops from untyped draft jsonb. */
function validVisibleStops(stops: PostShared['stops']): Array<{ name: string; via?: false }> {
  if (!Array.isArray(stops)) return [];
  const valid: Array<{ name: string; via?: false }> = [];
  for (const s of stops as readonly unknown[]) {
    if (!s || typeof s !== 'object') continue;
    const stop = s as { name?: unknown; via?: unknown };
    if (stop.via || typeof stop.name !== 'string') continue;
    const name = stop.name.trim();
    if (name !== '') valid.push({ name });
  }
  return valid;
}

/** Script-free route/stops disclosure mirroring site/src/components/StoryMiniMap.astro. */
function routeDisclosureHtml(
  shared: PostShared,
  visibleStops: readonly { name: string }[],
  locale: Locale,
  hasCoords: boolean,
  hasGpxTrack: boolean,
  expanded: boolean,
  open: boolean,
): string {
  // #512: StoryMiniMap.astro renders the route caption only when a GPX track is attached.
  const routeText = hasGpxTrack && typeof shared.route === 'string' ? shared.route.trim() : '';
  if (visibleStops.length === 0 && routeText === '' && !hasCoords) return '';

  const sections: string[] = [];
  if (routeText !== '') {
    sections.push(`<section class="story-stops">
        <h3>${escapeHtml(ui[locale]['map.trackHeading'])}</h3>
        <p class="story-stops__route">${escapeHtml(routeText)}</p>
      </section>`);
  }
  if (visibleStops.length > 0) {
    const items = visibleStops.map((s) => `<li>${escapeHtml(s.name)}</li>`).join('\n          ');
    sections.push(`<section class="story-stops">
        <h3>${escapeHtml(ui[locale]['map.stopsHeading'])}</h3>
        <ol class="story-stops__list${expanded ? ' story-stops__list--expanded' : ''}">
          ${items}
        </ol>
      </section>`);
  }
  if (sections.length === 0 && hasCoords) {
    sections.push(`<p class="story-stops__coords">${escapeHtml(coordsLabel(shared.coordinates))}</p>`);
  }

  return `<details class="story-disclosure story-route"${open || expanded ? ' open' : ''}>
      <summary>${escapeHtml(ui[locale]['map.miniLabel'])}</summary>
      ${sections.join('\n      ')}
    </details>`;
}

// Design tokens and story styles mirroring site/src/styles/global.css,
// StoryHero.astro, StoryPage.astro, Stamp.astro, Toc.astro, KeyFacts.astro,
// StoryMiniMap.astro, and @tailwindcss/typography's `prose prose-lg`.
// Layered so unlayered SHIKI_CSS at the end wins over prose `pre` defaults.
const STYLE = `
@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url('/admin/fonts/inter-latin-wght-normal.woff2') format('woff2');
}
@font-face {
  font-family: 'IBM Plex Mono';
  font-style: normal;
  font-weight: 400;
  font-display: swap;
  src: url('/admin/fonts/ibm-plex-mono-latin-400-normal.woff2') format('woff2');
}
@font-face {
  font-family: 'IBM Plex Mono';
  font-style: normal;
  font-weight: 600;
  font-display: swap;
  src: url('/admin/fonts/ibm-plex-mono-latin-600-normal.woff2') format('woff2');
}

@layer base, prose, components;

@layer base {
  :root {
    color-scheme: light dark;
    --color-paper: #fbfbfd;
    --color-canvas: light-dark(var(--color-paper), #111e2b);
    --color-navy: #142a42;
    --color-heading: light-dark(var(--color-navy), #eef3f8);
    --color-ink: light-dark(#16212e, #dbe4ed);
    --color-brand-red: #d23b30;
    --color-brand-red-light: #ff5a4e;
    --color-accent: light-dark(var(--color-brand-red), var(--color-brand-red-light));
    --font-sans: 'Inter', ui-sans-serif, system-ui, sans-serif;
    --font-mono: 'IBM Plex Mono', ui-monospace, 'SFMono-Regular', monospace;
    --tracking-log: 0.18em;
    --container-story-wide: 66rem;
    --container-story-rail: 18rem;
    --container-story-column: calc(100% - var(--container-story-rail) - 3rem);
    background: var(--color-canvas);
  }

  *, *::before, *::after { box-sizing: border-box; }

  body {
    margin: 0;
    min-height: 100dvh;
    background: var(--color-canvas);
    color: var(--color-ink);
    font-family: var(--font-sans);
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
  }

  :focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: 2px;
  }

  ::selection {
    background-color: color-mix(in oklab, var(--color-accent) 22%, transparent);
    color: var(--color-ink);
  }
}

@layer prose {
  /* Mirrors @tailwindcss/typography prose-lg dark:prose-invert + StoryPage PROSE */
  .story-body {
    font-size: 1.125rem;
    line-height: 1.7777778;
    color: var(--color-ink);
    max-width: none;
  }

  .story-body > :first-child { margin-top: 0; }
  .story-body > :last-child { margin-bottom: 0; }

  .story-opening > p:first-of-type::first-letter {
    float: left;
    margin-inline-end: 0.75rem;
    font-size: 3rem;
    line-height: 1;
    font-weight: 800;
    color: var(--color-accent);
  }

  .story-body p {
    margin-block: 1.3333333em;
    overflow-wrap: break-word;
  }

  .story-body h1,
  .story-body h2,
  .story-body h3,
  .story-body h4,
  .story-body h5,
  .story-body h6 {
    font-weight: 800;
    color: var(--color-heading);
    overflow-wrap: break-word;
  }

  .story-body h1 {
    font-size: 2.6666667em;
    margin-top: 0;
    margin-bottom: 0.8333333em;
    line-height: 1;
  }

  .story-body h2 {
    font-size: 1.6666667em;
    margin-top: 1.8666667em;
    margin-bottom: 1.0666667em;
    line-height: 1.3333333;
  }

  .story-body h3 {
    font-size: 1.3333333em;
    margin-top: 1.6666667em;
    margin-bottom: 0.6666667em;
    line-height: 1.5;
  }

  .story-body h4,
  .story-body h5,
  .story-body h6 {
    font-size: 1em;
    margin-top: 1.7777778em;
    margin-bottom: 0.4444444em;
    line-height: 1.5555556;
  }

  .story-body :is(h2, h3, h4, hr) + * { margin-top: 0; }

  .story-body a {
    font-weight: 600;
    color: var(--color-accent);
    text-decoration: none;
  }
  .story-body a:hover { text-decoration: underline; }
  .page-preview .story-body a { text-decoration: underline; text-underline-offset: 2px; }

  .story-body strong { font-weight: 600; color: var(--color-heading); }

  .story-body blockquote {
    margin-block: 1.6666667em;
    margin-inline: 0;
    border-inline-start: 2px solid color-mix(in oklab, var(--color-accent) 60%, transparent);
    background: color-mix(in oklab, var(--color-heading) 2%, transparent);
    padding: 0.75rem 1.25rem;
    font-style: italic;
    font-weight: 500;
    color: var(--color-heading);
    quotes: "\\201C""\\201D""\\2018""\\2019";
  }
  .story-body blockquote > :first-child { margin-top: 0; }
  .story-body blockquote > :last-child { margin-bottom: 0; }
  .story-body blockquote p:first-of-type::before { content: open-quote; }
  .story-body blockquote p:last-of-type::after { content: close-quote; }

  .story-body ul,
  .story-body ol {
    margin-block: 1.3333333em;
    padding-inline-start: 1.5555556em;
  }
  .story-body li {
    margin-block: 0.6666667em;
    padding-inline-start: 0.4444444em;
    overflow-wrap: break-word;
  }
  .story-body li::marker {
    color: color-mix(in oklab, var(--color-ink) 55%, transparent);
  }
  .story-body > :is(ul, ol) > li p { margin-block: 0.8888889em; }
  .story-body > :is(ul, ol) > li > p:first-child { margin-top: 1.3333333em; }
  .story-body > :is(ul, ol) > li > p:last-child { margin-bottom: 1.3333333em; }
  .story-body :is(ul, ol) :is(ul, ol) { margin-block: 0.8888889em; }

  .story-body dl { margin-block: 1.3333333em; }
  .story-body dt {
    margin-top: 1.3333333em;
    font-weight: 600;
    color: var(--color-heading);
  }
  .story-body dd {
    margin: 0.6666667em 0 0;
    padding-inline-start: 1.5555556em;
  }

  .story-body hr {
    border: 0;
    border-top: 1px solid color-mix(in oklab, var(--color-heading) 15%, transparent);
    margin-block: 3.1111111em;
  }

  .story-body figure { margin-block: 1.7777778em; margin-inline: 0; }
  .story-body figure.my-8 { margin-block: 2rem; }
  .story-body img {
    display: block;
    max-width: 100%;
    height: auto;
    margin-block: 1.7777778em;
  }
  .story-body picture { display: block; margin-block: 1.7777778em; }
  .story-body picture > img { margin-block: 0; }
  .story-body picture[data-body-image] > img { width: 100%; border-radius: 0.5rem; }
  .story-body figure > * { margin-block: 0; }
  .story-body figcaption {
    font-size: 0.8888889em;
    line-height: 1.5;
    margin-top: 1em;
    color: color-mix(in oklab, var(--color-ink) 75%, transparent);
  }

  .story-body code {
    font-family: var(--font-mono);
    font-size: 0.8888889em;
    font-weight: 600;
    color: var(--color-heading);
  }
  .story-body code::before,
  .story-body code::after { content: "\`"; }
  .story-body :is(a, h1, h2, h3, h4, blockquote, thead th) code { color: inherit; }
  .story-body pre {
    overflow-x: auto;
    font-family: var(--font-mono);
    font-size: 0.8888889em;
    line-height: 1.75;
    margin-block: 2em;
    border-radius: 0.375rem;
    padding: 1em 1.5em;
    background-color: light-dark(#1f2937, rgb(0 0 0 / 50%));
    color: light-dark(#e5e7eb, #d1d5db);
  }
  .story-body pre code {
    font-weight: inherit;
    font-size: inherit;
    color: inherit;
  }
  .story-body pre code::before,
  .story-body pre code::after { content: none; }

  .story-body table {
    width: 100%;
    table-layout: auto;
    border-collapse: collapse;
    margin-block: 2em;
    font-size: 0.8888889em;
    line-height: 1.5;
  }
  .story-body thead {
    border-bottom: 1px solid color-mix(in oklab, var(--color-heading) 25%, transparent);
  }
  .story-body thead th {
    color: var(--color-heading);
    font-weight: 600;
    text-align: start;
    vertical-align: bottom;
    padding: 0 0.75em 0.75em;
  }
  .story-body thead th:first-child,
  .story-body tbody td:first-child { padding-inline-start: 0; }
  .story-body thead th:last-child,
  .story-body tbody td:last-child { padding-inline-end: 0; }
  .story-body tbody tr {
    border-bottom: 1px solid color-mix(in oklab, var(--color-heading) 15%, transparent);
  }
  .story-body tbody tr:last-child { border-bottom: 0; }
  .story-body tbody td {
    vertical-align: baseline;
    padding: 0.75em;
  }
}

@layer components {
  .banner {
    background: var(--color-brand-red);
    color: #fff;
    padding: 0.65rem 1rem;
    text-align: center;
    font-family: var(--font-mono);
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: var(--tracking-log);
    text-transform: uppercase;
    line-height: 1.5;
  }

  /* ── StoryHero.astro ──────────────────────────────────────────────────── */
  .story-hero { background: var(--color-canvas); }
  .hero img { display: block; width: 100%; height: auto; object-fit: cover; }
  @media (width >= 40rem) {
    .hero img { height: 36vh; max-height: 400px; min-height: 240px; }
  }

  .story-hero__header {
    margin-inline: auto;
    display: grid;
    max-width: 48rem;
    grid-template-columns: minmax(0, 1fr) auto;
    column-gap: 1rem;
    padding: 1.5rem 1.25rem 1rem;
  }
  @media (width >= 40rem) {
    .story-hero__header { padding-top: 2rem; }
  }
  @media (width >= 64rem) {
    .story-hero__header {
      max-width: calc(var(--container-story-wide) + 2.5rem);
      column-gap: 3rem;
    }
  }

  .story-hero__meta {
    grid-column: span 2 / span 2;
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    column-gap: 0.75rem;
    row-gap: 0.25rem;
    margin: 0;
    font-family: var(--font-mono);
    font-size: 0.75rem;
    line-height: 1rem;
    letter-spacing: var(--tracking-log);
    text-transform: uppercase;
    color: color-mix(in oklab, var(--color-heading) 70%, transparent);
  }
  .story-hero__meta-place { overflow-wrap: break-word; font-weight: 600; }
  .story-hero__meta-coords { white-space: nowrap; }
  @media (width >= 64rem) {
    .story-hero__meta { grid-column: span 1 / span 1; }
  }

  .story-hero__title {
    grid-column: span 2 / span 2;
    margin: 0.5rem 0 0;
    font-size: 1.5rem;
    line-height: 1.12;
    font-weight: 800;
    text-wrap: balance;
    overflow-wrap: break-word;
    hyphens: auto;
    color: var(--color-heading);
  }
  @media (width >= 40rem) {
    .story-hero__title { font-size: 1.875rem; hyphens: none; }
  }
  @media (width >= 48rem) {
    .story-hero__title { font-size: 2.25rem; }
  }
  @media (width >= 64rem) {
    .story-hero__title { grid-column: span 1 / span 1; }
  }

  .story-hero__lang { margin-top: 1rem; min-width: 0; align-self: center; }
  .story-hero__lang-link {
    display: inline-flex;
    min-height: 44px;
    align-items: center;
    gap: 0.5rem;
    border-radius: 0.125rem;
    padding-block: 0.5rem;
    font-size: 0.875rem;
    line-height: 1.25rem;
    font-weight: 500;
    color: var(--color-heading);
    text-decoration: none;
    text-underline-offset: 4px;
    transition: color 150ms ease;
  }
  .story-hero__lang-link:hover,
  .story-hero__lang-link:active { color: var(--color-accent); text-decoration: underline; }
  .story-hero__lang-link svg { width: 1rem; height: 1rem; flex-shrink: 0; }

  .story-hero__stamp {
    isolation: isolate;
    margin-top: 1rem;
    flex-shrink: 0;
    align-self: center;
    border-radius: 0.125rem;
    background: var(--color-paper);
    padding: 0.5rem;
  }
  @media (width >= 64rem) {
    .story-hero__stamp {
      grid-column-start: 2;
      grid-row: 1 / span 3;
      margin-top: 0;
      align-self: start;
      justify-self: end;
    }
  }
  .stamp {
    display: block;
    color: var(--ink);
    opacity: 1;
    mix-blend-mode: multiply;
    transform: rotate(var(--rot));
  }
  .stamp text {
    font-family: var(--font-mono);
    text-transform: uppercase;
  }
  ${STAMP_VARIANT_CSS}

  /* ── StoryPage.astro layout & spread ──────────────────────────────────── */
  .story-main {
    margin-inline: auto;
    max-width: 48rem;
    padding: 1.25rem 1.25rem 2.5rem;
  }
  @media (width >= 40rem) {
    .story-main { padding-top: 1.5rem; }
  }
  @media (width >= 64rem) {
    .story-main { max-width: 72rem; }
  }

  .story-itinerary-map {
    margin-inline: auto;
    max-width: var(--container-story-wide);
  }
  .story-column {
    margin-inline: auto;
    max-width: 48rem;
  }
  .story-stack { margin-bottom: 2rem; }
  .story-spread, .story-rail, .story-rail__stack { display: contents; }
  .story-rest { margin-top: 2.75rem; margin-inline: auto; }

  @media (width >= 64rem) {
    .story-spread {
      display: block;
      max-width: var(--container-story-wide);
      margin-inline: auto;
      container-type: inline-size;
    }
    .story-rest {
      margin-top: 4rem;
      max-width: var(--container-story-wide);
    }
    .story-rail {
      display: block;
      position: static;
      top: 0.5rem;
      float: right;
      clear: right;
      width: var(--container-story-rail);
      margin-left: 3rem;
    }
    .story-rail__stack { display: block; }
    .story-opening--spread { width: var(--container-story-column); }
    .story-spread .jgal--breakout,
    .story-spread .jgal--slider {
      --jgal-w: 100cqw;
      margin-inline: 0;
      clear: right;
    }
  }

  /* ── Toc.astro ────────────────────────────────────────────────────────── */
  .story-contents {
    margin-bottom: 1.5rem;
    border-block: 1px solid color-mix(in srgb, var(--color-heading) 15%, transparent);
    background: var(--color-canvas);
    color: var(--color-heading);
  }
  /* Without JS to auto-collapse on narrow viewports, only stick the compact
     closed strip below lg so an open TOC never covers the reading viewport
     and desktop TOCs always stay static regardless of open/closed state. */
  @media (width < 64rem) {
    .story-contents:not([open]) {
      position: sticky;
      top: 0.5rem;
      z-index: 20;
    }
    .story-reading:has(.story-contents:not([open])) .story-body :is(h2, h3, h4, h5, h6) {
      scroll-margin-top: 5rem;
    }
  }
  .story-contents summary {
    min-height: 44px;
    padding: 0.75rem 1rem;
    font-size: 0.875rem;
    font-weight: 600;
    line-height: 1.5;
    cursor: pointer;
  }
  .story-contents summary::marker { color: var(--color-accent); }
  .story-contents nav {
    max-height: min(60vh, 24rem);
    max-height: min(60dvh, 24rem);
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    scrollbar-color: var(--color-heading) var(--color-canvas);
    padding: 0 0.5rem 0.5rem;
  }
  .story-contents ul { margin: 0; padding: 0; list-style: none; }
  .story-contents a {
    display: flex;
    align-items: center;
    min-height: 44px;
    padding: 0.625rem 0.5rem;
    color: var(--color-ink);
    font-size: 1rem;
    line-height: 1.5;
    overflow-wrap: anywhere;
    text-decoration: underline;
    text-decoration-color: color-mix(in srgb, var(--color-heading) 25%, transparent);
    text-underline-offset: 0.2em;
  }
  .story-contents summary:focus-visible,
  .story-contents a:focus-visible { outline: 2px solid var(--color-accent); outline-offset: -2px; }
  .story-contents summary:active,
  .story-contents a:active {
    background: color-mix(in srgb, var(--color-heading) 7%, var(--color-canvas));
    color: var(--color-accent);
  }
  @media (hover: hover) {
    .story-contents summary:hover,
    .story-contents a:hover { color: var(--color-accent); }
  }
  .story-body :is(h2, h3, h4, h5, h6) { scroll-margin-top: 2rem; }
  .story-rail details:not(.story-contents),
  .story-rail details:not(.story-contents) > summary { scroll-margin-top: 4rem; }
  @media (width >= 64rem) {
    .story-contents { position: static; z-index: auto; }
    .story-contents summary { padding-inline: 0; }
    .story-contents nav { max-height: none; overflow: visible; padding-inline: 0; }
    .story-contents a { padding-inline: 0.25rem; margin-inline: -0.25rem; }
    .story-rail details:not(.story-contents),
    .story-rail details:not(.story-contents) > summary { scroll-margin-top: 2rem; }
  }
  @media print { .story-contents { display: none; } }

  /* ── KeyFacts.astro card & StoryMiniMap.astro disclosures ─────────────── */
  .story-keyfacts {
    margin: 0 auto 2rem;
    max-width: var(--container-story-wide);
  }
  .keyfacts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
    column-gap: 1.5rem;
    row-gap: 1rem;
    margin: 0;
    padding: 1.25rem;
    border: 1px solid color-mix(in oklab, var(--color-heading) 20%, transparent);
    border-radius: 0.5rem;
    background: var(--color-canvas);
  }
  .keyfacts__row { min-width: 0; overflow-wrap: anywhere; }
  .keyfacts dt {
    font-family: var(--font-mono);
    font-size: 0.75rem;
    line-height: 1rem;
    letter-spacing: var(--tracking-log);
    text-transform: uppercase;
    color: color-mix(in oklab, var(--color-heading) 70%, transparent);
  }
  .keyfacts dd {
    margin: 0.25rem 0 0;
    font-size: 1rem;
    line-height: 1.5;
    font-weight: 600;
    color: var(--color-heading);
  }

  .story-disclosure {
    margin-bottom: 1.5rem;
    border-bottom: 1px solid color-mix(in oklab, var(--color-heading) 15%, transparent);
    background: var(--color-canvas);
  }
  .story-disclosure > summary {
    min-height: 44px;
    cursor: pointer;
    padding-block: 0.75rem;
    font-size: 0.875rem;
    line-height: 1.25rem;
    font-weight: 600;
    color: var(--color-heading);
    overflow-wrap: anywhere;
  }
  .story-disclosure > summary::marker { color: var(--color-accent); }
  @media (hover: hover) {
    .story-disclosure > summary:hover { color: var(--color-accent); }
  }

  .story-stops {
    margin-bottom: 1.25rem;
    font-size: 0.875rem;
    line-height: 1.5;
    color: var(--color-ink);
  }
  .story-stops h3 {
    margin: 0.5rem 0 0;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--color-heading);
  }
  .story-stops__route { margin: 0.5rem 0 0; overflow-wrap: break-word; }
  .story-stops__list {
    margin: 0.75rem 0 0;
    padding: 0;
    list-style: decimal inside;
  }
  .story-stops__list li { margin-top: 0.25rem; overflow-wrap: break-word; }
  .story-stops__list--expanded {
    display: flex;
    flex-wrap: wrap;
    column-gap: 2rem;
    row-gap: 0.5rem;
    font-weight: 600;
  }
  .story-stops__list--expanded li { margin-top: 0; }
  .story-stops__list--expanded li::marker { color: var(--color-accent); }
  .story-stops__coords {
    margin: 0.25rem 0 1.25rem;
    font-family: var(--font-mono);
    font-size: 0.75rem;
    letter-spacing: var(--tracking-log);
    color: color-mix(in oklab, var(--color-heading) 70%, transparent);
  }

  /* ── BasicPage.astro preview container ────────────────────────────────── */
  .page-preview {
    margin-inline: auto;
    max-width: 48rem;
    padding: 3.5rem 1.25rem;
    overflow-wrap: anywhere;
  }
  .page-preview__title {
    margin: 0 0 1.5rem;
    font-size: 1.875rem;
    line-height: 1.2;
    font-weight: 800;
    color: var(--color-heading);
  }
  @media (width >= 48rem) {
    .page-preview__title { font-size: 2.25rem; }
  }

  /* ── Gallery rules hand-mirrored from site/src/styles/global.css ────────
     preview.test.ts asserts every .jgal selector in global.css appears here —
     change the two together. */
  .jgal { margin-block: 2rem; container-type: inline-size; }
  .jgal__item { margin: 0; min-width: 0; }
  .jgal__item a { display: block; font-weight: normal; text-decoration: none; }
  .jgal__item picture { margin: 0; }
  .jgal__item img { display: block; width: 100%; height: auto; border-radius: 0.5rem; margin: 0; }
  .jgal__cap { margin-top: 0.4rem; font-size: 0.8rem; line-height: 1.4; color: light-dark(#4a5563, var(--color-ink)); }
  .jgal__item a:focus-visible, .jgal__track:focus-visible { outline: 3px solid var(--color-accent); outline-offset: 3px; }
  .jgal--breakout, .jgal--slider { --jgal-w: min(100% + 24rem, 100vw - 3.5rem, 1112px); width: var(--jgal-w); margin-inline: calc((100% - var(--jgal-w)) / 2); }
  .jgal--breakout, .jgal--column { display: flex; flex-direction: column; gap: 0.75rem; }
  .jgal__row { display: flex; flex-wrap: nowrap; gap: 0.75rem; max-width: var(--jgal-maxw, none); }
  .jgal__row > .jgal__item { flex: calc(var(--r) * 100) 1 0; }
  .jgal--slider { position: relative; }
  .jgal__track { display: flex; flex-wrap: nowrap; gap: 0.75rem; overflow-x: auto; scroll-snap-type: x mandatory; scroll-behavior: smooth; scrollbar-width: thin; padding-bottom: 0.5rem; }
  .jgal__track > .jgal__item { flex: 0 0 calc((100% - 1.5rem) / 3); scroll-snap-align: start; }
  .jgal__track > .jgal__item img { aspect-ratio: 3 / 2; object-fit: cover; }
  /* The nav buttons stay hidden here for real: the preview page loads no JS,
     so nothing would ever reveal them. The rules are mirrored anyway, because
     the parity test compares selector sets, not what the preview uses. */
  .jgal__nav { position: absolute; top: calc(50% - 1.75rem); z-index: 1; display: flex; align-items: center; justify-content: center; width: 2.75rem; height: 2.75rem; padding: 0; border: 0; border-radius: 999px; background: rgb(20 42 66 / 0.82); color: #fff; font-size: 1.5rem; line-height: 1; cursor: pointer; }
  .jgal__nav[hidden] { display: none; }
  .jgal__nav--prev { left: 0.5rem; }
  .jgal__nav--next { right: 0.5rem; }
  .jgal__nav:disabled { opacity: 0.3; cursor: default; }
  .jgal__nav:focus-visible { outline: 3px solid #fff; outline-offset: 2px; }
  @container (max-width: 900px) {
    .jgal__track > .jgal__item { flex-basis: calc((100% - 0.75rem) / 2); }
  }
  @container (max-width: 600px) {
    .jgal__row { flex-wrap: wrap; max-width: none; }
    .jgal__row > .jgal__item { flex: 1 0 100%; }
    .jgal__track > .jgal__item { flex-basis: 100%; }
  }
  @media (prefers-reduced-motion: reduce) {
    .jgal__track { scroll-behavior: auto; }
  }
}

/* Code-block palette, generated from the Shiki theme (#124): unlayered so it
   wins over @layer prose's pre rules, matching Base.astro. */
${SHIKI_CSS}
`;

/**
 * Content-Security-Policy for the preview reply. The page is static markup
 * with one inline <style>, bundled same-origin fonts, and inline `style`
 * attributes on gallery items / hero focus — nothing else is needed,
 * so everything else is denied: a future sanitizer regression that lets a
 * `<script>` through lands on the author's admin origin as a no-op instead of
 * as session XSS. Images come from the app's own image base (plus 'self',
 * which is the same origin in production).
 *
 * @ai-note The preview therefore refuses images from any OTHER origin, where
 * the live site would still load them — a foreign hero shows as a broken image
 * here. That is the intended trade: the admin session is what a CSP protects.
 */
export function previewCsp(imageOrigin: string): string {
  return [
    "default-src 'none'",
    `img-src 'self' ${new URL(imageOrigin).origin}`,
    "font-src 'self'",
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * Full standalone HTML page for one locale of a post pair. All frontmatter
 * strings are HTML-escaped; the body goes through renderMarkdownWithHeadings →
 * transformBodyImages (which sanitizes the HTML before injecting <picture>) →
 * storySections → resizeBodyImages, matching StoryPage.astro.
 *
 * @param imageOrigin the app's own image base URL (`cfg.baseUrl`) — the only
 *   origin a ```gallery fence may reference. Passed in rather than read from
 *   the environment so `transformBodyImages` stays pure: it runs both under
 *   `astro build` and here under tsx, where `import.meta.env` does not exist.
 *   Sourcing it from the app's own config (instead of the site build's
 *   `PUBLIC_BASE_URL` fallback) is what makes draft galleries work on a dev
 *   machine as well as in production.
 * @param galleryMetadata this locale's CURRENT Media-library gallery alt/caption
 *   (`loadGalleryMetadata`), so a draft preview shows what the next site build
 *   will. Only galleries consult it; hero and inline alt stay the post's own.
 */
export async function renderPreviewHtml(
  pair: PostPair,
  locale: Locale,
  imageOrigin: string,
  galleryMetadata?: GalleryMetadata,
  options?: PreviewRenderOptions,
): Promise<string> {
  const post = pair[locale];
  const shared = pair.shared;
  const { html: rawHtml, headings } = await renderMarkdownWithHeadings(post.bodyMarkdown);
  const transformed = await transformBodyImages(rawHtml, post.images, imageOrigin, {
    locale,
    inlineSizes: STORY_BODY_SIZES,
    schedule: () => setImmediate(),
  }, galleryMetadata);

  const visibleStops = validVisibleStops(shared.stops);
  const split = storySections(transformed, headings, visibleStops);
  const itinerary = split.kind === 'itinerary';

  const outstanding = outstandingDetails(shared);
  const parsedDate = !outstanding.includes('date') ? parseLocalDate(shared.date) : undefined;
  const country = String(post.country ?? '').trim();
  const placeParts = [
    parsedDate ? dateLabel(parsedDate, locale) : '',
    country,
  ].filter((part) => part !== '');
  // An outstanding point (#705: generated, not yet affirmed) is no location;
  // an authored 0/0 is one and renders like any other.
  const hasCoords = Boolean(
    shared.coordinates
    && typeof shared.coordinates.lat === 'number'
    && typeof shared.coordinates.lng === 'number'
    && Number.isFinite(shared.coordinates.lat)
    && Number.isFinite(shared.coordinates.lng)
    && !outstanding.includes('coordinates'),
  );
  const showStamp = Boolean(
    parsedDate
    && !outstanding.includes('countryCode')
    && !outstanding.includes('region')
    && typeof shared.countryCode === 'string'
    && shared.countryCode.trim() !== '',
  );

  const hasGpxTrack = Boolean(options?.hasGpxTrack);
  const railOpen = split.kind === 'journal';
  const toc = tocHtml(headings, locale, railOpen);
  const facts = keyFactsHtml(post.keyFacts, country, locale);
  const routeInRail = !itinerary ? routeDisclosureHtml(shared, visibleStops, locale, hasCoords, hasGpxTrack, false, railOpen) : '';
  const itineraryRoute = itinerary ? routeDisclosureHtml(shared, visibleStops, locale, hasCoords, hasGpxTrack, true, true) : '';
  const stackHtml = [toc, routeInRail].filter(Boolean).join('\n          ');
  const journal = split.kind === 'journal' && stackHtml !== '';

  // When a journal draft has no rail furniture at all, keep the whole body in
  // one 48rem column rather than jumping from 48rem opening to 66rem remainder.
  const opening = journal
    ? resizeBodyImages(split.opening, STORY_OPENING_SIZES)
    : resizeBodyImages(split.kind === 'journal' ? transformed : split.opening, split.kind === 'journal' ? BASIC_PAGE_BODY_SIZES : STORY_BODY_SIZES);
  const rest = journal ? resizeBodyImages(split.rest, STORY_BODY_SIZES) : '';

  const banner = ui[locale]['editor.chrome.publicationPreview'];
  const rawTitle = String(post.title ?? '');
  const title = rawTitle.trim() === '' ? '(untitled)' : rawTitle;
  const otherLocale: Locale = locale === 'de' ? 'en' : 'de';
  const langLink = options?.otherLocaleAvailable
    ? `<a href="?locale=${otherLocale}" lang="${otherLocale}" hreflang="${otherLocale}" class="story-hero__lang-link"><span>${escapeHtml(ui[locale]['story.otherLang'])}</span><svg aria-hidden="true" focusable="false" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 8h10M9 4l4 4-4 4" stroke-linecap="round" stroke-linejoin="round" /></svg></a>`
    : '';
  const hero = heroHtml(post.titleImage ?? post.heroImage, Boolean(post.titleImage), rawTitle);
  const stamp = showStamp && parsedDate
    ? stampHtml(shared.countryCode, country, parsedDate, shared.region, locale)
    : '';

  const metaParts: string[] = [];
  if (placeParts.length > 0) metaParts.push(`<span class="story-hero__meta-place">${escapeHtml(placeParts.join(' · '))}</span>`);
  if (hasCoords) metaParts.push(`<span class="story-hero__meta-coords">${escapeHtml(coordsLabel(shared.coordinates))}</span>`);
  const metaLine = metaParts.length > 0 ? `<p class="story-hero__meta">${metaParts.join(' ')}</p>` : '';

  const railWrapper = stackHtml !== ''
    ? `<div${journal ? ' class="story-rail"' : ''}>
        <div class="${journal ? 'story-rail__stack' : 'story-stack'}">
          ${stackHtml}
        </div>
      </div>`
    : '';

  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · ${escapeHtml(banner)}</title>
<style>${STYLE}</style>
</head>
<body>
<div class="banner">${escapeHtml(banner)} · ${locale.toUpperCase()}<br>${escapeHtml(ui[locale]['editor.chrome.publicationPreviewMedia'])}</div>
<header class="story-hero">
  ${hero}
  <div class="story-hero__header">
    ${metaLine}
    <h1 class="story-hero__title">${escapeHtml(title)}</h1>
    <div class="story-hero__lang">${langLink}</div>
    ${stamp}
  </div>
</header>
<main class="story-main">
  ${facts}
  <div class="story-reading" data-story-layout="${split.kind}">
    ${itineraryRoute ? `<div class="story-itinerary-map">${itineraryRoute}</div>` : ''}
    <div class="${journal ? 'story-spread' : 'story-column'}">
      ${railWrapper}
      <article class="story-body story-opening${journal ? ' story-opening--spread' : ''}">
${opening}
      </article>
    </div>
    ${rest !== '' ? `<article class="story-body story-rest">\n${rest}\n    </article>` : ''}
  </div>
</main>
</body>
</html>
`;
}

/** Page preview uses the same sanitized body and local gallery overlay as story preview. */
export async function renderPagePreviewHtml(pair: StoredPagePair, locale: Locale, imageOrigin: string, metadata?: GalleryMetadata): Promise<string> {
  const row = pair[locale];
  const body = await transformBodyImages(await renderMarkdown(row.bodyMarkdown), row.images, imageOrigin, {
    locale,
    inlineSizes: BASIC_PAGE_BODY_SIZES,
    schedule: () => setImmediate(),
  }, metadata);
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="robots" content="noindex">
<title>${escapeHtml(row.title)} · ${escapeHtml(ui[locale]['pages.preview'])}</title><style>${STYLE}</style></head>
<body><div class="banner">${escapeHtml(ui[locale]['pages.preview'])}</div><main class="page-preview"><h1 class="page-preview__title">${escapeHtml(row.title)}</h1><article class="story-body">${body}</article></main></body></html>`;
}
