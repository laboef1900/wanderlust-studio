# #732 — Keep story data consistent through validation, translation and export

Design D3 (approved, conditions folded in), based on `dev` 641d9c2. One integration PR, `feature/issue-732-story-data-consistency` → `dev`.
Children: #705, #706, #725, #726, #707, #710 (all open, no nested sub-issues, no external
prerequisites). #705 and #726 are high risk under `CLAUDE.md` (publish gate; `images` map on the
body-HTML render path); the others are normal risk.

**Not changed by any child:** the `posts` columns and constraints, the dump format and version,
published snapshots, slugs and routes, authentication, rate limits, provider transports. No runtime
dependency is added. The site content schema gains one optional field (#710).

## Shared guardrails

1. An incomplete draft stays saveable: no child may turn a draft save that succeeds today into a
   refusal, except #706's impossible dates and a malformed or self-contradictory use of the two
   request fields #705 reserves. Nothing the editor itself can produce is refused.
2. Meaningful empty values survive: an explicit `''` image `alt`/`caption` override, a real `0`
   coordinate, a blank optional field. A successful save never discards a value the author changed.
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
* **Persisted dates are text end to end in the uploader.** Every working read of `posts.date` in
  `posts.ts` (pair, publish state, list, export and any other) takes PostgreSQL's own
  `to_char(date, 'YYYY-MM-DD')`, as `backup.ts` and `POST_SNAPSHOT_SQL` already do, instead of a
  driver-built local `Date`. The same ten characters therefore survive create → read → unchanged
  update → published snapshot in any server time zone, including a zone that skipped that civil
  day and years below 1000 (today `0099` reads back as `99-…`, which the next save refuses).
* The site half of the contract is #710's: the loader keeps the exact year and carries the
  authored text to the feed.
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
through HTTP on the pg store; omitted and blank dates still save. A refused update leaves the
stored pair, `updatedAt`, revision list and publication state untouched; a refused create leaves
no row. `0001-01-01`, `0004-02-29`, `0099-12-31`, `0100-01-01`, `0999-06-15` and `9999-12-31`
round-trip create → read → unchanged update in both stores and keep their text in the published
snapshot. With the uploader process in `Pacific/Apia`, `2011-12-30` survives pg create → read →
unchanged update → snapshot. `scheduledAt` with an impossible and a valid date prefix, and one
accepted non-prefix form.

## #705 — generated expedition details after reopening

`draftWithDefaults` fills NOT NULL columns a partial draft omits (`date` = save day,
`countryCode` = `XX`, `region` = `europe`, `coordinates` = `0/0`); the WXR importer writes the same
geography. The editor reloads those values into its inputs, its blank checks pass, it sends them
back as authored values, and `validateForPublish` (direct and bulk) accepts them.

A detail is **outstanding** until the author has affirmed a value for it. The four expedition
details are `date`, `countryCode`, `region`, `coordinates`.

### Provenance (server-owned, in the working `coordinates` JSON)

```json
{ "lat": 0, "lng": 0, "generated": { "v": 1, "details": ["countryCode", "region", "coordinates"] } }
```

* `details` is a subset of the four names, in the order above, independent of the point: real
  coordinates with an outstanding region carry `"details": ["region"]`. An empty set stores no
  `generated` key; an empty object is never written.
* The jsonb column, revisions, dumps and restores carry the object unchanged; no column, dump
  version or migration is needed. Readers that predate it ignore it. Other keys of the point are
  passed through as today; only `generated` is reserved and the server rewrites it on every save.
* Publishing requires that the stored point has **no** `generated` key, so a published snapshot
  (which copies the whole point) never contains one, protocol-shaped or not.

### Recognition rule (one implementation, shared by server and editor)

New dependency-free module `uploader/public/expedition-details.js` (+ `.d.ts`), consumed by
`posts.ts`, `wp-import.ts`, `preview.ts` and the editor like `stop-route.js`.
`outstandingDetails(stored)` for a stored pair or revision:

1. A valid `coordinates.generated` object is authoritative: its `details` are outstanding.
2. Without one, a row whose `countryCode` equals `XX` ignoring case is a pre-change generated row:
   `countryCode` is outstanding; `coordinates` when exactly `0/0`; `region` when `europe`. Date is
   never inferred.
3. `countryCode` equal to `XX` is always outstanding. `XX` is ISO 3166-1 user-assigned, never a
   country.
4. Anything else is authored.

Every row saved after this change with `XX` carries a `generated` object, so rule 2 identifies
pre-change rows only. The rule is never applied to a local payload (see Editor).

### Save transition (both stores, under the pair lock, in `draftWithDefaults`)

Inputs per detail: the payload value `v`; whether the payload names it in `shared.confirmedDetails`
(`c`); the existing stored value `s` and whether it is outstanding (`o`, by the rule above; false
with no existing pair); on create only, whether the payload's own `coordinates.generated.details`
names it (`m`). Coordinates compare by numeric `lat`/`lng` only, never by other keys or key order.
The cases are disjoint and evaluated in this order:

| # | Condition | Result |
| --- | --- | --- |
| 1 | `v` omitted or blank, or `countryCode` is `XX` | outstanding; stores `s` when `o`, else the generated default |
| 2 | `c` | authored `v` |
| 3 | update, `o`, and `v` equals `s` | **stays outstanding**, stores `s` — an indistinguishable resubmission (stale tab, `GET` → `PUT` echo, a client that never knew the marker) |
| 4 | create and `m` | outstanding, stores `v` — a copy of a pair that declares the value unaffirmed |
| 5 | otherwise | authored `v` |

* On update the stored state is authoritative: an echoed `coordinates.generated` is validated for
  shape and otherwise ignored, so a changed value under a stale echo is an authored edit (row 5)
  and a marked point is replaced simply by sending different coordinates.
* `shared.confirmedDetails` is a request-only array by which a current client affirms values the
  author chose, including one equal to a default (Europe, today's date, `0/0`). It is stripped
  before the shared fields are stored, returned or revisioned.
* Reserved-input validation, before any write, each a 400 naming the field: `confirmedDetails`
  not an array of distinct known names; a confirmed detail whose value is omitted, blank or `XX`;
  on create, a detail both confirmed and named in the echoed marker; `coordinates.generated` not
  exactly `{ v: 1, details: <subset> }`. The editor never sends any of these (see Editor); no
  stored row or client is known to use either name today. Draft-level value checks are unchanged
  (finite numbers); range checks remain publish-only.
* Stored result: the point keeps its other keys, takes the resulting `lat`/`lng` and the
  recomputed `generated` object, or none when nothing is outstanding.
* Importer: a typed input lets it omit geography without casts. It confirms the date it read from
  the export (never a blank one); geography stays outstanding. Its default merge reuses the stored
  shared fields (row 3 keeps provenance); `overwriteDrafts` rebuilds from the export under the
  same rules, so an imported date equal to a previously generated one becomes authored.

### Publish gate (server)

`validateForPublish` refuses a pair whose stored point carries a `generated` key or whose
`outstandingDetails` is non-empty, before its other checks, with a `PostError` naming the first
detail (`date required: choose the story's date`, `country code required: replace the placeholder
XX`, `region required: choose the story's region`, `coordinates required: set the story's map
position`). The direct route's preflight, the bulk route and both stores' `publish` (under their
locks, before any publication write) pass through it. The direct route's stale-token 409 still
precedes validation; otherwise direct publish answers 400. Bulk answers 200 with a per-key
failure, continues with the other keys and builds only when at least one key succeeded. A refusal
changes no status, token, snapshot, revision, export or build for that key.

* **Every row being published is checked.** PostgreSQL snapshots each requested, non-omitted
  locale row from its own columns, and a restore or the original stub import can leave the two
  rows of a pair unequal. The gate therefore examines every requested, non-omitted physical
  working row for `XX` and for an own `generated` key — at preflight and again under the pair
  lock before any publication write — not only the projected shared fields. A violation on the
  secondary row alone refuses the whole key atomically; retained snapshots of other stories are
  neither rewritten nor rejected.
* **A stray key has its own message.** The key check is an own-property check, not truthiness:
  `generated: null`, a malformed object or an empty detail list blocks publication although no
  detail is recognized as outstanding. That refusal is the fixed
  `expedition details need review: check them and save the draft again`. An ordinary editor save
  resubmits the numeric point, the server recomputes provenance and drops the stray key, and the
  retry publishes with the authored coordinates and other point keys intact. Nothing is cleaned up
  on `GET` or on Publish itself.

A story published before this change with `XX` stays live and untouched at the same URL; its next
publish requires completed details.

### Editor

The form keeps a set of **affirmed** details next to the inputs.

* Server pair or revision: an authored detail populates its input and is affirmed; an outstanding
  detail populates as blank and is not.
* The author changing a detail's input affirms it while the input holds a complete value (both
  coordinates present; a two-letter code other than `XX`), and un-affirms it otherwise.
* Payload: values as today (blank inputs omitted), plus `confirmedDetails` = the affirmed details
  whose value is present and complete. Typing `xx`, a single coordinate or nothing therefore
  saves as an ordinary incomplete draft, never as a refusal.
* Local recovery stash: it is the payload, so a stash written by this editor records
  `confirmedDetails` and restores inputs and affirmations exactly, including a deliberate Europe
  or `0/0` and `unfinished.coordinates`. A stash without the key predates this change: its values
  are restored visibly and never discarded, but a detail whose stashed value equals the stored
  value of a detail the server reports outstanding is restored **unaffirmed** — recovering prose
  is not consent to a map point. With no stored pair, or a different value, it is affirmed. An
  unaffirmed Region is the exception to "restored visibly": it is shown blank (correction 14).
* Live readiness (`tripGaps`, Publish gating and its confirmation) reports a detail as a gap when
  its input is blank, incomplete, `XX` or unaffirmed. The Expedition-details gaps and checklist
  jump targets therefore report the same set before and after a reload. An authored zero is not a
  gap. No new control or copy; an unaffirmed visible value is affirmed by re-entering it (a
  Region by choosing it, since it is never left visible while unaffirmed).
* Reopening without edits leaves the form clean and issues no save. An author's save still
  creates a revision and a new token as today and may record provenance on a pre-change row.
* Country-name lookup treats blank loaded inputs like a new draft's, affirms what it fills (the
  author chose the country), never overwrites authored values, and its reset keeps working.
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
* A client that predates the marker and changes a value to something other than the stored one
  authors it; that is its author's edit.

