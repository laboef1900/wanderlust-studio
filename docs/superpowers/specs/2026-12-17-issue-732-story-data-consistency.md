# #732 — Keep story data consistent through validation, translation and export

Design D2, based on `dev` 641d9c2. One integration PR, `feature/issue-732-story-data-consistency` → `dev`.
Children: #705, #706, #725, #726, #707, #710 (all open, no nested sub-issues, no external
prerequisites). #705 and #726 are high risk under `CLAUDE.md` (publish gate; `images` map on the
body-HTML render path); the others are normal risk.

**Not changed by any child:** the `posts` columns and constraints, the dump format and version,
published snapshots, slugs and routes, authentication, rate limits, provider transports. No runtime
dependency is added.

## Shared guardrails

1. An incomplete draft stays saveable: no child may turn a draft save that succeeds today into a
   refusal, except #706's impossible dates and malformed use of the two request fields #705
   reserves.
2. Meaningful empty values survive: an explicit `''` image `alt`/`caption` override, a real `0`
   coordinate, a blank optional field.
3. Published routes are preserved: nothing rewrites a slug or a published snapshot, and no stored
   row is rewritten except by an author's own save.
4. A refused validation neither contacts a translation provider nor edits source text to pass.
5. Diagnostics this epic adds or changes, and all translation diagnostics, name what the author
   can correct and never echo field content. (Existing `imagesMapError` messages that quote an
   image key are unchanged.) Successful prepare/validate responses necessarily return text.

## #706 — impossible calendar dates

`validateDraft` accepts `shared.date` by shape plus `Date.parse`, which rolls `2025-02-29` into
March; PostgreSQL then fails the `date` column (sanitized 500) while the memory store accepts it.

* **Supported calendar:** `YYYY-MM-DD` naming a date that exists in the proleptic Gregorian
  calendar, year `0001`–`9999`. One pure exported predicate decides; no `Date.parse` leniency, no
  normalization.
* **The contract is end to end.** The same ten characters survive create → read → unchanged
  update → published snapshot → site loader → structured data and feed:
  * pg readback (`dateText` in `posts.ts`) pads the year to four digits; today `0099` reads back
    as `99-…`, which the next save refuses.
  * the site loader's `parseRowDate` and #710's feed helper build dates without JavaScript's
    two-digit-year remapping (`new Date(99, …)` and `Date.UTC(99, …)` mean 1999).
* `shared.scheduledAt` (stored, unconsumed, bound as `new Date(value)`, which silently rolls
  `2026-02-30T…` forward): when the string starts with `YYYY-MM-DD`, that date part MUST satisfy
  the predicate. Other accepted forms are unchanged.
* Refusal is a `PostError` naming the field → the existing 400 mapping. Shape failures keep
  `shared.date must be YYYY-MM-DD`; an impossible date reports
  `shared.date must be a real calendar date (YYYY-MM-DD)`.
* Both stores call `validateDraft` inside `upsertDraft` before any write and the route calls it
  before the store; the WXR importer goes through `upsertDraft`.

Tests: `2025-02-29`, `1900-02-29`, `2026-02-30`, `2026-04-31`, `0000-01-01` refused and
`2024-02-29`, `2000-02-29` accepted, on create and on update, through HTTP on the memory store and
through the pg store; omitted and blank dates still save. A refused update leaves the stored
pair, `updatedAt`, revision list and publication state untouched; a refused create leaves no row.
`0001-01-01`, `0004-02-29`, `0099-12-31`, `0100-01-01`, `0999-06-15` and `9999-12-31` round-trip
create → read → unchanged update in both stores and keep their text in the published snapshot.
`scheduledAt` with an impossible and a valid date prefix, and one accepted non-prefix form.

## #705 — generated expedition details after reopening

`draftWithDefaults` fills NOT NULL columns a partial draft omits (`date` = save day,
`countryCode` = `XX`, `region` = `europe`, `coordinates` = `0/0`); the WXR importer writes the same
geography. The editor reloads those values into its inputs, its blank checks pass, it sends them
back as authored values, and `validateForPublish` (direct and bulk) accepts them.

### Provenance (server-owned, in the working `coordinates` JSON)

The working row records which expedition details the server generated:

```json
{ "lat": 0, "lng": 0, "generated": { "v": 1, "details": ["countryCode", "region", "coordinates"] } }
```

* `details` is a subset of `date`, `countryCode`, `region`, `coordinates`, in that order. It is
  independent of the point: real coordinates with a generated region carry
  `"details": ["region"]`. An empty set stores no `generated` key at all.
