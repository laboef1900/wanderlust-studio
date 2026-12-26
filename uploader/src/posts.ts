import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalImagesMap, heroImageError, imageMarkdown, imagesMapError, normalizeGalleryFences, rewriteOutsideGalleries, type ImageMeta } from './body-content.js';
import type { GalleryWarning, GalleryDiagnostic } from '../public/gallery-photo-line.js';
import { lockPostPair, touchPostPair } from './post-pair-lock.js';
import { safePairHash, type GpxFiles } from './gpx-files.js';
import { enqueueRouteCleanup } from './gpx-store.js';
import { validatePublicTrack, type PublicTrack } from '../public/gpx-public-track.js';
import type { PrivateGeometry } from '../public/gpx-geometry.js';
import type { PublicTrackWorker } from './gpx-public-worker.js';
import { GpxError } from './gpx-errors.js';
import { publishedTrackOf, type PublishedTrackRow, type PublishedTrackProjection } from './published-track.js';
import {
  StopRouteError, normalizeStopRoutingFields, validateRouteStops, validateStoredStopRoute,
  type PublicStopRoute, type RouteStop, type StoredStopRoute,
} from '../public/stop-route.js';
import { stopRouteFingerprintSync } from './stop-route-fingerprint.js';
import {
  DEFAULT_POINT, DEFAULT_REGION, PLACEHOLDER_COUNTRY_CODE, detailValueMissing, hasProvenanceKey, isDetailList,
  isPlaceholderCountryCode, isProvenance, outstandingDetails, provenanceFor, samePoint,
  type ExpeditionDetail,
} from '../public/expedition-details.js';
import { DEFAULT_LANGUAGE, assertLanguageNamespace, memoryLanguageStore, pgLanguageStore, readLanguage, type LanguageConfig, type LanguageState, type LanguageStore } from './language.js';
import { namespaceOf, reservation } from '../../site/src/lib/reserved-routes.js';
import { isSeoTitle } from '../../site/src/lib/seo-title.js';
import { lockContentNamespaces, registerMemoryClaims, memorySlugOwner } from './content-namespace.js';
import { registerMemoryJourneyPosts, scrubMemoryJourneyReferences, scrubJourneyReferences } from './journey-cleanup.js';
import type { Publication, PublicationFact } from './publication-contract.js';
import { PUBLISHED_SNAPSHOT_DIGEST_SQL } from '../../site/src/lib/publication-manifest.js';
import type { MediaImpactStory } from './media-impact.js';
import type { PostRow as RenderPostRow } from '../../site/src/lib/postgres-loader.js';

export type Locale = 'de' | 'en';
/**
 * @ai-warning `focus` is declared independently in the site tree as
 * `RemoteHeroImage.focus` (`site/src/lib/images.ts`) and in the Zod schema
 * (`site/src/content.config.ts`) — three declarations of one shape across two
 * tsconfigs, the same trap `ImageMeta`/`ImageDims` documents. It is optional,
 * so widening one side alone keeps both `tsc` and `astro check` green while
 * the author's focal point is silently dropped on save. The shape is
 * validated at the store chokepoint by `heroImageError`.
 */
export interface HeroImage {
  src: string;
  width: number;
  height: number;
  alt: string;
  format?: 'jpeg';
  focus?: { x: number; y: number };
}
/**
 * Intrinsic dimensions plus the optional gallery alt/caption — see
 * `body-content.ts`, the single source of truth for the shape. Kept as a local
 * alias because `ImageDims` is the name the rest of the uploader already uses.
 */
export type ImageDims = ImageMeta;
// Only these two exist: the `posts.status` CHECK admits nothing else, and
// `upsertDraft` ignores the payload's status (Publish is a separate admin-only
// route). Scheduling/archiving was never built — see #121 for what building it
// would take. `shared.scheduledAt` below is a stored-but-unconsumed column kept
// for dump compatibility (backup.ts v4); no UI writes it.
export type PostStatus = 'draft' | 'published';
export interface PostLocale {
  locale: Locale; slug: string; title: string; excerpt: string; country: string;
  seoTitle?: string;
  heroImage: HeroImage; bodyMarkdown: string; images: Record<string, ImageDims>;
  titleImage?: HeroImage;
  keyFacts?: Record<string, string>;
  omitted?: boolean;
  /** Store-owned publication history; payload values never change it. */
  publishedAt?: Date | null;
}
/**
 * A stored map point. `generated` is #705's server-owned provenance (see
 * `expedition-details.js`): rewritten on every save, never published, and
 * validated wherever it is read, because a restore can store anything there.
 * Other keys are passed through as stored.
 */
export interface StoredPoint { lat: number; lng: number; generated?: unknown }
export interface PostShared {
  date: string; countryCode: string; region: string;
  coordinates: StoredPoint;
  /** #513: optional `via`/`profile` routing fields, canonicalized on every save. */
  stops?: RouteStop[]; route?: string;
  categories?: string[];
  tags?: string[];
  scheduledAt?: string | null;
  /**
   * "Use as homepage cover": the homepage renders the NEWEST flagged published
   * story and falls back to the newest story overall when nothing is flagged.
   * @ai-note SHARED, not per-locale (issue #87's rule): a cover choice is not
   * translatable, so `upsertDraft` writes the same value to BOTH locale rows.
   * @ai-note Deliberately NOT unique — any number of posts may carry it, so
   * setting it on one post never writes to another (no cross-post mutation, no
   * race); "newest wins" resolves the ambiguity at render time.
   * @ai-warning Optional on the way IN only, exactly like `categories`/`tags`:
   * an older client and the WXR importer (wp-import.ts) build a `shared`
   * without it. `draftWithDefaults` normalizes absent → false, and both stores
   * always return a real boolean, so no reader has to handle undefined.
   */
  featured?: boolean;
  /**
   * Per-post comments toggle (comments spec, phase 1). SHARED: written to both
   * locale rows. Optional on the way in; `draftWithDefaults` normalizes an
   * absent value to true (the site-wide `settings.commentsEnabled`, default
   * false, is the real off switch).
   */
  commentsEnabled?: boolean;
}
export interface PostPair {
  translationKey: string; status: PostStatus;
  shared: PostShared; de: PostLocale; en: PostLocale;
}
/**
 * The shared fields a save may send. The four expedition details may be
 * omitted (they stay outstanding, #705); `confirmedDetails` is request-only:
 * the details whose sent values the author affirmed, stripped before the
 * shared fields are stored, returned or revisioned.
 */
export interface DraftShared extends Omit<PostShared, 'date' | 'countryCode' | 'region' | 'coordinates'> {
  date?: string; countryCode?: string; region?: string; coordinates?: StoredPoint;
  confirmedDetails?: readonly ExpeditionDetail[];
}
/** What `upsertDraft` accepts: a `PostPair` whose expedition details may be omitted. */
export interface DraftPostPair extends Omit<PostPair, 'shared'> { shared: DraftShared }
/**
 * A stored pair returns the working copy and observed publication facts.
 * Release membership remains unknown until the server enriches the projection.
 * `updatedAt` belongs to this content version, not a later projection read.
 * `detailsRepair` appears only on the editor's read (`getForSave`), and only
 * when true: see detailsRepairNeeded. No other row state is exposed.
 */
export interface StoredPostPair extends PostPair { publication: Publication; updatedAt: Date; detailsRepair?: true }
/** Operational evidence, never part of content, revisions or exports. */
export interface SaveReceipt { readonly saveId: string; readonly ownerUserId: string }
export interface SaveRead<T> { content: T; ownerUserId: string; lastSaveId: string | null }
export interface PostSaveOptions { createOnly?: boolean; receipt?: SaveReceipt; baseLanguageUpdatedAt?: Date }
/** Diagnostics belong to this save's submitted bodies, never to stored content. */
export interface SavedPostPair extends StoredPostPair { galleryWarnings: GalleryWarning[] }
/** Whole-pair snapshot of the working copy just BEFORE a save overwrote it (issue #28). */
export type RevisionSnapshot = Pick<PostPair, 'status' | 'shared' | 'de' | 'en'>;
export interface RevisionSummary {
  id: string; savedAt: Date; title: string; status: PostStatus;
}
export interface PostRevision extends RevisionSummary { snapshot: RevisionSnapshot }

/** How many revisions upsertDraft keeps per translation_key (oldest pruned first). */
export const REVISION_CAP = 20;
export interface PublishedLocaleContent { slug: string; title: string; region: string }
export interface PostSummary {
  translationKey: string; title: string; slugs: Record<Locale, string>;
  status: PostStatus; updatedAt: Date; publication: Publication;
  secondaryStatus: 'none' | 'omitted' | 'empty' | 'started';
  /** Committed snapshot per locale; null unless the row is published with a snapshot. */
  publishedLocales: Record<Locale, PublishedLocaleContent | null>;
  /**
   * Hero base URL, intrinsic width and optional JPEG-only marker for the list
   * thumbnail. Omitted format means the existing AVIF + WebP pair; the client
   * picks the smallest generated width without ever inventing another format.
   * @ai-warning `heroSrc` is `''` for a draft that has no hero yet — there are
   * TWO independent sources of that placeholder (`PLACEHOLDER_HERO` here and a
   * separate one in `wp-import.ts`), so the UI must render a placeholder cell
   * rather than emitting a variant URL. Width and format come from untyped
   * jsonb and must be treated as hints.
   */
  heroSrc: string; heroWidth: number; heroFormat?: 'jpeg';
  /** Shared trip metadata, for the list's filters and sort. */
  date: string; country: string; region: string;
  categories: string[];
  tags: string[];
  scheduledAt: string | null;
}
/**
 * One stored locale row's image-referencing fields — the corpus for media
 * usage scans. A published post contributes TWO rows per locale: its working
 * copy and its `published_snapshot`, which is what the blog is built from.
 */
export interface PostUsageRow {
  translationKey: string;
  /** Which locale's row this is. Carried explicitly so the media library's
   *  alt-text harvest can file German alt on the DE row and English on the EN
   *  row — inferring it from row order or title would collide whenever both
   *  locales share a title. */
  locale: Locale;
  /**
   * `working`: the editable columns. `published`: derived from the published
   * snapshot of a `status = 'published'` row — exactly the set the site loader
   * builds from, so a reference here is one the live site serves (or would
   * serve on the next rebuild) even after the working copy dropped it (#115).
   */
  source: 'working' | 'published';
  /** The row's own route for resolving relative body images (empty for a slugless draft). */
  slug: string;
  title: string;
  heroImage: HeroImage; bodyMarkdown: string; images: Record<string, ImageDims>;
  titleImage?: HeroImage;
}
export class PostError extends Error {
  code?: string;
  constructor(message: string, code?: string, public readonly owner?: { type: 'app' | 'site' | 'locale' | 'legacy' | 'page'; name: string }) {
    super(message); this.code = code;
  }
}

export interface PublishTokens { baseUpdatedAt: Date; baseRouteVersion: string | null; baseLanguageUpdatedAt: Date }
/**
 * One physical working row's expedition details as stored. PostgreSQL keeps
 * them on both locale rows, and a restore or the original stub import can
 * leave the two unequal, so the publish gate checks every requested row (#705).
 */
export interface StoredDetailsRow { locale: Locale; date: string; countryCode: string; region: string; coordinates: unknown }
/** `detailRows`: every physical row when the store has them (pg); absent when the shared fields are the only copy (memory). */
export interface PublishState { pair: StoredPostPair; routeVersion: string | null; language: LanguageState; detailRows?: readonly StoredDetailsRow[] }
/** SQL validation must reuse the locked transaction, never borrow another pool connection. */
export type PublishValidation = (pair: StoredPostPair, language: LanguageState, client?: DbClient) => Promise<void>;
/**
 * What Publish did with the stored stop route (#513). `stale` means a stored
 * route no longer matched the stops and was left out; Publish never blocks on it.
 */
export type StopRoutePublishOutcome = 'published' | 'stale' | 'none' | 'superseded';
export interface PublishResult { updatedAt: Date; stopRoute: StopRoutePublishOutcome }

/** Publish uses exact reviewed tokens, not save's older-than comparison. */
export function assertPublishTokens(state: PublishState, tokens: PublishTokens): void {
  if (!(tokens?.baseUpdatedAt instanceof Date)
    || tokens.baseUpdatedAt.getTime() !== state.pair.updatedAt.getTime()
    || tokens.baseRouteVersion !== state.routeVersion
    || !(tokens.baseLanguageUpdatedAt instanceof Date)
    || tokens.baseLanguageUpdatedAt.getTime() !== state.language.updatedAt.getTime()) {
    throw new PostError('post, route or language changed since review; reload before publishing', 'conflict');
  }
}

function assertDraftLanguage(language: LanguageState, baseUpdatedAt?: Date): void {
  if (baseUpdatedAt && language.updatedAt.getTime() !== baseUpdatedAt.getTime()) {
    throw new PostError('language changed since validation; reload before saving', 'conflict');
  }
}

/** Narrow projection for local Quick checks; never send other manuscripts. */
interface TitleCandidate { translationKey: string; title: string; seoTitle: string | null }

