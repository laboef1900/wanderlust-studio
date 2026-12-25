import { satteri } from '@astrojs/markdown-satteri';
import { SHIKI_THEME, shikiStyleToClass } from './shiki-classes.js';
import { MARKDOWN_FEATURES } from './markdown-features.js';

/**
 * Standalone Markdown → HTML renderer that reproduces what the Astro Content
 * Layer loader produces at build time (`renderMarkdown` in
 * `postgres-loader.ts` → `markdown.processor.createRenderer(...)`).
 *
 * @ai-context Used by the uploader's draft preview (`uploader/src/preview.ts`)
 * so a preview renders through the SAME pipeline as `astro build`.
 */
type Renderer = Awaited<ReturnType<ReturnType<typeof satteri>['createRenderer']>>;
type MarkdownOptions = Parameters<ReturnType<typeof satteri>['createRenderer']>[0];

/**
 * Shared Markdown options for Astro builds and the uploader's draft preview.
 * `astro.config.mjs` imports this object directly; keep it independent of
 * database-backed build configuration so standalone previews remain usable.
 *
 * `excludeLangs` is what makes the ```gallery fence survive: without it Shiki
 * falls the unknown language back to plaintext and emits
 * `data-language="plaintext"`, which `rehype-sanitize` strips — so the marker
 * would survive nowhere and `body-images.ts` could never find the block.
 * Excluded languages bypass Shiki entirely and keep `class="language-gallery"`,
 * which the sanitizer allow-lists on `code`/`pre`.
 * (`math` is Astro's own default exclusion — repeating it here is for clarity,
 * not load-bearing: satteri ORs the configured list with its defaults.)
 *
 * `shikiStyleToClass` is what lets `body-images.ts` strip every inline
 * `style` (#124): Shiki's colours arrive as classes backed by `SHIKI_CSS`.
 */
export const MARKDOWN_OPTIONS = {
  processor: satteri({ features: MARKDOWN_FEATURES }),
  syntaxHighlight: { type: 'shiki', excludeLangs: ['math', 'gallery'] },
  shikiConfig: { theme: SHIKI_THEME, transformers: [shikiStyleToClass] },
} satisfies Pick<MarkdownOptions, 'syntaxHighlight' | 'shikiConfig'> & { processor: unknown };

let rendererPromise: Promise<Renderer> | undefined;

function getRenderer(): Promise<Renderer> {
  // Lazy module-level cache: the first call pays the one-time Shiki setup;
  // subsequent calls reuse the same renderer.
  rendererPromise ??= MARKDOWN_OPTIONS.processor.createRenderer(MARKDOWN_OPTIONS);
  return rendererPromise;
}

export interface MarkdownHeading {
  depth: number;
  slug: string;
  text: string;
}

/** Render post-body Markdown to the same HTML and heading metadata the site build emits. */
export async function renderMarkdownWithHeadings(markdown: string): Promise<{ html: string; headings: MarkdownHeading[] }> {
  const renderer = await getRenderer();
  const { code, metadata } = await renderer.render(markdown);
  return { html: code, headings: metadata.headings };
}

/** Render post-body Markdown to the same HTML the site build emits. */
export async function renderMarkdown(markdown: string): Promise<string> {
  return (await renderMarkdownWithHeadings(markdown)).html;
}

/** Astro removes the src of local Markdown images in favour of a private
 * marker. Its localImagePaths have already passed through decodeURI: both
 * `a%2Fb` and `a%252Fb` become `a%2Fb`. Observe the original destinations in
 * the same parse, using the metadata only for membership, never for resolution.
 * A definition can also contain a pasted absolute URL even when unused. */
export async function renderMarkdownForUsage(markdown: string) {
  const images = new Set<string>();
  const literals: string[] = [];
  const options = MARKDOWN_OPTIONS.processor.options;
  // Shiki reports unknown fence languages verbatim. This private analysis
  // includes unpublished and inactive locales and needs no highlighting.
  const renderer = await satteri({
    ...options,
    mdastPlugins: [...options.mdastPlugins, {
      name: 'saved-media-destinations',
      options: { position: true },
      link(node, context) {
        // Only a GFM literal has the same source span as its label. This
        // holds even for a decoded scheme; [label](url), <url>, references
        // and raw HTML must keep their own explicit destinations.
        const span = node.position;
        const label = node.children[0];
        if (!span || !/^https?:\/\//i.test(node.url) || node.children.length !== 1
          || label?.type !== 'text' || !label.position || label.position.start.offset !== span.start.offset
          || label.position.end.offset !== span.end.offset) return;

        // Keep the decoded destination in its text run. GFM can autolink
        // only part of a token (//foreign/?to=https://… or a key ending
        // in "_"), or combine two adjacent emphasized pastes in one link.
        const parent = context.parent(node);
        if ((parent.type === 'strong' || parent.type === 'emphasis' || parent.type === 'delete')
          && parent.children.length === 1 && parent.position && node.url.indexOf('//', 8) !== -1) {
          const before = context.source.slice(parent.position.start.offset, span.start.offset);
          const after = context.source.slice(span.end.offset, parent.position.end.offset);
          return { type: 'text', value: before + node.url + after };
        }
        return { type: 'text', value: node.url };
      },
      image({ url }) { images.add(url); },
      definition({ url }) { if (/^https?:\/\//i.test(url)) literals.push(url); },
    }],
  }).createRenderer({ syntaxHighlight: false });
  const { code, metadata } = await renderer.render(markdown);
  const localImagePaths: string[] = [];
  if (metadata.localImagePaths.length) {
    const local = new Set(metadata.localImagePaths);
    for (const url of images) {
      if (local.has(decodeURI(url))) localImagePaths.push(url);
    }
  }
  return { code, localImagePaths, literals };
}