* The jsonb column, revisions, dumps and restores carry the object unchanged; no column, dump
  version or migration is needed. Readers that predate it ignore it. Other keys of the object are
  passed through as today; only `generated` is reserved.
* Publishing requires an empty set, so a published snapshot never contains the key.

### Recognition rule (one implementation, shared by server and editor)

New dependency-free module `uploader/public/expedition-details.js` (+ `.d.ts`), consumed by
`posts.ts`, `wp-import.ts`, `preview.ts` and the editor like `stop-route.js`.
`outstandingDetails(shared, source)`:

1. A valid `coordinates.generated` object is authoritative: its `details` are outstanding.
2. Without one, and only for `source: 'stored'` (a server pair or revision), a row whose
   `countryCode` equals `XX` ignoring case is a pre-change generated row: `countryCode` is
   outstanding; `coordinates` when exactly `0/0`; `region` when `europe`. Date is never inferred.
3. `countryCode` equal to `XX` is always outstanding. `XX` is ISO 3166-1 user-assigned, never a
   country.
4. Anything else is authored. A local recovery stash or unfinished-field record (`source:
   'local'`) is never subject to rule 2: values it holds were typed, a missing value is simply
   blank, and a lone zero or `0/0` entered before a country is kept.

Every row saved after this change with `XX` carries a `generated` object, so rule 2 identifies
pre-change rows only.

### Save transition (both stores, under the pair lock, in `draftWithDefaults`)

For each detail, given the payload and the existing stored pair (if any):

| Payload | Result |
| --- | --- |
| omitted, blank, `countryCode` = `XX`, or listed in the payload's own `coordinates.generated.details` | outstanding. Keeps the existing stored value when that was already outstanding, otherwise the generated default. |
| supplied, existing detail outstanding, value equal to the stored value, and not named in `shared.confirmedDetails` | **stays outstanding** — an indistinguishable resubmission (stale tab, `GET` → `PUT` echo, a client that never knew the marker). |
| supplied otherwise (different value, or named in `confirmedDetails`, or no existing pair) | authored. |

* `shared.confirmedDetails` is a request-only array of detail names by which a current client
  affirms values the author chose, including one equal to a generated default (Europe, today's
  date, `0/0`). It is never stored. The editor sends it for every expedition detail whose input
  is non-blank, which is sound because it loads outstanding details as blanks.
* Reserved-input validation, before any write: `confirmedDetails` must be an array of known
  names, each supplied with a valid value, never `countryCode` = `XX`; `coordinates.generated`
  must be exactly `{ v: 1, details: <subset> }`, and when it lists `coordinates` the point must
  be `0/0`. Violations are 400s naming the field. These are the only new refusals of a draft
  save; no client or stored row is known to use either name today.
* The importer supplies the post date (authored) and omits geography (generated, recorded). Its
  re-import path, which reuses the stored shared fields, falls under the echo row.
* A new, explicitly supplied `0/0` with an authored country code is authored.

### Publish gate (server)

`validateForPublish` refuses a pair whose `outstandingDetails(shared, 'stored')` is non-empty,
before its other checks, with a `PostError` naming the first detail (`date required: choose the
story's date`, `country code required: replace the placeholder XX`, `region required: choose the
story's region`, `coordinates required: set the story's map position`). The direct route's
preflight, the bulk route and both stores' `publish` (under their locks, before any publication
write) pass through it. Direct publish answers 400; bulk answers 200 with a per-key failure,
continues with the other keys and builds only when at least one key succeeded. A refusal changes
no status, token, snapshot, revision, export or build for that key.

A story published before this change with `XX` stays live and untouched at the same URL; its next
publish requires completed details.

### Editor

* Loading a server pair or a revision populates outstanding details as blank inputs (date,
  country code, region, latitude, longitude). A recovered local draft restores exactly what it
  holds, including `unfinished.coordinates`.
* Blank inputs are omitted from the payload as today. Reopening without edits leaves the form
  clean and issues no save. An author's save still creates a revision and a new token as today,
  and may record provenance on a pre-change row.
* Live readiness (`tripGaps`, the Publish gating and its confirmation) uses the shared rule:
  `XX` typed into the country-code input is a gap, an authored zero is not. The Expedition-details
  gaps and their checklist jump targets therefore report the same set before and after a reload.
  No new control or copy.
* Country-name lookup treats blank loaded inputs like a new draft's and never overwrites authored
  values; its "use country centre" reset keeps working.
* `describeShared` and the draft-details summary take geography and marker-recorded dates from
  the shared rule; their existing treatment of a pre-change `XX` row's date is unchanged.
