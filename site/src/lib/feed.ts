import type { Trip } from './trips';
import { pathOf } from './trips';
import type { SiteLanguage } from './site-language';

/**
 * Publication instant for a story: midnight UTC of the authored day, so two
 * builds of the same content serialize the same `pubDate` in every time zone
 * (`data.date` is LOCAL midnight, which @astrojs/rss would print in UTC).
 *
 * Without `dateText` the local year, month and day of `data.date` are used.
 * `Date.UTC(y, …)` and `new Date(y, …)` remap years 0–99 to 1900–1999, so the
 * year is set explicitly.
 */
export function feedDate(data: { date: Date; dateText?: string }): Date {
  const m = data.dateText === undefined ? null : /^(\d{4})-(\d{2})-(\d{2})$/.exec(data.dateText);
  const [year, month, day] = m
    ? [Number(m[1]), Number(m[2]) - 1, Number(m[3])]
    : [data.date.getFullYear(), data.date.getMonth(), data.date.getDate()];
  const utc = new Date(0);
  utc.setUTCFullYear(year, month, day);
  return utc;
}

/** RSS items for already-ordered (`byLocale`) trips of one locale. */
export function feedItems(trips: Trip[], language: SiteLanguage) {
  return trips.map((trip) => ({
    title: trip.data.title,
    pubDate: feedDate(trip.data),
    description: trip.data.excerpt,
    link: pathOf(trip, language),
  }));
}
