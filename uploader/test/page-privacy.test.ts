import { describe, expect, it } from 'vitest';
import { findPrivacyPlaceholder } from '../src/page-privacy.js';

const body = (text: string) => findPrivacyPlaceholder('Privacy', text);

describe('unresolved Privacy markers', () => {
  it.each([
    ['value', 'Operated by {{controller_name}}.', 1],
    ['block opener', 'Intro\n\n{{#statistics}}', 3],
    ['block closer', '{{/statistics}}', 1],
    ['marker inside a link destination', '[Mail]({{controller_email}})', 1],
    ['placeholder inside a link destination', '[Mail](mailto:[CONTROLLER_EMAIL])', 1],
    ['marker spanning lines', 'Intro\n{{controller_\nname}}', 2],
    ['uppercase bracket placeholder', 'Hosted by [PROVIDER_NAME].', 1],
    ['single uppercase word', 'Contact [NAME].', 1],
    ['visual-editor escaped bracket', String.raw`Hosted by \[PROVIDER\_NAME\].`, 1],
    ['visual-editor escaped marker', String.raw`Operated by {{controller\_name}}.`, 1],
    ['fully escaped marker', String.raw`\{\{site\_name\}\}`, 1],
    ['shortcut label without a definition', 'See [FAQ].', 1],
    ['reference label whose definition is missing', 'See [FAQ][help].', 1],
    ['placeholder beside a real link', 'a\n[FAQ](/faq) then [CITY]', 2],
    ['placeholder in a list item', '- first\n- [CITY]', 2],
    ['placeholder in a quote', '> [CITY]', 1],
    ['placeholder in link text', '[Visit [CITY]](/city)', 1],
  ])('refuses a %s on its line', (_name, text, line) => {
    expect(body(text)).toEqual({ field: 'body', line });
  });

  it('reports the 1-based line, counting CRLF and lone CR as one break each', () => {
    expect(body('a\r\nb\r\n[CITY]')).toEqual({ field: 'body', line: 3 });
    expect(body('a\rb\r{{x}}')).toEqual({ field: 'body', line: 3 });
    expect(body('one\n\n\n{{#x}}\n[B1]')).toEqual({ field: 'body', line: 4 });
  });

  it('checks the heading before the body and names it', () => {
    expect(findPrivacyPlaceholder('Privacy [SITE_NAME]', '{{x}}')).toEqual({ field: 'title', line: 1 });
    expect(findPrivacyPlaceholder('Privacy', 'ok\n{{x}}')).toEqual({ field: 'body', line: 2 });
    expect(findPrivacyPlaceholder('{{site_name}}', 'ok')).toEqual({ field: 'title', line: 1 });
  });

  it.each([
    ['inline link with an uppercase label', '[FAQ](/faq)'],
    ['inline link with a title', '[FAQ](/faq "Help")'],
    ['image with an uppercase alt', '![LOGO_IMAGE](/logo.png)'],
    ['full reference link', 'See [FAQ][help].\n\n[help]: /faq'],
    ['uppercase reference label', 'See [FAQ][HELP_PAGE].\n\n[HELP_PAGE]: /faq'],
    ['collapsed reference link', 'See [FAQ][].\n\n[FAQ]: /faq'],
    ['shortcut reference link', 'See [FAQ] now.\n\n[FAQ]: /faq'],
    ['reference definition', '[faq]: /faq\n\n[FAQ_TEXT](/x)'],
    ['link in a list', '- [FAQ](/faq)\n- [PDF](/a.pdf)'],
    ['link in a quote', '> [FAQ](/faq)'],
    ['link in a heading', '## [FAQ](/faq)'],
    ['link in a table', '| a |\n|---|\n| [FAQ](/faq) |'],
    ['link text with nested emphasis', '[**FAQ**](/faq)'],
    ['lowercase bracket text', 'Not a placeholder: [see below].'],
    ['mixed case bracket text', 'Version [Beta] and [A1b].'],
    ['single uppercase letter', '[X]'],
    ['checkbox', '- [X] done'],
    ['plain braces', 'A { brace } and {one} are fine.'],
    ['unterminated marker', 'Lone {{ opener'],
    ['empty', ''],
  ])('accepts %s', (_name, text) => {
    expect(body(text)).toBeNull();
  });

  it('keeps a real link and a placeholder on one line distinguishable', () => {
    expect(body('[FAQ](/faq)\n\n[FAQ] and [FAQ](/faq)')).toEqual({ field: 'body', line: 3 });
  });

  it('returns only a location, never the offending text', () => {
    const result = findPrivacyPlaceholder('Privacy', 'x {{secret_owner_name}}');
    expect(JSON.stringify(result)).not.toContain('secret');
  });
});