* The shared module is loaded by the real page and by the editor DOM test harness (which strips
  imports today); a browser check exercises the real load.

### Other readers

`preview.ts` hides coordinates by the shared rule instead of "any `0/0`". The memory store's
`routingCountries` compares `XX` case-insensitively like the pg store. The site reads frozen
snapshots only, accepts any two-letter code and strips unknown point keys; maps consume numbers.
The MDX export writes numbers only and is a reference copy, not a recovery source for provenance.

### Residual risk (recorded, not waived)

* Rows saved before this change with an authored country code carry no provenance: a generated
  `0/0`, `europe` or save-day date on them is indistinguishable from an authored one and is not
  guessed.
* A client that predates the marker and changes a value to something other than the stored
  default authors it; that is its author's edit.

### Failure handling and rollback

Refusals are 400s (or per-key bulk failures) with field-specific messages; a refused operation
writes nothing. Rollback is a revert and is data-compatible, but **not enforcement-compatible**:
a build without the gate can publish outstanding details, and its editor rewrites the point
without the marker. Containment for a rollback: list affected drafts first with
`SELECT translation_key, locale, slug FROM posts WHERE status = 'draft' AND (upper(country_code) = 'XX' OR coordinates ? 'generated')`,
hold direct and bulk publishing of those stories until a gated build is active again, and review
stories saved during the rollback window before publishing them.

Tests — rule: every row of the rule and of the transition table, mixed-case `XX`, authored `0/0`,
`0/6.5`, `6.5/0`, local-source values. Server (memory and pg): title-only single-locale draft
stores all four details as generated; complete locale fields without details → direct and bulk
publish refused with no mutation, fresh and stale tokens, all-refused and mixed batches; details
supplied with `confirmedDetails` → publishes at the same URL; `JP` + real point + omitted region
→ refused for region; reopened title-only draft + country committed, saved without region →
refused; deliberate Europe and deliberate `0/0` with confirmation publish; exact echo, stale-tab
payload (no marker, no confirmation), code-only correction of a pre-change row, repeated saves;
malformed reserved input → 400, nothing written; revision round trip; an already-live `XX` story
stays live and its republish is refused until corrected. Importer: real imported date authored,
geography generated, re-import keeps provenance. Dump → restore keeps the object. Editor: blanks
after reload and identical gaps before and after; clean untouched form; `xx` typed is a gap;
recovery keeps `0/0` + Europe typed before a country and a lone zero; country-centre fill and
reset; revision restore with locked slugs; payload carries `confirmedDetails` and no marker.
Preview and routing-country cases above.

## #725 — source rejection versus link-map rejection

`inputOf` reports a rejected source character and a rejected link map as the same
`translation_invalid_input`, and the editor maps that code to "reload the link targets" whenever
the request carried a `links` array — which it always does, empty included.

* New `TranslationErrorCode` `translation_links_invalid`, raised only by `linkMapOf` (shape,
  count, path grammar, duplicates, forbidden characters in `from`/`to`). HTTP 400, body
  `{ code, error }` like its siblings; 413/422 behavior is unchanged.
* `translation_invalid_input` keeps every other input rejection, including Fastify's own 400/415.
  Input validation is source-first: title, excerpt, body, images and `details` (moved ahead of
  `links`, keeping `translation_details_invalid` and the limit codes) are validated before the
  map. This ordering covers input validation only, not later Markdown analysis.
* **The editor tracks six stages**: `flush`, `links`, `prepare`, `config`, `inference`,
  `validate`. Today `links` also covers a failed gallery flush.

  | Stage | Failure | Message |
  | --- | --- | --- |
  | `flush` | pending gallery edits could not be written | `translationSourceFailed` (existing) |
  | `links` | catalog request failed | `translationLinksFailed` (existing) |
  | `prepare` | `translation_links_invalid` | `translationLinksInvalid` (existing reload advice) |
  | `prepare` | `translation_invalid_input` | new `translationSourceInvalid` |
  | `validate` | `translation_invalid_input` or `translation_links_invalid` | new `translationResultUnchecked` |

  `translationSourceInvalid` says the story could not be prepared, that title, excerpt, body or
  photo text may contain characters that cannot be processed such as invisible control
  characters, that nothing was sent to a model and that the draft is unchanged — true because it
  is only shown before `inference`. `translationResultUnchecked` says the result could not be
  checked, nothing was applied, the story text was sent to the model for this attempt and there is
  no automatic retry. Both exist in DE and EN. The `withLinks` presence test is removed; the
  distinction comes from the compiler's code. Any other message found asserting that nothing was
  sent while reachable after `inference` is reported, not silently changed.