### Failure handling and rollback

Refusals are 400s (or per-key bulk failures) with field-specific messages; a refused operation
writes nothing. Rollback is a revert and is data-compatible but **not enforcement-compatible**: a
build without the gate can publish outstanding details and its editor rewrites the point without
the marker. Containment, in order:

1. Before exposing the older build, stop publishing: no direct or bulk publish for the whole
   rollback window.
2. Inventory working pairs irrespective of status (a published story with incomplete working
   edits keeps `status = 'published'`):
   `SELECT translation_key, locale, slug, status, updated_at FROM posts WHERE upper(country_code) = 'XX' OR coordinates ? 'generated'`.
3. After a gated build is active again, review every story in that inventory and every story
   saved or imported during the window (`updated_at` at or after its start) before publishing it,
   then lift the hold.

Tests — rule and transition: every row of both, in both stores, mixed-case `XX`, authored `0/0`,
`0/6.5`, `6.5/0`, extra point keys, numeric equality, idempotent exact echoes, an edited region
or date under a retained marker (authored), overlapping declarations and each reserved-input 400
with nothing written, no empty `generated` object, `confirmedDetails` absent from stored pairs,
responses and revisions. Server (memory and pg): title-only single-locale draft stores all four
details outstanding; complete locale fields without details → direct and bulk publish refused
with no mutation, fresh and stale tokens (409 precedence kept), all-refused and mixed batches;
confirmed details → publishes at the same URL; `JP` + real point + omitted region → refused for
region; reopened title-only draft + country committed, saved without region → refused; deliberate
Europe, today and `0/0` with confirmation publish; stale-tab payload, code-only correction of a
pre-change row, repeated saves; a stored non-protocol `generated` key blocks publish and is
replaced by the next save; revision round trip; an already-live `XX` story stays live and its
republish is refused until corrected; a published pair with incomplete working edits appears in
the rollback inventory query. Importer: default and overwrite modes, imported date authored
(including one equal to the previous default), blank date not confirmed, geography outstanding,
publish refused until geography is completed and confirmed. Dump → restore keeps the object.
Editor: blanks after reload and identical gaps before and after; clean untouched form; `xx` typed
→ Save succeeds → gap → still outstanding on reopen; one-sided coordinates save with unfinished
state kept; new stash with same-value choices restores affirmed; old stash (no key) loaded over a
marked `JP` story, unrelated edit, save → direct and bulk publish refused, then deliberate
completion publishes; pre-change `XX` stash with only the code edited; `0/0` + Europe typed
before a country; country-centre fill and reset; revision restore with locked slugs. Preview and
routing-country cases above. Fixtures that publish after completing a form supply and confirm
their details individually; shared fixtures are not blanket-confirmed.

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
* **The editor tracks six stages** — `flush`, `links`, `prepare`, `config`, `inference`,
  `validate` (today `links` also covers a failed gallery flush) — and separately whether a
  provider request was actually issued (none is for a story with no translatable slots).
