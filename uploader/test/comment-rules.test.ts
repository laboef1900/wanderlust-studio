import { describe, expect, it } from 'vitest';
import {
  COMMENT_SPAM_THRESHOLD, MIN_COMMENT_AGE_MS, RULE_REASON_MAX, commentRuleReason, scoreComment,
} from '../src/comment-rules.js';
import { DEFAULT_COMMENT_SPAM_WORDS } from '../src/comment-check-settings.js';

const decide = (over: Partial<Parameters<typeof commentRuleReason>[0]> = {}) => commentRuleReason({
  name: 'Anna', body: 'Schöne Fotos!', spamWords: [], honeypotFilled: false, tokenAgeMs: 10_000, ...over,
});
const score = (over: { name?: string; body?: string; spamWords?: readonly string[] } = {}) =>
  scoreComment({ name: 'Anna', body: 'Schöne Fotos!', spamWords: [], ...over });

describe('decisive signals', () => {
  it('a filled honeypot is spam on its own, whatever else is true', () => {
    expect(decide({ honeypotFilled: true, tokenAgeMs: null })).toBe('Honeypot field filled');
    expect(decide({ honeypotFilled: true, tokenAgeMs: 100 })).toBe('Honeypot field filled');
  });

  it('a form token younger than four seconds is spam on its own; four seconds is not', () => {
    expect(MIN_COMMENT_AGE_MS).toBe(4000);
    expect(decide({ tokenAgeMs: 0 })).toBe('Submitted less than 4 seconds after the form loaded');
    expect(decide({ tokenAgeMs: 3999 })).toBe('Submitted less than 4 seconds after the form loaded');
    expect(decide({ tokenAgeMs: 4000 })).toBeNull();
    // No redeemed token means the route had already decided; age alone never counts then.
    expect(decide({ tokenAgeMs: null })).toBeNull();
  });

  it('is decisive before the score is read', () => {
    expect(decide({ tokenAgeMs: 10, body: 'https://x.example <a href="y">z</a>' })).toMatch(/seconds after the form loaded/);
  });
});

describe('weak signals alone never reach the threshold', () => {
  it.each([
    ['one link in the comment', { body: 'Details at https://reise.example/route today' }, 2],
    ['a bare domain', { body: 'I booked it on booking.com last year' }, 2],
    ['a link in the name', { name: 'www.anna-reisen.example' }, 3],
    ['three links', { body: 'a.example.com b.example.org c.example.net' }, 3],
    ['one HTML tag', { body: 'Das ist <b>wirklich</b> schön' }, 2],
    ['BBCode', { body: 'Das ist [b]wirklich[/b] schön' }, 2],
    ['repeated text', { body: 'buy now buy now buy now buy now' }, 2],
    ['a repeated character run', { body: `Wow${'!'.repeat(20)}` }, 2],
    ['one listed word', { body: 'We saw a Casino in Monte Carlo', spamWords: ['casino'] }, 2],
    ['two listed words', { body: 'Casino and poker in Vegas', spamWords: ['casino', 'poker'] }, 3],
    ['the name repeated in the comment', { name: 'Anna Reisen', body: 'anna reisen' }, 2],
  ] as const)('%s', (_label, over, expected) => {
    expect(score(over).score).toBe(expected);
    expect(expected).toBeLessThan(COMMENT_SPAM_THRESHOLD);
    expect(decide(over)).toBeNull();
  });
});

describe('weak signals combine across name and comment', () => {
  it.each([
    ['link and HTML', { body: 'Nice! <a href="https://x.example/p">best offer</a>' }],
    ['link and BBCode', { body: '[url=https://x.example]click[/url]' }],
    ['link and a listed word', { body: 'Cheap viagra at https://x.example', spamWords: ['viagra'] }],
    ['a link in the name and one in the comment', { name: 'www.deals.example', body: 'see https://x.example' }],
    ['a listed word in the name and in the comment', { name: 'Casino Bonus', body: 'casino is fun', spamWords: ['casino'] }],
    ['markup in the name and a link in the comment', { name: '<b>Anna</b>', body: 'see https://x.example' }],
    ['three links and one word', { body: 'a.example.com b.example.org c.example.net casino', spamWords: ['casino'] }],
    ['three listed words', { body: 'viagra cialis levitra', spamWords: ['viagra', 'cialis', 'levitra'] }],
    ['repetition and a link', { body: 'buy now buy now buy now buy now www.x.example' }],
    ['the name echoed and a link', { name: 'Cheap Watches', body: 'cheap watches cheap watches http://w.example' }],
  ] as const)('%s', (_label, over) => {
    expect(score(over).score).toBeGreaterThanOrEqual(COMMENT_SPAM_THRESHOLD);
    expect(decide(over)).toMatch(/^Rule score \d+ \(spam from 4\): /);
  });

  it('names every contributing signal as plain text', () => {
    expect(decide({ body: 'Nice! <a href="https://x.example/p">best offer</a>' }))
      .toBe('Rule score 4 (spam from 4): link in comment; HTML in comment');
    expect(decide({ name: '<b>x</b>', body: 'casino viagra', spamWords: ['Casino', 'Viagra'] }))
      .toBe('Rule score 5 (spam from 4): HTML in name; listed words in comment: Casino, Viagra');
  });
});

