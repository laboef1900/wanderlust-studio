# Reduce repeated work in the CMS, site builds and backup listings (#734)

Design D1 · `laboef1900/wanderlust-studio` · `dev` 641d9c2 · #711, #712, #713, #723, #714, #715, #728.

Routine actions must stop processing a whole collection when one item, one batch or one reusable
snapshot value is enough. Every child keeps its observable results: the same responses, ordering,
language-mode behavior, access rules and fail-closed cleanup. No schema, dump format, route, slug,
copy or visual change is part of this epic.

## Shared rules

1. **Equivalence first.** Each child proves the new path returns what the old path returned on
   representative fixtures, then proves the bounded count (queries, redraws, ordering passes,
   inventory constructions, dump decodes). No wall-clock thresholds.
2. **No stale reuse.** Only #728 introduces a cache, and it is keyed by file identity. #714 passes
   an explicit value created for one content snapshot; #712, #713 and #723 are per-request reads.
   Nothing is memoized at module level in `site/`.
3. **Validation is never skipped for speed.** Route collisions still fail the build, restore still
   performs the authoritative dump read, cleanup still refuses when a retained manifest is untrusted.
4. **Independent delivery.** The children share no interface. Each lands as its own merge on the
   integration branch, in the order #715, #711, #712, #713, #723, #714, #728, and can be reverted
   alone. The only shared file is `uploader/src/posts.ts` (#713 adds one store method; #712 reads the
   existing batch method and must not edit that file).

## Contracts

### Posts: apply a bulk response in one pass (#711)

- `uploader/public/posts.html` gains one batch application step: apply every `{ key, publication }`
  result to `allPosts`/`selected` with today's per-result rules (`missing` removes the row and its
  selection; otherwise the publication is stored, `unavailable` when absent, and `status` follows an
  `available` publication), then call `publicationRefresh.invalidate()` once and `render()` once.
- `acceptMutation(key, publication)` stays the single-item entry point and is that same step for one
  result, so row actions still render at once. `runBulk` calls the batch step once per response. An
  absent or empty `results` array applies nothing, as today.
- Redraw budget for one bulk response: a constant, independent of the number of results and of the
  number of rows. The action-start render, the final server refresh and the `finally` render stay.
- Preserved: the failure summary and its recovery text, failed stories staying selected, selection
  across filters, sorting, the open row menu, focus by story identity with the existing neighbour
  hand-off, and the bulk focus restore.
- Proof: a DOM regression beside the existing bulk tests in `uploader/test/admin-actions-dom.test.ts`
  that counts real table-body replacements while a response is applied, for one result and for 100
  mixed results (success, failure, deletion), and asserts the final rows, statuses, selection and
  focus.

### Journeys: set-based list hydration and batched member lookups (#712)

- `pgJourneyStore.list()` keeps its single `REPEATABLE READ READ ONLY` transaction and issues a
  fixed number of statements regardless of journey or member count: journeys ordered
  `updated_at DESC, id`; all `journey_locales` ordered `journey_id, locale`; all `journey_members`
  ordered `journey_id, position`. Rows are assembled by the same code path `readJourney` uses, so the
  two-locale check, `parseJourneySnapshot` and `withChanges` apply unchanged. `get`, `claiming` and
  `mutate` keep the single-journey read.
- `GET /journey-admin` (list) resolves the language mode once and looks up published locales once for
  the set of unique member keys across all published snapshots, through the existing
  `getPublishedLocalesBatch` with the per-key fallback that `comments-admin.ts` already has. That
  helper moves to a shared module instead of being duplicated. `?member=` and the detail route use
  the same summary function with a one-journey batch.
- The media usage corpus (`server.ts`) calls `journeys.list()` and inherits the bounded read.
- Preserved: list order, member positions, draft versus published snapshot members, members whose
  story no longer exists (no published locales), omitted and disabled locales, `live` per locale,
  dormant status, the response shape.
- Proof: PostgreSQL integration coverage that (a) compares `list()` with per-id `get()` on fixtures
  with drafts, published snapshots, missing members and omitted locales, and (b) counts statements
  for a small and a larger overlapping fixture and finds them equal; route coverage that counts
  language and published-locale reads for one listing, including an empty and a draft-only list.

### Publication status: point read for one story (#713)

- `PostStore` gains `publicationFactFor(translationKey): Promise<PublicationFact | null>` in both
  stores. PostgreSQL reads only `WHERE translation_key = $1` inside the existing `consistentRead`
  (same mode-and-rows snapshot); `null` means confirmed absence.