* The #633 spec (§1, §4 and the error contract in §5) and `SECURITY.md` wording that lists the
  codes or the old rule are updated.
* Diagnostics stay code-only. Preparation completes before `/ai-config` is read.

Tests — compiler: U+0085 in the body with a valid map, an empty map and no map →
`translation_invalid_input`; an invalid map (bad path, duplicate `from`, non-array, over the cap,
forbidden control in `from` and in `to`) → `translation_links_invalid`; invalid source or invalid
details plus invalid map → the source/details code; the existing assertion for a rejected map is
migrated. Route: both actions, status, code, `no-store`, JSON content type, body free of
submitted text, no store writes. Editor: each table row; on `flush`, `links` and `prepare`
refusals zero `/ai-config` and provider requests; a `validate`-stage 400 after exactly one
provider call shows `translationResultUnchecked`, applies nothing and does not retry; manuscript
and dirty state unchanged throughout; DE and EN copy present.

## #726 — absent image text

`imagesMapError` accepts `alt: null` / `caption: null`, the stores persist them, and the
translation compiler sends any present key through a string-only validator.

* **One representation: the key is absent.** `null` and `undefined` mean absent at every boundary.
  `''` is an authored empty override and is preserved everywhere.
* Translation boundary (`inputOf`): after the entry's key allow-list and dimension checks, a
  nullish `alt`/`caption` is dropped from the normalized entry; it never reaches `text()`, never
  becomes a slot and never becomes the string `null`. Any other non-string still fails
  `translation_invalid_input`; invalid properties are never copied away before validation.
* Save normalization: validate first with the unchanged `imagesMapError`, then build a fresh
  canonical map (fresh entries; stored pairs, disabled-locale rows and pre-save revision
  snapshots are never mutated) with nullish `alt`/`caption` keys removed, through one helper in
  `body-content.ts` used by the posts draft chokepoint and the pages save path (absent or `null`
  page maps included). `normalizeGalleryFences` carries an existing value forward only when it is
  non-nullish. `imagesMapError` keeps accepting `null` so no save that works today is refused.
* Existing rows are not migrated. They are tolerated where read and converge on their author's
  next save. A published story whose working copy converges then differs from its snapshot until
  it is published again; that is the existing "draft differs" signal after a save and is expected.
* High-risk containment: the change only removes nullish keys. It adds no value to the map,
  loosens no validator, and leaves origin-equality URL checks, positive dimensions, `format`
  checks and the `String(value ?? '')` coercion on the post-sanitize path untouched.
  `SECURITY.md` sections describing the `images` map are reconfirmed or updated.

Failure handling: malformed values are still 400 at save and `translation_invalid_input` at
prepare; a failed normalization leaves source, target, revisions and snapshots intact. Rollback is
a revert; canonical maps written meanwhile are valid for older code.

Tests: save → reload → prepare for `null`, absent, `''` and non-empty `alt` and `caption`
independently, on an image the body references (inline and in a gallery, bare and
dimensions-only lines), with dimensions and `format: 'jpeg'` preserved; slots exist for the
non-empty value only; the validated target keeps `''`, adds no key the source lacked and survives
Apply and Undo in the editor; a stored legacy row holding `null` prepares, exports and reloads;
library fallback for absent text versus an explicit empty override renders as before; numeric,
object and node-shaped text and a wrong-origin URL are still refused; a page save with `null`
text and with an absent map.

## #707 — multiline metadata in exported MDX

`export.ts` writes strings as YAML single-quoted scalars. Literal line breaks inside one are
folded by YAML, and a line consisting of `---` ends the front matter for delimiter-based readers.

* One encoder replaces `q` for every quoted front-matter string (title, country, codes,
  identifiers, excerpt, image `src`/`alt`, route, key-fact labels and values): a value that a
  single-quoted scalar carries losslessly on one line keeps today's exact bytes; a value
  containing a line break (`\n`, `\r`, U+0085, U+2028, U+2029), another C0/C1 control, U+FEFF or
  an unpaired surrogate is written as a double-quoted scalar on one physical line, escaping
  double quotes, backslashes and those characters (a literal backslash-n stays distinct from a
  newline).
* A key-fact label that is not single-quoted-safe or exceeds 1000 characters is written with
  YAML explicit-key syntax, since implicit keys are limited to 1024 characters.
* The JSON lines (`stops`, `track`, `stopRoute`) escape U+0085, U+2028 and U+2029 as `\u` escapes
  so every line break in the front matter is one this exporter wrote. `date` stays bare.
