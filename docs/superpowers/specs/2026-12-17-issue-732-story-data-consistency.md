# #732 — Keep story data consistent through validation, translation and export

Design D1, based on `dev` 641d9c2. One integration PR, `feature/issue-732-story-data-consistency` → `dev`.
Children: #705, #706, #725, #726, #707, #710 (all open, no nested sub-issues, no external
prerequisites). #705 and #726 are high risk under `CLAUDE.md` (publish gate; `images` map on the
body-HTML render path); the others are normal risk.

**Not changed by any child:** the `posts` schema and constraints, the dump format and version,
published snapshots, slugs and routes, authentication, rate limits, provider transports. No runtime
dependency is added.

## Shared guardrails

1. An incomplete draft stays saveable: no child may turn a draft save that succeeds today into a
   refusal, except #706's impossible dates.
2. Meaningful empty values survive: an explicit `''` image `alt`/`caption` override, a real `0`
   coordinate, a blank optional field.
3. Published routes are preserved: nothing rewrites a slug, a stored row or a published snapshot.
4. A refused validation neither contacts a translation provider nor edits source text to pass.
5. Errors name what the author can correct and never echo field content.

## #706 — impossible calendar dates

`validateDraft` accepts `shared.date` by shape plus `Date.parse`, which rolls `2025-02-29` into
March; PostgreSQL then fails the `date` column (sanitized 500) while the memory store accepts it.

* `shared.date`, when present and non-empty, MUST be `YYYY-MM-DD` naming a date that exists in the
  proleptic Gregorian calendar with year `0001`–`9999` (the range the four-digit form and the
  PostgreSQL `date` text input share; year `0000` does not exist there). One pure exported
  predicate decides; no `Date.parse` leniency, no normalization.
* `shared.scheduledAt` (stored, unconsumed, bound as `new Date(value)`, which silently rolls
  `2026-02-30T…` forward): when the string starts with `YYYY-MM-DD`, that date part MUST satisfy
  the same predicate. Other accepted forms are unchanged.
* Refusal is a `PostError` naming the field → the existing 400 mapping. Shape failures keep
  `shared.date must be YYYY-MM-DD`; an impossible date reports
  `shared.date must be a real calendar date (YYYY-MM-DD)`.
* Both stores already call `validateDraft` inside `upsertDraft` before any write, and the route
  calls it before the store; the WXR importer goes through `upsertDraft`. Identity of behavior
  across stores therefore follows from the single predicate; tests prove it for both.

Tests: `2025-02-29`, `1900-02-29`, `2026-02-30`, `2026-04-31`, `0000-01-01` refused and
`2024-02-29`, `2000-02-29` accepted, on create and on update, through HTTP on the memory store and
through the pg store (integration). A refused update leaves the stored pair, `updatedAt`, revision
list and publication state untouched; a refused create leaves no row.

## #705 — placeholder geography after reopening

`draftWithDefaults` fills NOT NULL columns a partial draft omits (`date` = save day,
`countryCode` = `XX`, `region` = `europe`, `coordinates` = `0/0`); the WXR importer writes the same
geography. The editor reloads those values into its inputs, its blank checks pass, it sends them
back as authored values, and `validateForPublish` (direct and bulk) accepts them.

### Recognition rule (one implementation, shared by server and editor)

New dependency-free module `uploader/public/expedition-placeholders.js` (+ `.d.ts`), consumed by
`posts.ts`, `wp-import.ts` and the editor like `stop-route.js`. `outstandingDetails(shared)`
returns the subset of `countryCode`, `region`, `coordinates` that is generated, not authored:

| Detail | Outstanding when |
| --- | --- |
| `countryCode` | missing, or equal to `XX` ignoring case. `XX` is ISO 3166-1 user-assigned, never a country, and is what both generators write. |
| `coordinates` | missing; or carrying `placeholder: true` (every generated point from now on); or exactly `0/0` while `countryCode` is outstanding (the pair both generators wrote before this change). |
| `region` | missing; or `europe` while `countryCode` is outstanding. |

