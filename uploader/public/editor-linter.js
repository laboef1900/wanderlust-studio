// Advisory checks of one unsaved locale. GalleryFence is loaded by the module entry.
// Gallery identity comes from authenticated source analysis; no draft mutation.
window.EditorLinter = (function () {
  function text(value) {
    return String(value == null ? '' : value);
  }

  function lintLength(value, min, max, label) {
    var count = text(value).length;
    if (count < min) return { status: 'warn', count: count, message: label + ' is too short (aim for ' + min + '–' + max + ' characters).' };
    if (count > max) return { status: 'warn', count: count, message: label + ' is too long (aim for ' + min + '–' + max + ' characters).' };
    return { status: 'pass', count: count };
  }

  // Mirror the story document title, not the article title sent to AI review.
  function documentTitle(locale, title, seoTitle) {
    const override = text(seoTitle).trim();
    if (override) return override;
    const article = text(title).trim();
    return article ? article + ' – ' + (window.SiteIdentity?.siteName || window.EditorCopy[locale].siteTitleFallback) : '';
  }

  function lintTitle(value) {
    const count = Array.from(text(value)).length;
    return { status: count < 30 || count > 60 ? 'warn' : 'pass', count };
  }
  function lintExcerpt(value) { return lintLength(value, 100, 160, 'Excerpt'); }

  function result(findings) {
    return { status: findings.length ? 'warn' : 'pass', findings: findings };
  }

  function blank(value, replacement) { return value.replace(/[^\r\n]/g, replacement || ' '); }

  function escapedAt(value, at) {
    var slashes = 0;
    while (at > 0 && value.charAt(--at) === '\\') slashes++;
    return slashes % 2 === 1;
  }

  // Preserve offsets/newlines when hiding examples. Delimiter runs must match
  // exactly: a single backtick inside a double-backtick span does not close it.
  function hideCodeSpans(value) {
    var runs = [];
    var re = /`+/g;
    var match;
    while ((match = re.exec(value))) runs.push({ start: match.index, end: re.lastIndex, size: match[0].length });
    var next = new Map();
    var closers = [];
    for (var i = runs.length - 1; i >= 0; i--) {
      closers[i] = next.get(runs[i].size);
      next.set(runs[i].size, i);
    }
    var parts = [];
    var pos = 0;
    for (var j = 0; j < runs.length; j++) {
      var end = closers[j];
      if (end === undefined || escapedAt(value, runs[j].start)) continue;
      parts.push(value.slice(pos, runs[j].start), blank(value.slice(runs[j].start, runs[end].end), '\0'));
      pos = runs[end].end;
      j = end;
    }
    parts.push(value.slice(pos));
    return parts.join('');
  }

  var ATX_RE = /^ {0,3}(#{1,6})(?:[ \t]+|$)/;

  // Inline code cannot cross paragraph breaks or interrupting ATX headings.
  // Keep multiline spans within prose, but inspect each heading independently:
  // CommonMark establishes block structure before resolving inline backticks.
  function hideInlineExamples(value) {
    var lines = value.split('\n');
    var parts = [];
    var paragraph = [];
    function flush() {
      if (paragraph.length) parts.push(hideCodeSpans(paragraph.join('\n')));
      paragraph = [];
    }
    lines.forEach(function (line) {
      var content = line.replace(/\r$/, '');
      if (/^[ \t]*$/.test(content) || ATX_RE.test(content)) {
        flush();
        parts.push(hideCodeSpans(line));
      } else {
        paragraph.push(line);
      }
    });
    flush();
    return parts.join('\n');
  }

  async function prepare(markdown) {
    var source = text(markdown);
    var analysis = await window.GalleryFence.analyze(source);
    var blocks = analysis.blocks;
    var parts = [];
    var inlineParts = [];
    var pos = 0;
    blocks.forEach(function (block) {
      // A non-gallery HTML pre may contain another analyzed pre. Its outer
      // range already masks those bytes; keep nested blocks for gallery checks.
      if (block.end <= pos) return;
      var prose = source.slice(pos, block.start);
      var fenced = blank(source.slice(block.start, block.end));
      parts.push(prose, fenced);
      inlineParts.push(hideInlineExamples(prose), fenced);
      pos = block.end;
    });
    parts.push(source.slice(pos));
    inlineParts.push(hideInlineExamples(source.slice(pos)));
    var starts = [0];
    for (var i = 0; i < source.length; i++) {
      if (source.charAt(i) === '\n') starts.push(i + 1);
    }
    return { source: source, analysis: analysis, blockSource: parts.join(''), visible: inlineParts.join(''), blocks: blocks, starts: starts };
  }

  function lineAt(starts, offset) {
    var low = 0;
    var high = starts.length;
    while (low + 1 < high) {
      var mid = Math.floor((low + high) / 2);
      if (starts[mid] <= offset) low = mid;
      else high = mid;
    }
    return low + 1;
  }

  function headingsIn(doc) {
    var findings = [];
    // The article title already supplies level 1, including before the first
    // body heading. CommonMark also permits an empty ATX heading at end of line.
    var previous = 1;
    doc.blockSource.split('\n').forEach(function (line, index) {
      var heading = ATX_RE.exec(line.replace(/\r$/, ''));
      if (!heading) return;
      var level = heading[1].length;
      if (level === 1) findings.push({ code: 'body-h1', message: 'The article title already supplies H1; use H2 or below in the body.', line: index + 1 });
      if (level > previous + 1) findings.push({ code: 'heading-level-skipped', message: 'Heading skips from H' + previous + ' to H' + level + '.', line: index + 1 });
      previous = level;
    });
    return result(findings);
  }

  // The inline destination subset used by wp-content.ts's markdownImages:
  // escaped labels/destinations, angle destinations, balanced URL parentheses,
  // optional titles and multiline labels. Reference links/HTML are not scanned.
  var INLINE_RE = /(!?)\[((?:\\.|[^\]\\])*)\]\(\s*(?:<([^<>\n]*)>|((?:\\.|[^\s()\\]|\((?:\\.|[^\s()\\])*\))*))(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)))?\s*\)/g;

  function inlineIn(doc) {
    var items = [];
    INLINE_RE.lastIndex = 0;
    var match;
    while ((match = INLINE_RE.exec(doc.visible))) {
      if (escapedAt(doc.visible, match.index)) continue;
      items.push({
        image: match[1] === '!',
        alt: match[2],
        destination: (match[3] === undefined ? match[4] : match[3]).replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1'),
        line: lineAt(doc.starts, match.index),
        start: match.index + 2,
        end: match.index + 2 + match[2].length,
      });
    }
    return items;
  }

  function altIn(input, doc, inline) {
    var findings = [];
    if (text(input.heroSrc).trim() && !text(input.heroAlt).trim()) {
      findings.push({ code: 'missing-alt', message: 'Add alt text to the hero image.', target: 'hero' });
    }
    inline.forEach(function (item) {
      if (item.image && !item.alt.trim()) findings.push({ code: 'missing-alt', message: 'Add alt text to this inline image.', line: item.line, target: 'inline' });
    });
    // `galleryAlt` (optional) says what the build will actually use: a photo
    // with a Media row renders its current Media alt over anything in the post,
    // and a saved bare line falls back to the post's stored `images` alt
    // (docs/superpowers/specs/2026-10-19-gallery-library-metadata-design.md).
    var known = input.galleryAlt || {};
    var fromLibrary = known.library || {};
    var stored = known.stored || {};
    var own = function (map, key) { return Object.prototype.hasOwnProperty.call(map, key); };
    doc.blocks.forEach(function (block) {
      if (!block.isGallery) return;
      for (var i = 0; i < block.lines.length; i++) {
        var line = block.lines[i];
        var photo = window.GalleryFence.parse(line.text).lines[0];
        if (!photo) continue;
        var alt = own(fromLibrary, photo.src) ? fromLibrary[photo.src]
          : photo.alt !== undefined ? photo.alt
            : own(stored, photo.src) ? stored[photo.src] : '';
        // `gallery` names the block (its fence line) so Review can say one
        // thing per gallery instead of one line per photo.
        if (!text(alt).trim()) findings.push({ code: 'missing-alt', message: 'Add alt text to this gallery image.', line: lineAt(doc.starts, line.start), target: 'gallery', gallery: lineAt(doc.starts, block.start) });
      }
    });
    findings.sort(function (a, b) { return (a.line || 0) - (b.line || 0); });
    return result(findings);
  }

  function linksIn(inline) {
    var count = inline.filter(function (item) {
      var destination = item.destination;
      return !item.image && destination !== '' && !/^(?:[a-z][a-z\d+.-]*:|[\\/]{2}|#|\?)/i.test(destination);
    }).length;
    var checked = result(count ? [] : [{ code: 'missing-internal-link', message: 'Consider linking to another story using a relative path.' }]);
    checked.count = count;
    return checked;
  }

  function metadataIn(input, doc) {
    var locale = input.locale === 'en' ? 'en' : 'de';
    var copy = window.EditorGalleryCopy.en;
    return result(window.GalleryFence.galleryWarnings(doc.analysis, locale).map(function (warning) {
      return Object.assign({}, warning, {
        target: 'gallery',
        message: window.GalleryMetadataWarnings.label(warning, copy) + '. ' + copy.metadataAdvisory + ' ' + copy.metadataSyntax,
      });
    }));
  }

  async function lintGalleryMetadata(input) {
    return metadataIn(input, await prepare(input.markdown));
  }
  async function lintHeadings(markdown) { return headingsIn(await prepare(markdown)); }
  async function lintAltText(input) {
    input = input || {};
    var doc = await prepare(input.markdown);
    return altIn(input, doc, inlineIn(doc));
  }
  async function lintInternalLinks(markdown) {
    return linksIn(inlineIn(await prepare(markdown)));
  }

  // Reuse the same offset-preserving scanner as Review Story: a URL in a
  // code example or ordinary link must never receive an image-repair jump.
  async function findImage(markdown, src) {
    var image = inlineIn(await prepare(markdown)).find(function (item) {
      return item.image && item.destination === src;
    });
    return image ? { start: image.start, end: image.end, line: image.line } : null;
  }

  async function lintStory(input) {
    input = input || {};
    var doc = await prepare(input.markdown);
    var inline = inlineIn(doc);
    var title = lintTitle(input.title);
    var excerpt = lintExcerpt(input.excerpt);
    var headings = headingsIn(doc);
    var altText = altIn(input, doc, inline);
    var metadata = metadataIn(input, doc);
    altText = result(altText.findings.concat(metadata.findings));
    var internalLinks = linksIn(inline);
    var warningCount = (title.status === 'warn' ? 1 : 0) + (excerpt.status === 'warn' ? 1 : 0)
      + headings.findings.length + altText.findings.length + internalLinks.findings.length;
    return { title: title, excerpt: excerpt, headings: headings, altText: altText, internalLinks: internalLinks, pass: warningCount === 0, warningCount: warningCount };
  }

  return {
    documentTitle: documentTitle,
    lintTitle: lintTitle,
    lintExcerpt: lintExcerpt,
    lintHeadings: lintHeadings,
    lintAltText: lintAltText,
    lintInternalLinks: lintInternalLinks,
    lintGalleryMetadata: lintGalleryMetadata,
    lintStory: lintStory,
    findImage: findImage,
  };
})();
