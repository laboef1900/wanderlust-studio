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

/** The saved-content contract also protects pasted absolute URLs. Consume
 * a complete network URL (including //host, query and fragment) before looking
 * for another; a redirect target is not a second paste. */
export function visitPastedUrls(text: string, accept: (url: string) => void): void {
  for (const match of text.matchAll(/(?:https?:)?\/\/[^\s<>]+/gi)) {
    const url = match[0];
    if (url.startsWith('//')) continue;
    const before = text[match.index - 1];
    if (before && !/[\s([<>"'`|]/.test(before) && !text.startsWith(']:', match.index - 2)) continue;
    // Prose and gallery lines can wrap a paste or append a caption. Never
    // resume the search inside that token, even after punctuation.
    const end = url.search(/[)"'`|]/);
    accept((end < 0 ? url : url.slice(0, end)).replace(/[.!;:,\]]$/, ''));
  }
}

export interface SavedBodySources {
  images: string[];
  links: string[];
}

/** Saved content protects actual sanitized elements, even inside a gallery
 * that cannot resolve and therefore keeps its original pre/code subtree.
 * Keep destinations separate from text: never scan inside an attribute for
 * another URL, or mistake a navigation slug for an image base. */
export function savedBodySources(html: string): SavedBodySources {
  const images: string[] = [];
  const links: string[] = [];
  const image = (src: string) => { if (src) images.push(src); };
  const link = (href: string) => { if (href) links.push(href); };
  visit(sanitizedBodyTree(html), node => {
    if (node.type === 'text') visitPastedUrls(node.value, link);
    if (node.type !== 'element') return;
    const { tagName, properties } = node;
    if (tagName === 'img' || tagName === 'source') visitImageAttributes(properties, image);
    if (tagName === 'a' && typeof properties.href === 'string') link(properties.href);
  });
  return { images, links };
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