`0/0` with an authored country code and no marker is an authored point. A coordinate with one zero
component is never special. Date is never inferred, and neither date nor region is judged alone.

### Stored representation

* Generated coordinates are stored as `{ "lat": 0, "lng": 0, "placeholder": true }`. Every existing
  reader keeps numeric `lat`/`lng`; the jsonb column, revisions, dumps and restores carry the
  marker without a schema or dump-format change; code that predates it ignores it.
* `PostShared.coordinates` gains `placeholder?: true`. Authored coordinates are stored as
  `{ lat, lng }` only.
* `validateDraft`: `coordinates.placeholder`, when present, MUST be `true` with `lat` and `lng`
  both `0` (the stored value echoed back) — anything else is a 400 naming the field. A payload
  that echoes the placeholder is treated like one that omits coordinates, so a client that
  round-trips `GET` → `PUT` cannot promote a placeholder to an authored point.
* The importer writes the shared placeholder constants, marker included.
* No migration and no backfill: existing and imported drafts are recognized at read time by the
  table above. Published snapshots are never rewritten.

### Publish gate (server)

`validateForPublish` refuses a pair whose `outstandingDetails` is non-empty, before its other
checks, with a `PostError` naming the detail (`country code required: replace the placeholder XX`,
`coordinates required: set the story's map position`). The direct route, the bulk route and both
stores' `publish` all pass through it, so each refuses identically; bulk reports the refusal per
key and continues. Explicit `0/0` with an authored country code publishes.

A story published before this change with `XX` stays live and untouched; its next publish requires
completed geography.

### Editor

* On load (server pair, revision, recovered draft) the outstanding details populate as blank
  inputs: country code, region, latitude and longitude. Date is shown as stored.
* Blank inputs are omitted from the payload exactly as today, so the server regenerates the
  placeholders; reopening and saving without edits changes nothing stored and does not dirty the
  form.
* Readiness needs no new control: the existing Expedition-details gaps (`country code`, `region`,
  `coordinates`), their checklist jump targets and the Publish gating report the blanks exactly as
  the same form did before the reload. Country-name lookup may fill the blank code and coordinates
  as it does for a new draft (it never overwrites loaded values, which is why `XX` used to stick).
* `describeShared` and the draft-details summary use the shared rule instead of their inline `XX`
  checks.

### Residual risk (recorded, not waived)

* Drafts saved before this change with an authored country code and generated `0/0` carry no
  marker and are indistinguishable from a deliberate `0°, 0°`.
* Region and date have no in-band marker. Once a draft has an authored country code, a generated
  `europe` or save-day date reloads as a selected value. The issue forbids inferring either alone;
  tracking them needs a `posts` column and a dump-version bump, which this epic does not make.

### Failure handling and rollback

Refusals are 400s with field-specific messages; nothing is written on refusal. Rollback is a
revert of the change: stored markers are inert for older code, no data migration exists to undo,
and no published URL or snapshot is touched in either direction.

Tests: title-only draft save → reload shows the three blanks and the same gaps as before reload;
complete locale fields without geography → direct and bulk publish refused (memory and pg);
complete geography → publish succeeds; WXR-imported placeholder draft refused then publishable
after completion; explicit `0/0` and `0/6.5` with an authored code publish; placeholder echo
round-trip keeps the marker; `placeholder` with non-zero coordinates or a non-`true` value is a
400; a legacy row (`XX`, `0/0`, no marker) is recognized; real code + omitted coordinates stores
the marker and blocks publish; the reloaded untouched form is not dirty.

## #725 — source rejection versus link-map rejection

`inputOf` reports a rejected source character and a rejected link map as the same
`translation_invalid_input`, and the editor maps that code to "reload the link targets" whenever
the request carried a `links` array — which it always does, empty included.

* New `TranslationErrorCode` `translation_links_invalid`, raised only by `linkMapOf` (shape,
  count, path grammar, duplicates, forbidden characters in `from`/`to`). HTTP 400, body
  `{ code, error }` like its siblings.
