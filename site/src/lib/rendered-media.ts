import type { Properties } from 'hast';
import rehypeParse from 'rehype-parse';
import { unified } from 'unified';
import { EXIT, visit } from 'unist-util-visit';
import { sanitizedBodyTree } from './gallery-identity.js';

const parser = unified().use(rehypeParse, { emitParseErrors: true, missingDoctype: false });

// A srcset URL runs to ASCII whitespace, not the first comma (data URLs and
// query strings can contain commas). A trailing comma ends a bare candidate.
function visitSrcset(value: string, accept: (url: string) => void): void {
  const space = /[\t\n\f\r ]/;
  let pos = 0;
  while (pos < value.length) {
    while (pos < value.length && (space.test(value[pos]!) || value[pos] === ',')) pos++;
    const start = pos;
    while (pos < value.length && !space.test(value[pos]!)) pos++;
    if (start === pos) break;
    let end = pos;
    while (value[end - 1] === ',') end--;
    accept(value.slice(start, end));
    if (end < pos) continue;
    // Descriptors end at the next comma outside parentheses.
    let parenthesized = false;
    while (pos < value.length) {
      const char = value[pos++];
      if (char === '(') parenthesized = true;
      if (char === ')') parenthesized = false;
      if (!parenthesized && char === ',') break;
    }
  }
}

function visitImageAttributes(properties: Properties, accept: (url: string) => void): void {
  if (typeof properties.src === 'string') accept(properties.src);
  if (typeof properties.srcSet === 'string') visitSrcset(properties.srcSet, accept);
}

/** Saved content protects actual sanitized elements, even inside a gallery
 * that cannot resolve and therefore keeps its original pre/code subtree.
 * Escaped examples and gallery lines are text, not image elements. */
export function savedBodyImageSources(html: string): string[] {
  const sources: string[] = [];
  const collect = (src: string) => { if (src) sources.push(src); };
  visit(sanitizedBodyTree(html), 'element', ({ tagName, properties }) => {
    if (tagName === 'img' || tagName === 'source') visitImageAttributes(properties, collect);
  });
  return sources;
}

/** Inspect completed pages, not the sanitized body subset: the surrounding
 * layout, social metadata, lightbox links and map supply URLs of their own. */
export function visitRenderedMedia(html: string, documentUrl: URL, accept: (url: URL) => void): void {
  const file = { value: html, messages: [] };
  const tree = parser.parse(file);
  if (!html.trim() || file.messages.length) throw new Error('Invalid rendered HTML');
  let base = documentUrl;
  visit(tree, 'element', ({ tagName, properties }) => {
    if (tagName === 'base' && typeof properties.href === 'string') {
      base = new URL(properties.href, documentUrl);
      return EXIT;
    }
  });
  const source = (raw: string) => {
    const url = URL.parse(raw, base);
    if (url) accept(url);
  };
  visit(tree, 'element', ({ tagName, properties: p }) => {
    if (tagName === 'img' || tagName === 'source') {
      visitImageAttributes(p, source);
    } else if (tagName === 'a' || tagName === 'area' || tagName === 'link') {
      if (typeof p.href === 'string') source(p.href);
      if (typeof p.imageSrcSet === 'string') visitSrcset(p.imageSrcSet, source);
    } else if (tagName === 'meta' && typeof p.content === 'string' &&
        /^(?:og:image(?::url|:secure_url)?|twitter:image(?::src)?)$/i.test(String(p.property ?? p.name))) {
      source(p.content);
    } else if (p.id === 'map' && typeof p.dataGeojson === 'string') {
      // MapPage.astro passes these thumbnail URLs to the popup via data-geojson.
      const pins: unknown = JSON.parse(p.dataGeojson);
      if (!pins || typeof pins !== 'object' || !('features' in pins) || !Array.isArray(pins.features)) {
        throw new Error('Invalid rendered map');
      }
      for (const feature of pins.features) {
        const src: unknown = feature?.properties?.photo?.src;
        if (typeof src !== 'string') throw new Error('Invalid rendered map photo');
        source(src);
      }
    }
  });
}