* **Disclosure rule:** a message that says nothing was sent to a model is shown only while no
  provider request has been issued and the stage is before `inference`. No message claims that
  text was sent unless a request was issued.

  | Stage | Failure | Message |
  | --- | --- | --- |
  | `flush` | pending gallery edits could not be written | `translationSourceFailed` (existing) |
  | `links` | catalog request failed | `translationLinksFailed` (existing) |
  | `prepare` | `translation_links_invalid` | `translationLinksInvalid` (existing reload advice) |
  | `prepare` | `translation_invalid_input` | new `translationSourceInvalid` |
  | `validate` | any input-class code: `translation_invalid_input`, `translation_links_invalid`, `translation_input_limit`, `translation_details_invalid`, `translation_unsupported_source` | new `translationResultUnchecked` |

  `translationSourceInvalid` says the story could not be prepared, that title, excerpt, body or
  photo text may contain characters that cannot be processed such as invisible control
  characters, that nothing was sent to a model and that the draft is unchanged.
  `translationResultUnchecked` is neutral about sending: the result could not be checked, nothing
  was applied, there is no automatic retry. Both exist in DE and EN. Output-class codes at
  `validate` keep `translationIncomplete`. The `withLinks` presence test is removed; the
  distinction comes from the compiler's code.
* The #633 spec (§1, §4 and the error contract in §5) and `SECURITY.md` wording that lists the
  codes or the old rule are updated.
