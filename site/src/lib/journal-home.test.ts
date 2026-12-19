import { describe, expect, it } from 'vitest';
import { journeyFixture, modes, tripFixture } from '../../test/journey-fixtures';
import { liveJourneys } from './journeys';
import { journalHome } from './journal-home';
import { storySections } from './story-opening';
import { proseText } from './seo';

const trips = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(key => tripFixture(key));
const journey = journeyFixture('de', ['f', 'e', 'unpublished', 'c', 'b', 'a']);
const live = liveJourneys([journey], trips, 'de', modes[0]!);

describe('journal homepage', () => {
  it('introduces the author with just the first prose paragraph and no media or markup', () => {
    const html = '<figure><p>Caption</p></figure><p>Hello <em>world</em> &amp; friends.</p><p>More.</p>';
    expect(proseText(html, true)).toBe('Hello world & friends.');
  });
  it.each([
    ['f', ['f', 'e', 'c']], ['c', ['e', 'c', 'b']], ['a', ['c', 'b', 'a']],
  ] as const)('keeps the cover %s in an ordered window with no gaps in the feed', (key, expected) => {
    const { preview, remaining } = journalHome(trips, live, trips.find(t => t.data.translationKey === key));
    expect(preview?.members.map(t => t.data.translationKey)).toEqual(expected);
    expect(remaining).toEqual(trips.filter(t => !preview!.members.includes(t)));
    expect(preview?.start).toBe(live[0]!.members.indexOf(preview!.members[0]!));
  });
  it('prefers the cover journey, otherwise the most recently visited and then the stable path', () => {
    const other = { ...live[0]!, path: '/a/', members: [tripFixture('d'), tripFixture('g')] };
    expect(journalHome(trips, [...live, other]).preview?.journey).toBe(other);
    other.members[0]!.data.date = new Date('2026-01-01');
    expect(journalHome(trips, [other, ...live], trips[0]).preview?.journey).toBe(live[0]);
    expect(journalHome(trips, [other, ...live]).preview?.journey).toBe(other);
  });
  it('never removes a lone visible story or an omitted journey from the index', () => {
    for (const locale of ['de', 'en'] as const) {
      const one = [tripFixture('a', locale)];
      expect(journalHome(one, liveJourneys([journey], one, locale, modes[0]!))).toEqual({ remaining: one, preview: undefined });
    }
  });
});

describe('article presentation', () => {
  const gallery = '<div class="jgal jgal--column not-prose"><figure></figure><figure></figure></div>';
  it('counts galleries rather than photos, preserving their original markup', () => {
    expect(storySections(gallery + '<p>jgal</p>', []).kind).toBe('journal');
    expect(storySections(`<blockquote>${gallery}</blockquote>${gallery}`, []).kind).toBe('essay');
    const html = gallery + '<h2 id="part">Part</h2>' + gallery;
    expect(storySections(html, [{ depth: 2, slug: 'part', text: 'Part' }], [{}, { via: true }])).toEqual({ kind: 'essay', opening: html, rest: '' });
    expect(storySections(html, [], [{}, { via: true }, {}]).kind).toBe('itinerary');
  });
});