* The Markdown body, its trimming rule and the invalid-gallery whitespace exception are untouched.
* Tests split the first front-matter block the way a delimiter reader does and parse it with
  `yaml` 2.9.1 — the parser behind Astro's front-matter reader, already in
  `site/package-lock.json` — added to `uploader` as an exact-pinned devDependency (third-party
  inventory regenerated by the repository script). No runtime use.

Tests: for both locales, extract the first bounded block from the real artifact, parse and compare
an excerpt with two lines, blank lines, apostrophes, double quotes and backslashes, a literal
backslash-n, a standalone `---` followed by an injected-looking `title:` line, a standalone
`...`, CRLF, U+0085 and U+2028; a multiline hero `alt`; a long multiline key-fact label; a stop
name containing U+2028. In each case the next field parses to its source value and the remainder
after the closing delimiter equals the body exactly, including a body that contains its own `---`
line and the invalid-gallery case. A single-line fixture is byte-identical to the current output.

## #710 — RSS publication dates

The loader builds `data.date` as local midnight of the authored day; `@astrojs/rss` serializes the
instant in UTC, so a build east of UTC emits the previous day.

* `feedDate(date)` in `site/src/lib/` returns midnight UTC of the date's **local** year, month and
  day — the convention `seo.ts` `isoDate` uses for `datePublished` — with the exact year for
  years below 100. The feed endpoint uses it for `pubDate`. Page-side date formats are unchanged.
* `parseRowDate` keeps the exact year for snapshot text below year 100 (see #706).
* The item mapping moves to a pure function so links and order can be asserted without Astro.
* **Recorded limit:** the feed follows the same local calendar day as the story page and its
  structured data. In a build zone that skipped a civil day (e.g. `Pacific/Apia`, 2011-12-30),
  local midnight of that day does not exist and all three show the adjacent day together.
  Removing that needs the authored text in the content schema, which this epic does not change.

Tests: in isolated effective zones (`UTC`, `Europe/Berlin`, `America/New_York`,
`Pacific/Kiritimati`), each proven to have applied, `2024-10-03` yields exactly
`Thu, 03 Oct 2024 00:00:00 GMT` for both loader inputs (snapshot text and a pg local-midnight
`Date`), across both daylight-saving transitions of each zone and a zone whose transition falls
on local midnight; `0001-01-01`, `0004-02-29`, `0099-12-31`, `0100-01-01` and `9999-12-31` keep
their day and year through loader → `isoDate` → `feedDate`; actual `@astrojs/rss` serialization
for both locales and both locale path modes, with same-day ties, links and order equal to
`byLocale` + `pathOf`; the skipped-day limit is pinned by a test. The built-routes check asserts
midnight-UTC `pubDate`s.

## Interactions

* #706 and #710 share the calendar contract above; each owns its tree (`posts.ts` readback;
  loader and feed).
* #725 → #726 share `inputOf`; after both, a `null` caption prepares, and a control character
  reports `translation_invalid_input` with the new copy.
* #726 and #705 both touch `fillLocale`/`draftWithDefaults`; canonical images and detail
  provenance are independent parts of the same normalized pair. Both can make a saved working
  copy differ from its published snapshot, as any save can.
* #707 exports whatever is stored: numeric coordinates without provenance.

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

## Design history

**D1** (commit `b740133`, SHA-256 `8814c850fb711dbc7d56cf3b1cb08acf44d758da8f6e27a5d4520820a7c34af1`)
was blocked by independent review (omp, `openai-codex/gpt-6.3-astra`, effort high) with five
blocking findings, all accepted in D2:

1. #705 — a generated region could publish once a country code was authored. D2 records
   provenance for all four details, independent of the point.
2. #705 — a stale tab or lossy client could launder a generated value. D2 adds the save
   transition under the pair lock and the affirmative `confirmedDetails`.
3. #705 — load-time blanking could discard typed values, and live readiness accepted `XX`. D2
   limits the pre-change signature to stored rows and puts live readiness on the shared rule.
4. #725 — "nothing was sent" could be shown after inference. D2 makes the message stage-accurate.
5. #706/#710 — years below 1000 did not survive the pipeline. D2 makes the calendar contract end
   to end and records the skipped-civil-day limit.

Its non-blocking findings (reader claims, preview and routing rules, observable no-mutation tests,
details-before-links ordering, validation-before-normalization, delimiter-accurate export tests,
JSON line escapes, long key-fact labels, rollback containment) are folded into the sections above.
