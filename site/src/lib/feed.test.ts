import { afterEach, describe, expect, it } from 'vitest';
import rss from '@astrojs/rss';
import { feedDate, feedItems } from './feed';
import { rowToEntryInput, type PostRow } from './postgres-loader';
import { collections } from '../content.config';
import { isoDate } from './seo';
import { byLocale, pathOf, type Trip } from './trips';
import type { SiteLanguage } from './site-language';

// Zones are switched with `process.env.TZ` inside the test process. Vitest runs files in
// child processes (`pool: 'forks'`, the default of the pinned version; vitest.config.ts does
// not select worker threads), where Node re-reads TZ when the variable is assigned. In a
// worker thread the assignment would silently not apply, so every zone is first proven by the
// local offset of a known instant (`inZone`): a test that stayed in the host zone fails there.
const originalTz = process.env.TZ;
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

// Known instant → expected getTimezoneOffset() (minutes, west positive) in that zone.
const ZONES: { tz: string; probe: Date; offset: number }[] = [
  { tz: 'UTC', probe: new Date(Date.UTC(2024, 6, 1, 12)), offset: 0 },
  { tz: 'Europe/Berlin', probe: new Date(Date.UTC(2024, 6, 1, 12)), offset: -120 },
  { tz: 'Europe/Berlin', probe: new Date(Date.UTC(2024, 0, 1, 12)), offset: -60 },
  { tz: 'America/New_York', probe: new Date(Date.UTC(2024, 6, 1, 12)), offset: 240 },
  { tz: 'America/New_York', probe: new Date(Date.UTC(2024, 0, 1, 12)), offset: 300 },
  { tz: 'Pacific/Kiritimati', probe: new Date(Date.UTC(2024, 6, 1, 12)), offset: -840 },
  { tz: 'America/Havana', probe: new Date(Date.UTC(2024, 6, 1, 12)), offset: 240 },
  { tz: 'Pacific/Apia', probe: new Date(Date.UTC(2012, 0, 15, 12)), offset: -840 },
];

function inZone<T>(tz: string, run: () => T): T {
  process.env.TZ = tz;
  for (const z of ZONES.filter((zone) => zone.tz === tz)) {
    expect(z.probe.getTimezoneOffset(), `${tz} did not apply (host zone leaked)`).toBe(z.offset);
  }
  return run();
}

function row(date: Date | string, extra: Partial<PostRow> = {}): PostRow {
  return {
    translation_key: 'k', locale: 'de', slug: 's', title: 'T', date, country: 'C', country_code: 'RO',
    region: 'europe', excerpt: 'E', hero_image: { src: 'https://img/h', width: 768, height: 512, alt: 'a' },
    coordinates: { lat: 1, lng: 2 }, stops: null, route: null, key_facts: null, body_markdown: '', images: {},
    ...extra,
  };
}

const feedOf = (date: Date | string) => feedDate(rowToEntryInput(row(date), 'https://img').data);

describe('feedDate through the loader', () => {
  it.each(['UTC', 'Europe/Berlin', 'America/New_York', 'Pacific/Kiritimati'])(
    '%s: 2024-10-03 is midnight GMT for snapshot text and for a pg-style local Date',
    (tz) => {
      inZone(tz, () => {
        expect(feedOf('2024-10-03').toUTCString()).toBe('Thu, 03 Oct 2024 00:00:00 GMT');
        expect(feedOf(new Date(2024, 9, 3)).toUTCString()).toBe('Thu, 03 Oct 2024 00:00:00 GMT');
      });
    },
  );

  // Every civil day of 2024 (covering both DST transitions of each zone, and Havana's
  // transition that falls on local midnight) keeps its own day.
  it.each(['UTC', 'Europe/Berlin', 'America/New_York', 'Pacific/Kiritimati', 'America/Havana'])(
    '%s: every day of 2024 keeps its authored day',
    (tz) => {
      inZone(tz, () => {
        for (let t = Date.UTC(2024, 0, 1); t < Date.UTC(2025, 0, 1); t += 86_400_000) {
          const text = new Date(t).toISOString().slice(0, 10);
          expect(feedOf(text).toISOString().slice(0, 10)).toBe(text);
          expect(feedOf(text).getTime()).toBe(t);
          const [y, m, d] = text.split('-').map(Number);
          expect(feedOf(new Date(y!, m! - 1, d!)).getTime()).toBe(t);
        }
      });
    },
  );

  it('Pacific/Apia skipped 2011-12-30 locally, yet the feed equals the UTC build', () => {
    const apia = inZone('Pacific/Apia', () => {
      expect(new Date(2011, 11, 30).getDate()).toBe(31); // the civil day does not exist here
      return feedOf('2011-12-30');
    });
    const utc = inZone('UTC', () => feedOf('2011-12-30'));
    expect(apia.toUTCString()).toBe('Fri, 30 Dec 2011 00:00:00 GMT');
    expect(apia.getTime()).toBe(utc.getTime());
  });

  const LOW = ['0001-01-01', '0004-02-29', '0099-12-31', '0100-01-01', '0999-06-15', '9999-12-31'];
  it.each(['UTC', 'Europe/Berlin', 'America/New_York', 'Pacific/Kiritimati'])(
    '%s: low and high years keep day and year through isoDate and feedDate',
    (tz) => {
      inZone(tz, () => {
        for (const text of LOW) {
          const input = rowToEntryInput(row(text), 'https://img');
          expect(input.data.dateText).toBe(text);
          expect(isoDate(input.data.date)).toBe(text);
          expect(feedDate(input.data).toISOString().slice(0, 10)).toBe(text);
          expect(feedDate(input.data).getUTCFullYear()).toBe(Number(text.slice(0, 4)));
        }
      });
    },
  );
});

