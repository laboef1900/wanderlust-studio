export type ExpeditionDetail = 'date' | 'countryCode' | 'region' | 'coordinates';

/** Server-owned provenance in the working `coordinates` JSON (#705). */
export interface ExpeditionProvenance {
  v: 1;
  /**
   * Outstanding details, a subset of the four names. The server writes it
   * non-empty and in `EXPEDITION_DETAILS` order; the guard (`isProvenance`)
   * accepts any distinct subset, `[]` included.
   */
  details: ExpeditionDetail[];
}

/** The shared fields the rule reads; anything else is ignored. */
export interface ExpeditionDetailsSource {
  date?: unknown;
  countryCode?: unknown;
  region?: unknown;
  coordinates?: unknown;
}

export const EXPEDITION_DETAILS: readonly ExpeditionDetail[];
export const PROVENANCE_VERSION: 1;
export const PLACEHOLDER_COUNTRY_CODE: 'XX';
export const DEFAULT_REGION: 'europe';
export const DEFAULT_POINT: Readonly<{ lat: 0; lng: 0 }>;

export function isExpeditionDetail(value: unknown): value is ExpeditionDetail;
export function isPlaceholderCountryCode(code: unknown): boolean;
export function isDetailList(value: unknown): value is ExpeditionDetail[];
export function isProvenance(value: unknown): value is ExpeditionProvenance;
export function provenanceFor(details: Iterable<ExpeditionDetail>): ExpeditionProvenance | undefined;
export function samePoint(a: unknown, b: unknown): boolean;
export function hasProvenanceKey(shared: unknown): boolean;
export function detailValueMissing(detail: ExpeditionDetail, shared: unknown): boolean;
export function outstandingDetails(shared: unknown): ExpeditionDetail[];