describe('German and English', () => {
  it('does not flag ordinary comments in either language', () => {
    for (const [name, body] of [
      ['Anna', 'Was für eine tolle Reise! Die Fotos aus Rumänien haben mich total begeistert.'],
      ['Jens', 'Danke für die Tipps. Wir fahren im Sommer mit dem Zug nach Siebenbürgen.'],
      ['Ann', 'Gorgeous photos. We stayed in Brașov last year and the old town was lovely!'],
      ['Tom', 'Do you remember the name of the guesthouse? I would like to book it, too.'],
      ['Mia', 'Toller Bericht, ich habe ähnliche Fotos auf https://example.com/fotos gemacht'],
    ]) {
      expect(decide({ name: name!, body: body!, spamWords: [...DEFAULT_COMMENT_SPAM_WORDS] }), body).toBeNull();
    }
  });

  it('flags typical German and English spam with the default words', () => {
    const spamWords = [...DEFAULT_COMMENT_SPAM_WORDS];
    const german = decide({
      name: 'Casino Bonus',
      body: 'Online-Casino ohne Einzahlung! Freispiele jetzt auf www.casino-bonus.example/spiel',
      spamWords,
    });
    expect(german).toMatch(/^Rule score \d+ /);
    expect(german).toContain('online-casino');
    expect(decide({
      name: 'Crypto Guru',
      body: 'Earn passive income with bitcoin! Visit https://invest.example or write on Telegram',
      spamWords,
    })).toMatch(/^Rule score \d+ /);
  });

  it('keeps a single default word harmless in either language', () => {
    const spamWords = [...DEFAULT_COMMENT_SPAM_WORDS];
    expect(decide({ body: 'Wir haben im Casino von Baden-Baden zugeschaut, ohne Rezept gekocht.', spamWords })).toBeNull();
    expect(decide({ body: 'I paid with bitcoin at a small cafe in Prague.', spamWords })).toBeNull();
  });
});

describe('listed words', () => {
  const words = (body: string, spamWords: string[], name = 'Anna') => score({ name, body, spamWords }).score;

  it('match whole words and phrases, not parts of other words', () => {
    expect(words('First class in Passau', ['ass'])).toBe(0);
    expect(words('Ass!', ['ass'])).toBe(2);
    expect(words('Die Casinos', ['casino'])).toBe(0);
    expect(words('Get 100% free spins today', ['100% free'])).toBe(2);
    expect(words('Earn $$$ fast', ['$$$'])).toBe(2);
    expect(words('Earn a$$$b fast', ['$$$'])).toBe(2);
  });

  it('are case-insensitive and fold width, ß, zero-width and format characters', () => {
    expect(words('CASINO', ['casino'])).toBe(2);
    expect(words('Casino', ['CASINO'])).toBe(2);
    expect(words('ｖｉａｇｒａ', ['viagra'])).toBe(2);
    expect(words('V\u200BIAGRA\u00AD now', ['viagra'])).toBe(2);
    expect(words('STRASSE', ['Straße'])).toBe(2);
    expect(words('Straße', ['STRASSE'])).toBe(2);
    expect(words('Buy\n\n  NOW', ['buy now'])).toBe(2);
  });

  it('count once per distinct word per field, whatever the repetition or list duplicates', () => {
    expect(words('casino casino casino', ['casino', 'Casino'])).toBe(2);
    expect(words('casino, poker', ['casino', 'poker', 'bingo'])).toBe(3);
    expect(words('x', ['', '   '])).toBe(0);
  });

  it('cap their contribution so a long list cannot outweigh everything else', () => {
    const list = Array.from({ length: 40 }, (_, i) => `spamword${i}`);
    expect(words(list.join(' '), list)).toBe(5);
  });

  it('echo only the owner’s words in the reason, never reader text', () => {
    const reason = decide({ name: 'Zorbulax <b>', body: 'http://zorbulax.example zorbulax', spamWords: ['zorbulax'] })!;
    expect(reason).toContain('listed word in comment: zorbulax');
    const withoutList = decide({ name: 'Zorbulax <b>', body: 'http://zorbulax.example' })!;
    expect(withoutList).not.toMatch(/zorbulax/i);
    expect(withoutList).not.toContain('http');
  });
});