export interface PostStore {
  readonly language: LanguageStore;
  /** Preflight only; upsertDraft repeats the check under its transaction. */
  pageSlugOwner(locale: Locale, slug: string): Promise<string | null>;
  list(): Promise<PostSummary[]>;
  titleCandidates(locale: Locale): Promise<TitleCandidate[]>;
  /**
   * Distinct `countryCode`s of stories (any status) with two or more stops —
   * the countries bundled street routing must cover. Never the import placeholder.
   */
  routingCountries(): Promise<string[]>;
  /** Internal consistent mode/row facts; digests must never reach author responses. */
  publicationFacts(): Promise<PublicationFact[]>;
  /** One story's `publicationFacts()` entry from the same consistent read; null is confirmed absence. */
  publicationFactFor(translationKey: string): Promise<PublicationFact | null>;
  /** Story-only impact corpus, with mode/coverage and both versions from one consistent read. */
  mediaImpactCorpus(): Promise<MediaImpactStory[]>;
  get(translationKey: string): Promise<StoredPostPair | null>;
  getForSave(translationKey: string, ownerUserId: string): Promise<SaveRead<StoredPostPair> | null>;
  getPublishState(translationKey: string): Promise<PublishState | null>;
  getPublishedTrack(translationKey: string): Promise<PublishedTrackProjection>;
  getPublishedLocales(translationKey: string): Promise<Locale[]>;
  getPublishedLocalesBatch?(translationKeys: readonly string[]): Promise<Map<string, Locale[]>>;
  /**
   * Create or overwrite the working copy. When `baseUpdatedAt` is given (the
   * `updatedAt` the editor loaded), the save is rejected with PostError code
   * 'conflict' if the stored pair was modified since — optimistic concurrency.
   * Omitting it skips the check (new posts, WP importer). Every overwrite of
   * an existing pair first snapshots the pre-save state into the revisions.
   * Route-level slug consent uses this language token; recheck it under the
   * language lock before a newly enabled locale can become writable.
   */
  upsertDraft(pair: DraftPostPair, baseUpdatedAt?: Date, options?: PostSaveOptions): Promise<SavedPostPair>;
  publish(translationKey: string, tokens: PublishTokens, validate?: PublishValidation): Promise<PublishResult>;
  /** Flip a pair back to draft (the "emergency brake" — the live site drops it on the next build). */
  unpublish(translationKey: string): Promise<{ previousUpdatedAt: Date; updatedAt: Date }>;
  /** Hard-delete both locale rows and report whether either was published under the deletion lock. */
  remove(translationKey: string): Promise<{ wasPublished: boolean }>;
  /** The pair's stored stop route, or null (none, invalid or DE/EN mismatch). Throws not_found. */
  getStopRoute(translationKey: string): Promise<StoredStopRoute | null>;
  /**
   * Replace the stored stop route on both rows. Never touches `updated_at`: a
   * calculation is not a content save, and the editor's save token stays valid.
   */
  saveStopRoute(translationKey: string, route: StoredStopRoute): Promise<void>;
  /**
   * Every stored locale row, regardless of locale pairing, plus a
   * `source: 'published'` row per locale for each published snapshot.
   * Image-usage scans must use this instead of list()+get(): pgPostStore.get()
   * returns null for a key with only one locale row. Legacy pre-#106 data or
   * manual database repair can still contain such a stranded row even though
   * current upsertDraft writes both locales atomically, and its image
   * references must still count as usage. The snapshot rows guard what the
   * blog serves: a draft save that swaps a photo out must not make the old one
   * deletable while the published version still renders it (#115).
   */
  usageRows(): Promise<PostUsageRow[]>;
  /** Revision summaries for a post, newest first (at most REVISION_CAP). */
  listRevisions(translationKey: string): Promise<RevisionSummary[]>;
  /** One full revision snapshot, or null for an unknown (or malformed) id. */
  getRevision(translationKey: string, id: string): Promise<PostRevision | null>;
  listCategories?(): Promise<{ name: string; count: number }[]>;
  listTags?(): Promise<{ name: string; count: number }[]>;
  getCmsStats?(): Promise<{
    totalPosts: number;
    draftPosts: number;
    publishedPosts: number;
    totalCategories: number;
    totalTags: number;
  }>;
}

/**
 * Optimistic-concurrency check: throw 'conflict' when the stored pair changed
 * after the state the caller loaded.
 * @ai-warning Compare in JS on Dates only — never SQL-side. Postgres stores
 * timestamptz at µs precision but node-postgres parses it to a ms-precision JS
 * Date, so both sides here went through the SAME truncation; a SQL comparison
 * against the echoed value would false-conflict on every innocent save.
 */
export function assertNotStale(storedUpdatedAt: Date, baseUpdatedAt: Date | undefined): void {
  if (baseUpdatedAt && storedUpdatedAt.getTime() > baseUpdatedAt.getTime()) {
    throw new PostError('post was modified since you opened it', 'conflict');
  }
}

