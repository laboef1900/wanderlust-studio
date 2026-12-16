import type { Properties, RootContent } from 'hast';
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

const closingQuote: Record<string, string> = { '(': ')', '“': '”', '‘': '’', '«': '»', '„': '“', '»': '«' };

// Only an unfinished URI separator (possibly followed by an opening wrapper)
// claims the next inline run. Check the raw tail before punctuation trimming:
// `?to=` needs a target, `?download=1` and `#view` do not.
const awaitingTarget = /(?:^|[\\/?#=&])[("'“‘«„»*_~]*$/;

/** A paste must start its own URI, not a suffix of another scheme, path,
 * query or fragment. Claim the entire network token even for a non-match:
 * a redirect target is not a second paste. Wrappers only disambiguate
 * adjacent URLs and key underscores; punctuation needn't be a known pair. */
export function visitPastedUrls(text: string, accept: (url: string) => void, continuing = false): boolean {
  // Never concatenate runs into a filename. A claimed run can itself end
  // with a separator, but a complete target or a neutral note ends the claim.
  let from = continuing ? text.search(/[\s<>]/) : 0;
  if (from === -1) return awaitingTarget.test(text);
  const urls = /([("'“‘«„»]|\*{1,3}|_{1,3}|~~?)?(?:(https?:\/\/)|[\\/?#])/gi;
  const nextWrap = /[,;:]?(?:[("'“‘«„»]|\*{1,3}|_{1,3}|~~?)(?:https?:)?\/\//iy;
  urls.lastIndex = from;
  for (let match = urls.exec(text); match; match = urls.exec(text)) {
    const [, open, scheme] = match;
    // A slash (including //host), ? or # before the scheme starts a
    // different destination. A word plus RFC scheme characters (.+-)
    // makes e.g. app+https:// one scheme, unlike Foto—https://.
    const paste = scheme && ((open && !open.startsWith('_'))
      || !/[\p{L}\p{M}\p{N}_][.+-]*$|[@%=]$/u.test(text.slice(from, match.index)));
    const close = open && (closingQuote[open] ?? open);
    // A space-free network token belongs to its first URL, except when a
    // balanced wrapper ends and a second wrapped paste starts: (url)(url).
    let end = urls.lastIndex;
    while (end < text.length && !/[\s<>]/.test(text[end]!)) {
      if (close && text.startsWith(close, end)) {
        nextWrap.lastIndex = end + close.length;
        if (nextWrap.test(text)) break;
      }
      end++;
    }
    urls.lastIndex = end < text.length && close && text.startsWith(close, end) ? end + close.length : end;
    from = urls.lastIndex;
    if (!paste) continue;
    const token = text.slice(match.index + (open?.length ?? 0), end);
    // Unicode punctuation can separate a URL from the next word. Keep
    // letters and digits (including non-ASCII look-alikes) in the token.
    const delimiter = token.search(/[)"'`|]|[^\p{ASCII}\p{L}\p{M}\p{N}]/u);
    let url = delimiter === -1 ? token : token.slice(0, delimiter);
    let last = url.length;
    // Never trim a key character, path separator or percent escape.
    while (last && !/[\p{L}\p{M}\p{N}_/\\%-]/u.test(url[last - 1]!)) last--;
    if (close && url.endsWith(close, last)) last -= close.length;
    if (last !== url.length) url = url.slice(0, last);
    accept(url);
  }
  return from > 0 && from === text.length && awaitingTarget.test(text);
}

export interface SavedBodySources {
  images: string[];
  links: string[];
}

// Blocks, breaks and replaced content separate text. All retained inline
// formatting is transparent, including markup nested inside other formatting.
const textBoundaries: Record<string, true> = {
  blockquote: true, br: true, dd: true, details: true, div: true, dl: true, dt: true,
  h1: true, h2: true, h3: true, h4: true, h5: true, h6: true, hr: true,
  img: true, input: true, li: true, ol: true, p: true, picture: true, pre: true,
  section: true, source: true, summary: true, table: true, tbody: true, td: true,
  tfoot: true, th: true, thead: true, tr: true, ul: true,
};

/** Saved content protects actual sanitized elements, even inside a gallery
 * that cannot resolve and therefore keeps its original pre/code subtree.
 * Keep destinations separate from text: never scan inside an attribute for
 * another URL, or mistake a navigation slug for an image base. */
export function savedBodySources(html: string): SavedBodySources {
  const images: string[] = [];
  const links: string[] = [];
  const image = (src: string) => { if (src) images.push(src); };
  const link = (href: string) => { if (href) links.push(href); };
  // Keep //outside/?to=<strong>https://…</strong> one token across
  // formatting. Authored links and block boundaries start fresh tokens.
  let continuing = false;
  function collect(node: RootContent) {
    if (node.type === 'text') {
      continuing = visitPastedUrls(node.value, link, continuing);
      return;
    }
    if (node.type !== 'element') return;
    const { tagName, properties } = node;
    const href = tagName === 'a' ? properties.href : undefined;
    const boundary = typeof href === 'string' || textBoundaries[tagName];
    if (boundary) continuing = false;
    if (tagName === 'img' || tagName === 'source') visitImageAttributes(properties, image);
    if (typeof href === 'string') link(href);
    for (const child of node.children) collect(child);
    if (boundary) continuing = false;
  }
  for (const node of sanitizedBodyTree(html).children) collect(node);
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