* Diagnostics stay code-only and unlogged. Preparation completes before `/ai-config` is read.
  "Manuscript unchanged" is relative to the author's own pending gallery edits, which the flush
  may already have settled; a refusal never undoes those or alters source to pass.

Tests — compiler: U+0085 in the body with a valid map, an empty map and no map →
`translation_invalid_input`; an invalid map (bad path, duplicate `from`, non-array, over the cap,
forbidden control in `from` and in `to`) → `translation_links_invalid`; invalid source or invalid
details plus invalid map → the source/details code; the existing assertion for a rejected map is
migrated. Route: both actions, status, code, `no-store`, JSON content type, body free of
submitted text, no store writes, existing no-log assertions kept. Editor: each table row; on
`flush`, `links` and `prepare` refusals zero `/ai-config` and provider requests; at `validate`,
a 400 after exactly one provider call, a 413 after one call, a details and an unsupported-source
rejection after one call, and a 400 for a zero-slot story with no provider call each show
`translationResultUnchecked`, apply nothing and do not retry; manuscript and dirty state
unchanged; DE and EN copy present.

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
  `SECURITY.md` sections describing the `images` map and the publish gate are reconfirmed or
  updated.

Failure handling: malformed values are still 400 at save and `translation_invalid_input` at
prepare; a failed normalization leaves source, target, revisions and snapshots intact. Rollback is
a revert; canonical maps written meanwhile are valid for older code.