interface Stored extends PostPair {
  updatedAt: Date;
  rowStatus: Record<Locale, PostStatus>;
  publishedSnapshot: Partial<Record<Locale, PostLocale>>;
  snapshotContent: Partial<Record<Locale, Record<string, unknown>>>;
  /** Private stored stop route (pg: posts.stop_route on both rows). */
  stopRoute: StoredStopRoute | null;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
/** ASCII grammar makes characters equal bytes; leave four bytes for `.mdx`. */
export const MAX_SLUG_BYTES = 251;
/** db.ts `REGIONS` (which the posts CHECK is built from), widened so untrusted strings can be tested against it. */
const REGION_KEYS: readonly string[] = REGIONS;

/** True for a slug safe to use in a URL and as a storage path segment. */
export function isSafeSlug(slug: string): boolean {
  return slug.length <= MAX_SLUG_BYTES && SLUG_RE.test(slug);
}

export function checkSlug(slug: string, locale: Locale): void {
  if (typeof slug !== 'string') throw new PostError(`${locale}.slug must be a string`);
  const bytes = Buffer.byteLength(slug, 'utf8');
  if (bytes > MAX_SLUG_BYTES) {
    throw new PostError(`${locale}.slug must be at most ${MAX_SLUG_BYTES} ASCII bytes (received ${bytes})`);
  }
  if (!isSafeSlug(slug)) throw new PostError(`${locale}.slug invalid slug (lowercase a-z, 0-9, hyphen)`);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COUNTRY_CODE_RE = /^[A-Za-z]{2}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Optional string field: absent is fine, anything else must be a string. */
function optString(o: Record<string, unknown>, field: string, path: string): void {
  if (o[field] !== undefined && typeof o[field] !== 'string') throw new PostError(`${path}.${field} must be a string`);
}

function optStringArray(o: Record<string, unknown>, field: string, path: string): void {
  const v = o[field];
  if (v === undefined) return;
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) throw new PostError(`${path}.${field} must be an array of strings`);
}

/**
 * Payload-shape validation at the HTTP boundary (issue #120). `req.body` is
 * untrusted JSON: a missing `de`, a non-string title, an array body, a string
 * where `text[]` is bound or `scheduledAt: 'junk'` all used to surface as a
 * TypeError or a pg 22P02/22007 → sanitized 500. Every rejection here is a
 * PostError naming the field, which the route maps to 400. Only SHAPE is
 * checked — completeness (excerpt, hero, body, real slugs…) is
 * validateForPublish's job, so a title-only draft passes.
 *
 * @ai-note An empty slug means "not set yet" — the write-DE-first workflow
 * saves a draft with no EN title and therefore no EN slug (issue #119). It is
 * exempt from the format check here AND from the duplicate check in both
 * stores (plus the partial unique index in db.ts); validateForPublish still
 * demands a real slug per locale.
 */
export function validateDraft(pair: unknown, language: LanguageConfig = DEFAULT_LANGUAGE): asserts pair is DraftPostPair {
  if (!isPlainObject(pair)) throw new PostError('post payload must be an object');
  if (pair.confirmSlugChange !== undefined && typeof pair.confirmSlugChange !== 'boolean') throw new PostError('confirmSlugChange must be a boolean');
  const shared = pair.shared;
  if (!isPlainObject(shared)) throw new PostError('shared must be an object');
  if (shared.date !== undefined && shared.date !== '') {
    if (typeof shared.date !== 'string' || !DATE_RE.test(shared.date)) throw new PostError('shared.date must be YYYY-MM-DD');
    if (!isCalendarDate(shared.date)) throw new PostError('shared.date must be a real calendar date (YYYY-MM-DD)');
  }
  if (shared.countryCode !== undefined && shared.countryCode !== '') {
    if (typeof shared.countryCode !== 'string' || !COUNTRY_CODE_RE.test(shared.countryCode)) throw new PostError('shared.countryCode must be 2 letters');
  }
  if (shared.region !== undefined && shared.region !== '') {
    if (typeof shared.region !== 'string' || !REGION_KEYS.includes(shared.region)) throw new PostError(`shared.region must be one of ${REGIONS.join(', ')}`);
  }
  if (shared.coordinates !== undefined) {
    const c = shared.coordinates;
    if (!isPlainObject(c) || !Number.isFinite(c.lat) || !Number.isFinite(c.lng)) throw new PostError('shared.coordinates must be { lat, lng } numbers');
    // Reserved (#705): validated for shape, otherwise only a create's own declaration.
    if (Object.hasOwn(c, 'generated') && !isProvenance(c.generated)) {
      throw new PostError('shared.coordinates.generated must be exactly { v: 1, details: [distinct expedition details] }');
    }
  }
  if (shared.confirmedDetails !== undefined) {
    if (!isDetailList(shared.confirmedDetails)) {
      throw new PostError('shared.confirmedDetails must be an array of distinct expedition details (date, countryCode, region, coordinates)');
    }
    const unset = shared.confirmedDetails.find((detail) => detailValueMissing(detail, shared));
    if (unset) throw new PostError(`shared.confirmedDetails names ${unset}, which has no value to confirm`);
  }
  if (shared.stops !== undefined && !Array.isArray(shared.stops)) throw new PostError('shared.stops must be an array');
  if (shared.stops !== undefined) stopRoutingFieldsOrThrow(shared.stops, 'shared.stops');
  optString(shared, 'route', 'shared');
  optStringArray(shared, 'categories', 'shared');
  optStringArray(shared, 'tags', 'shared');
  if (shared.scheduledAt !== undefined && shared.scheduledAt !== null && shared.scheduledAt !== '') {
    if (typeof shared.scheduledAt !== 'string' || Number.isNaN(Date.parse(shared.scheduledAt))) throw new PostError('shared.scheduledAt must be an ISO date-time or null');
    // `new Date('2026-02-30T…')` silently rolls forward. Only a value that starts with an ISO
    // `YYYY-MM-DD` is checked; any other form `Date.parse` accepts keeps its leniency.
    const datePart = /^(\d{4}-\d{2}-\d{2})/.exec(shared.scheduledAt)?.[1];
    if (datePart !== undefined && !isCalendarDate(datePart)) throw new PostError('shared.scheduledAt must be a real calendar date (YYYY-MM-DD…)');
  }
  // Rejected, never coerced: a truthy string ('false', 'off') from a hand-made
  // payload must not silently promote a post to the homepage cover.
  if (shared.featured !== undefined && typeof shared.featured !== 'boolean') throw new PostError('shared.featured must be a boolean');
  if (shared.commentsEnabled !== undefined && typeof shared.commentsEnabled !== 'boolean') throw new PostError('shared.commentsEnabled must be a boolean');
  for (const locale of ['de', 'en'] as Locale[]) {
    const l = pair[locale];
    if (!isPlainObject(l)) throw new PostError(`${locale} must be an object`);
    if (l.omitted !== undefined && typeof l.omitted !== 'boolean') throw new PostError(`${locale}.omitted must be a boolean`, 'invalid_post');
    if (locale === language.primary && l.omitted === true) throw new PostError('primary locale cannot be omitted', 'invalid_post');
    for (const f of ['slug', 'title', 'excerpt', 'country', 'bodyMarkdown']) optString(l, f, locale);
    const seoTitle = typeof l.seoTitle === 'string' ? l.seoTitle.trim() : l.seoTitle;
    if (seoTitle !== undefined && seoTitle !== '' && !isSeoTitle(seoTitle)) {
      throw new PostError(`${locale}.seoTitle must be a single line of at most 120 characters`, 'invalid_post');
    }
    if (l.heroImage !== undefined && !isPlainObject(l.heroImage)) throw new PostError(`${locale}.heroImage must be an object`);
    if (l.titleImage !== undefined && !isPlainObject(l.titleImage)) throw new PostError(`${locale}.titleImage must be an object`);
    if (l.images !== undefined && !isPlainObject(l.images)) throw new PostError(`${locale}.images must be an object`);
    if (l.keyFacts !== undefined && (!isPlainObject(l.keyFacts) || Object.values(l.keyFacts).some((v) => typeof v !== 'string'))) {
      throw new PostError(`${locale}.keyFacts must be an object of strings`);
    }
    const slug = l.slug ?? '';
    if (slug !== '') checkSlug(slug as string, locale);
    if (locale === language.primary && !(typeof l.title === 'string' && l.title.trim())) throw new PostError(`A ${localeName(locale)} title is required to start a draft.`, 'invalid_post');
  }
}

function localeName(locale: Locale): string { return locale === 'de' ? 'German' : 'English'; }

export function requestedLocales(pair: PostPair, language: LanguageConfig): Locale[] {
  if (pair[language.primary].omitted) throw new PostError('primary locale cannot be omitted', 'invalid_post');
  return language.locales.filter((locale) => !pair[locale].omitted);
}

function validateLocale(p: PostLocale): void {
  const name = localeName(p.locale);
  checkSlug(p.slug, p.locale);
  if (!p.title.trim()) throw new PostError(`${name}: title required`);
  if (p.seoTitle !== undefined && !isSeoTitle(p.seoTitle)) throw new PostError(`${name}: invalid seoTitle`);
  if (!p.excerpt.trim()) throw new PostError(`${name}: excerpt required`);
  if (!p.country.trim()) throw new PostError(`${name}: country required`);
  if (!p.bodyMarkdown.trim()) throw new PostError(`${name}: body required`);
  if (!p.heroImage) throw new PostError(`${name}: heroImage required`);
  validatePublishedImage(p.heroImage, `${name}: heroImage`);
  if (p.titleImage !== undefined) validatePublishedImage(p.titleImage, `${name}: titleImage`);
}

function validatePublishedImage(h: HeroImage, field: string, requireAlt = true): void {
  try { new URL(h.src); } catch { throw new PostError(`${field}.src must be a URL`); }
  if (!Number.isInteger(h.width) || h.width <= 0 || !Number.isInteger(h.height) || h.height <= 0) {
    throw new PostError(`${field} needs positive integer width/height`);
  }
  if (requireAlt && !h.alt.trim()) throw new PostError(`${field}.alt required`);
}

/** First outstanding detail → the author's next step (#705). */
const DETAIL_REQUIRED: Record<ExpeditionDetail, string> = {
  date: 'date required: choose the story\'s date',
  countryCode: 'country code required: replace the placeholder XX',
  region: 'region required: choose the story\'s region',
  coordinates: 'coordinates required: set the story\'s map position',
};

/**
 * #705: publishable only when no detail is outstanding and the stored point
 * carries no `generated` key at all. An own-property check, not truthiness:
 * `null`, a malformed object or an empty list still blocks, with fixed
 * guidance an ordinary save resolves (the server rewrites the key).
 */
function detailsRefusalOf(shared: unknown): string | null {
  const first = outstandingDetails(shared)[0];
  if (first) return DETAIL_REQUIRED[first];
  return hasProvenanceKey(shared) ? 'expedition details need review: check them and save the draft again' : null;
}

/**
 * The publish gate's expedition-details refusal for a pair, or null: the
 * projected shared fields first, then every requested physical row
 * (`detailRows`, see StoredDetailsRow), so an unequal secondary row refuses
 * the whole key.
 */
export function detailsRefusal(pair: PostPair, language: LanguageConfig = DEFAULT_LANGUAGE, detailRows: readonly StoredDetailsRow[] = []): string | null {
  const requested = requestedLocales(pair, language);
  for (const shared of [pair.shared, ...detailRows.filter((row) => requested.includes(row.locale))]) {
    const refusal = detailsRefusalOf(shared);
    if (refusal) return refusal;
  }
  return null;
}

/**
 * #705 repair eligibility, exposed to the editor as `detailsRepair`: the
 * projection the editor shows has nothing outstanding, yet the gate refuses
 * (a stray `generated` key of any shape, or a requested secondary row that
 * alone is outstanding). One explicit save rewrites both rows and clears it.
 */
export function detailsRepairNeeded(pair: PostPair, language: LanguageConfig, detailRows: readonly StoredDetailsRow[] = []): boolean {
  return outstandingDetails(pair.shared).length === 0 && detailsRefusal(pair, language, detailRows) !== null;
}

/**
 * Synchronous structural validation only. Full publication eligibility also
 * requires the async rendered-body and image-readiness gates in server.ts.
 */
export function validateForPublish(pair: PostPair, language: LanguageConfig = DEFAULT_LANGUAGE, detailRows: readonly StoredDetailsRow[] = []): void {
  const refusal = detailsRefusal(pair, language, detailRows);
  if (refusal) throw new PostError(refusal);
  const requested = requestedLocales(pair, language);
  const s = pair.shared;
  if (s.countryCode.length !== 2) throw new PostError('countryCode must be 2 letters');
  if (!REGION_KEYS.includes(s.region)) throw new PostError(`region must be one of ${REGIONS.join(', ')}`);
  if (typeof s.coordinates?.lat !== 'number' || typeof s.coordinates?.lng !== 'number') {
    throw new PostError('coordinates must be numbers');
  }
  if (!Number.isFinite(s.coordinates.lat) || s.coordinates.lat < -90 || s.coordinates.lat > 90) {
    throw new PostError('coordinates.lat must be between -90 and 90');
  }
  if (!Number.isFinite(s.coordinates.lng) || s.coordinates.lng < -180 || s.coordinates.lng > 180) {
    throw new PostError('coordinates.lng must be between -180 and 180');
  }
  // stops arrive from an unvalidated request body; check the shape here so a bad
  // waypoint fails publish with a clear message instead of inside the Astro build.
  if (s.stops !== undefined) {
    if (!Array.isArray(s.stops)) throw new PostError('stops must be an array');
    s.stops.forEach((stop, i) => {
      if (!stop || typeof stop !== 'object') throw new PostError(`stops[${i}] must be an object`);
      if (typeof stop.name !== 'string' || !stop.name.trim()) {
        throw new PostError(`stops[${i}].name must be a non-empty string`);
      }
      if (typeof stop.lat !== 'number' || !Number.isFinite(stop.lat) || stop.lat < -90 || stop.lat > 90) {
        throw new PostError(`stops[${i}].lat must be between -90 and 90`);
      }
      if (typeof stop.lng !== 'number' || !Number.isFinite(stop.lng) || stop.lng < -180 || stop.lng > 180) {
        throw new PostError(`stops[${i}].lng must be between -180 and 180`);
      }
    });
    stopRoutingFieldsOrThrow(s.stops, 'stops');
  }
  if (!s.date.trim()) throw new PostError('date required');
  // Rendered-body H1s are refused by the publish gate on the sanitized tree (#375).
  for (const locale of requested) validateLocale(pair[locale]);
}

const PLACEHOLDER_HERO: HeroImage = { src: '', width: 0, height: 0, alt: '' };

/**
 * Save-time normalization: convert pasted `<BodyImage src="…" width={…} height={…} alt="…" />`
 * tags (the MDX-export format — see export.ts bodyToMdx, its exact inverse) into markdown
 * images `![alt](src)`, merging their width/height into the locale's images map. Without
 * this the render pipeline silently strips the unknown `bodyimage` element (rehype-sanitize),
 * so MDX-backup bodies and old paste-ready snippets would publish with the photos missing.
 * Plain-markdown bodies pass through byte-identical, so re-saving is idempotent.
 * Accepted shape: a self-closing tag with `name="value"` or `name={value}` attrs
 * (export.ts is the only producer of the format). Quoted/braced attr values may span `>`,
 * `/>`, and newlines — multiline tags are accepted — and tags inside markdown code fences
 * are NOT exempt. Alt entities (`&quot; &lt; &gt; &amp;`) are decoded, the inverse of
 * export.ts escaping. Malformed tags (missing `src`, unclosed quote/brace, non-self-closing
 * `<BodyImage></BodyImage>`) are left untouched — never truncated.
 * @ai-context site/scripts/migrate-stub-posts.mjs mdxBodyToMarkdown — the original untyped
 * regex; this version is additionally quote/brace-aware so alt text containing '>' (legacy
 * exports escaped only '"') converts instead of surviving to be sanitizer-stripped.
 */
export async function normalizeBodyImages(
  bodyMarkdown: string,
  images: Record<string, ImageDims>,
): Promise<{ bodyMarkdown: string; images: Record<string, ImageDims>; galleryWarnings: GalleryDiagnostic[] }> {
  // Gallery fences first: a ```gallery line may carry `| WxH | alt="…"`
  // metadata that belongs in the images map (see body-content.ts). Its output
  // contains no <BodyImage> tags, so the two passes are independent.
  const gal = await normalizeGalleryFences(bodyMarkdown, images);
  bodyMarkdown = gal.bodyMarkdown;
  const merged: Record<string, ImageDims> = { ...gal.images };
  // Attrs are consumed in disjoint chunks — "quoted", {braced}, or any char that opens
  // neither and isn't '>' — so a '>' or '/>' inside a quoted value can't terminate the tag.
  // Only outside gallery fences: a gallery line's text (a gallery-local caption above
  // all) is content, never a tag to convert.
  const tagRe = /<BodyImage\s+((?:"[^"]*"|\{[^}]*\}|[^>"{])*?)\/>/g;
  const normalized = await rewriteOutsideGalleries(bodyMarkdown, (text) => text.replace(tagRe, (match, attrs: string) => {
    const get = (name: string): string | undefined => {
      const quoted = attrs.match(new RegExp(`${name}="([^"]*)"`));
      if (quoted?.[1] !== undefined) return quoted[1];
      const braced = attrs.match(new RegExp(`${name}=\\{([^}]*)\\}`));
      return braced?.[1] !== undefined ? braced[1].trim() : undefined;
    };
    const src = get('src');
    if (!src) return match;
    const alt = (get('alt') ?? '') // inverse of export.ts escaping; &amp; last
      .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const width = Number(get('width'));
    const height = Number(get('height'));
    const format = get('format');
    if (format !== undefined && format !== 'jpeg') return match;
    if (Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0) {
      merged[src] = {
        ...merged[src],
        width,
        height,
        ...(format === 'jpeg' ? { format } : {}),
      };
    }
    return imageMarkdown(alt, src);
  }));
  return { bodyMarkdown: normalized, images: merged, galleryWarnings: gal.galleryWarnings };
}

/**
 * #705's save transition for the four expedition details. Per detail, the
 * disjoint cases of the spec's table, evaluated in order:
 * 1. no value (omitted, blank, `XX`) → outstanding; the stored value when it
 *    was outstanding, else the generated default;
 * 2. confirmed by the request → authored;
 * 3. update of an outstanding detail with an equal value → stays outstanding
 *    (an indistinguishable resubmission: stale tab, GET → PUT echo);
 * 4. create whose own `coordinates.generated` names it → outstanding;
 * 5. otherwise → authored.
 * On update the stored state is authoritative and an echoed marker is ignored;
 * points compare by numeric lat/lng only. `existing` MUST be the pair read
 * under the store's pair lock: its presence is what makes this an update.
 */
function expeditionDetails(payload: DraftShared, existing: PostShared | undefined): Pick<PostShared, 'date' | 'countryCode' | 'region' | 'coordinates'> {
  const storedOutstanding = new Set(existing ? outstandingDetails(existing) : []);
  const confirmed = new Set(payload.confirmedDetails ?? []);
  const echoed = payload.coordinates?.generated;
  const declared = new Set(!existing && isProvenance(echoed) ? echoed.details : []);
  const overlap = [...confirmed].find((detail) => declared.has(detail));
  if (overlap) throw new PostError(`shared.confirmedDetails names ${overlap}, which shared.coordinates.generated declares unaffirmed`);
  const outstanding = new Set<ExpeditionDetail>();
  const generated = { date: new Date().toISOString().slice(0, 10), countryCode: PLACEHOLDER_COUNTRY_CODE, region: DEFAULT_REGION, coordinates: { ...DEFAULT_POINT } };
  function resolve<K extends ExpeditionDetail>(detail: K): PostShared[K] {
    const sent = payload[detail] as PostShared[K] | undefined;
    const stored = existing?.[detail];
    const wasOutstanding = storedOutstanding.has(detail);
    if (detailValueMissing(detail, payload) || sent === undefined) {
      outstanding.add(detail);
      return wasOutstanding && stored !== undefined ? stored : generated[detail];
    }
    if (confirmed.has(detail)) return sent;
    if (wasOutstanding && stored !== undefined && (detail === 'coordinates' ? samePoint(sent, stored) : sent === stored)) {
      outstanding.add(detail);
      return stored;
    }
    if (declared.has(detail)) outstanding.add(detail);
    return sent;
  }
  const date = resolve('date'), countryCode = resolve('countryCode'), region = resolve('region'), point = resolve('coordinates');
  // `generated` is server-owned and recomputed, absent when nothing is outstanding.
  const provenance = provenanceFor(outstanding);
  return { date, countryCode, region, coordinates: rowPoint(existing?.coordinates, { lat: point.lat, lng: point.lng, ...(provenance ? { generated: provenance } : {}) }, payload.coordinates) };
}

/**
 * #705: one physical row's point after a save. A row whose own stored numeric
 * point equals the resolved one keeps its own other keys, overridden only by
 * the keys the request actually sent (so a client that rebuilds only
 * `lat`/`lng` loses nothing, and one row's stored extras never become the
 * other row's); a moved point takes only the request's keys. Only `lat`, `lng`
 * and the recomputed `generated` are taken from `resolved`.
 */
