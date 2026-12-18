# Reduce repeated work in the CMS, site builds and backup listings (#734)

Design D2.3 · `laboef1900/wanderlust-studio` · `dev` 641d9c2 · #711, #712, #713, #723, #714, #715, #728.

Routine actions must stop processing a whole collection when one item, one batch or one reusable
snapshot value is enough. Every child keeps its observable results: the same responses, ordering,
language-mode behavior, access rules and fail-closed cleanup. No schema, dump format, public
route, slug, copy or visual change is part of this epic. It adds one authenticated, read-only
admin route, `POST /media/status` (#723).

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
   alone. Source files have one owner each: `uploader/src/posts.ts` belongs to #713 (#712 reads the
   existing batch method and must not edit it), `uploader/src/server.ts` to #723, and
   `MapPage.astro` to #714 for prop forwarding only. #713 and #723 each add a required store method,
   so both may touch hand-written fakes in shared test files (`uploader/test/server.test.ts`, the
   publication and media suites). Each child edits only the hunks its own method needs; textual
   conflicts are resolved at the sequential merge, and a conflict that needs judgment goes back to
   the later child's worker.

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
- One deliberate difference: a malformed row of another story used to fail the whole read, so every
  single-story answer became `unavailable`. A point read does not see that row. The requested
  story's own answer is unchanged. While such a row exists, the Posts list and the summary (full
  read) can therefore show `unavailable` where the story's own read shows its state; each answer
  reflects its own read. A PostgreSQL test pins this.
- Proof: `publication.test.ts` compares `one(key)` with `from(await read(), key)` for present,
  absent, invalid and failing facts under `none`, `unknown` and `known` releases, and asserts the
  full fact read is not used by `one()`; `publication.integration.test.ts` compares point and
  aggregate answers on PostgreSQL across digest and locale outcomes and, through a recording pool,
  checks the statement text (`WHERE translation_key = $1`) and that only the requested pair's rows
  come back, not merely that the answers agree. A projection failure after a committed write still
  returns the acknowledgement.

### Media: status-only encoding poll (#723)

- New `POST /media/status` — `requireAuth`, `bodyLimit` 32 KiB, `Cache-Control: no-store`. The body
  is `{ keys }` with 1–100 distinct strings, each within the stored key length limit and free of
  NUL (PostgreSQL text cannot hold one, so no stored key has it); any other shape is 400. Response
  `{ items }` in request order, each `{ key, status, error, thumbSrc, fullSrc, variantBytes }` or
  `{ key, missing: true }`. The route is not rate-limited, like `/media/lookup`: it needs a
  session and does one bounded indexed read.
- One key never fails the batch. Every key is looked up by exact match in the one parameterized
  store read, as the item GET does today, and only a key with no row is answered
  `{ key, missing: true }`. The read never touches the filesystem, so it does not apply
  `assertSafeKey`: a stored row with an unsafe key keeps reporting its real status and stops being
  polled once it fails. The marker means "no such photo here". It is not the stored status
  `missing` that media-sync sets on a row whose files are gone; that status is reported in `status`.
- Accepted residual: a stored key longer than the length limit, or a batch of long non-ASCII keys
  that exceeds the body limit, still fails its whole chunk (400 or 413) until that row leaves
  `processing`. Only a restored or hand-edited row can have such a key. The encoder cannot address
  it and marks it failed, which ends the window.
- One store read backs it: `MediaStore.encodingStatus(keys)` in both stores. The handler must not
  call the usage corpus, the impact corpus, the publication projection, gallery-pending or the
  variant listing, and must not write.
- It is a read sent as POST, so it joins `/media/lookup` in one constant that both write-admission
  hooks in `server.ts` consult: polling keeps working while storage is read-only, as the item GET
  does today. `media-api.js` exempts the same two routes from its `canWrite` gate (session present
  and queue not paused), so a poll is still sent and still receives its 401 while the queue is
  paused, as a GET is today. Define the list once and share it the way `media-conditional.js` is
  shared; if that is not clean, keep one list per side and pin them equal with a test.