- `PublicationProjection.one(key)` observes the release first, then that one fact, and projects only
  that pair. It never throws: a failed release read is `unknown`, a failed fact read is
  `unavailable` with the existing diagnostic, `null` is `missing`. `read()`, `from()` and `summary()`
  keep the full observation for lists, bulk results, counts and gallery-pending work.
- `GET /posts/:tk` uses the point read before `getForSave`, keeping today's order. Save, publish,
  unpublish and delete already call `one()` after the operation and build: manifest first, fresh rows
  second ([publication-state contract](2026-10-27-issue-316-publication-state-contract.md)).
- The release is read on every call as today. No manifest or fact is cached, so a promotion between
  two calls is always observed.
- Proof: `publication.test.ts` compares `one(key)` with `from(await read(), key)` for present,
  absent, invalid and failing facts under `none`, `unknown` and `known` releases, and asserts the
  full fact read is not used by `one()`; `publication.integration.test.ts` compares point and
  aggregate answers on PostgreSQL across digest and locale outcomes and shows unrelated pairs are
  not selected. A projection failure after a committed write still returns the acknowledgement.

### Media: status-only encoding poll (#723)

- New `POST /media/status` — `requireAuth`, `bodyLimit` 32 KiB, `Cache-Control: no-store`, body
  `{ keys }` with 1–100 distinct keys that pass `assertSafeKey` (400 otherwise, the `/media/lookup`
  rules). Response `{ items }` in request order, each
  `{ key, status, error, thumbSrc, fullSrc, variantBytes }` or `{ key, missing: true }`.
- One store read backs it: `MediaStore.encodingStatus(keys)` in both stores. The handler must not
  call the usage corpus, the impact corpus, the publication projection, gallery-pending or the
  variant listing, and must not write.
- It is a read sent as POST, so it joins `/media/lookup` in one shared constant that the two
  write-admission hooks in `server.ts` and the `canWrite` gate in `media-api.js` consult. Polling
  therefore keeps working while storage is read-only, exactly as the item GET does today.
- The response carries no EXIF, GPS, uploader identity, usage or impact, so it needs no admin
  redaction and is identical for every signed-in user.
- `media-browser.js` polls all visible processing keys (plus a dirty open photo) in one request per
  round, chunked by 100. A status observation updates encoding facts only; it must not replace or
  reorder usage, impact or pending facts. The request goes through the same client path as other
  Media requests so 401, owner change, hidden-page pause, `poll.running` and the request-order checks
  behave as today. `missing` takes the transition a 404 takes today. When the open photo leaves
  `processing`, the existing detail refresh still asks for `?versions=1` once.
- `GET /media/items/*` is unchanged for the detail panel.
- Preserved: typed metadata in an open form, focus, selection, scroll, the ready/failed
  announcement.
- Proof: the polling scenario in `media-browser-dom.test.ts` asserts one status request per round
  for several tiles, no item reads while the panel is closed, in-place tile updates, the ready flip
  and the single versions refresh; `media-routes.test.ts` covers processing, ready, failed and
  missing keys, validation, non-admin access, read-only storage, and spies proving no usage,
  impact or publication reads.

### Site build: one route and navigation inventory per content snapshot (#714)

- New pure module in `site/src/lib/` builds, from one set of collections, the validated
  `publicRoutes` inventory and a prepared navigation lookup per enabled locale (hrefs, labels,
  external flag; no `current`). `[...path].astro` builds it once in `getStaticPaths`, from the same
  `getCollection`/`getEntry` reads, and passes the layout data through props next to `route`.
- `Base.astro` receives that prepared data and computes only the page-specific `current` flag from
  `Astro.url.pathname`. It no longer reads the collections or calls `publicRoutes`. A page outside
  the dispatcher (`404.astro`) builds its own value once. `BasicPage.astro` takes its alternates
  from the same inventory instead of rebuilding routes.
- The value lives exactly as long as the `route` prop Astro already carries, so a new build or a
  development reload that re-runs `getStaticPaths` gets a new inventory. There is no module-level
  or cross-request memo.
- Preserved in all four language modes: slug collisions and reserved routes still throw from
  `assertPublicRoutes`, grandfathered story warnings still warn, missing or untranslated targets
  are still dropped, relative targets must still be emitted paths, labels and order are unchanged.
  Warnings are emitted once per inventory instead of once per page.
- Proof: unit tests port the expectations in `public-routes.test.ts` and
  `resolve-navigation.test.ts` to the new entry points, compare routes and active links with the
  current functions in all four modes, build two consecutive inventories with changed content and
  navigation and show neither leaks into the other, and count inventory constructions and route
  validations as the number of rendered pages grows. `astro check`, `npm run build` and
  `npm run test:built-contracts` stay green.

### Overview map: number pins in one pass (#715)

