import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../../site/src/lib/render-markdown.js';
import { BASIC_PAGE_BODY_SIZES, transformBodyImages } from '../../site/src/lib/body-images.js';
import { decodeHTML } from 'entities';
import { privacyDefaults, renderPrivacy } from '../public/privacy-template.js';
import { RAW_RETENTION_DAYS, SPAM_RETENTION_HOURS } from '../src/retention-periods.js';

const de = readFileSync('public/privacy-template.de.md', 'utf8');
const en = readFileSync('public/privacy-template.en.md', 'utf8');
const controller = {
  site_name: 'My journal', controller_name: 'A Reader', controller_email: 'a@example.org',
  controller_address: 'Lake Road 1\n1234 Town', hosting_country: 'CH', supervisory_authority: 'EDÖB', last_updated: 'Today',
};
const self = { self_hosted: true };
const external = { external_hosting: true };

it('keeps the same fields, enclosing blocks and multiplicities in both files', () => {
  function contract(template: string) {
    const stack: string[] = [], names: string[] = [];
    for (const [marker, op, name] of template.matchAll(/\{\{([#/]?)(\w+)\}\}/g)) {
      if (op === '/') expect(stack.pop()).toBe(name);
      else {
        names.push([...stack, marker].join('/'));
        if (op === '#') stack.push(name!);
      }
    }
    expect(stack).toEqual([]);
    return names.sort();
  }
  expect(contract(de)).toEqual(contract(en));
});

it('uses only the explicitly assigned provider and defaults absent or dependent features off', () => {
  expect(privacyDefaults({})).toMatchObject({ statistics: false, comments: false, comments_ai_check: false });
  const settings = { commentCheckEnabled: true, aiProviders: [{ id: 'a', name: 'Authoring' }, { id: 'b', name: 'Check' }] };
  expect(privacyDefaults(settings)).toMatchObject({ comments_ai_check: false, ai_provider: undefined });
  expect(privacyDefaults({ ...settings, analyticsEnabled: true, commentsEnabled: true, commentCheckProviderId: 'b' }))
    .toMatchObject({ statistics: true, comments: true, comments_ai_check: true, ai_provider: 'Check' });
});

for (const [locale, template, title] of [['de', de, 'Datenschutzerklärung'], ['en', en, 'Privacy policy']] as const) {
  describe(locale, () => {
    it('requires exactly one host; omits the nested check and every unused field and delimiter', () => {
      expect(() => renderPrivacy(template, {}, controller)).toThrow(/hosting/);
      expect(() => renderPrivacy(template, { ...self, ...external }, controller)).toThrow(/hosting/);
      const draft = renderPrivacy(template, { ...self, comments_ai_check: true }, controller);
      expect(draft.title).toBe(title);
      expect(draft.bodyMarkdown).not.toMatch(/^# |^### |\n{3}|\{\{|\[/m);
      expect(draft.bodyMarkdown).toContain('Lake Road 1  \n1234 Town  \n');
      expect(draft.bodyMarkdown).toContain(locale === 'de' ? 'eigenen Server in CH' : 'self-hosted on the operator');
      const other = renderPrivacy(template, { ...external, server_logs: true }, { ...controller, controller_name: '  ' });
      expect(other.bodyMarkdown).toContain('[HOSTING_PROVIDER]');
      expect(other.bodyMarkdown).toContain('[LOG_RETENTION_DAYS]');
      expect(other.bodyMarkdown).toContain('[CONTROLLER_NAME]');
      expect(other.bodyMarkdown).not.toMatch(/self-hosted|eigenen Server|\n{3}/);
    });

    it('separates the preference and basic counts from optional details and their legal basis', () => {
      const example = (statistics: boolean, gdpr: boolean) =>
        renderPrivacy(template, { ...self, statistics, gdpr }, controller).bodyMarkdown;
      const preference = locale === 'de' ? 'Statistik-Einstellungen' : 'Statistics preferences';
      const basic = locale === 'de' ? 'ohne JavaScript' : 'without JavaScript';
      const consent = locale === 'de' ? 'Art. 6 Abs. 1 Bst. a DSGVO' : 'Art. 6(1)(a) GDPR';
      for (const term of [preference, basic, consent]) {
        expect(example(true, true)).toContain(term);
        expect(example(false, true)).not.toContain(term);
      }
      expect(example(true, false)).not.toContain(consent);
      expect(example(true, false)).toContain(basic);
    });

    it('requires contract information only for the included check and renders actual retention values', () => {
      const blocks = { ...external, statistics: true, comments: true, photos_of_people: true, gdpr: true, server_logs: true };
      const terms = { ...controller, hosting_provider: 'Host', log_retention_days: 12,
        statistics_retention_days: RAW_RETENTION_DAYS, spam_retention_days: SPAM_RETENTION_HOURS / 24 };
      const off = renderPrivacy(template, blocks, terms).bodyMarkdown;
      expect(off).not.toMatch(/\[|###|\{\{|\n{3}/);
      expect(off).toContain('Host in CH');
      expect(off).toContain(locale === 'de' ? 'Personen auf Fotos' : 'People in photos');
      expect(off).toContain(locale === 'de' ? 'DSGVO' : 'GDPR');
      for (const days of [12, RAW_RETENTION_DAYS, SPAM_RETENTION_HOURS / 24]) {
        expect(off).toContain(`${days} ${locale === 'de' ? 'Tagen' : 'days'}`);
      }
      const on = { ...blocks, comments_ai_check: true };
      expect(renderPrivacy(template, on, terms).bodyMarkdown.match(/\[AI_\w+\]/g)).toEqual([
        '[AI_PROVIDER]', '[AI_CONTRACTING_PARTY]', '[AI_COUNTRIES]', '[AI_TRANSFER_SAFEGUARD]', '[AI_RETENTION_DAYS]',
      ]);
      const full = renderPrivacy(template, on, { ...terms, ai_provider: 'Check', ai_contracting_party: 'Company',
        ai_countries: 'DE', ai_transfer_safeguard: 'Terms', ai_retention_days: 0 }).bodyMarkdown;
      expect(full).toContain('### Spam');
      expect(full).toContain('Company');
      expect(full).not.toMatch(/\[|\{\{|\n{3}/);
    });
  });
}

it('inserts text literally in the preview and the Astro Markdown output, without HTML, links, blocks or second-pass expansion', async () => {
  const value = '<em>A&B</em> **bold** [click](https://example.com) {{site_name}} www.example.net';
  const draft = renderPrivacy(en, self, { ...controller, controller_name: value, controller_address: '# Heading\n  1. List\n---' });
  expect(draft.paragraphs.some(p => p.text.includes(value))).toBe(true);
  const html = await transformBodyImages(await renderMarkdown(draft.bodyMarkdown), {}, 'https://journal.test',
    { locale: 'en', inlineSizes: BASIC_PAGE_BODY_SIZES });
  expect(decodeHTML(html)).toContain(value);
  expect(html).toContain('a@example.org');
  expect(html).not.toMatch(/<(?:a|em|strong|ol|hr|h1)\b/);
});