Tests: save → reload → prepare for `null`, absent, `''` and non-empty `alt` and `caption`
independently, on an image the body references (inline and in a gallery, bare and
dimensions-only lines), with dimensions and `format: 'jpeg'` preserved; slots exist for the
non-empty value only; the validated target keeps `''`, adds no key the source lacked and survives
Apply and Undo in the editor; a stored legacy row holding `null` prepares, exports and reloads;
library fallback for absent text, a hidden occurrence caption and an explicit empty override stay
distinct and render as before; numeric, object and node-shaped text are still refused at save and
prepare; a wrong-origin image URL still does not render and still blocks publishing (it is not a
draft or prepare refusal); a page save with `null` text and with an absent map.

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
* A key-fact label whose **emitted** key text (after quoting and escaping) exceeds 1024
  characters is written with YAML explicit-key syntax, since an implicit key may not be longer;
  shorter labels keep today's bytes.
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
`...`, CRLF, U+0085 and U+2028; a multiline hero `alt`; key-fact labels that are multiline,
apostrophe-heavy (600 apostrophes) and at the 1024-character emitted boundary on both sides; a
stop name containing U+2028. In each case the next field parses to its source value and the
remainder after the closing delimiter equals the body exactly, including a body that contains its
own `---` line and the invalid-gallery case. A single-line fixture is byte-identical to the
current output.

## #710 — RSS publication dates

The loader builds `data.date` as local midnight of the authored day; `@astrojs/rss` serializes the
instant in UTC, so a build east of UTC emits the previous day.

* The loader projects the authored day as text: `rowToEntryInput` adds `dateText`
  (`YYYY-MM-DD`, taken verbatim from the snapshot's date text; for a driver `Date` input, its
  local components with a four-digit year). `site/src/content.config.ts` declares it as an
  optional string of that shape, so entries without it stay valid. No table, snapshot or dump
  changes.
* `feedDate(data)` in `site/src/lib/` returns midnight UTC of `dateText`, with the exact year for
  years below 100; without `dateText` it falls back to the local year, month and day of
  `data.date`. The feed endpoint uses it for `pubDate`, so two builds of the same content agree
  in every zone, including one that skipped that civil day.
* `parseRowDate` keeps the exact year for text below year 100. `data.date` and every page-side
  date format are otherwise unchanged; a page built in a zone that skipped the authored day keeps
  today's local-date behavior, which this epic does not alter.
* The item mapping moves to a pure function so links and order can be asserted without Astro.

Tests: in isolated effective zones (`UTC`, `Europe/Berlin`, `America/New_York`,
`Pacific/Kiritimati`), each proven to have applied, `2024-10-03` yields exactly
`Thu, 03 Oct 2024 00:00:00 GMT` through loader → `feedDate`, across both daylight-saving
transitions of each zone and a zone whose transition falls on local midnight; `Pacific/Apia`
`2011-12-30` yields `Fri, 30 Dec 2011 00:00:00 GMT`, equal to the UTC build; `0001-01-01`,
`0004-02-29`, `0099-12-31`, `0100-01-01`, `0999-06-15` and `9999-12-31` keep day and year through
loader → `isoDate` and → `feedDate`; the fallback path for an entry without `dateText`; actual
`@astrojs/rss` serialization for both locales and both locale path modes, with same-day ties,
links and order equal to `byLocale` + `pathOf`; existing entries without the field still validate.
The built-routes check asserts midnight-UTC `pubDate`s.

## Interactions

* #706 and #710 share the calendar contract: text in the uploader, text carried to the feed.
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

Independent reviewer for every revision: omp, `openai-codex/gpt-6.3-astra`, effort high.

**D1** (commit `b740133`, SHA-256 `8814c850fb711dbc7d56cf3b1cb08acf44d758da8f6e27a5d4520820a7c34af1`)
— blocked, five findings, all accepted: independent provenance for region (and date); a save
transition that resists stale clients; no blanking of typed local values and live readiness on
the shared rule; stage-accurate translation messages; a calendar contract beyond four-digit years.

**D2** (commit `90921a0`, SHA-256 `71faf7f9974dda8f5c2a546d2a18c87c19e40fa306682aad4a250eb2eeefc8d2`)
— blocked, six findings, all accepted in D3:

1. #705 — a pre-change local stash restored into the new editor would have confirmed generated
   values. D3 keeps an affirmed set in the form, records it in new stashes and restores matching
   outstanding values from old stashes unaffirmed.
2. #705 — the editor could trigger a save refusal by confirming `XX` or a half point. D3 confirms
   only complete affirmed values and strips the request field before storage.
3. #705 — an echoed marker could override an authored edit. D3 orders five disjoint transition
   cases with the stored state authoritative on update and numeric point equality.
4. #705 — the rollback inventory missed published pairs with incomplete working copies and saves
   during the window. D3 holds all publishing for the window and inventories every status.