describe('feedDate fallback and schema', () => {
  it('without dateText uses the local day of data.date', () => {
    inZone('Pacific/Kiritimati', () => {
      expect(feedDate({ date: new Date(2024, 9, 3) }).toUTCString()).toBe('Thu, 03 Oct 2024 00:00:00 GMT');
    });
    inZone('America/New_York', () => {
      expect(feedDate({ date: new Date(2024, 9, 3) }).toUTCString()).toBe('Thu, 03 Oct 2024 00:00:00 GMT');
    });
  });

  it('keeps the exact year below 100 in the fallback', () => {
    const date = new Date(2000, 0, 1);
    date.setFullYear(4, 1, 29);
    expect(feedDate({ date }).toISOString()).toBe('0004-02-29T00:00:00.000Z');
  });

  it('an entry without dateText still validates; a malformed one does not', () => {
    const trips = collections.trips;
    const schema = (typeof trips.schema === 'function' ? trips.schema({} as never) : trips.schema) as {
      safeParse(input: unknown): { success: boolean };
    };
    const valid = rowToEntryInput(row('2024-10-03'), 'https://img').data;
    const { dateText, ...without } = valid;
    expect(dateText).toBe('2024-10-03');
    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse(without).success).toBe(true);
    expect(schema.safeParse({ ...valid, dateText: '3 Oct 2024' }).success).toBe(false);
  });
});

function trip(id: string, key: string, dateText: string, title = id): Trip {
  const input = rowToEntryInput(
    row(dateText, { translation_key: key, title, locale: id.startsWith('en/') ? 'en' : 'de', slug: id.replace(/^(de|en)\//, '') }),
    'https://img',
  );
  return { id: input.id, data: input.data } as unknown as Trip;
}

describe('feed serialization', () => {
  const trips = [
    trip('de/a', 'k1', '2024-05-01'), trip('de/b', 'k2', '2024-05-01'), trip('de/c', 'k3', '2024-06-10'),
    trip('en/a', 'k1', '2024-05-01'), trip('en/b', 'k2', '2024-05-01'), trip('en/c', 'k3', '2024-06-10'),
  ];
  const modes: SiteLanguage[] = [
    { primary: 'de', locales: ['de', 'en'] },
    { primary: 'en', locales: ['en', 'de'] },
  ];
  const cases = modes.flatMap((language) => language.locales.map((locale) => ({ language, locale })));

  it.each(cases)('primary $language.primary, locale $locale: links, order and dates', async ({ language, locale }) => {
    await inZone('Pacific/Kiritimati', async () => {
    const ordered = byLocale(trips, locale, language);
    const items = feedItems(ordered, language);
    expect(items.map((item) => item.link)).toEqual(ordered.map((t) => pathOf(t, language)));
    expect(items.map((item) => item.title)).toEqual(ordered.map((t) => t.data.title));
    expect(ordered.map((t) => t.id.slice(3))).toEqual(['c', 'a', 'b']); // same-day tie breaks on key
    const xml = await (await rss({ title: 't', description: 'd', site: 'https://simonswanderlust.com/', items })).text();
    const dates = [...xml.matchAll(/<pubDate>([^<]+)<\/pubDate>/g)].map((m) => m[1]);
    expect(dates).toEqual([
      'Mon, 10 Jun 2024 00:00:00 GMT', 'Wed, 01 May 2024 00:00:00 GMT', 'Wed, 01 May 2024 00:00:00 GMT',
    ]);
    const links = [...xml.matchAll(/<link>([^<]+)<\/link>/g)].map((m) => new URL(m[1]!).pathname);
    expect(links.slice(1)).toEqual(ordered.map((t) => pathOf(t, language)));
    });
  });
});