describe('markup, links and repetition', () => {
  it('sees HTML, comments and attribute remnants but not ordinary angle brackets', () => {
    for (const body of ['<a href="x">y</a>', '<img src=x onerror=y>', '<script>x</script>', '<!-- x -->', 'see href = "x"', '<B>x</B>']) {
      expect(score({ body }).signals.some((s) => s === 'HTML in comment'), body).toBe(true);
    }
    for (const body of ['I <3 this', 'a < b and c > d', '5 > 3 < 7', 'Tom & Jerry <tom@example.org>']) {
      expect(score({ body }).signals.some((s) => s.startsWith('HTML')), body).toBe(false);
    }
  });

  it('sees BBCode but not bracketed numbers or notes', () => {
    for (const body of ['[url=http://x]y[/url]', '[IMG]x[/IMG]', '[quote="a"]b[/quote]', '[b]x[/b]']) {
      expect(score({ body }).signals.some((s) => s === 'BBCode in comment'), body).toBe(true);
    }
    for (const body of ['See note [1] and [2]', 'Map [sic]', '[Foto: Anna]']) {
      expect(score({ body }).signals.some((s) => s.startsWith('BBCode')), body).toBe(false);
    }
  });

  it('counts distinct links once, however often they are repeated, and trims trailing punctuation', () => {
    expect(score({ body: 'https://x.example, https://x.example. HTTPS://X.EXAMPLE!' }).signals).toEqual(['link in comment']);
    expect(score({ body: 'hxxp://x.example www.y.example ftp://z.example' }).signals).toEqual(['3 links in comment']);
    expect(score({ body: 'Fotos: www.reise.de' }).signals).toEqual(['link in comment']);
  });

  it('sees repeated words, phrases, lines and runs, not ordinary repetition', () => {
    for (const body of [
      'buy buy buy buy buy buy buy',
      'visit now visit now visit now visit now',
      'a b c a b c a b c a b c',
      'win\nwin\nwin',
      `x${'a'.repeat(18)}`,
    ]) {
      expect(score({ body }).signals, body).toContain('repeated text in comment');
    }
    for (const body of [
      'Sehr schön, sehr schön und wirklich sehr gelungen, danke!',
      'The old town and the new town were both lovely, the food was great.',
      'Ha ha ha',
      'one\ntwo\none',
    ]) {
      expect(score({ body }).signals, body).not.toContain('repeated text in comment');
    }
  });

  it('judges the name on its own and the echo across both', () => {
    expect(score({ name: 'Anna Anna Anna Anna Anna Anna Anna' }).signals).toContain('repeated text in name');
    expect(score({ name: 'Jo', body: 'jo' }).signals).toEqual([]);
    expect(score({ name: 'Cheap Watches', body: 'cheap   WATCHES' }).signals).toEqual(['name repeated in comment']);
  });

  it('stays linear on hostile input', () => {
    const started = performance.now();
    for (const body of [
      'a.'.repeat(1000), `<a `.repeat(700), `[b `.repeat(700), 'a'.repeat(2000), 'ab '.repeat(660),
      `${'x'.repeat(63)}.`.repeat(30),
    ]) score({ body, spamWords: ['casino', 'poker'] });
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('reason', () => {
  it('is bounded and cut on a character boundary', () => {
    const list = Array.from({ length: 5 }, (_, i) => `${String.fromCodePoint(0x1f600 + i)}${i}${'ab'.repeat(34)}`);
    const reason = decide({ body: list.join(' '), spamWords: list })!;
    expect(reason.startsWith('Rule score 5 ')).toBe(true);
    expect(Array.from(reason)).toHaveLength(RULE_REASON_MAX);
    expect(reason).not.toMatch(/[\uD800-\uDBFF]$/);
  });
});