- `tripPins(trips, locale)` orders the locale once with `byLocale` and numbers each pin from its
  position (`ordered.length - index`, oldest is 1). `entryNumberOf` stays for the single featured
  story. Pin order, hrefs and photo metadata are unchanged; `MapPage.astro` keeps reading the number
  from the pin at the same index.
- Proof: `map-data.test.ts` compares every pin number with `entryNumberOf` for empty and
  single-entry lists, reversed input, equal dates, translations and a story missing in one locale,
  and shows the number of ordering passes is the same for 10 and 100 pins.

### Backups: reuse validated manifests of unchanged dumps (#728)

- One in-memory **retained manifest index** per backup directory maps a dump file name to its file
  identity (`dev:ino:size:mtimeNs:ctimeNs` of a regular, single-link, non-symlink file) and the
  minimal manifest facts: the route archive name and the pinned source ids. It never holds tables,
  rows or any other dump content, and it is never persisted.
- A file whose identity is unchanged is not read again. A new, replaced or touched file is read with
  the full `readDump` validation, and a removed file's entry is dropped. A hit must never return
  facts for content older than the identity it observed.
- A dump whose bytes were read and then failed decoding or validation is remembered as
  **untrusted** for that identity, so an unchanged damaged dump is not decoded on every request. An
  open, stat or read failure is never remembered.
- Consumers: `listRouteArchives` is tolerant (an untrusted or unreadable dump contributes no
  archive, valid sets stay listed); the pin reader, `sweepOrphanRouteArchives` and `pruneBackups`
  are strict (any untrusted or unreadable retained dump throws `BackupError` before anything is
  deleted). `main.ts` creates one index for the `db` backup directory and gives it to the backup
  service and the pin reader. The exported functions keep working without an index, with today's
  uncached behavior.
- Restore and the CLI keep the authoritative `readDump`; they never consult the index.
- Proof: `gpx-backup.test.ts` counts full decodes for two listings of an unchanged set (second
  listing: zero), an added dump, a dump replaced under its name, a removed dump, an unreadable dump
  and a damaged dump (decoded once, never advertised, cleanup still throws); shared archives stay
  until their last referring dump is pruned; an empty directory decodes nothing.
- **Rollback:** revert the #728 merge. Nothing is persisted and no file format changes, so the
  previous build reads the same backup directory.

## Risk, trust boundaries and failure handling

High risk under `CLAUDE.md`: backup cleanup (#728), publication state (#713), journey snapshots
(#712), the build route inventory (#714) and a new authenticated route with a write-admission
exemption (#723). #711 and #715 are normal risk.

- **#723 misuse:** a signed-in non-admin may read only encoding state they can already read through
  the item route; the exemption must not let a write through, so the handler is read-only and the
  constant is tested in read-only mode for both routes.
- **#728 misuse:** a stale or forged cache entry must not authorize deletion. Identity comes from
  the file itself, strict consumers fail closed, and an untrusted entry can only cause a refusal.
- **#713:** a point read must not report `missing` for a failed read, or `live` from a manifest it
  did not just read.
- **#714:** an inventory from another snapshot must never reach a page; props carry it, nothing else.
- **#712:** all journey rows come from one snapshot; published locales come from one batch read.

## Scoped design gate

`CLAUDE.md` “Change Risk and Required Rigor” (High), “Git Workflow” and “Definition of Done”
require explicit human approval of high-risk changes, and #728 asks for owner approval before
merging. Only a pre-implementation human design pause is replaced here, by the owner's explicit
“Scoped authorization for AI design approval” in the #734 request, for this repository and the
eight issues above, to allow autonomous implementation. Impeccable is used in `optimize` mode for
#711 and #723, which has no design pause of its own. Risk: an AI reviewer may miss a race, a stale
reuse or a fail-open cleanup. Controls: independent high-effort review of this revision before any
code and of material revisions, equivalence and bounded-count tests, PostgreSQL integration and
real-browser verification, independent integrated review, required CI and an unmerged draft PR.
Expires at final PR handoff or abandonment. No policy change: owner approval before merge remains
required.

## Delivery and proof

Workers own disjoint files and do not edit `ARCHITECTURE.md`, `SECURITY.md`,
`docs/claude/project-status.md` or this spec; the integration owner updates them after the merges.
Each worker runs its affected Vitest suites, the tree's type check and, where PostgreSQL is
involved, the integration project against its own database. The integration owner then runs both
complete suites with PostgreSQL, `astro check`, a site build, the four-mode built contracts, the
Playwright smoke, and an authenticated browser journey over Posts bulk actions, Media upload
polling, Journeys and Settings backups against an isolated app built from the integration branch.
