import { describe, expect, it } from 'vitest';
import {
  EXPEDITION_DETAILS, detailValueMissing, hasProvenanceKey, isProvenance, outstandingDetails, provenanceFor, samePoint,
} from '../public/expedition-details.js';

// #705: the one recognition rule the server, importer, preview and editor share.
describe('outstandingDetails', () => {
  const authored = { date: '2024-10-03', countryCode: 'JP', region: 'asia', coordinates: { lat: 35.68, lng: 139.69 } };

  it('takes a valid provenance object as authoritative, whatever the values', () => {
    expect(outstandingDetails({ ...authored, coordinates: { ...authored.coordinates, generated: { v: 1, details: ['region'] } } })).toEqual(['region']);
    expect(outstandingDetails({ ...authored, region: 'europe', coordinates: { lat: 0, lng: 0, generated: { v: 1, details: ['coordinates', 'date'] } } }))
      .toEqual(['date', 'coordinates']);
    expect(outstandingDetails({ ...authored, coordinates: { ...authored.coordinates, generated: { v: 1, details: [] } } })).toEqual([]);
  });

  it('reads a pre-change XX row in any letter case: code, a 0/0 point and europe, never the date', () => {
    for (const code of ['XX', 'xx', 'xX']) {
      expect(outstandingDetails({ date: '2020-01-01', countryCode: code, region: 'europe', coordinates: { lat: 0, lng: 0 } }))
        .toEqual(['countryCode', 'region', 'coordinates']);
    }
    expect(outstandingDetails({ date: '2020-01-01', countryCode: 'XX', region: 'asia', coordinates: { lat: 0, lng: 6.5 } })).toEqual(['countryCode']);
    expect(outstandingDetails({ date: '2020-01-01', countryCode: 'XX', region: 'europe', coordinates: { lat: 6.5, lng: 0 } })).toEqual(['countryCode', 'region']);
  });

  it('always reports XX, even under a marker that omits it, and ignores a non-protocol marker', () => {
    expect(outstandingDetails({ ...authored, countryCode: 'XX', coordinates: { lat: 0, lng: 0, generated: { v: 1, details: ['date'] } } })).toEqual(['date', 'countryCode']);
    expect(outstandingDetails({ ...authored, countryCode: 'XX', region: 'europe', coordinates: { lat: 0, lng: 0, generated: null } }))
      .toEqual(['countryCode', 'region', 'coordinates']);
    expect(outstandingDetails({ ...authored, coordinates: { ...authored.coordinates, generated: { v: 2, details: ['date'] } } })).toEqual([]);
  });

  it('treats authored 0/0, 0/6.5, 6.5/0, europe and extra point keys as authored', () => {
    for (const [lat, lng] of [[0, 0], [0, 6.5], [6.5, 0]]) {
      expect(outstandingDetails({ ...authored, region: 'europe', coordinates: { lat, lng, zoom: 4 } })).toEqual([]);
    }
    expect(outstandingDetails(undefined)).toEqual([]);
  });
});

describe('provenance helpers', () => {
  it('accepts exactly { v: 1, details: <distinct subset> }', () => {
    expect(isProvenance({ v: 1, details: ['region', 'date'] })).toBe(true);
    expect(isProvenance({ v: 1, details: [] })).toBe(true);
    for (const value of [null, {}, { v: 1 }, { v: '1', details: [] }, { v: 1, details: ['date', 'date'] }, { v: 1, details: ['place'] }, { v: 1, details: [], extra: true }, [1]]) {
      expect(isProvenance(value)).toBe(false);
    }
  });

  it('orders details canonically and never builds an empty object', () => {
    expect(provenanceFor(['coordinates', 'date'])).toEqual({ v: 1, details: ['date', 'coordinates'] });
    expect(provenanceFor([])).toBeUndefined();
    expect(EXPEDITION_DETAILS).toEqual(['date', 'countryCode', 'region', 'coordinates']);
  });

  it('compares points by numeric lat/lng only', () => {
    expect(samePoint({ lat: 1, lng: 2, zoom: 3 }, { lng: 2.0, lat: 1, generated: { v: 1, details: [] } })).toBe(true);
    expect(samePoint({ lat: 0, lng: 0 }, { lat: -0, lng: 0 })).toBe(true);
    expect(samePoint({ lat: 1, lng: 2 }, { lat: 2, lng: 1 })).toBe(false);
    expect(samePoint(undefined, { lat: 0, lng: 0 })).toBe(false);
  });

  it('finds a value missing when omitted, blank, XX or half a point', () => {
    expect(detailValueMissing('date', {})).toBe(true);
    expect(detailValueMissing('region', { region: ' ' })).toBe(true);
    expect(detailValueMissing('countryCode', { countryCode: 'xx' })).toBe(true);
    expect(detailValueMissing('coordinates', { coordinates: { lat: 1 } })).toBe(true);
    expect(detailValueMissing('coordinates', { coordinates: { lat: 0, lng: 0 } })).toBe(false);
    expect(detailValueMissing('countryCode', { countryCode: 'jp' })).toBe(false);
  });

  it('sees an own generated key whatever its value', () => {
    expect(hasProvenanceKey({ coordinates: { lat: 0, lng: 0, generated: null } })).toBe(true);
    expect(hasProvenanceKey({ coordinates: { lat: 0, lng: 0, generated: undefined } })).toBe(true);
    expect(hasProvenanceKey({ coordinates: { lat: 0, lng: 0 } })).toBe(false);
  });
});
