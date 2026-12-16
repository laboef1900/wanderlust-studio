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

/** Astro replaces relative Markdown image sources with private markers that
 * sanitization drops. Use the renderer's own paths, never author-supplied
 * marker attributes, when accounting for these saved references. */
export async function renderMarkdownForUsage(markdown: string): Promise<{ code: string; localImagePaths: string[] }> {
  const renderer = await getRenderer();
  const { code, metadata } = await renderer.render(markdown);
  return { code, localImagePaths: metadata.localImagePaths };
}