function rowPoint(own: unknown, resolved: StoredPoint, sent: unknown): StoredPoint {
  const { generated: _sentMarker, lat: _sentLat, lng: _sentLng, ...requested } = isPlainObject(sent) ? sent : {};
  const { generated: _ownMarker, lat: _ownLat, lng: _ownLng, ...ownKeys } = isPlainObject(own) && samePoint(own, resolved) ? own : {};
  const { lat, lng, generated } = resolved;
  return { ...ownKeys, ...requested, lat, lng, ...(generated !== undefined ? { generated } : {}) };
}

/**
 * Fill the NOT-NULL / CHECKed columns a partial draft save can omit
 * (`date`, `countryCode`, `region`, `coordinates`, `heroImage`, the locale
 * strings) so a draft can never hit Postgres 23502/23514 (issue #120: the
 * documented minimum draft is a DE title alone, and the editor omits the
 * shared fields while blank). Generated expedition details are recorded as
 * outstanding in the point's provenance (`expeditionDetails`, #705): the
 * editor shows them blank and `validateForPublish` refuses them until the
 * author affirms a value.
 * Also normalizes pasted `<BodyImage …/>` tags and ```gallery fences, and
 * validates the `images` map — this is the single chokepoint shared by
 * memoryPostStore and pgPostStore (and the WP importer via upsertDraft).
 * @ai-warning The validation MUST live here, not in `validateDraft`: the WXR
 * importer calls `upsertDraft` directly (wp-import.ts) and never runs
 * `validateDraft`, so validation placed there alone would leave every imported
 * post's `images` map unchecked. See body-content.ts `imagesMapError` for why
 * an unchecked map is an XSS vector rather than a tidiness problem.
 */
async function draftWithDefaults(pair: DraftPostPair, language: LanguageConfig, existing?: PostPair | null): Promise<{ pair: PostPair; galleryWarnings: GalleryWarning[] }> {
  const galleryWarnings: GalleryWarning[] = [];
  // The locale is passed in rather than read off `l`: a partial draft payload
  // can omit `locale` at runtime despite the TS type, and the error message
  // must still name which side failed.
  const fillLocale = async (l: PostLocale, locale: Locale): Promise<PostLocale> => {
    const enabled = language.locales.includes(locale);
    if (!enabled) {
      // A disabled locale keeps its stored row; it is never re-validated here.
      l = existing?.[locale] ?? { locale, slug: '', title: '', excerpt: '', country: '',
        heroImage: PLACEHOLDER_HERO, bodyMarkdown: '', images: {} };
    } else if ((l.slug ?? '') !== '') checkSlug(l.slug, locale);
    const err = imagesMapError(l.images) ?? heroImageError(l.heroImage);
    if (err) throw new PostError(`${locale}: ${err}`);
    const titleError = heroImageError(l.titleImage);
    if (titleError) throw new PostError(`${locale}: ${titleError.replaceAll('heroImage', 'titleImage')}`);
    if (l.titleImage !== undefined) {
      // Unlike the required hero's legacy draft placeholder, an optional banner
      // is either a complete selection or absent. Alt text can be authored later.
      validatePublishedImage(l.titleImage, `${locale}: titleImage`, false);
      const url = new URL(l.titleImage.src);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new PostError(`${locale}: titleImage.src must be an HTTP(S) image base URL without credentials, query or fragment`);
      }
    }
    const seoTitle = l.seoTitle?.trim();
    const filled: PostLocale = {
      ...(seoTitle ? { seoTitle } : {}),
      ...(l.titleImage !== undefined ? { titleImage: l.titleImage } : {}),
      ...(l.keyFacts !== undefined ? { keyFacts: l.keyFacts } : {}),
      locale,
      omitted: !language.locales.includes(locale) || (l.omitted ?? false),
      publishedAt: null,
      slug: l.slug ?? '', title: l.title ?? '', excerpt: l.excerpt ?? '', country: l.country ?? '',
      heroImage: l.heroImage ?? PLACEHOLDER_HERO,
      bodyMarkdown: l.bodyMarkdown ?? '',
      // Validated above; the author's map is rebuilt without nullish alt/caption keys (#726).
      images: enabled ? canonicalImagesMap(l.images) : l.images ?? {},
    };
    // Diagnostics still run for every row, but only a row this save writes takes the
    // normalized body and map: a disabled locale keeps its stored body and images exactly,
    // converging only on its own author's save (#726).
    const n = await normalizeBodyImages(filled.bodyMarkdown, filled.images);
    galleryWarnings.push(...n.galleryWarnings.map((warning) => ({ ...warning, locale })));
    return enabled ? { ...filled, bodyMarkdown: n.bodyMarkdown, images: n.images } : filled;
  };
  // `confirmedDetails` is request-only: never stored, returned or revisioned.
  const { confirmedDetails: _confirmed, ...s } = pair.shared;
  const normalized: PostPair = {
    translationKey: pair.translationKey,
    status: pair.status,
    shared: {
      ...s,
      ...(s.stops !== undefined ? { stops: normalizeStopRoutingFields(s.stops) as RouteStop[] } : {}),
      ...expeditionDetails(pair.shared, existing?.shared),
      // Absent = not the cover. Normalized here, the one chokepoint both
      // stores and the WXR importer pass through, so every stored pair carries
      // a real boolean and `featured boolean NOT NULL` is never bound undefined.
      featured: s.featured ?? false,
      // Absent = enabled per post; the site-wide setting is the default-off gate.
      commentsEnabled: s.commentsEnabled ?? true,
    },
    de: await fillLocale(pair.de, 'de'),
    en: await fillLocale(pair.en, 'en'),
  };
  return { pair: normalized, galleryWarnings };
}

/** Match POST_SNAPSHOT_SQL, including its null/default normalization. */
function memorySnapshot(pair: PostPair, locale: Locale): Record<string, unknown> {
  const row = pair[locale], shared = pair.shared;
  return JSON.parse(JSON.stringify({
    translation_key: pair.translationKey, locale, slug: row.slug, title: row.title,
    seo_title: row.seoTitle ?? null,
    date: shared.date, country: row.country, country_code: shared.countryCode,
    region: shared.region, excerpt: row.excerpt, hero_image: row.heroImage,
    title_image: row.titleImage ?? null, coordinates: shared.coordinates,
    stops: shared.stops?.length ? shared.stops : null, route: shared.route ?? null,
    key_facts: row.keyFacts ?? null, body_markdown: row.bodyMarkdown, images: row.images,
    categories: shared.categories ?? [], tags: shared.tags ?? [],
    scheduled_at: shared.scheduledAt ? new Date(shared.scheduledAt).toISOString() : null,
    featured: shared.featured ?? false,
  })) as Record<string, unknown>;
}

/** Memory counterpart of §6's jsonb comparison, also covering legacy snapshots. */
export function snapshotDraftDiffers(snapshot: Record<string, unknown>, working: Record<string, unknown>): boolean {
  const published = { ...snapshot }, draft = { ...working };
  delete published.track;
  // #513: like `track`, merged only at Publish; its own signal is stop_route_changed.
  delete published.stop_route;
  const defaults: Record<string, unknown> = {
    title_image: null, seo_title: null, featured: false, categories: [], tags: [], scheduled_at: null,
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (!Object.hasOwn(published, key) && isDeepStrictEqual(draft[key], value)) delete draft[key];
  }
  return !isDeepStrictEqual(published, draft);
}

// Memory snapshots have no PostgreSQL jsonb serialization. This identity is local
// to the memory store, never substituted for the SQL digest in persisted releases.
function memoryDigest(snapshot: Record<string, unknown>): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]))
      : value;
  return createHash('sha256').update(JSON.stringify(canonical(snapshot))).digest('hex');
}

function publicationWithoutRelease(fact: PublicationFact): Publication {
  if (fact.status === 'published' && !fact.committedLocales.includes(fact.primaryLocale)) return { availability: 'unavailable' };
  return {
    availability: 'available', status: fact.status,
    requestedLocales: fact.requestedLocales, committedLocales: fact.committedLocales,
    draftDiffers: fact.draftDiffers, live: { de: 'unknown', en: 'unknown' },
  };
}

/**
 * Delete-with-post hook for the memory store. pgPostStore deletes a post's
 * comments inside its own transaction; the memory store has no table to reach,
 * so a comment store (or anything with `removeByTranslationKey`) can be linked
 * in to keep the two stores' semantics identical in server tests.
 */
export interface MemoryPostStoreOptions {
  comments?: { removeByTranslationKey(translationKey: string): Promise<unknown> | unknown };
  language?: LanguageStore;
}