- The response carries no EXIF, GPS, uploader identity, usage or impact, so it needs no admin
  redaction and is identical for every signed-in user.
- `media-browser.js` polls all visible processing keys (plus a dirty open photo) in one request per
  round, chunked by 100. A status observation updates encoding facts only; it must not replace or
  reorder usage, impact or pending facts. The request goes through the same client path as other
  Media requests so 401, owner change, hidden-page pause, `poll.running` and the request-order checks
  behave as today.
- A `missing: true` answer never sets a status and is never counted as ready or failed. For a tile
  that is not open it changes nothing, which is what a 404 does today. For the open photo it starts
  the existing detail refresh, whose `GET /media/items/*` receives the real 404 and reports the
  panel unavailable as today.
- When the open photo leaves `processing`, the existing detail refresh still asks for `?versions=1`
  once.
- `GET /media/items/*` is unchanged for the detail panel.
- Preserved: typed metadata in an open form, focus, selection, scroll, the ready/failed
  announcement.
- Proof: the polling scenario in `media-browser-dom.test.ts` asserts one status request per round
  for several tiles, no item reads while the panel is closed, in-place tile updates, the ready flip,
  the single versions refresh, a `missing` answer for a closed and for an open photo, and a round
  that contains one absent key while the other tiles still update; `media-routes.test.ts` covers
  processing, ready, failed, stored-`missing` and absent keys, a stored row whose key fails
  `assertSafeKey` answered with its real status beside safe ones, malformed bodies, non-admin
  access, read-only storage (status and lookup answer, a real write gets 503), and spies proving no
  usage, impact or publication reads.

### Site build: one route and navigation inventory per content snapshot (#714)

- New pure module in `site/src/lib/` builds, from one set of collections, the validated
  `publicRoutes` inventory and a prepared navigation lookup per enabled locale. Each prepared item
  carries its href, label, external flag and whether it may ever be marked current: only `builtin`
  and `page` items may, a `path` or `external` item never is, exactly as `resolveNavigation` decides
  today. A locale that is not enabled gets empty slots, as today. `[...path].astro` builds the
  inventory once in `getStaticPaths`, from the same `getCollection`/`getEntry` reads, and passes the
  layout data through props next to `route`.
- `Base.astro` receives that prepared data and computes only the page-specific `current` flag: true
  when the item may be current and `normalizePublicPath(href)` equals
  `normalizePublicPath(Astro.url.pathname)`. It no longer reads the collections or calls
  `publicRoutes`. A page outside the dispatcher (`404.astro`) builds its own value once.
  `BasicPage.astro` takes its alternates from the same inventory instead of rebuilding routes.
- The value lives exactly as long as the `route` prop Astro already carries, so a new build or a
  development reload that re-runs `getStaticPaths` gets a new inventory. There is no module-level
  or cross-request memo.
- Preserved in all four language modes: slug collisions and reserved routes still throw from
  `assertPublicRoutes`, grandfathered story warnings still warn, missing or untranslated targets
  are still dropped, relative targets must still be emitted paths, labels and order are unchanged.
  Warnings are emitted once per inventory instead of once per page.
- Proof: unit tests port the expectations in `public-routes.test.ts` and
  `resolve-navigation.test.ts` to the new entry points and compare routes and active links with the
  current functions in all four modes, including a `path` item whose href equals the rendered page
  (not current) and the `stories` builtin on the home page (`/#stories`, current); two consecutive
  inventories with changed content and navigation show neither leaks into the other; a spy on the
  real module counts inventory constructions and route validations as rendered pages grow.
- The same bound is shown on the real render path: in a populated multi-page fixture build the
  warning counts do not grow with the number of pages. Expect one relative-target navigation
  warning per enabled locale per inventory and one grandfathered-story warning per inventory, with
  two inventories in a build (the dispatcher and `404.astro`); do not assert a literal one.
  `astro check`, `npm run build` and `npm run test:built-contracts` stay green.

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
- Reading is split in two stages. The I/O stage opens the file without following links, takes the
  identity with `fstat` on that descriptor, checks type and link count, then reads the bytes from
  the same descriptor. The decode stage gunzips, parses and validates those bytes. `readDump` stays
  the composition of both, with its current error messages, for restore and the CLI.
