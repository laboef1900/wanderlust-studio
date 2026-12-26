// The templates are trusted Markdown. Substitutions are plain text, never a
// second pass over the template language (or an opportunity to add a link).
function markdownText(value) {
  return value.replace(/[\\`*_{}[\]()#+!|~=-]|^\d+\.|www\.|[<>&@]|:(?=\/\/)/gi, token => {
    switch (token) {
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '&': return '&amp;';
      // Satteri autolinks even decoded entities. Separate the text runs
      // with an empty comment; the sanitizer removes it without inserting
      // invisible characters into copied URLs or addresses.
      case '@': return '<!---->&#64;';
      case ':': return '<!---->&#58;';
      default:
        if (/^www/i.test(token)) return token.slice(0, 3) + '<!---->&#46;';
        return token.endsWith('.') ? token.slice(0, -1) + '\\.' : '\\' + token;
    }
  });
}

export function privacyDefaults(settings) {
  const provider = settings.aiProviders?.find(item => item.id === settings.commentCheckProviderId);
  return {
    statistics: settings.analyticsEnabled === true,
    comments: settings.commentsEnabled === true,
    comments_ai_check: settings.commentsEnabled === true && settings.commentCheckEnabled === true,
    ai_provider: provider?.name,
    statistics_retention_days: settings.statisticsRetentionDays,
    spam_retention_days: settings.spamRetentionDays,
  };
}

export function renderPrivacy(template, blocks, values) {
  if (Number(!!blocks.self_hosted) + Number(!!blocks.external_hosting) !== 1) throw new Error('Invalid hosting selection');
  const stack = [];
  let excluded = 0;
  // Consume the newline of a standalone delimiter, not the paragraph break
  // before it. A skipped outer block also suppresses every nested value.
  const selected = template.replace(/\r\n?/g, '\n').split(/(^\{\{[#/]\w+\}\}\n?|\{\{[#/]\w+\}\})/m).filter(part => {
    const marker = /^\{\{([#/])(\w+)\}\}\n?$/.exec(part);
    if (!marker) return !excluded;
    const [, operation, name] = marker;
    if (operation === '#') {
      stack.push(name);
      if (!blocks[name]) excluded++;
    } else {
      if (stack.pop() !== name) throw new Error('Mismatched privacy block');
      if (!blocks[name]) excluded--;
    }
    return false;
  }).join('').replace(/\n{3,}/g, '\n\n').trim();
  const header = /^# (.+)\n+/.exec(selected);
  if (stack.length || !header) throw new Error('Invalid privacy template');

  function substitute(source, escape) {
    return source.replace(/\{\{(\w+)\}\}/g, (_, name) => {
      const text = String(values[name] ?? '').trim();
      if (!text) return `[${name.toUpperCase()}]`;
      const lines = text.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
      return escape ? lines.map(markdownText).join('  \n') : lines.join('\n');
    });
  }
  const body = selected.slice(header[0].length);
  return {
    title: substitute(header[1], false),
    bodyMarkdown: substitute(body, true),
    // Only template-authored headings determine structure. Preview values
    // go directly into textContent, without parsing Markdown or HTML.
    paragraphs: body.split('\n\n').map(paragraph => {
      const heading = /^(#{2,3}) /.exec(paragraph);
      return { tag: heading ? 'h' + heading[1].length : 'p', text: substitute(paragraph.slice(heading?.[0].length ?? 0), false) };
    }),
  };
}