export function memoryPostStore(opts: MemoryPostStoreOptions = {}): PostStore {
  const byKey = new Map<string, Stored>();
  const receipts = new Map<string, SaveReceipt>();
  const language = opts.language ?? memoryLanguageStore();
  registerMemoryJourneyPosts(language, (key) => byKey.has(key));
  registerMemoryClaims(language, function* () {
    for (const pair of byKey.values()) for (const locale of ['de', 'en'] as const) {
      yield { type: 'story' as const, name: pair.translationKey, locale, slug: pair[locale].slug, bodyMarkdown: pair[locale].bodyMarkdown };
      const snapshot = pair.publishedSnapshot[locale];
      if (snapshot) yield { type: 'story' as const, name: pair.translationKey, locale, slug: snapshot.slug, bodyMarkdown: snapshot.bodyMarkdown };
    }
  });
  language.onChange((current, next) => {
    assertLanguageNamespace(current, next, [...byKey.values()].flatMap((p) =>
      (['de', 'en'] as const).map((locale) => ({ locale, slug: p[locale].slug }))));
    for (const p of byKey.values()) {
      let changed = false;
      for (const locale of ['de', 'en'] as const) {
        const omitted = locale === next.primary ? false : !next.locales.includes(locale) ? true : p[locale].omitted;
        if (omitted !== p[locale].omitted) { p[locale].omitted = omitted; changed = true; }
      }
      if (changed) { p.updatedAt = nextTime(p.updatedAt); receipts.delete(p.translationKey); }
      p.status = p.rowStatus[next.primary];
    }
  });
  const facts = (p: Stored, mode: LanguageConfig): PublicationFact => {
    const rows = (['de', 'en'] as const).map((locale) => {
      const snapshot = p.snapshotContent[locale];
      return {
        locale, omitted: p[locale].omitted ?? false, status: p.rowStatus[locale],
        has_snapshot: !!snapshot, row_digest: snapshot ? memoryDigest(snapshot) : null,
        draft_differs: !!snapshot && snapshotDraftDiffers(snapshot, memorySnapshot(p, locale)),
        route_changed: false,
        sr_stops: p.shared.stops ?? null, sr_stored: p.stopRoute,
        sr_published: p.snapshotContent[locale]?.stop_route ?? null, sr_gpx: false,
      };
    });
    return publicationFact(p.translationKey, rows, mode);
  };
  const publicPair = (p: Stored, mode: LanguageConfig): StoredPostPair => structuredClone({
    translationKey: p.translationKey, status: p.status, shared: p.shared, de: p.de, en: p.en,
    publication: publicationWithoutRelease(facts(p, mode)), updatedAt: p.updatedAt,
  });
  // Revisions per translation_key, oldest first (append order) — mirrors the
  // pg store's post_revisions table so server tests exercise the same semantics.
  const revisionsByKey = new Map<string, PostRevision[]>();
  const slugTaken = (locale: Locale, slug: string, exceptKey: string) =>
    slug !== '' && [...byKey.values()].some((p) => p.translationKey !== exceptKey && p[locale].slug === slug);
  const mutations = new Map<string, Promise<unknown>>();
  async function withPair<T>(key: string, mutate: () => T | Promise<T>): Promise<T> {
    const previous = mutations.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(mutate);
    mutations.set(key, current);
    try { return await current; }
    finally { if (mutations.get(key) === current) mutations.delete(key); }
  }
  const nextTime = (previous?: Date) => new Date(Math.max(Date.now(), (previous?.getTime() ?? 0) + 1));

  return {
    language,
    async publicationFacts() {
      return language.runExclusive(async (mode) => [...byKey.values()].map((p) => facts(p, mode)));
    },
    async publicationFactFor(translationKey) {
      return language.runExclusive(async (mode) => {
        const p = byKey.get(translationKey);
        return p ? facts(p, mode) : null;
      });
    },
    async mediaImpactCorpus() {
      return language.runExclusive(async (mode) => structuredClone([...byKey.values()].map((p) => {
        const fact = facts(p, mode);
        return { translationKey: p.translationKey, title: p.de.title || p.en.title || p.translationKey,
          rows: mode.locales.filter((locale) => fact.requestedLocales.includes(locale) || fact.committedLocales.includes(locale))
            .map((locale) => ({
              locale, status: p.rowStatus[locale], requested: fact.requestedLocales.includes(locale),
              working: memorySnapshot(p, locale) as unknown as RenderPostRow,
              published: fact.committedLocales.includes(locale) ? p.snapshotContent[locale] as unknown as RenderPostRow : null,
            })) };
      })));
    },
    async pageSlugOwner(locale, slug) { return memorySlugOwner(language, locale, slug, 'page')?.name ?? null; },
    async routingCountries() {
      const codes = new Set<string>();
      for (const p of byKey.values()) {
        if ((p.shared.stops?.length ?? 0) >= 2 && p.shared.countryCode && !isPlaceholderCountryCode(p.shared.countryCode)) codes.add(p.shared.countryCode.toUpperCase());
      }
      return [...codes].sort();
    },
    async titleCandidates(locale) {
      const rows: TitleCandidate[] = [];
      for (const [translationKey, post] of byKey) {
        const { title, seoTitle } = post[locale];
        if (title || seoTitle) rows.push({ translationKey, title, seoTitle: seoTitle ?? null });
        const live = post.snapshotContent[locale];
        if (post.rowStatus[locale] === 'published' && typeof live?.title === 'string') {
          rows.push({ translationKey, title: live.title, seoTitle: typeof live.seo_title === 'string' ? live.seo_title : null });
        }
      }
      return rows;
    },
    async list() {
      return language.runExclusive(async (mode) => {
      const secondary = mode.locales.find((locale) => locale !== mode.primary);
      return [...byKey.values()]
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
        .map((p) => {
          const primary = p[mode.primary];
          const other = secondary ? p[secondary] : undefined;
          const hero = primary.heroImage?.src ? primary.heroImage : other?.heroImage;
          const published = (locale: 'de' | 'en'): PublishedLocaleContent | null => {
            if (p.rowStatus[locale] !== 'published') return null;
            const snapshot = p.snapshotContent[locale];
            if (!snapshot || typeof snapshot.slug !== 'string' || !snapshot.slug) return null;
            return {
              slug: snapshot.slug,
              title: typeof snapshot.title === 'string' ? snapshot.title : '',
              region: typeof snapshot.region === 'string' ? snapshot.region : '',
            };
          };
          return {
            translationKey: p.translationKey, title: primary.title, slugs: { de: p.de.slug, en: p.en.slug },
            status: p.status, updatedAt: p.updatedAt, publication: publicationWithoutRelease(facts(p, mode)),
            publishedLocales: { de: published('de'), en: published('en') },
            secondaryStatus: !other ? 'none' as const : other.omitted ? 'omitted' as const : other.bodyMarkdown.trim() ? 'started' as const : 'empty' as const,
            heroSrc: hero?.src ?? '', heroWidth: hero?.width ?? 0,
            ...(hero?.format === 'jpeg' ? { heroFormat: hero.format } : {}),
            date: p.shared.date ?? '', country: primary.country || other?.country || '', region: p.shared.region ?? '',
            categories: p.shared.categories ?? [],
            tags: p.shared.tags ?? [],
            scheduledAt: p.shared.scheduledAt ?? null,
          };
        });
      });
    },
    async get(tk) {
      return language.runExclusive((mode) => {
        const p = byKey.get(tk);
        return Promise.resolve(p ? publicPair(p, mode) : null);
      });
    },
    async getForSave(tk, ownerUserId) {
      return language.runExclusive(async (mode) => {
        const p = byKey.get(tk);
        const receipt = receipts.get(tk);
        if (!p) return null;
        const content = publicPair(p, mode);
        // One shared copy: the memory store has no physical rows beyond it.
        if (detailsRepairNeeded(content, mode)) content.detailsRepair = true;
        return { content, ownerUserId, lastSaveId: receipt?.ownerUserId === ownerUserId ? receipt.saveId : null };
      });
    },
    async getPublishState(tk) {
      return language.runExclusive(async (mode) => {
        const p = byKey.get(tk);
        return p ? { pair: publicPair(p, mode), routeVersion: null, language: structuredClone(mode) } : null;
      });
    },
    async getPublishedTrack(tk) {
      return language.runExclusive(async (mode) => {
        const p = byKey.get(tk);
        if (!p) throw new PostError('post not found', 'not_found');
        return publishedTrackOf((['de', 'en'] as const).map((locale) => ({
          locale, status: p.rowStatus[locale], omitted: p[locale].omitted ?? false,
          published_at: p[locale].publishedAt ?? null,
          published_snapshot: p.publishedSnapshot[locale]
            ? { ...p.publishedSnapshot[locale], ...(p.snapshotContent[locale]?.stop_route ? { stop_route: p.snapshotContent[locale]!.stop_route } : {}) }
            : null,
        })), { primary: mode.primary, locales: [...mode.locales] });
      });
    },
    async getPublishedLocales(tk) {
      return language.runExclusive(async (mode) => {
        const p = byKey.get(tk);
        if (!p || p.rowStatus[mode.primary] !== 'published' || !p.publishedSnapshot[mode.primary]) return [];
        return mode.locales.filter((locale) => p.rowStatus[locale] === 'published' && !!p.publishedSnapshot[locale]);
      });
    },
    async getPublishedLocalesBatch(keys) {
      return language.runExclusive(async (mode) => {
        const out = new Map<string, Locale[]>();
        for (const tk of new Set(keys)) {
          const p = byKey.get(tk);
          out.set(tk, !p || p.rowStatus[mode.primary] !== 'published' || !p.publishedSnapshot[mode.primary]
            ? [] : mode.locales.filter((locale) => p.rowStatus[locale] === 'published' && !!p.publishedSnapshot[locale]));
        }
        return out;
      });
    },
    async getStopRoute(tk) {
      const p = byKey.get(tk);
      if (!p) throw new PostError('post not found', 'not_found');
      return structuredClone(p.stopRoute);
    },
    async saveStopRoute(tk, route) {
      const valid = storedStopRouteOrThrow(route);
      return withPair(tk, () => {
        const p = byKey.get(tk);
        if (!p) throw new PostError('post not found', 'not_found');
        p.stopRoute = structuredClone(valid);
      });
    },
    async usageRows() {
      return [...byKey.values()].flatMap((p) => {
        return (['de', 'en'] as const).flatMap((loc) => {
          const sources: { source: PostUsageRow['source']; from: PostLocale }[] = [{ source: 'working', from: p[loc] }];
          const snapshot = p.publishedSnapshot[loc];
          if (p.rowStatus[loc] === 'published' && snapshot) sources.push({ source: 'published', from: snapshot });
          return sources.map(({ source, from }) => structuredClone({
            translationKey: p.translationKey, locale: loc, source, slug: from.slug, title: from.title,
            heroImage: from.heroImage, bodyMarkdown: from.bodyMarkdown, images: from.images,
            ...(from.titleImage ? { titleImage: from.titleImage } : {}),
          }));
        });
      });
    },
    async upsertDraft(input, baseUpdatedAt, options = {}) {
      const receipt = options.receipt ? { ...options.receipt } : undefined;
      const key = input.translationKey || randomUUID();
      return language.runExclusive((mode) => withPair(key, async () => {
        const existing = byKey.get(key);
        if (options.createOnly && existing) throw new PostError('post already exists', 'already_exists');
        assertDraftLanguage(mode, options.baseLanguageUpdatedAt);
        validateDraft(input, mode);
        // `existing` is read inside this pair's mutation queue: the locked pair.
        const normalized = await draftWithDefaults(input, mode, existing);
        const pair = normalized.pair;
        if (!existing && baseUpdatedAt) throw new PostError('post not found', 'not_found');
        if (existing) assertNotStale(existing.updatedAt, baseUpdatedAt);
        for (const locale of ['de', 'en'] as Locale[]) {
          if (existing?.[locale].publishedAt && pair[locale].omitted) throw new PostError('cannot omit a previously published locale', 'locale_published');
          if (slugTaken(locale, pair[locale].slug, key)) throw new PostError(`slug "${pair[locale].slug}" already in use for ${locale}`, 'duplicate_slug');
          if (existing?.[locale].publishedAt && existing[locale].slug !== pair[locale].slug) {
            throw new PostError('cannot change the slug of a published post', 'slug_locked');
          }
          const reserved = pair[locale].slug && pair[locale].slug !== existing?.[locale].slug
            ? reservation(namespaceOf(locale, mode), pair[locale].slug, mode) : null;
          if (reserved) {
            throw new PostError(`${localeName(locale)}: slug is reserved`, 'reserved_slug', { type: reserved.owner, name: reserved.pageKind ?? reserved.segment });
          }
          const page = pair[locale].slug !== existing?.[locale].slug
            ? memorySlugOwner(language, locale, pair[locale].slug, 'page') : null;
          if (page) throw new PostError(`${localeName(locale)}: slug is reserved by page ${page.name}`, 'reserved_slug', { type: 'page', name: page.name });
          pair[locale].publishedAt = existing?.[locale].publishedAt ?? null;
        }
        if (existing) {
          const revs = revisionsByKey.get(key) ?? [];
          revs.push({
            id: randomUUID(), savedAt: new Date(), title: existing[mode.primary].title, status: existing.status,
            snapshot: structuredClone({ status: existing.status, shared: existing.shared, de: existing.de, en: existing.en }),
          });
          if (revs.length > REVISION_CAP) revs.splice(0, revs.length - REVISION_CAP);
          revisionsByKey.set(key, revs);
        }
        const status = existing?.status ?? 'draft';
        const stored: Stored = {
          ...structuredClone(pair), translationKey: key, status, updatedAt: nextTime(existing?.updatedAt),
          rowStatus: existing?.rowStatus ?? { de: 'draft', en: 'draft' },
          publishedSnapshot: existing?.publishedSnapshot ?? {},
          snapshotContent: existing?.snapshotContent ?? {},
          stopRoute: existing?.stopRoute ?? null,
        };
        byKey.set(key, stored);
        if (receipt) receipts.set(key, receipt);
        else receipts.delete(key);
        return { ...publicPair(stored, mode), galleryWarnings: normalized.galleryWarnings };
      }));
    },
    async publish(tk, tokens, validate) {
      return language.runExclusive((mode) => withPair(tk, async () => {
        const p = byKey.get(tk);
        if (!p) throw new PostError('post not found', 'not_found');
        assertPublishTokens({ pair: publicPair(p, mode), routeVersion: null, language: mode }, tokens);
        validateForPublish(p, mode);
        await validate?.(publicPair(p, mode), structuredClone(mode));
        await language.markPublished();
        p.updatedAt = nextTime(p.updatedAt);
        receipts.delete(tk);
        const stopRoute = stopRouteForPublish(p.shared.stops, [p.stopRoute, p.stopRoute], false);
        for (const locale of requestedLocales(p, mode)) {
          p.rowStatus[locale] = 'published';
          p[locale].publishedAt = new Date(p.updatedAt);
          p.publishedSnapshot[locale] = structuredClone(p[locale]);
          p.snapshotContent[locale] = {
            ...memorySnapshot(p, locale),
            ...(stopRoute.route ? { stop_route: structuredClone(stopRoute.route) } : {}),
          };
        }
        p.status = p.rowStatus[mode.primary];
        return { updatedAt: new Date(p.updatedAt), stopRoute: stopRoute.outcome };
      }));
    },
    async unpublish(tk) {
      return language.runExclusive(() => withPair(tk, () => {
        const p = byKey.get(tk);
        if (!p) throw new PostError('post not found');
        const previousUpdatedAt = new Date(p.updatedAt);
        p.status = 'draft';
        p.rowStatus = { de: 'draft', en: 'draft' };
        p.updatedAt = nextTime(p.updatedAt);
        receipts.delete(tk);
        return { previousUpdatedAt, updatedAt: new Date(p.updatedAt) };
      }));
    },
    async remove(tk) {
      return language.runExclusive(() => withPair(tk, async () => {
        const pair = byKey.get(tk);
        if (!pair) throw new PostError('post not found', 'not_found');
        await opts.comments?.removeByTranslationKey(tk);
        scrubMemoryJourneyReferences(language, [tk]);
        receipts.delete(tk);
        byKey.delete(tk);
        revisionsByKey.delete(tk);
        return { wasPublished: pair.rowStatus.de === 'published' || pair.rowStatus.en === 'published' };
      }));
    },
    async listRevisions(tk) {
      const mode = await language.get();
      return (revisionsByKey.get(tk) ?? [])
        .map(({ id, savedAt, snapshot, status }) => ({ id, savedAt, title: snapshot[mode.primary].title, status }))
        .reverse();
    },
    async getRevision(tk, id) {
      const mode = await language.get();
      const rev = (revisionsByKey.get(tk) ?? []).find((r) => r.id === id);
      return rev ? structuredClone({ ...rev, title: rev.snapshot[mode.primary].title }) : null;
    },
    async listCategories() {
      const counts = new Map<string, number>();
      for (const p of byKey.values()) {
        for (const cat of p.shared.categories ?? []) {
          counts.set(cat, (counts.get(cat) ?? 0) + 1);
        }
      }
      return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
    },
    async listTags() {
      const counts = new Map<string, number>();
      for (const p of byKey.values()) {
        for (const tag of p.shared.tags ?? []) {
          counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
      }
      return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
    },
    async getCmsStats() {
      let draft = 0, published = 0;
      const cats = new Set<string>();
      const tags = new Set<string>();
      for (const p of byKey.values()) {
        if (p.status === 'published') published++; else draft++;
        (p.shared.categories ?? []).forEach((c) => cats.add(c));
        (p.shared.tags ?? []).forEach((t) => tags.add(t));
      }
      return {
        totalPosts: byKey.size,
        draftPosts: draft,
        publishedPosts: published,
        totalCategories: cats.size,
        totalTags: tags.size,
      };
    },
  };
}

import { isCalendarDate } from './calendar-date.js';
import { POST_SNAPSHOT_SQL, REGIONS, type DbClient, type DbPool } from './db.js';

interface PostRow extends PublicationRow {
  translation_key: string; locale: Locale; slug: string; title: string; date: string;
  country: string; country_code: string; region: string; excerpt: string;
  hero_image: HeroImage; coordinates: StoredPoint;
  title_image: HeroImage | null;
  seo_title: string | null;
  stops: PostShared['stops'] | null; route: string | null; key_facts: Record<string, string> | null;
  stop_route: unknown;
  body_markdown: string; images: Record<string, ImageDims>; status: PostStatus; updated_at: Date;
  published_at: Date | null;
  omitted: boolean;
  published_snapshot: unknown | null;
  categories: string[] | null;
  tags: string[] | null;
  scheduled_at: Date | string | null;
  featured: boolean;
  comments_enabled: boolean;
}

interface PostListRow extends PublicationRow {
  translation_key: string; locale: Locale; slug: string; title: string;
  status: PostStatus; updated_at: Date; published_at: Date | null;
  hero_image: HeroImage | null; date: string; country: string; region: string;
  has_body: boolean;
  omitted: boolean;
  has_snapshot: boolean;
  published_slug: string | null;
  published_title: string | null;
  published_region: string | null;
  categories: string[] | null;
  tags: string[] | null;
  scheduled_at: Date | string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface PublicationRow {
  locale: Locale; status: PostStatus; omitted: boolean;
  has_snapshot: boolean; draft_differs: boolean; route_changed: boolean;
  row_digest: string | null;
  /** #513 inputs for the stop-route publish candidate (see stopRouteChanged). */
  sr_stops: unknown; sr_stored: unknown; sr_published: unknown; sr_gpx: boolean;
}

// Missing legacy keys equal their loader defaults, never a non-default working
// value. Track is worker-produced; the private route's same-clock timestamp
// covers replacement/removal instead of trying to recreate public geometry.
const ABSENT_DEFAULTS_SQL = `array_remove(ARRAY[
  CASE WHEN NOT published_snapshot ? 'title_image' AND title_image IS NULL THEN 'title_image' END,
  CASE WHEN NOT published_snapshot ? 'seo_title' AND seo_title IS NULL THEN 'seo_title' END,
  CASE WHEN NOT published_snapshot ? 'featured' AND featured = false THEN 'featured' END,
  CASE WHEN NOT published_snapshot ? 'categories' AND categories = '{}'::text[] THEN 'categories' END,
  CASE WHEN NOT published_snapshot ? 'tags' AND tags = '{}'::text[] THEN 'tags' END,
  CASE WHEN NOT published_snapshot ? 'scheduled_at' AND scheduled_at IS NULL THEN 'scheduled_at' END
]::text[], NULL)`;
/**
 * The working `posts.date` as PostgreSQL's own text. node-postgres would build
 * a local-time `Date` (shifted in a zone that skipped the civil day, and a
 * two-digit year for years below 1000), so every working read of the column
 * selects this alias, listed after any `*` so it wins the duplicate name.
 */
const DATE_TEXT_SQL = `to_char(posts.date, 'YYYY-MM-DD') AS date`;
const PUBLICATION_COLUMNS_SQL = `
  published_snapshot IS NOT NULL AS has_snapshot,
  ${PUBLISHED_SNAPSHOT_DIGEST_SQL} AS row_digest,
  (status = 'published' AND published_snapshot IS NOT NULL AND
    ((published_snapshot - ARRAY['track','stop_route']::text[]) - ${ABSENT_DEFAULTS_SQL})
      IS DISTINCT FROM (${POST_SNAPSHOT_SQL} - ${ABSENT_DEFAULTS_SQL})) AS draft_differs,
  COALESCE((SELECT r.updated_at FROM post_routes r WHERE r.translation_key=posts.translation_key)
    > published_at, false) AS route_changed,
  stops AS sr_stops, stop_route AS sr_stored, published_snapshot->'stop_route' AS sr_published,
  EXISTS (SELECT 1 FROM post_routes r WHERE r.translation_key=posts.translation_key AND r.geometry IS NOT NULL) AS sr_gpx`;

function stopRoutingFieldsOrThrow(stops: unknown, path: string): void {
  try { normalizeStopRoutingFields(stops); }
  catch (error) {
    if (!(error instanceof StopRouteError)) throw error;
    const field = error.code === 'stop_via_invalid' ? 'via must be a boolean' : 'profile must be one of car, bike, foot, straight';
    throw new PostError(`${path}[${error.index ?? 0}].${field}`, 'invalid_post');
  }
}

function storedStopRouteOrThrow(route: unknown): StoredStopRoute {
  try { return validateStoredStopRoute(route); }
  catch { throw new PostError('invalid stop route', 'invalid_stop_route'); }
}

/**
 * The stored route Publish may copy for these stops: valid, ≥2 stops, one leg
 * per stop gap and a fingerprint equal to the current stops' basis. Anything
 * else (absent, corrupt, stale) is null; staleness is never an error.
 * @ai-note Freshness is decided against the LOCKED saved stops at Publish, never
 * against what the editor last showed — see the 2026-11-03 stop-routing spec.
 */
export function freshStopRoute(stops: unknown, stored: unknown): StoredStopRoute | null {
  if (stored === null || stored === undefined) return null;
  try {
    const route = validateStoredStopRoute(stored);
    const current = validateRouteStops(stops);
    if (current.length < 2 || route.legs.length !== current.length - 1) return null;
    return stopRouteFingerprintSync(current) === route.fingerprint ? route : null;
  } catch { return null; }
}

/** GPX precedence first, then freshness; both rows must carry the same value. */
function stopRouteForPublish(stops: unknown, stored: readonly unknown[], hasTrack: boolean): { route?: PublicStopRoute; outcome: StopRoutePublishOutcome } {
  if (stored.every((value) => value === null || value === undefined)) return { outcome: 'none' };
  if (hasTrack) return { outcome: 'superseded' };
  const fresh = stored.every((value) => isDeepStrictEqual(value, stored[0])) ? freshStopRoute(stops, stored[0]) : null;
  return fresh ? { route: fresh.route, outcome: 'published' } : { outcome: 'stale' };
}

/** Would Publish change the public stop route? Only the primary row's inputs matter (shared fields). */
function stopRouteChanged(row: PublicationRow | undefined): boolean {
  if (!row) return false;
  const candidate = row.sr_gpx ? null : freshStopRoute(row.sr_stops, row.sr_stored)?.route ?? null;
  return !isDeepStrictEqual(candidate, row.sr_published ?? null);
}

function publicationFact(tk: string, rows: PublicationRow[], language: LanguageConfig): PublicationFact {
  const primary = rows.find((row) => row.locale === language.primary);
  const requested = rows.filter((row) => language.locales.includes(row.locale) && !row.omitted);
  const committed = rows.filter((row) => language.locales.includes(row.locale) && row.status === 'published' && row.has_snapshot);
  const requestedLocales = (['de', 'en'] as const).filter((locale) => requested.some((row) => row.locale === locale));
  const committedLocales = (['de', 'en'] as const).filter((locale) => committed.some((row) => row.locale === locale));
  const status = primary?.status ?? 'draft';
  return {
    translationKey: tk, primaryLocale: language.primary, status, requestedLocales, committedLocales,
    draftDiffers: status === 'published' && (
      requestedLocales.join(',') !== committedLocales.join(',')
      || requested.some((row) => row.status === 'published' && row.has_snapshot && row.draft_differs)
      || !!primary?.route_changed
      || stopRouteChanged(primary)),
    rowDigest: {
      de: rows.find((row) => row.locale === 'de')?.row_digest ?? null,
      en: rows.find((row) => row.locale === 'en')?.row_digest ?? null,
    },
  };
}

function dateText(date: string | null | undefined): string {
  return date ?? '';
}

function rowLocale(r: PostRow): PostLocale {
  return {
    locale: r.locale, omitted: r.omitted, publishedAt: r.published_at, slug: r.slug, title: r.title,
    ...(r.seo_title !== null ? { seoTitle: r.seo_title } : {}),
    excerpt: r.excerpt, country: r.country, heroImage: r.hero_image, ...(r.title_image ? { titleImage: r.title_image } : {}),
    bodyMarkdown: r.body_markdown, images: r.images ?? {}, ...(r.key_facts ? { keyFacts: r.key_facts } : {}),
  };
}
function rowShared(r: PostRow): PostShared {
  const d = dateText(r.date);
  return {
    date: d, countryCode: r.country_code, region: r.region, coordinates: r.coordinates,
    ...(r.stops ? { stops: r.stops } : {}), ...(r.route ? { route: r.route } : {}),
    categories: r.categories ?? [],
    tags: r.tags ?? [],
    scheduledAt: r.scheduled_at ? new Date(r.scheduled_at).toISOString() : null,
    // NOT NULL DEFAULT false in the schema, so both locale rows always answer
    // with the same real boolean — no `?? false` fallback to hide a bad write.
    featured: r.featured,
    commentsEnabled: r.comments_enabled,
  };
}

/** The pg unique-violation raised by posts_locale_slug_idx — the race-safe slug backstop. */
function isSlugCollision(e: unknown): boolean {
  const err = e as { code?: string; constraint?: string };
  return err.code === '23505' && err.constraint === 'posts_locale_slug_idx';
}

/**
 * The parameter row shared by insertLocale and updateLocale. Everything read
 * off `shared` (date, countryCode, region, coordinates, stops, route,
 * categories, tags, scheduledAt, featured) is therefore written IDENTICALLY to
 * the DE and the EN row — that is what "shared field" means here, and what
 * issue #87 fixed by moving `country`/`keyFacts` OUT of it.
 */
function localeParams(tk: string, status: string, shared: PostShared, p: PostLocale): unknown[] {
  return [tk, p.locale, p.slug, p.title, shared.date, p.country, shared.countryCode, shared.region,
    p.excerpt, JSON.stringify(p.heroImage), JSON.stringify(shared.coordinates),
    shared.stops?.length ? JSON.stringify(shared.stops) : null, shared.route ?? null, p.keyFacts ? JSON.stringify(p.keyFacts) : null,
    p.bodyMarkdown, JSON.stringify(p.images), status,
    shared.categories ?? [], shared.tags ?? [], shared.scheduledAt ? new Date(shared.scheduledAt) : null,
    shared.featured ?? false, shared.commentsEnabled ?? true, p.titleImage ? JSON.stringify(p.titleImage) : null,
    p.omitted ?? false, p.seoTitle ?? null];
}

async function readPostRows(client: DbPool | DbClient, tk: string, lock = false): Promise<PostRow[]> {
  const { rows } = await client.query<PostRow>(
    `SELECT *, ${DATE_TEXT_SQL}, ${PUBLICATION_COLUMNS_SQL} FROM posts WHERE translation_key=$1 ORDER BY locale${lock ? ' FOR UPDATE' : ''}`, [tk],
  );
  return rows;
}

async function readPostPair(client: DbPool | DbClient, tk: string, language: LanguageConfig, lock = false): Promise<StoredPostPair | null> {
  return postPairFromRows(tk, await readPostRows(client, tk, lock), language);
}

/** A physical row's own expedition details, not the primary row's projection. */
function detailsRow(r: PostRow): StoredDetailsRow {
  return { locale: r.locale, date: dateText(r.date), countryCode: r.country_code, region: r.region, coordinates: r.coordinates };
}

function postPairFromRows(tk: string, rows: PostRow[], language: LanguageConfig): StoredPostPair | null {
  const de = rows.find((row) => row.locale === 'de');
  const en = rows.find((row) => row.locale === 'en');
  if (!de || !en) return null;
  const primary = language.primary === 'de' ? de : en;
  return {
    translationKey: tk, status: primary.status, shared: rowShared(primary), de: rowLocale(de), en: rowLocale(en),
    publication: publicationWithoutRelease(publicationFact(tk, rows, language)),
    updatedAt: new Date(Math.max(de.updated_at.getTime(), en.updated_at.getTime())),
  };
}

/** One statement sees both locales and the route version at the same MVCC snapshot. */
async function readPublishState(client: DbPool | DbClient, tk: string, language: LanguageState, geometry = false) {
  const { rows } = await client.query<PostRow & { route_version: string | null; route_geometry?: PrivateGeometry | null }>(
    `SELECT posts.*, ${DATE_TEXT_SQL}, ${PUBLICATION_COLUMNS_SQL},
       (SELECT r.version FROM post_routes r WHERE r.translation_key=posts.translation_key) AS route_version
       ${geometry ? ', (SELECT r.geometry FROM post_routes r WHERE r.translation_key=posts.translation_key) AS route_geometry' : ''}
       FROM posts WHERE translation_key=$1 ORDER BY locale`, [tk],
  );
  const pair = postPairFromRows(tk, rows, language);
  const row = rows[0];
  return pair && row ? { pair, routeVersion: row.route_version, geometry: row.route_geometry ?? null, language, detailRows: rows.map(detailsRow) } : null;
}

interface PgPostStoreOptions {
  routeFiles?: GpxFiles;
  isWritable?: () => boolean;
  publicTrackWorker?: PublicTrackWorker;
}

export function pgPostStore(pool: DbPool, options: PgPostStoreOptions = {}): PostStore {
  const writable = () => {
    if (options.isWritable && !options.isWritable()) throw new PostError('Storage is read-only; restart the app after database recovery.', 'storage_read_only');
  };
  async function consistentRead<T>(read: (client: DbClient, language: LanguageState) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await read(client, await readLanguage(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }
  // Plain INSERT: a (locale, slug) collision surfaces as 23505 from
  // posts_locale_slug_idx and is mapped to duplicate_slug by the caller — never
  // ON CONFLICT DO UPDATE, which re-assigned another pair's row (issue #106).
  async function insertLocale(client: DbClient, tk: string, status: string, shared: PostShared, p: PostLocale) {
    await client.query(
      `INSERT INTO posts (translation_key, locale, slug, title, date, country, country_code, region,
         excerpt, hero_image, coordinates, stops, route, key_facts, body_markdown, images, status,
         categories, tags, scheduled_at, featured, comments_enabled, title_image, omitted, seo_title, id, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26, now())`,
      [...localeParams(tk, status, shared, p), randomUUID()],
    );
  }
  // Writes by identity — (translation_key, locale) — so a slug rename updates
  // the row in place instead of leaving the old-slug row behind. Never sets
  // translation_key.
  async function updateLocale(client: DbClient, tk: string, status: string, shared: PostShared, p: PostLocale) {
    const res = await client.query(
      `UPDATE posts SET slug=$3, title=$4, date=$5, country=$6, country_code=$7, region=$8, excerpt=$9,
         hero_image=$10, coordinates=$11, stops=$12, route=$13, key_facts=$14, body_markdown=$15, images=$16,
         status=$17, categories=$18, tags=$19, scheduled_at=$20, featured=$21, comments_enabled=$22, title_image=$23, omitted=$24, seo_title=$25
       WHERE translation_key=$1 AND locale=$2`,
      localeParams(tk, status, shared, p),
    );
    // The pair vanished between get() and this write (e.g. DELETE /posts/:tk).
    if (res.rowCount !== 1) throw new PostError('post not found');
  }
  return {
    language: pgLanguageStore(pool),
    async pageSlugOwner(locale, slug) {
      if (!slug) return null;
      return (await pool.query<{ key: string }>('SELECT key FROM pages WHERE locale=$1 AND slug=$2 LIMIT 1', [locale, slug])).rows[0]?.key ?? null;
    },
    async routingCountries() {
      // `stops` and `country_code` are shared fields: identical on both locale rows.
      const { rows } = await pool.query<{ code: string }>(
        `SELECT DISTINCT upper(country_code) AS code FROM posts
          WHERE stops IS NOT NULL AND jsonb_typeof(stops) = 'array' AND jsonb_array_length(stops) >= 2
            AND country_code IS NOT NULL AND upper(country_code) <> $1
          ORDER BY code`,
        [PLACEHOLDER_COUNTRY_CODE],
      );
      return rows.map((row) => row.code);
    },
    async titleCandidates(locale) {
      // A draft rename must not hide a collision with the still-published title.
      return (await pool.query<TitleCandidate>(
        `SELECT translation_key AS "translationKey", title, seo_title AS "seoTitle"
           FROM posts WHERE locale=$1 AND (title<>'' OR seo_title IS NOT NULL)
         UNION ALL
         SELECT translation_key, published_snapshot->>'title', published_snapshot->>'seo_title'
           FROM posts WHERE locale=$1 AND status='published' AND published_snapshot IS NOT NULL`,
        [locale],
      )).rows;
    },
    async list() {
      return consistentRead(async (client, language) => {
      const { rows } = await client.query<PostListRow>(
        `SELECT translation_key, locale, slug, title, status, updated_at, published_at, omitted, ${PUBLICATION_COLUMNS_SQL},
                published_snapshot->>'slug' AS published_slug,
                published_snapshot->>'title' AS published_title,
                published_snapshot->>'region' AS published_region,
                hero_image, ${DATE_TEXT_SQL}, country, region, btrim(body_markdown) <> '' AS has_body,
                categories, tags, scheduled_at
           FROM posts ORDER BY updated_at DESC`,
      );
      const byKey = new Map<string, { de?: PostListRow; en?: PostListRow }>();
      for (const r of rows) { const e = byKey.get(r.translation_key) ?? {}; e[r.locale] = r; byKey.set(r.translation_key, e); }
      return [...byKey.entries()].map(([tk, e]) => {
        const shared = e[language.primary];
        const secondary = language.locales.find((locale) => locale !== language.primary);
        const other = secondary ? e[secondary] : undefined;
        const hero = shared?.hero_image?.src ? shared.hero_image : other?.hero_image;
        const live = (row?: PostListRow): PublishedLocaleContent | null =>
          row && row.status === 'published' && row.has_snapshot && row.published_slug
            ? { slug: row.published_slug, title: row.published_title ?? '', region: row.published_region ?? '' }
            : null;
        return {
          translationKey: tk, title: shared?.title ?? '', slugs: { de: e.de?.slug ?? '', en: e.en?.slug ?? '' },
          status: shared?.status ?? 'draft',
          updatedAt: new Date(Math.max(e.de?.updated_at?.getTime() ?? 0, e.en?.updated_at?.getTime() ?? 0)),
          publication: publicationWithoutRelease(publicationFact(tk, Object.values(e), language)),
          publishedLocales: { de: live(e.de), en: live(e.en) },
          secondaryStatus: !other ? 'none' as const : other.omitted ? 'omitted' as const : other.has_body ? 'started' as const : 'empty' as const,
          heroSrc: hero?.src ?? '', heroWidth: hero?.width ?? 0,
          ...(hero?.format === 'jpeg' ? { heroFormat: hero.format } : {}),
          date: dateText(shared?.date), country: shared?.country || other?.country || '', region: shared?.region ?? '',
          categories: shared?.categories ?? [],
          tags: shared?.tags ?? [],
          scheduledAt: shared?.scheduled_at ? new Date(shared.scheduled_at).toISOString() : null,
        };
      });
      });
    },
    publicationFacts: () => consistentRead(async (client, language) => {
      const { rows } = await client.query<PublicationRow & { translation_key: string }>(
        `SELECT translation_key, locale, status, omitted, ${PUBLICATION_COLUMNS_SQL} FROM posts ORDER BY translation_key, locale`,
      );
      const pairs = new Map<string, PublicationRow[]>();
      for (const row of rows) {
        const pair = pairs.get(row.translation_key) ?? [];
        pair.push(row);
        pairs.set(row.translation_key, pair);
      }
      return [...pairs].map(([tk, pair]) => publicationFact(tk, pair, language));
    }),
    publicationFactFor: (translationKey) => consistentRead(async (client, language) => {
      const { rows } = await client.query<PublicationRow>(
        `SELECT locale, status, omitted, ${PUBLICATION_COLUMNS_SQL} FROM posts WHERE translation_key = $1 ORDER BY locale`,
        [translationKey],
      );
      return rows.length ? publicationFact(translationKey, rows, language) : null;
    }),
    mediaImpactCorpus: () => consistentRead(async (client, language) => {
      const { rows } = await client.query<PostRow>(`SELECT *, ${DATE_TEXT_SQL}, ${PUBLICATION_COLUMNS_SQL} FROM posts ORDER BY translation_key, locale`);
      const pairs = new Map<string, PostRow[]>();
      for (const row of rows) {
        const pair = pairs.get(row.translation_key) ?? [];
        pair.push(row);
        pairs.set(row.translation_key, pair);
      }
      return [...pairs].map(([translationKey, pair]) => {
        const fact = publicationFact(translationKey, pair, language);
        return { translationKey, title: pair.find((row) => row.locale === 'de')?.title
            || pair.find((row) => row.locale === 'en')?.title || translationKey,
          rows: pair.filter((row) => fact.requestedLocales.includes(row.locale) || fact.committedLocales.includes(row.locale))
            .map((row) => ({
              locale: row.locale, status: row.status, requested: fact.requestedLocales.includes(row.locale),
              working: { ...row, stops: row.stops ?? null },
              published: fact.committedLocales.includes(row.locale) ? row.published_snapshot as RenderPostRow : null,
            })) };
      });
    }),
    get: (tk) => consistentRead((client, language) => readPostPair(client, tk, language)),
    getForSave: (tk, ownerUserId) => consistentRead(async (client, language) => {
      const { rows } = await client.query<PostRow & { last_save_id: string | null; last_save_by: string | null }>(
        `SELECT *, ${DATE_TEXT_SQL}, ${PUBLICATION_COLUMNS_SQL} FROM posts WHERE translation_key=$1 ORDER BY locale`, [tk],
      );
      const content = postPairFromRows(tk, rows, language);
      // Same read, same gate function: every requested physical row counts.
      if (content && detailsRepairNeeded(content, language, rows.map(detailsRow))) content.detailsRepair = true;
      const receipt = rows[0];
      // Fail closed for incomplete/legacy inconsistent pairs rather than attribute a receipt.
      const lastSaveId = receipt?.last_save_by === ownerUserId
        && rows.every((row) => row.last_save_by === ownerUserId && row.last_save_id === receipt.last_save_id)
        ? receipt.last_save_id : null;
      return content ? { content, ownerUserId, lastSaveId } : null;
    }),
    async getPublishState(tk) {
      return consistentRead(async (client, language) => {
        const state = await readPublishState(client, tk, language);
        return state ? { pair: state.pair, routeVersion: state.routeVersion, language, detailRows: state.detailRows } : null;
      });
    },
    async getPublishedTrack(tk) {
      return consistentRead(async (client, language) => {
        const { rows } = await client.query<PublishedTrackRow>(
          'SELECT locale, status, omitted, published_at, published_snapshot FROM posts WHERE translation_key=$1 ORDER BY locale', [tk],
        );
        if (!rows.length) throw new PostError('post not found', 'not_found');
        try { return publishedTrackOf(rows, language); }
        catch { throw new PostError('invalid published route snapshots', 'invalid_published_track'); }
      });
    },
    async getPublishedLocales(tk) {
      return consistentRead(async (client, language) => {
        const { rows } = await client.query<{ locale: Locale }>(
          `SELECT locale FROM posts WHERE translation_key=$1 AND locale=ANY($2::text[])
             AND status='published' AND published_snapshot IS NOT NULL ORDER BY locale`, [tk, language.locales],
        );
        const locales = rows.map((row) => row.locale);
        return locales.includes(language.primary) ? language.locales.filter((locale) => locales.includes(locale)) : [];
      });
    },
    async getPublishedLocalesBatch(keys) {
      const unique = [...new Set(keys)];
      const out = new Map<string, Locale[]>();
      if (unique.length === 0) return out;
      return consistentRead(async (client, language) => {
        const { rows } = await client.query<{ translation_key: string; locale: Locale }>(
          `SELECT translation_key, locale FROM posts
            WHERE translation_key=ANY($1::text[]) AND locale=ANY($2::text[])
              AND status='published' AND published_snapshot IS NOT NULL`,
          [unique, language.locales],
        );
        const found = new Map<string, Set<Locale>>();
        for (const row of rows) {
          let set = found.get(row.translation_key);
          if (!set) { set = new Set(); found.set(row.translation_key, set); }
          set.add(row.locale);
        }
        for (const tk of unique) {
          const set = found.get(tk);
          out.set(tk, set && set.has(language.primary) ? language.locales.filter((l) => set.has(l)) : []);
        }
        return out;
      });
    },
    async getStopRoute(tk) {
      const { rows } = await pool.query<{ stop_route: unknown }>(
        "SELECT stop_route FROM posts WHERE translation_key=$1 AND locale IN ('de','en') ORDER BY locale", [tk],
      );
      if (rows.length !== 2) throw new PostError('post not found', 'not_found');
      const [de, en] = rows as [{ stop_route: unknown }, { stop_route: unknown }];
      if (de.stop_route === null || !isDeepStrictEqual(de.stop_route, en.stop_route)) return null;
      try { return validateStoredStopRoute(de.stop_route); } catch { return null; }
    },
    async saveStopRoute(tk, route) {
      writable();
      const valid = storedStopRouteOrThrow(route);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await lockPostPair(client, tk);
        const res = await client.query(
          "UPDATE posts SET stop_route=$2::jsonb WHERE translation_key=$1 AND locale IN ('de','en')", [tk, JSON.stringify(valid)],
        );
        if (res.rowCount !== 2) throw new PostError('post not found', 'not_found');
        writable();
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { client.release(); }
    },
    async usageRows() {
      // The second SELECT mirrors the site loader's filter (postgres-loader.ts:
      // `status = 'published' AND published_snapshot IS NOT NULL`) so the
      // snapshot rows protect the next build, not necessarily the active release. Working rows sort
      // first per locale so the alt harvest prefers the editable copy.
      const { rows } = await pool.query<Pick<PostRow, 'translation_key' | 'locale' | 'slug' | 'title' | 'hero_image' | 'title_image' | 'body_markdown' | 'images'> & { source: PostUsageRow['source'] }>(
        `SELECT translation_key, locale, slug, title, hero_image, title_image, body_markdown, images, 'working' AS source FROM posts
         UNION ALL
         SELECT translation_key, locale, published_snapshot->>'slug', published_snapshot->>'title', published_snapshot->'hero_image',
                published_snapshot->'title_image', published_snapshot->>'body_markdown', published_snapshot->'images', 'published'
           FROM posts WHERE status = 'published' AND published_snapshot IS NOT NULL
         ORDER BY translation_key, locale, source DESC`,
      );
      return rows.map((r) => ({
        translationKey: r.translation_key, locale: r.locale, source: r.source, slug: r.slug, title: r.title ?? '',
        heroImage: r.hero_image, bodyMarkdown: r.body_markdown ?? '', images: r.images ?? {},
        ...(r.title_image ? { titleImage: r.title_image } : {}),
      }));
    },
    async upsertDraft(input, baseUpdatedAt, options = {}) {
      const receipt = options.receipt ? { ...options.receipt } : undefined;
      const tk = input.translationKey || randomUUID();
      writable();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const language = await readLanguage(client, true);
        await lockPostPair(client, tk);
        if (options.createOnly) {
          const present = await client.query('SELECT 1 FROM posts WHERE translation_key=$1 LIMIT 1', [tk]);
          if (present.rows.length) throw new PostError('post already exists', 'already_exists');
        }
        assertDraftLanguage(language, options.baseLanguageUpdatedAt);
        validateDraft(input, language);
        const existingRows = await readPostRows(client, tk, true);
        const existing = postPairFromRows(tk, existingRows, language);
        await lockContentNamespaces(client);
        // Inside the pair lock: a disabled locale keeps the row read here.
        const normalized = await draftWithDefaults(input, language, existing);
        const pair = normalized.pair;
        if (!existing && baseUpdatedAt) throw new PostError('post not found', 'not_found');
        if (existing) assertNotStale(existing.updatedAt, baseUpdatedAt);
        const status = existing?.status ?? 'draft';
        for (const locale of ['de', 'en'] as Locale[]) {
          const slug = pair[locale].slug;
          if (existing?.[locale].publishedAt && pair[locale].omitted) throw new PostError('cannot omit a previously published locale', 'locale_published');
          if (slug !== '') {
            const { rows } = await client.query<{ translation_key: string }>(`SELECT translation_key FROM posts WHERE locale=$1 AND slug=$2`, [locale, slug]);
            if (rows[0] && rows[0].translation_key !== tk) throw new PostError(`slug "${slug}" already in use for ${locale}`, 'duplicate_slug');
          }
          if (existing?.[locale].publishedAt && existing[locale].slug !== slug) throw new PostError('cannot change the slug of a published post', 'slug_locked');
          const reserved = slug && slug !== existing?.[locale].slug
            ? reservation(namespaceOf(locale, language), slug, language) : null;
          if (reserved) {
            throw new PostError(`${localeName(locale)}: slug is reserved`, 'reserved_slug', { type: reserved.owner, name: reserved.pageKind ?? reserved.segment });
          }
          if (slug && slug !== existing?.[locale].slug) {
            const page = await client.query<{ key: string }>('SELECT key FROM pages WHERE locale=$1 AND slug=$2 LIMIT 1', [locale, slug]);
            if (page.rows[0]) throw new PostError(`${localeName(locale)}: slug is reserved by page ${page.rows[0].key}`, 'reserved_slug', { type: 'page', name: page.rows[0].key });
          }
        }
        if (existing) {
          await client.query(
            `INSERT INTO post_revisions (id, translation_key, snapshot) VALUES ($1, $2, $3)`,
            [randomUUID(), tk, JSON.stringify({ status: existing.status, shared: existing.shared, de: existing.de, en: existing.en })],
          );
          await client.query(
            `DELETE FROM post_revisions
              WHERE translation_key = $1 AND id NOT IN (
                SELECT id FROM post_revisions WHERE translation_key = $1
                 ORDER BY saved_at DESC, id DESC LIMIT $2)`,
            [tk, REVISION_CAP],
          );
          for (const locale of ['de', 'en'] as const) {
            const rowStatus = status === 'published' && existing[locale].publishedAt ? 'published' : 'draft';
            const own = existingRows.find((row) => row.locale === locale)?.coordinates;
            const coordinates = rowPoint(own, pair.shared.coordinates, input.shared.coordinates);
            await updateLocale(client, tk, rowStatus, { ...pair.shared, coordinates }, pair[locale]);
          }
        } else {
          await insertLocale(client, tk, status, pair.shared, { ...pair.de, locale: 'de' });
          await insertLocale(client, tk, status, pair.shared, { ...pair.en, locale: 'en' });
        }
        await touchPostPair(client, tk);
        if (receipt) {
          await client.query('UPDATE posts SET last_save_id=$2, last_save_by=$3 WHERE translation_key=$1',
            [tk, receipt.saveId, receipt.ownerUserId]);
        }
        // Return this save's token, not a later writer's post-COMMIT read.
        const saved = await readPostPair(client, tk, language);
        if (!saved) throw new PostError('failed to save post');
        writable();
        await client.query('COMMIT');
        return { ...saved, galleryWarnings: normalized.galleryWarnings };
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (isSlugCollision(e)) throw new PostError('slug already in use', 'duplicate_slug');
        throw e;
      } finally { client.release(); }
    },
    async publish(tk, tokens, validate) {
      writable();
      const state = await consistentRead((client, language) => readPublishState(client, tk, language, true));
      if (!state) throw new PostError('post not found', 'not_found');
      assertPublishTokens(state, tokens);
      let track: PublicTrack | undefined;
      if (state.geometry !== null) {
        if (!options.publicTrackWorker) throw new GpxError('gpx_unavailable', 503);
        track = validatePublicTrack((await options.publicTrackWorker.transform(state.geometry)).track);
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const language = await readLanguage(client, true);
        await lockPostPair(client, tk);
        const rows = await readPostRows(client, tk, true);
        const pair = postPairFromRows(tk, rows, language);
        if (!pair) throw new PostError('post not found', 'not_found');
        const route = await client.query<{ version: string }>(
          'SELECT version FROM post_routes WHERE translation_key=$1 FOR UPDATE', [tk],
        );
        assertPublishTokens({ pair, routeVersion: route.rows[0]?.version ?? null, language }, tokens);
        // #705: every requested physical row, re-read under the pair lock.
        validateForPublish(pair, language, rows.map(detailsRow));
        await validate?.(pair, language, client);
        const updatedAt = await touchPostPair(client, tk);
        const stored = await client.query<{ stop_route: unknown }>(
          "SELECT stop_route FROM posts WHERE translation_key=$1 AND locale IN ('de','en') ORDER BY locale", [tk],
        );
        const stopRoute = stopRouteForPublish(pair.shared.stops, stored.rows.map((row) => row.stop_route), track !== undefined);
        // This merge exists ONLY at explicit Publish; legacy backfills stay route-free.
        // At most one of track / stop_route: a published GPX track always wins (#513).
        await client.query(
          `UPDATE posts SET status='published',
             published_snapshot=${POST_SNAPSHOT_SQL} || $3::jsonb, published_at=$2
           WHERE translation_key=$1 AND locale=ANY($4::text[]) AND NOT omitted`,
          [tk, updatedAt, JSON.stringify({ ...(track ? { track } : {}), ...(stopRoute.route ? { stop_route: stopRoute.route } : {}) }),
            requestedLocales(pair, language)],
        );
        await client.query('UPDATE site_language SET locked_at=COALESCE(locked_at, now()) WHERE id=true');
        writable();
        await client.query('COMMIT');
        return { updatedAt, stopRoute: stopRoute.outcome };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { client.release(); }
    },
    async unpublish(tk) {
      writable();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const language = await readLanguage(client, true);
        await lockPostPair(client, tk);
        const pair = await readPostPair(client, tk, language, true);
        if (!pair) throw new PostError('post not found');
        const updatedAt = await touchPostPair(client, tk);
        await client.query(`UPDATE posts SET status='draft' WHERE translation_key=$1`, [tk]);
        writable();
        await client.query('COMMIT');
        return { previousUpdatedAt: pair.updatedAt, updatedAt };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { client.release(); }
    },
    async remove(tk) {
      const remove = async () => {
        writable();
        const pairHash = safePairHash(tk);
        const leftovers = options.routeFiles
          ? await options.routeFiles.listOriginals(pairHash)
          : [];
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await readLanguage(client, true);
          await lockPostPair(client, tk);
          const { rows } = await client.query<{ locale: Locale; status: PostStatus }>(
            'SELECT locale, status FROM posts WHERE translation_key=$1 ORDER BY locale FOR UPDATE', [tk],
          );
          // Even single-language installs store both rows. Never scrub a stranded pair.
          const de = rows.find(row => row.locale === 'de');
          const en = rows.find(row => row.locale === 'en');
          if (!de || !en) throw new PostError('post not found', 'not_found');
          await scrubJourneyReferences(client, [tk]);
          const sources = await client.query<{ source_id: string }>('DELETE FROM post_routes WHERE translation_key=$1 RETURNING source_id', [tk]);
          await enqueueRouteCleanup(client, [
            ...leftovers,
            ...sources.rows.map((row) => ({ sourceId: row.source_id, pairHash })),
          ]);
          await client.query('DELETE FROM posts WHERE translation_key=$1', [tk]);
          await client.query('DELETE FROM post_revisions WHERE translation_key=$1', [tk]);
          await client.query('DELETE FROM comments WHERE translation_key=$1', [tk]);
          writable();
          await client.query('COMMIT');
          return { wasPublished: de.status === 'published' || en.status === 'published' };
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        } finally { client.release(); }
      };
      return options.routeFiles ? options.routeFiles.gate.runExclusive(remove) : remove();
    },
    async listRevisions(tk) {
      return consistentRead(async (client, language) => {
        const { rows } = await client.query<{ id: string; saved_at: Date; title: string | null; status: string }>(
          `SELECT id, saved_at, snapshot->$2->>'title' AS title, snapshot->>'status' AS status
             FROM post_revisions WHERE translation_key = $1 ORDER BY saved_at DESC, id DESC`,
          [tk, language.primary],
        );
        return rows.map((r) => ({
          id: r.id, savedAt: r.saved_at, title: r.title ?? '',
          status: r.status === 'published' ? 'published' as const : 'draft' as const,
        }));
      });
    },
    async getRevision(tk, id) {
      // Reject non-UUID ids before querying: a malformed uuid parameter raises
      // Postgres 22P02 (a logged 500) instead of the 404 the route wants.
      if (!UUID_RE.test(id)) return null;
      return consistentRead(async (client, language) => {
        const { rows } = await client.query<{ id: string; saved_at: Date; snapshot: RevisionSnapshot }>(
          `SELECT id, saved_at, snapshot FROM post_revisions WHERE translation_key = $1 AND id = $2`,
          [tk, id],
        );
        const r = rows[0];
        if (!r) return null;
        return { id: r.id, savedAt: r.saved_at, title: r.snapshot[language.primary].title, status: r.snapshot.status, snapshot: r.snapshot };
      });
    },
    async listCategories() {
      const { rows } = await pool.query<{ category: string; count: string }>(
        `SELECT unnest(categories) AS category, COUNT(DISTINCT translation_key) AS count
           FROM posts WHERE categories <> '{}' GROUP BY category ORDER BY count DESC, category ASC`,
      );
      return rows.map((r) => ({ name: r.category, count: parseInt(r.count, 10) }));
    },
    async listTags() {
      const { rows } = await pool.query<{ tag: string; count: string }>(
        `SELECT unnest(tags) AS tag, COUNT(DISTINCT translation_key) AS count
           FROM posts WHERE tags <> '{}' GROUP BY tag ORDER BY count DESC, tag ASC`,
      );
      return rows.map((r) => ({ name: r.tag, count: parseInt(r.count, 10) }));
    },
    async getCmsStats() {
      const { rows: postStats } = await pool.query<{ status: string; count: string }>(
        `SELECT p.status, COUNT(*) AS count FROM posts p JOIN site_language l ON l.id=true AND p.locale=l.primary_locale GROUP BY p.status`,
      );
      let total = 0, draft = 0, published = 0;
      for (const r of postStats) {
        const cnt = parseInt(r.count, 10);
        total += cnt;
        if (r.status === 'published') published += cnt; else draft += cnt;
      }
      const { rows: catCount } = await pool.query<{ count: string }>(
        `SELECT COUNT(DISTINCT cat) FROM (SELECT unnest(categories) AS cat FROM posts) sub`,
      );
      const { rows: tagCount } = await pool.query<{ count: string }>(
        `SELECT COUNT(DISTINCT tag) FROM (SELECT unnest(tags) AS tag FROM posts) sub`,
      );
      return {
        totalPosts: total,
        draftPosts: draft,
        publishedPosts: published,
        totalCategories: parseInt(catCount[0]?.count ?? '0', 10),
        totalTags: parseInt(tagCount[0]?.count ?? '0', 10),
      };
    },
  };
}