- A hit requires a path `lstat` that shows a regular, single-link, non-symlink file with exactly the
  recorded identity; this check runs on every call. Because the identity is taken before the bytes
  are read, a replacement during a read can only leave newer facts under an older identity, and the
  next call reads again. A hit never returns facts for content older than its identity.
- Two-second rule: the clock is read at the `fstat`, before the bytes are read, and a read is
  stored only when that reading is at least two seconds after the file's change time. A hit is
  then the identity check alone. This covers filesystems whose timestamps are too coarse to show a
  same-size rewrite in place, however long decoding takes. Reads repeat only inside that window,
  and a filesystem clock that runs ahead only causes more reads. The clock is injectable so tests
  stay deterministic.
- A new, replaced or touched file is read with the full validation, and a removed file's entry is
  dropped.
- A dump whose bytes were read and then failed the decode stage in a way that depends only on those
  bytes is remembered as **untrusted** for that identity, so an unchanged damaged dump is not
  decoded on every request. That covers a corrupt or truncated gzip stream, a JSON syntax error
  and any failure of the dump validator other than a `RangeError`. Any other decode failure, such
  as a failed allocation, and any failure in the I/O stage (open, stat, type or link count, read)
  is never remembered and is retried on the next call.
- Consumers: `listRouteArchives` is tolerant (an untrusted or unreadable dump contributes no
  archive, valid sets stay listed); the pin reader, `sweepOrphanRouteArchives` and `pruneBackups`
  are strict (any untrusted or unreadable retained dump throws `BackupError` before anything is
  deleted). `main.ts` creates one index for the `db` backup directory and gives it to the backup
  service and the pin reader. The index carries its directory, and every consumer refuses an
  index built for another directory before it reads or deletes anything.
- Without an index argument the exported functions behave as today: listing, sweep and prune read
  every dump on each call, and `createRouteManifestPinReader(dir)` keeps a private index of its own,
  since it already caches by identity today.
- Restore and the CLI keep the authoritative `readDump`; they never consult the index.
- Proof: `gpx-backup.test.ts` counts decodes on the real path (a pass-through spy on `gunzipSync`
  or on the read, never a test-only counter beside `readDump`) for two listings of an unchanged set
  (second listing after the two-second rule: zero), an added dump, a dump replaced under its name by
  rename or with a different size, a removed dump, an unreadable dump (retried every call) and a
  damaged dump (decoded once, never advertised, sweep and prune still throw and delete nothing);
  shared archives stay until their last referring dump is pruned; an empty directory decodes
  nothing; the index holds no tables. Further cases: undecodable bytes swapped in under a cached
  entry at the same and at a different size, a cached dump that becomes a hard link or a symlink,
  a transient failure that is retried, a validator failure of another error class, and an index
  built for another directory. In each, strict consumers throw and nothing is deleted.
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

## Rollback

Each child is one merge on the integration branch and is reverted alone. None of them persists,
migrates or reformats anything.

- **#723:** revert the route, the store method, the `READ_ONLY_POST_ROUTES` entry and both client
  files (`media-api.js`, `media-browser.js`) together. A client that still polls `/media/status`
  on a server without the route gets 404 every round and its tiles never update.
- **#714:** revert the dispatcher, `Base.astro` and the page components together. The published
  route set and the active navigation links of each language mode are the same before and after,
  so no URL moves in either direction.
- **#711, #712, #713, #715:** revert the merge; callers return to the full reads.
- **#728:** see its section.

## Scoped design gate

`CLAUDE.md` “Change Risk and Required Rigor” (High), “Git Workflow” and “Definition of Done”
require explicit human approval of high-risk changes, and #728 asks for owner approval before
merging. Only a pre-implementation human design pause is replaced here.