5. #725 — stage alone misreported disclosure (zero-slot stories; other input codes after
   inference). D3 tracks whether a request was issued and uses neutral copy at `validate`.
6. #706/#710 — a recorded skipped-day limit contradicted the end-to-end promise. D3 reads
   persisted dates as text in the uploader and carries the authored day to the feed.

Non-blocking findings of both reviews (reader claims, preview and routing rules, observable
no-mutation tests, details-before-links ordering, validation before normalization, boundary of
the wrong-origin check, delimiter-accurate export tests, JSON line escapes, emitted key length,
importer overwrite mode and typed input, fixture migration without blanket confirmation, 409
precedence) are folded into the sections above.

**D3** (commit `a6f70b9`, SHA-256 `a21cc00c0600f18c61fb52c743c5d4f3f183d729590292479be40cc089803061`)
— **approved with conditions**: all six D2 blockers resolved; two clarifications of #705's publish
gate required before that task starts. Both are folded into "Publish gate (server)" above (every
physical row checked at preflight and under lock; fixed review-and-save guidance for a stray
`generated` key), with their tests: a clean primary and a requested secondary carrying only `XX`
or only a non-protocol key, direct and bulk on PostgreSQL, snapshots and token unchanged; a falsy
or malformed stored key through refusal → ordinary save → successful publish without losing
authored values. Implementation notes from that review that the text already implies: create
versus update is decided by pair existence under the lock; `confirmedDetails: []` is distinct
from an absent key, including on re-stash; the stash comparison captures the stored pair before
the restore replaces the baseline; the lookup affirms actual fills only, not reset or unchanged
loaded values; a provider request counts as issued only once the transport actually sends it;
date reads use an explicit text projection, including receipt and media reads; fresh image
entries are built without prototype-sensitive assignment; the feed keeps `byLocale` order.

## Integrated review corrections

Independent review of PR #742 at `6034cf5` (omp, `openai-codex/gpt-6.3-astra`, effort high)
requested changes. All findings are accepted as requirements of this design; none changes the data
model, the transition table or a published contract.

1. **#705 — an unaffirmed value is never sent as an ordinary value.** The editor omits an
   unaffirmed detail from `shared` and keeps it only in its local record. When the author rebases
   a recovered copy onto a newer stored pair, every unaffirmed detail adopts that pair's value and
   status (an authored stored value is shown and affirmed, an outstanding one is blank); a detail
   the author affirmed locally keeps the local value. Before this, "use my copy" could author a
   recovered `0/0` over another writer's point and publish it.
2. **#705 — the stray-key repair works from the editor.** When the resulting numeric point equals
   the stored point, the stored point's other keys are retained (payload keys of the same name
   win) and only `generated` is recomputed. A loaded pair whose point carries a non-protocol
   `generated` key permits an explicit Save of an otherwise clean form.
3. **#726 — a row a save does not write keeps its stored `images` map and body through the whole
   normalization pipeline**, gallery-fence normalization included, in posts and pages. Validation
   and gallery diagnostics still run for it.
4. **#705 — the conflict comparison describes a local version from its own affirmations**; the
   pre-change `XX` recognition applies to stored versions only.
5. **#725 — the issued-request flag is set at the transport boundary**, immediately before the
   provider fetch, so a refusal inside the transport before any fetch is not counted as sent.
6. The rollback-inventory test no longer depends on row order.

Re-review at `076d01e` (same reviewer) confirmed corrections 3–6 and found corrections 1 and 2
incomplete. Accepted:

7. **#705 — a recovery copy without `confirmedDetails` is trusted only against its own base.**
   The "different value → affirmed" rule holds only when the stored pair the editor compares with
   is the version the copy was based on (same base token). When the stored pair is newer, or the
   base is unknown, authorship cannot be established: every expedition detail of that copy is
   restored visibly but unaffirmed, so "use my copy" adopts the newer stored details and a
   recovered value replaces one only after the author enters it. A copy that records
   `confirmedDetails` keeps its explicit affirmations in every ordering.
8. **#705 — repair eligibility is the gate's own condition.** The pair read the editor loads
   carries a boolean `detailsRepair`, true exactly when the primary projection has no outstanding
   detail but the publish gate would refuse some requested physical row (a stray `generated` key
   of any shape, the valid empty list included, or a secondary row that alone is outstanding).
   It permits one explicit Save of a clean form, which rewrites both rows from the shared fields
   and clears the condition; a second clean Save is a no-op. Nothing is written on `GET` or on
   Publish, and no other row state is exposed. Each physical row whose numeric point is unchanged
   keeps its own other point keys.
