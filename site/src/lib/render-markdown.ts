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

/** Render post-body Markdown to the same HTML the site build emits. */
export async function renderMarkdown(markdown: string): Promise<string> {
  const renderer = await getRenderer();
  const { code } = await renderer.render(markdown);
  return code;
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
  // Scope this analysis to one document. Astro shares the Shiki
  // highlighter by theme; the build and preview processors are untouched.
  const renderer = await satteri({
    ...options,
    mdastPlugins: [...options.mdastPlugins, {
      name: 'saved-media-destinations',
      options: { position: true },
      link(node, context) {
        // A GFM autolink is not necessarily a complete paste. It can start
        // inside //foreign/?to=https://… or leave a final key underscore
        // outside the anchor. Keep that text together in the private usage
        // tree. Authored links ([…](…), references, <…> and HTML) retain
        // their real destinations, even if their label looks like a URL.
        const start = node.position?.start.offset;
        if (start !== undefined && /^https?:\/\//i.test(context.source.slice(start, start + 8))) {
          const parent = context.parent(node);
          // GFM can consume two adjacent pastes as a single emphasized
          // link (*first*,*second*). Keep both outside delimiters too.
          if ((parent.type === 'strong' || parent.type === 'emphasis' || parent.type === 'delete')
            && parent.children.length === 1 && parent.position && node.url.indexOf('//', 8) !== -1) {
            return { type: 'text', value: context.source.slice(parent.position.start.offset, parent.position.end.offset) };
          }
          return { type: 'text', value: context.textContent(node) };
        }
      },
      image({ url }) { images.add(url); },
      definition({ url }) { if (/^https?:\/\//i.test(url)) literals.push(url); },
    }],
  }).createRenderer(MARKDOWN_OPTIONS);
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