* `translation_invalid_input` keeps every other input rejection, including Fastify's own 400/415.
  Source fields are validated before `links`; when both are invalid the source code is reported.
* Editor `errorMessage`: `translation_links_invalid` → `translationLinksInvalid` (reload advice,
  unchanged copy); `translation_invalid_input` → new `translationSourceInvalid` (DE/EN in
  `ui.ts`), which says the story could not be prepared, that title, excerpt, body or photo text
  may contain characters that cannot be processed such as invisible control characters, that
  nothing was sent to a model and the draft is unchanged. Stage `links` (catalog transport
  failure) keeps `translationLinksFailed`. The `withLinks` presence test is removed.
* The #633 spec's error contract (§5) and any `SECURITY.md` wording that lists the codes are
  updated to this rule.
* Diagnostics stay code-only: no field content, offsets or paths in responses, logs or copy.
  Validation still completes before `/ai-config` is read; no provider request is issued.

Tests — compiler: U+0085 in the body with a valid map, an empty map and no map →
`translation_invalid_input`; an invalid map (bad path, duplicate `from`, non-array, over the cap)
→ `translation_links_invalid`; both invalid → source. Route: status, code and a body free of
source text for each. Editor: each case shows its own message, the manuscript and dirty state are
unchanged, no provider or `/ai-config` request follows, and a failed catalog fetch still shows
`translationLinksFailed`.

## #726 — absent image text

`imagesMapError` accepts `alt: null` / `caption: null`, the stores persist them, and the
translation compiler sends any present key through a string-only validator.

* **One representation: the key is absent.** `null` and `undefined` mean absent at every boundary.
  `''` is an authored empty override and is preserved everywhere.
* Translation boundary (`inputOf`): a nullish `alt`/`caption` is dropped from the normalized
  entry; it never reaches `text()`, never becomes a slot and never becomes the string `null`. Any
  other non-string still fails `translation_invalid_input`. Width, height and `format` rules are
  unchanged.
* Save normalization: the posts draft chokepoint (`fillLocale`) and the pages save path store a
  canonical map with nullish `alt`/`caption` keys removed, through one helper in
  `body-content.ts`; `normalizeGalleryFences` carries an existing value forward only when it is
  non-nullish. `imagesMapError` keeps accepting `null` on input so no save that works today is
  refused.
* Existing rows are not migrated. They are tolerated where read (compiler; export and site already
  use `!= null` / `??`) and converge on their next save. Any consumer found coercing a nullish
  value with `String()` or a template is fixed in the same change.
* High-risk containment: the change only removes nullish keys. It adds no value to the map, loosens
  no validator, and leaves the post-sanitize gallery guards and the URL allow-list untouched.

Failure handling: malformed values are still 400 at save and `translation_invalid_input` at
prepare. Rollback is a revert; canonical maps written meanwhile are valid for older code.

Tests: save → reload → prepare for `null`, absent, `''` and non-empty `alt` and `caption`
(independently), with dimensions and `format` preserved; the prepared slots and the validated
target contain text for the non-empty value only, keep `''` as `''`, and add no key the source
lacked; a stored legacy row holding `null` prepares; numeric/object text is still refused at both
boundaries; a page save drops nullish keys.

## #707 — multiline metadata in exported MDX

`export.ts` writes every string as a YAML single-quoted scalar. Literal line breaks inside one are
folded by YAML, and a line consisting of `---` ends the front matter for delimiter-based readers.

* One encoder replaces `q`: a value that a single-quoted scalar carries losslessly on one line
  keeps today's exact bytes (existing exports do not change); a value containing a line break
  (`\n`, `\r`, U+0085, U+2028, U+2029), another C0/C1 control, U+FEFF or an unpaired surrogate is
  written as a YAML double-quoted scalar with escapes, on one physical line.
* It applies to every front-matter string (title, country, excerpt, image `src`/`alt`, route, key
  fact labels and values, identifiers). The Markdown body and its trimming rule are untouched.
