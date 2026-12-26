import { describe, expect, it } from 'vitest';
import { SHIKI_CSS } from './shiki-classes';
import { MARKDOWN_FEATURES } from './markdown-features';
import { MARKDOWN_OPTIONS, renderMarkdown, renderMarkdownForUsage, renderMarkdownWithHeadings } from './render-markdown';
import { savedBodySources } from './rendered-media';

// astro.config.mjs uses MARKDOWN_OPTIONS itself (#285), so build and preview
// cannot diverge; what remains to pin is the processor wiring and gallery class.
describe('MARKDOWN_OPTIONS', () => {
  it('passes source-analysis features through the actual Satteri processor option API', () => {
    expect(MARKDOWN_OPTIONS.processor.name).toBe('satteri');
    expect(MARKDOWN_OPTIONS.processor.options.features).toEqual(MARKDOWN_FEATURES);
    expect(MARKDOWN_FEATURES).toEqual({ gfm: true, smartPunctuation: true });
  });

  it("excludes 'gallery' from syntax highlighting so the fence keeps its class", () => {
    const sh = MARKDOWN_OPTIONS.syntaxHighlight;
    expect(typeof sh === 'object' && sh !== null && sh.excludeLangs).toContain('gallery');
  });
});

describe('renderMarkdown', () => {
  it('keeps a ```gallery fence marked as language-gallery through the pipeline', async () => {
    const html = await renderMarkdown('```gallery\nhttps://img.example.com/a-1a2b3c4d\n```');
    expect(html).toContain('language-gallery');
    expect(html).not.toContain('data-language="plaintext"');
  });

  it('still syntax-highlights a known language', async () => {
    const html = await renderMarkdown('```js\nconst a = 1;\n```');
    expect(html).toContain('astro-code');
  });

  // Issue #124: the sanitizer drops every `style`, so highlighting has to
  // survive as classes — and every class must have a rule, or code blocks
  // silently lose their colours on the live site and in previews.
  it('highlights with classes SHIKI_CSS defines and no inline style at all', async () => {
    // js (tokens), diff (Astro's user-select:none marker spans), ansi (the
    // terminal palette as foreground AND background, plus a truecolor escape
    // no stylesheet can cover — it must inherit, not dangle a rule-less class).
    const html = await renderMarkdown(
      '```js\nconst a = 1; // hi\nfunction f() { return `x${a}` }\n```\n\n' +
        '```diff\n+ added\n- removed\n```\n\n' +
        '```ansi\n\x1b[31mERROR\x1b[0m \x1b[1;44mbg\x1b[0m \x1b[38;2;12;34;56mtrue\x1b[0m\n```',
    );
    expect(html).not.toContain('style=');
    const classes = [...new Set(html.match(/\bsh-[a-z0-9-]+/g))];
    expect(classes).toContain('sh-bg-24292e'); // the <pre> background moved off `style` too
    expect(classes).toContain('sh-c-ea4a5a'); // terminal.ansiRed
    expect(classes).toContain('sh-bg-2188ff'); // terminal.ansiBlue as background
    expect(html).toContain('<span> true</span>'); // truecolor: dropped, inherits
    for (const cls of classes) expect(SHIKI_CSS).toContain(`.${cls}{`);
  });

  it('renders GFM tables', async () => {
    const html = await renderMarkdown('| a | b |\n| - | - |\n| 1 | 2 |');
    expect(html).toContain('<table>');
    expect(html).toContain('<td>1</td>');
  });

  it('gives headings github-slugger ids (Toc anchor parity with the build)', async () => {
    const html = await renderMarkdown('## Anreise & Tag 1');
    expect(html).toContain('<h2 id="anreise--tag-1">');
  });

  it('deduplicates heading anchors within a story without leaking them into another render', async () => {
    const body = '## Arrival\n\nFirst stop.\n\n## Arrival\n\nSecond stop.';
    const first = await renderMarkdown(body);
    await renderMarkdown('## Arrival\n\nAn unrelated story.');
    const repeated = await renderMarkdown(body);
    const concurrent = await Promise.all([renderMarkdown(body), renderMarkdown(body)]);
    for (const html of [first, repeated, ...concurrent]) {
      expect([...html.matchAll(/<h2 id="([^"]+)"/g)].map((match) => match[1]))
        .toEqual(['arrival', 'arrival-1']);
    }
  });

  it('renders ![alt](url) as <img src> — the shape transformBodyImages upgrades', async () => {
    const html = await renderMarkdown('![Old town](https://img.example.com/trips/x/old-town)');
    expect(html).toContain('<img src="https://img.example.com/trips/x/old-town"');
    expect(html).toContain('alt="Old town"');
  });

  it('reports relative Markdown image paths but not authored markers or code samples', async () => {
    const body = [
      '![x](here-640.webp) ![y](../elsewhere-640.avif?size=1)',
      '`![not an image](code-640.webp)`',
      `<img __ASTRO_IMAGE_='{"src":"forged-640.webp"}'>`,
    ].join('\n\n');
    const { code, localImagePaths } = await renderMarkdownForUsage(body);
    expect(localImagePaths).toEqual(['here-640.webp', '../elsewhere-640.avif?size=1']);
    expect(code).toBe(await renderMarkdown(body));
  });

  it('preserves the undecoded local destinations that collapse to the same Astro metadata path', async () => {
    const body = '![single](dir%2Fphoto-640.webp) ![double](dir%252Fphoto-640.webp) ![name](%256Cake-640.webp)';
    const { code, localImagePaths } = await renderMarkdownForUsage(body);
    expect(localImagePaths).toEqual(['dir%2Fphoto-640.webp', 'dir%252Fphoto-640.webp', '%256Cake-640.webp']);
    expect(code).toBe(await renderMarkdown(body));
  });

  it('keeps the same image, link and gallery sources without highlighting private code fences', async () => {
    const body = [
      '```js\nconst sample = \'<img src="/sample-640.webp">\';\n```',
      '```gallery\nhttps://img.example/coast\n```',
      '![photo](/real-640.webp)', '[download](/full-1280.jpeg)',
    ].join('\n\n');
    const { code } = await renderMarkdownForUsage(body);
    const published = await renderMarkdown(body);
    expect(published).toContain('astro-code');
    expect(code).toContain('language-gallery');
    const sources = savedBodySources(code);
    expect(sources).toEqual({ images: ['/real-640.webp'], links: ['https://img.example/coast', '/full-1280.jpeg'] });
    expect(sources).toEqual(savedBodySources(published));
  });

  it('renders bold and smart punctuation like the build does', async () => {
    const html = await renderMarkdown('**bold** -- "quote"');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('–'); // -- → en dash
    expect(html).toContain('“quote”'); // smart quotes
  });

  it('returns matching heading metadata alongside HTML for TOC and spread splitting', async () => {
    const { html, headings } = await renderMarkdownWithHeadings('## Anreise\n\nText.\n\n### Zug\n\n## Anreise');
    expect(html).toContain('<h2 id="anreise">Anreise</h2>');
    expect(html).toContain('<h2 id="anreise-1">Anreise</h2>');
    expect(headings).toEqual([
      { depth: 2, slug: 'anreise', text: 'Anreise' },
      { depth: 3, slug: 'zug', text: 'Zug' },
      { depth: 2, slug: 'anreise-1', text: 'Anreise' },
    ]);
  });

  it('is idempotent: repeated calls with the same input yield identical output', async () => {
    // (Renderer caching itself is an internal detail — a spy would require
    // mocking satteri and losing the real-render coverage above.)
    const first = await renderMarkdown('# One');
    const second = await renderMarkdown('# One');
    expect(second).toBe(first);
  });
});