9. **#705 — after reconciling a rebase, the country-lookup status and its centre action are
   refreshed** without filling a value or changing an affirmation.

Third review at `cf99687` confirmed corrections 7–9 and found two further cases. Accepted:

10. **#705 — an unavailable baseline is not a new story.** Only a story that has no stored pair
    because it was never saved lets a copy without `confirmedDetails` count its complete values
    as affirmed. For an existing story whose stored pair could not be read, such a copy's details
    stay visible, local and unaffirmed, and a later backup of the form never records
    confirmations the author did not make. **Invariant:** a detail enters the affirmed set only
    from an authored stored detail, the author's own change of that input (including the country
    lookup's fill that follows one), a recorded `confirmedDetails` list, or a copy compared
    against its own base or belonging to a never-saved story.
11. **#705 — a row's own point keys are overridden only by keys the request supplies.** For a
    physical row whose numeric point is unchanged, the stored row's other keys are merged with
    the extras the caller actually sent, then the resolved point and recomputed provenance are
    applied; the primary row's stored extras are never treated as request values for the other
    row. A moved point takes only the request's keys, as before.

Fourth review at `974b044` confirmed corrections 10 and 11 and the affirmation audit, and found
one caller that defeated 11. Accepted:

12. **#705 — the importer's default merge sends only the stored numbers of the point.** It reuses
    the stored shared fields but passes `coordinates` as `lat`/`lng` alone, so the primary row's
    other point keys are not turned into request values for the secondary row. Overwrite mode and
    explicit API overrides are unchanged.

Pre-merge review at `dee088e` (four independent slice reviewers) found no blocking defect.
Accepted:

13. **#705 — only a row without a provenance marker keeps the pre-change treatment of its date.**
    The draft-details summary withholds the date of a loaded `XX` row only when that row has no
    valid `generated` marker; a marker-bearing row's authored date follows the shared rule.
14. **#705 — an unaffirmed Region is restored blank.** A select cannot be re-entered with the
    option it already shows, so a local copy's Region that is complete but not affirmed is shown
    blank and affirmed by choosing it. This is the one exception to "restored visibly and never
    discarded". The value is never sent. It stays in the local record (`unfinished.details`) only
    while no stored pair is known, where a later restore on its own base can still match it
    against the stored pair (correction 18); with a stored pair known it has no remaining use and
    is dropped, so a blank Region never leaves the form reported as unfinished. Text, number and
    date inputs are unchanged.
15. **#705 — Publish gating is pinned in the editor tests** (button state, its click guard and
    the dialog's `confirmedDetails`), and the server contract runs in DE-only and EN-primary
    modes, through bulk publish, and with an omitted secondary row on PostgreSQL.
16. **#707 — JSON-valued front-matter lines escape the same characters as quoted scalars**
    (DEL, C1 controls, U+FEFF, U+FFFE/U+FFFF in addition to the line separators).
17. **#710 — the built-feed contract compares `pubDate` with the fixture's authored day.**

The reviewer's inspection of those fixes found one earlier case. Accepted:

18. **#705 — a copy on its own base that holds the stored pair's authored value holds that
    authored detail.** A local copy restored against the stored version it was based on affirms
    every detail whose restored value equals a detail the stored pair reports as authored,
    whatever its `confirmedDetails` list says. A list frozen as empty while the stored pair could
    not be read therefore no longer makes the next save omit, and the server reset, details that
    are stored as authored. Sending them back confirmed leaves the stored pair unchanged. This
    extends the invariant of correction 10 with one more origin of an affirmation. **Residual:**
    on that same path a restored value that differs from the stored authored value stays visible
    and unaffirmed, and readiness reports it missing; saving before re-entering it resets that
    stored detail to outstanding, as clearing the field would. A differing Region on that path is
    shown blank and not kept (correction 14), so readiness reports it missing but the save itself
    gives no "unfinished" notice. The previous value stays in the story's revisions.

Owner approval for the merge, including high-risk #705 and #726, was given on 2026-12-18.