* Tests parse the exported document with `yaml` 2.9.1 — the parser Astro's front-matter reader
  uses, already in `site/package-lock.json` — added to `uploader` as an exact-pinned
  devDependency (third-party inventory regenerated by the repository script). No runtime use.

Tests: for both locales, parse-and-compare an excerpt with two lines, with blank lines, with
apostrophes, with a standalone `---` and a standalone `...`, with CRLF, and a multiline key fact;
the next field (`heroImage`) and the body are asserted as well; the document contains exactly one
closing delimiter line; a single-line fixture is byte-identical to the current output.

## #710 — RSS publication dates

The loader builds `data.date` as local midnight of the authored day; `@astrojs/rss` serializes the
instant in UTC, so a build east of UTC emits the previous day.

* `feedDate(date)` in `site/src/lib/` returns midnight UTC of the date's **local** year, month and
  day — the same convention `seo.ts` `isoDate` uses for `datePublished`. The feed endpoint uses
  it for `pubDate`. The loader, `data.date` and every page-side date format are unchanged.
* The item mapping moves to a pure function so links and order can be asserted without Astro.

Tests: under `UTC`, `Europe/Berlin`, `America/New_York` and a UTC+14 zone, with a check that the
zone actually applied, `2024-10-03` yields exactly `Thu, 03 Oct 2024 00:00:00 GMT` for both loader
inputs (snapshot text and a pg local-midnight `Date`), across daylight-saving boundaries in both
directions, for both locales; rendered through `@astrojs/rss`; item links and order equal
`byLocale` + `pathOf`. The built-routes check asserts midnight-UTC `pubDate`s.

## Interactions

* #706 → #705 share `posts.ts` validation; #705 builds on #706's predicate placement.
* #725 → #726 share `inputOf`; after both, a `null` caption prepares, and a control character
  reports `translation_invalid_input` with the new copy.
* #726 and #705 both touch `fillLocale`/`draftWithDefaults`; canonical images and placeholder
  geography are independent fields of the same normalized pair.
* #707 exports whatever is stored, placeholder coordinates included (numeric `0/0`, as today).

## Delivery

Serial lane in the integration worktree (shared `posts.ts`, `editor.html`, `server.test.ts`,
`editor-dom.test.ts`): #706 → #725 → #726 → #705. Parallel lanes in child worktrees with disjoint
files: #707, #710. The integration owner alone edits this spec and
`docs/claude/project-status.md`. Each task is accepted only after its diff and affected suites are
checked on the integration branch; the next serial task starts from that revision.

Verification on the integrated branch: `tsc --noEmit` and the full uploader suite with
`TEST_DATABASE_URL` (PostgreSQL 18), site Vitest, `astro check`, a full site build with built-route
and four-mode contract checks, then a browser journey against the running app and database:
title-only draft → reload → gaps → completion → publish; translation preparation with a rejected
character, a `null` caption and a rejected map; MDX export of a multiline excerpt; feed dates under
three time zones.

## Scoped design-approval exception

* **Waived rule:** the design-stage human approval pause for high-risk changes — `CLAUDE.md`
  "Change Risk and Required Rigor" (High: "Explicit human approval") and `docs/claude/project-reference.md`
  §1 as applied before implementation, plus Impeccable `reference/shape.md` "Confirm and stop".
* **Applies to:** laboef1900/wanderlust-studio #732, #705, #706, #725, #726, #707, #710 only.
* **Replaced by:** approval of this design by an independent AI reviewer that did not author it,
  recorded below with model, effort and the reviewed revision.
* **Reason:** explicit owner authorization in the delivery brief of 2026-12-17.
* **Risk:** a design flaw passes without owner review before code exists.
* **Compensating controls:** independent design review, independent review of the integrated
  diff, full local and CI verification, and a PR that stays unmerged.
* **Not waived:** branch protection, required CI, and the owner approval #705 and #726 require
  before merging.
* **Expiry:** final PR handoff or abandonment.