- **Waived rule:** the human design pause before implementation, for this repository and the
  eight issues above. Impeccable is used in `optimize` mode for #711 and #723, which has no
  design pause of its own.
- **Approver:** the repository owner, @laboef1900, in the task prompt of 2026-12-17 to the
  orchestrating agent for parent issue #734, section “Scoped authorization for AI design
  approval”. The prompt is not stored in the repository or the issue; this section and the
  description of PR #741 are the durable record.
- **Reason:** autonomous implementation of the specified changes.
- **Risk:** an AI reviewer may miss a race, a stale reuse or a fail-open cleanup.
- **Controls:** independent high-effort review of this design before any code and of material
  revisions, equivalence and bounded-count tests, PostgreSQL integration and real-browser
  verification, independent integrated review, required CI and an unmerged draft PR.
- **Expiry:** the final handoff of PR #741 or its abandonment, and 2026-12-31 at the latest. It
  authorizes nothing after that.
- **Not waived:** owner approval before merge. #712, #713, #714, #723 and #728 are high risk and
  each needs it.

**Independent decision.** Claude Opus 5.5 (high) blocked D1 (`599d1096`) on one finding: the
prepared navigation item did not say whether it may be current, so a manual relative link to the
rendered page would have gained `aria-current`. D2 carries that flag and adds the two equivalence
cases. D2 also settles the reviewer's non-blocking findings: the exact `missing` mapping and
per-key isolation for #723, the read stages, identity order, two-second rule and uncached defaults
for #728, proofs on the real render, decode and statement paths, shared test files at merge, the
`canWrite` wording and the source of this authorization. A first review attempt on GPT-6.3 Astra
ended on a provider usage limit before any finding and has no bearing on the decision.

The same reviewer **approved D2** (`08c67fdb`) with no blocking finding and four notes it asked to
be applied without another design round. D2.1 applies exactly those: #723 looks every key up by
exact match instead of filtering unsafe keys, so a stored row with an unsafe key behaves as today;
#728 measures the two-second rule from the clock reading at the `fstat`; #714 states the expected
warning counts per locale and per inventory and the empty navigation of a locale that is not
enabled.

**Integrated review.** Two independent reviews of the complete diff at `4a9a8af0` found no blocking
defect: Claude Fable 5.2 (high) as a supervised reviewer, and omp's `/review` of PR #741 run by
Claude Opus 5.5 (high) with eight file-scoped reviewers. Both found that a key containing NUL made
`POST /media/status` answer 500. D2.2 and the follow-up commits fix that and apply the other
accepted findings: only byte-dependent decode failures are remembered, the index is bound to its
directory and stores only settled reads, fail-closed and focus cases gained tests, over-pinned
assertions were loosened, and the documentation was corrected.

The Fable reviewer then re-reviewed `4a9a8af0..a6e1826e` and found no blocking defect, and the
design reviewer **approved D2.2** at `a6e1826e`. D2.3 applies their accepted notes: a validator
failure of any class except `RangeError` is remembered, the #713 difference has a PostgreSQL test
and its effect on the list is stated, the over-long-key residual of #723 is named, and the browser
journey no longer depends on timing margins. Later reviews are recorded in PR #741.

## Delivery and proof

Workers own disjoint files and do not edit `ARCHITECTURE.md`, `SECURITY.md`,
`docs/claude/project-status.md` or this spec; the integration owner updates them after the merges.
Each worker runs its affected Vitest suites, the tree's type check and, where PostgreSQL is
involved, the integration project against its own database. The integration owner then runs both
complete suites with PostgreSQL, `astro check`, a site build, the four-mode built contracts, the
Playwright smoke, and an authenticated browser journey over Posts bulk actions, Media upload
polling, Journeys and Settings backups against an isolated app built from the integration branch.
That journey is `uploader/e2e/repeated-work.spec.ts`; it runs in CI with the other browser checks.
