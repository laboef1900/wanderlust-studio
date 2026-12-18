// Expedition-detail provenance (#705). Runs unchanged in Node (uploader) and in
// the admin browser, like stop-route.js: the one implementation of which
// expedition details are still outstanding, shared by the save transition,
// the publish gate, the importer, the preview and the editor.
// @ai-context docs/superpowers/specs/2026-12-17-issue-732-story-data-consistency.md (#705)

/** The four expedition details, in their canonical order. */
export const EXPEDITION_DETAILS = Object.freeze(/** @type {const} */ (['date', 'countryCode', 'region', 'coordinates']));
/** The only provenance version this module writes or recognizes. */
export const PROVENANCE_VERSION = 1;
/** ISO 3166-1 user-assigned: never a country, always outstanding. */
export const PLACEHOLDER_COUNTRY_CODE = 'XX';
/** The region a partial draft is stored with until the author chooses one. */
export const DEFAULT_REGION = 'europe';
/** The map position a partial draft is stored with until the author sets one. */
export const DEFAULT_POINT = Object.freeze({ lat: 0, lng: 0 });

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** @param {unknown} value */
export function isExpeditionDetail(value) {
  return typeof value === 'string' && EXPEDITION_DETAILS.includes(/** @type {never} */ (value));
}

/** True for `XX` in any letter case. @param {unknown} code */
export function isPlaceholderCountryCode(code) {
  return typeof code === 'string' && code.toUpperCase() === PLACEHOLDER_COUNTRY_CODE;
}

/** True for an array of distinct expedition-detail names. @param {unknown} value */
export function isDetailList(value) {
  return Array.isArray(value) && value.every(isExpeditionDetail) && new Set(value).size === value.length;
}

/** Exactly `{ v: 1, details: <distinct subset> }`, no other keys. @param {unknown} value */
export function isProvenance(value) {
  return isObject(value) && Object.keys(value).length === 2
    && value.v === PROVENANCE_VERSION && isDetailList(value.details);
}

/** The provenance object for `details`, or undefined when none is outstanding. @param {Iterable<string>} details */
export function provenanceFor(details) {
  const named = new Set(details);
  const ordered = EXPEDITION_DETAILS.filter((detail) => named.has(detail));
  return ordered.length ? { v: PROVENANCE_VERSION, details: ordered } : undefined;
}

/** Points compare by numeric `lat`/`lng` only, never by other keys or key order. */
export function samePoint(a, b) {
  return isObject(a) && isObject(b) && a.lat === b.lat && a.lng === b.lng;
}

/** Whether `shared.coordinates` carries an own `generated` key, protocol-shaped or not. */
export function hasProvenanceKey(shared) {
  const point = isObject(shared) ? shared.coordinates : undefined;
  return isObject(point) && Object.hasOwn(point, 'generated');
}

/**
 * A detail with no value to affirm: omitted, blank, a placeholder `XX`, or a
 * point without two finite numbers. Such a detail is outstanding whatever a
 * request claims about it.
 */
export function detailValueMissing(detail, shared) {
  const value = isObject(shared) ? shared[detail] : undefined;
  if (detail === 'coordinates') return !isObject(value) || !Number.isFinite(value.lat) || !Number.isFinite(value.lng);
  if (typeof value !== 'string' || value.trim() === '') return true;
  return detail === 'countryCode' && isPlaceholderCountryCode(value);
}

/**
 * The outstanding details of a STORED pair or revision's shared fields, in
 * canonical order. Never apply it to a local payload: the editor's affirmed
 * set decides there.
 * 1. A valid `coordinates.generated` object is authoritative.
 * 2. Without one, an `XX` row predates provenance: its country code, a `0/0`
 *    point and the `europe` region are outstanding. The date is never inferred.
 * 3. `XX` is always outstanding.
 * @returns {import('./expedition-details.js').ExpeditionDetail[]}
 */
export function outstandingDetails(shared) {
  const s = isObject(shared) ? shared : {};
  const point = s.coordinates;
  const marker = isObject(point) && Object.hasOwn(point, 'generated') && isProvenance(point.generated) ? point.generated : null;
  const outstanding = new Set(marker ? marker.details : []);
  if (isPlaceholderCountryCode(s.countryCode)) {
    outstanding.add('countryCode');
    if (!marker) {
      if (isObject(point) && point.lat === 0 && point.lng === 0) outstanding.add('coordinates');
      if (s.region === DEFAULT_REGION) outstanding.add('region');
    }
  }
  return EXPEDITION_DETAILS.filter((detail) => outstanding.has(detail));
}
