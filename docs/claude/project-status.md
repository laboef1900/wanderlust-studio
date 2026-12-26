# Project Status

Moved verbatim from `CLAUDE.md`. Paths are relative to the repository root. Add new status entries here.

## Project Status and Remaining Phases

- **Reader spam protection (2026-12-26):** Signed single-use forms, local rules and
  optional server-side Comment check. Spam is recoverable for 30 days and only admins
  approve comments. Rebuild the site once at rollout. [Security and recovery](../superpowers/specs/2026-12-26-comment-spam.md).

- **Optional reader statistics (2026-12-26):** Admin-only Statistics, daily CSV and seven-day
  Desk summary. Tracking starts off. Rebuild once after upgrade; country reporting needs a
  local MMDB. [Collection, retention and rollback](../superpowers/specs/2026-12-26-private-statistics.md).

- **Per-language Google titles (2026-12-26):** Story details previews the optional search
  title, permalink and excerpt. Quick checks flag length and same-language duplicates.
  The article title stays on the page, in feeds and in social previews. Database backups
  now use v16; existing posts and older dumps have no override.

- **Photo-backed AI story drafting (2026-12-25):** Extended **Draft with AI** with an optional
  Media folder picker (full pagination, `status='ready'` filter, thumbnail selection, `header-*`
  title-image offer, EXIF → filename-date → folder-order sorting) plus **Add photos with AI**
  (Mode 2 for non-empty stories, verifying byte-for-byte preservation of existing text).
  Browser-direct vision batching (`<= 640 px` variants, non-vision detection, partial-batch
  retry, cancel, pre-flight photo/provider/cost confirmation with live OpenRouter `/models`
  pricing) caches per-photo results in `media_photo_analysis` (`/media/photo-analysis/lookup` &
  `/store`, cleared on restore). Structured ID-only output (`P001`…) is validated and compiled
  server-side (`/posts/draft/segments`, `/posts/draft/compile`) into canonical Markdown
  (`#captions: hidden`), both DE and EN `images` maps, categorized unused lists, contradiction
  warnings, and a sandboxed live rendered preview. Without a folder, drafting is unchanged.
  **Rollback:** revert the `feature/ai-photo-drafting` branch (`media_photo_analysis` is an
  additive operational cache table safe to drop or ignore).

- **Journey AI assist (#763, v0.31.0, 2026-12-24):** The journey editor adds browser-direct
  **Generate** (title and plain-text introduction from up to 50 ordered assigned story
  summaries, reusing `/ai-config?purpose=drafting` with no images, URLs, coordinates or EXIF
  sent) and bilingual **Translate** (title, intro and hero alt via
  `/ai-config?purpose=translation`, copying hero image and framing locally, with **Undo
  translation**). Both validate strict JSON against journey caps and bidi/control/HTML guards,
  require explicit replace consent when target fields are non-empty, and never auto-save or
  publish. No schema, secret, or server inference route changes. **Rollback:** revert PR #763.

- **Public travel journal V3 (#750, v0.30.0, 2026-12-19):** Homepage adds a localized
  featured journey preview (`JourneyCards` with route connectors), an author introduction
  drawn from the edited localized About page and identity fields, and a progressive
  `StoryFeed` (2 initial + batches of 3 via `IntersectionObserver` with keyboard Load more
  and full static HTML without JS). Stories automatically choose `itinerary` (≥2 visible
  stops, excluding `via`), `essay` (≥2 authored `.jgal` galleries), or `journal` layouts;
  member stories show a top journey context bar and suppress duplicate adjacent links in
  `StoryPagination`. No URL, schema, or snapshot changes.
  [Contract](../superpowers/specs/2026-12-19-journal-v3.md) ·
  [Plan](../superpowers/plans/2026-12-19-journal-v3.md). **Rollback:** revert #750 and rebuild.

- **Editor consent & media recovery (#731, #733, v0.29.1, 2026-12-17):** Story/page editors
  preserve pending edits across reloads, conflicts and destructive confirmations, rechecking
  server state before deleting pages (#731,
  [spec](../superpowers/specs/2026-12-16-issue-731-editor-consent.md)). Media details use
  per-field conflict detection and single-read recovery after lost save responses (#733,
  [spec](../superpowers/specs/2026-12-16-issue-733-media-recovery.md)).

- **Appearance (System / Light / Dark), Studio version & story image order (#686, #687, #685, v0.29.0, 2026-12-06):**
  Added System / Light / Dark appearance controls across the public journal, Wanderlust Studio
  and standalone software notice pages (#686,
  [spec](../superpowers/specs/2026-12-06-issue-686-dark-mode.md)); exposed **Studio version**
  and **Build** in Settings → Site & backups (#687,
  [spec](../superpowers/specs/2026-12-06-issue-687-settings-build.md)); placed optional title
  image directly after hero image in Story details (#685).

- **Story data consistency (#732: #705, #706, #725, #726, #707, #710):** generated expedition
  details (date, country code, region, map position) stay outstanding after a draft is reopened
  and block direct and bulk publishing until the author affirms them; impossible calendar dates
  are refused before any write and persisted dates are read as text; translation preparation
  names a rejected source separately from a rejected link map and never claims that nothing was
  sent after a provider request; absent photo text is stored as an absent key; exported MDX front
  matter is YAML-safe for multiline metadata; RSS dates are midnight UTC of the authored day in
  every build zone. No column, dump-format, slug or route change; the site content schema gains
  the optional `dateText`. [Design, invariants and recovery](../superpowers/specs/2026-12-17-issue-732-story-data-consistency.md).
  **Rollback:** a revert is data-compatible but not enforcement-compatible for #705 — hold all
  publishing for the rollback window and review the inventory in the spec before lifting it.
  Design approved by an independent AI reviewer under a scoped, recorded exception; the owner
  approved the merge, including high-risk #705 and #726, on 2026-12-18.

- **Less repeated work (#734; #711, #712, #713, #723, #714, #715, #728):** a bulk Posts
  response redraws the table once. The Journeys list reads all journeys in three statements
  and their published locales in one batch. A single story's publication status reads only
  that story's rows. Media polls encoding state through one status-only request per round
  (`POST /media/status`). A site build computes its route and navigation inventory once per
  content snapshot. Overview pins are numbered in one ordering pass. Backup listing and
  cleanup reuse validated manifests of unchanged dumps. Results, ordering, language modes,
  access rules and fail-closed cleanup are unchanged. No public route or slug changes; the
  one new route is authenticated and read-only.
  [Design, review record and rollback](../superpowers/specs/2026-12-17-issue-734-reduce-repeated-work.md).
  **Rollback:** revert the affected child's merge; no schema, dump-format or persisted-state
  change. Owner approval is required before merge: #712, #713, #714, #723 and #728 are high
  risk.

- **Media deletion (#730, #700, #702, #703):** saved content, About portraits and the active
  release protect hosted photos across rebuild failures and image-host changes. Legacy releases
  need a successful rebuild to establish live usage. [Design and recovery](../superpowers/specs/2026-12-16-issue-730-media-protection.md).
  **Rollback:** suspend photo deletion if reverting to an image without these checks; no migration.

- **Reliable publishing (#729):** Journey review identifies incomplete languages and stops
  on canceled saves. Bulk actions enforce the 100-story limit before confirmation.
  Studio separates CMS changes, build results and public visibility. See the
  [design and rollback](../superpowers/specs/2026-12-16-issue-729-reliable-publishing.md)
  for snapshot lifetime and concurrent deletion. No schema change.

- **Story translation (#684):** Hero and title images, framing, local alt text, country and key
  facts travel with the reviewed draft. Shared route and waypoint data stay unchanged. The
  [design](../superpowers/specs/2026-12-06-issue-684-translation-details.md) records the privacy
  and replacement rules. **Rollback:** revert the change; no schema migration.

- **Dependency fix (#668, 2026-12-01): `glob` lockfile remediation for GHSA-qxr8-q827-836c.**
  `uploader/package-lock.json` resolved `glob@14.0.3` (runtime, transitive via
  `@fastify/static@10.1.12`, range `^14.0.0`); the advisory covers `>=13.0.5 <=14.0.5`.
  `npm update glob` moves `glob` 14.0.3 → 14.0.7 and `brace-expansion` 5.0.12 → 5.1.2
  (`minimatch` 11.0.10 from #667 already satisfies glob's `^11.0.5`); no `package.json`
  change, no override, `@fastify/static` unchanged; the third-party inventory was regenerated.
  `npm ls glob --all` shows only `glob@14.0.7` under `@fastify/static`. Dependabot alert #14
  closure can only be observed after merge to `dev`; final-image notice inspection stays
  pending until release qualification. **Rollback:** revert the PR.

- **Resolved dependencies (issue #667, 2026-12-01):** The uploader lock resolves
  `minimatch` from 11.0.4 to 11.0.10 (via the existing `glob@14.0.3` range `^11.0.2`; its
  dependency `@isaacs/nonrecursive-glob-match` moves 1.0.3 → 1.1.0). 11.0.10 is the only
  published release satisfying `^11.0.2` outside the ranges of GHSA-cf2h-pxjq-68xw,
  GHSA-hqmv-qgp3-jx75, GHSA-c859-jr93-m5j4 and GHSA-3924-r96c-gp9w. Dependabot alerts
  #15–#17 are expected to close after this merges to
  `dev` and GitHub re-evaluates; GHSA-3924-r96c-gp9w is additionally fixed. The `glob`
  advisory (alert #14) is tracked separately in issue #668 and is not addressed here. No
  `package.json`, application code, route, schema or data change; the third-party inventory was
  regenerated. **Rollback:** revert the PR.

- **Editor AI (#662, #660, #658 phase 1):** Translate shows progress through validation.
  Story review separates model questions from verified facts. A reply never updates the
  manuscript; only a separate article update, preview and Apply can incorporate typed facts.
  Web search is not included. No schema or deployment migration; see the
  [editor AI design](../superpowers/specs/2026-11-30-issue-662-editor-ai.md).

- **Implemented (issue #653, 2026-11-26): Optional About profile portraits.** Pages → About
  saves each enabled language's library portrait and alt independently from the manuscript.
  Portrait and equipment share one revision; Settings preserves portraits. The next rebuild
  replaces the compass only in locales with a portrait. The original About copy and photo
  insertion steps are in [Appendix A](../superpowers/specs/2026-11-26-issue-653-about-portrait-and-content.md#appendix-a-migrated-about-content);
  applying that content on production is an owner action, not part of deployment.
  **Rollback:** stop the new app (all identity writers offline) and take and verify a database
  dump. Even an empty `aboutPortrait` key is unknown to the previous release. Run
  `UPDATE site_identity SET localized = localized - 'aboutPortrait' WHERE id = true;`
  before starting the previous image. Explicitly **Rebuild site now** and verify the compass:
  boot retains the last public release. Do not delete releases or `/data`. To recover a dump
  containing the new key, restore with the new reader first, stop it, then follow the same
  offline UPDATE, downgrade and rebuild. Manuscript edits have ordinary page revisions.

- **Implemented (issue #626, 2026-11-19): Harness sees scripts assigned through `innerHTML`.**
  The editor DOM harness (`uploader/test/editor-dom-harness.ts`) keeps a terminated
  `<script>…</script>` assigned through an element's `innerHTML` as an inert node in that
  subtree, as a browser does, so the three hostile-input injection assertions over such a
  subtree can now fail if markup reaches the page that way. Page loads are unchanged: they
  still drop the element from the tree and list it in `editorDocument().scripts`, so no
  suite's `textContent`, `children` or serialization changes. Raw script text is serialized
  unescaped only for the inert node, keyed on an explicit provenance flag, never on a node's
  shape. No production code, schema, route or dependency change; one harness expectation
  (which pinned the defect) was replaced by the browser-faithful one. See
  `docs/superpowers/specs/2026-11-19-issue-626-inert-script-nodes.md`.

- **Implemented (2026-11-19): Merge gate widened and browser failures now diagnosable.** Branch
  protection on `dev` and `main` requires all six CI job contexts, not just the two fast ones:
  `site · tests + astro check`, `uploader · typecheck + tests`, `owned flock · native amd64`,
  `owned flock · native arm64`, `CodeQL` and `dependency-review`. Previously the arm64/amd64
  ownership suites and both security workflows could fail while the merge button stayed green.
  Settings-only: no workflow triggers, job names or permissions changed, and the release gate
  (`.github/release/eligibility.mjs`, main-push CI for the tagged SHA) is untouched. Because
  `native-owner` is `if:`-gated to branches in this repository, its required context stays pending
  for fork PR heads and blocks them by design. `uploader/playwright.config.ts` now records traces
  with `retain-on-failure` (was `off`), and `ci.yml` uploads `uploader/test-results/` as a 7-day
  artifact when the browser job fails, so a red e2e run arrives with `trace.zip`, the failure
  screenshot and `error-context.md` instead of a bare list reporter.

- **Implemented (2026-11-19): Image build gate on PRs; signed releases with SBOMs.** New `image`
  job in `ci.yml` builds the release image (`linux/amd64`, no push, no GHCR credentials, GHA layer
  cache) when `Dockerfile`, `.dockerignore`, `LICENSE`, `NOTICE`, `.github/native-owner`, either
  `package.json`/lockfile, either `scripts/` tree, `site/src/i18n/ui.ts`, or a
  `docs/third-party-*.json` changes — fail-safe to build when the base commit is unknown, skipped
  for fork heads, deliberately not a required check. A companion `image-arm64` job builds the same
  image on `ubuntu-24.04-arm` (no QEMU) only for pushes to `main` whose scope decision was
  `build=true`, while PRs and `dev` pushes stay amd64-only; an arm-only regression is therefore
  caught on the main push, before the tag, by the release eligibility gate. `release.yml` now
  keyless-signs every qualified candidate digest, attests a CycloneDX SBOM generated from the
  pushed image, and in the release job signs the promoted index digest and verifies it against the
  release workflow's OIDC identity before creating the GitHub Release (fail-closed); both SBOMs are
  attached as assets. SLSA provenance via buildx attestations is explicitly not claimed —
  per-architecture candidates are merged by digest, so buildx attestations would nest indexes.
  Spec: `docs/superpowers/specs/2026-11-19-image-build-gate-and-release-signing.md`.

- **Implemented (issue #633, 2026-11-19): Internal page picker and DE↔EN internal link mapping.**
  The editor's Link action now opens one shared dialog (`uploader/public/link-dialog.js`) with the
  live internal-page catalog for the active locale in addition to a free address. Visual mode
  keeps TipTap's link contract; Markdown mode requires a selected text range and asks
  `POST /internal-links/analyze` for the exact CommonMark node (`site/src/lib/markdown-link-selection.ts`),
  so the browser never re-implements Markdown: a link is retargeted only in its destination
  byte range (title/label preserved), removal is server-proved (`removalSafe`), and plain text
  is inserted with a server-computed, entity-encoded label. Cursor-only insertion/editing is
  Visual-only; references, definitions, images, code and HTML blocks are refused with
  `linkEditInSource`. `GET /internal-links` returns the catalog and the single server-built
  `links` map; article translation sends that map, and the compiler (`article-translation.ts`)
  deterministically remaps internal link/definition destinations to the published counterpart,
  preserving external/mailto/tel/fragment links and leaving unmapped destinations unchanged with
  `internal-links-retained`. No schema change; all admin copy is in `site/src/i18n/ui.ts`.
- **Implemented (issue #630, 2026-11-18): Story review practical details and article update.**
  Story review opens as a centered modal and reports image alt-text findings in a new
  required `altText` section instead of `practicalDetails` (`EDITORIAL_REVIEW_SCHEMA` in
  `uploader/src/editorial-review.ts`, mirrored in `uploader/public/llm.js`; `LLM.reviewStory`
  appends the code-owned schema and routing rule after any review prompt). A review prompt
  still byte-identical to a pre-#630 default is upgraded in memory on load
  (`PRE_630_REVIEW_PROMPT`, `PRE_630_LEGACY_REVIEW_PROMPT`); customised prompts are kept. The
  author can answer the missing practical details and send them with the active-language draft
  to the Story review provider (`LLM.updateArticlePracticalDetails`: one strict request, no
  fallback or retry), review a line diff and plain-text preview, and explicitly Apply or Undo
  the body change. Output must be exactly `{"markdown":"…"}` and keep every fence, gallery,
  heading, link, image, reference definition, HTML and escape (`hasPreservedStructure`,
  covered by a renderer-backed differential test). New setting `reviewUpdatePrompt`
  (`/settings`, default `/ai-config`). All dialog copy is in `site/src/i18n/ui.ts`. No schema,
  route path or data change. Rollback: any settings save after #630 persists the upgraded
  review prompt; after a rollback delete `reviewPrompt` from `settings.json` or restore the
  pre-upgrade file (`SECURITY.md`). High-risk design approved by an independent AI reviewer
  under a scoped, recorded exception. See
  `docs/superpowers/specs/2026-11-18-issue-630-story-review-practical-update.md`.

- **Security hardening (issue #622, 2026-11-17): CodeQL warning-level findings.** The eleven
  `warning`-level code-scanning alerts in production code are fixed. The WordPress importer
  escapes backslashes (and `<`/`>` in angle form) in degraded inline-image destinations, and
  the image scan (`IMAGE_RE` in `uploader/src/wp-content.ts`) reads those escapes back and no
  longer treats a bare destination starting with `<` as an image (#609). Console logging in
  `uploader/src` uses constant format strings (#620). The editor's hero preview only loads
  absolute http(s) URLs and the settings preview asserts its `blob:` URL (#613). **New
  behavior (#619):** the GPX routes are limited to 300 requests per minute per address
  (refused as `429 gpx_busy`, before the session lookup) and `GET /backups/:name` to 30 per
  minute per address (after the admin check), enforced by the new dependency
  `@fastify/rate-limit`; `/login`, `/setup` and `/users/me/password` keep their in-house
  limiters and move, unchanged, into a plugin scope. The three rate-limited scopes are
  registered last in `buildServer` and must stay last (`SECURITY.md`, *Rate limiting*). No
  route path, schema or data change. The alerts close when `dev` is rescanned after merge.
  High-risk design approved by an independent AI reviewer under a scoped, recorded exception.
  See `docs/superpowers/specs/2026-11-17-issue-622-codeql-warning-level-hardening.md`.

- **Test hygiene (issue #623, 2026-11-17): CodeQL findings in test code.** The 13
  code-scanning alerts in unit tests and DOM harnesses are fixed without loosening an
  assertion; no production file changed. The DOM harness (`uploader/test/editor-dom-harness.ts`)
  parses markup in one pass instead of removing comments and scripts with patterns first,
  with an identical tree for every input the suites use, and exposes the page's scripts as
  `editorDocument().scripts`, which the two Desk suites run instead of re-scanning the HTML;
  the travel-map suite slices the Astro client script by index (#610, #612). The journey
  catalogue fixture assigns a function instead of evaluating a built code string (#608); the
  publish-gate oracle decodes the ampersand last (#611); the preview suite counts literal
  occurrences (#616); the settings suites assert that no off-origin request was made
  instead of matching a URL prefix, their mixed-content fixture compares a parsed host, and
  the body-image suite keys on the table's own column (#617). The alerts close
  when `dev` is rescanned after merge. See
  `docs/superpowers/specs/2026-11-17-issue-623-codeql-test-hygiene.md`.

- **Security hardening (issue #621, 2026-11-17): CodeQL error-level findings.** The eight
  `error`-level code-scanning alerts in production code are fixed without changing behavior.
  Backup downloads resolve the pattern-validated name inside the backup directory
  (`backupFilePath` in `uploader/src/backup.ts`), and `deleteMedia` and the versions list
  resolve a key under `STORAGE_DIR` through one helper (`keyLocation` in
  `uploader/src/media-files.ts`); both sit behind the existing filename patterns and
  `assertSafeKey` (#618). The translation prepare/validate routes set an explicit JSON
  content type (#614). The rich-text editor's trailing-line split is a linear scan and its
  gallery-opener pattern is unambiguous (#607). The gallery analyzer matches closing fences
  with a static pattern (#615). No route, schema, data or dependency change. The alerts
  close when `dev` is rescanned after merge. See
  `docs/superpowers/specs/2026-11-17-issue-621-codeql-error-level-fixes.md`.

- **Implemented (2026-11-17): Gallery lightbox EXIF display.** Article galleries
  now carry non-location camera and exposure metadata (`camera`, `lens`, focal length,
  aperture, shutter speed, ISO) from the Media library as `data-exif` on `.jgal__item`
  at build time (`formatGalleryExif` in `site/src/lib/body-images.ts` and
  `site/src/lib/postgres-loader.ts`), rendered in the lightbox (`site/src/scripts/gallery-lightbox.ts`)
  as a compact monospace technical line (`.jgal__lb-exif`) even when gallery captions
  are hidden. GPS coordinates, capture timestamps, uploader identity and library titles
  remain excluded from public markup.

- **Resolved dependencies (issue #583, 2026-11-14):** The fixes already landed in
  PRs [#576](https://github.com/laboef1900/wanderlust-studio/pull/576) and
  [#592](https://github.com/laboef1900/wanderlust-studio/pull/592). The committed
  locks resolve `fast-xml-parser` to 5.12.0 in `site/` and 5.12.1 in `uploader/`
  (direct floor `^5.12.1`); the scoped `@tailwindcss/typography` override resolves
  `postcss-selector-parser` to 6.1.5. GitHub reports Dependabot alerts #2, #7 and
  #8 as **fixed**, not dismissed. The third-party inventory was regenerated with
  the earlier dependency changes. This issue-specific reconciliation preserves
  those fixes without another dependency update; no parser options, RSS routes,
  authentication boundaries or persistent data are changed.

- **Documentation cleanup (2026-11-14):** Focused the README on the self-hosted travel
  publishing product, with explicit hosting and privacy tradeoffs. Moved historical
  release notes and the maintainer checklist to `docs/releases.md`. Retired implemented
  UI studies and two stale implementation-session prompts; retained design decisions,
  phase plans, legal inventories and recovery rehearsal evidence.

- **Implemented (PRs #598 and #599, 2026-11-14): Dependabot Vitest compatibility.**
  Pinned the uploader's Vitest runner and V8 coverage provider together at 5.1.0 to
  satisfy their exact peer requirements, then regenerated the lockfile and license
  inventory. Reviewed the [Vitest 5 migration guide](https://vitest.dev/guide/migration):
  Node 26 satisfies the runtime requirement; inline unit/integration projects retain
  their discovery boundaries and serialized integration files. Existing hoisted
  mocks are top-level. No test guardrails were disabled. Remote CI remains required;
  fixes are pushed, not deployed.

- **Implemented (PRs #596 and #597, 2026-11-14): Dependabot Vitest compatibility.**
  Pinned the site's Vitest runner and V8 coverage provider together at 5.1.0 to
  satisfy their exact peer requirements, then regenerated the lockfile and license
  inventory. Reviewed the [Vitest 5 migration guide](https://vitest.dev/guide/migration):
  Node 26 and the installed Vite satisfy its prerequisites; existing hoisted mocks
  are top-level and no removed runner entrypoints are used. No compatibility
  suppression or application behavior change. Fixes are pushed; remote CI remains required.

- **Implemented (PR #600, 2026-11-14): Dependabot CI repair.** Regenerated the
  third-party inventory for entities 9. The uploader uses `decodeHTMLStrict`, whose
  synchronous API is unchanged in the [9.0.0 release](https://github.com/fb55/entities/releases/tag/v9.0.0).
  ESM-only packaging and Node >=20.19 are compatible with this ESM/Node 26 app.
  The separate site decoder migration belongs to #595; no shim or downgrade is
  needed here. Updated remote CI remains required; fixes are pushed, not deployed.

- **Implemented (PR #595, 2026-11-14): Dependabot entities 9 compatibility.**
  Replaced the removed table-based streaming decoder with `HtmlEntityDecoder`, as
  required by the [entities 9 release](https://github.com/fb55/entities/releases/tag/v9.0.0).
  Legacy text decoding, consumed source offsets and fail-closed gallery mapping are
  unchanged. Extended the existing translation/gallery regression with astral numeric
  and two-codepoint named entities. Regenerated the third-party inventory.
  ESM-only entities 9 supports the project's Node 26 runtime; synchronous decoding
  APIs remain supported. Updated remote CI remains required; fixes are pushed, not deployed.

- **Implemented (PR #593, 2026-11-14): Dependabot CI repair.** Regenerated the
  third-party inventory for Astro 7.4.12. Reviewed
  [upstream patch notes](https://github.com/withastro/astro/releases/tag/astro%407.4.12)
  and the installed dependency graph; no application API migration is required.
  Static output and the published-route contract remain unchanged. Updated remote CI
  and release-platform qualification are still required; fixes are pushed, not deployed.

- **Implemented (PR #594, 2026-11-14): Dependabot CI repair.** Regenerated the
  third-party inventory and moved the existing esbuild lifecycle approval to 0.28.2.
  Reviewed the coordinated Tiptap 3.33.1 stack, Astro/MDX/Satteri compatibility,
  Fastify 5 plugin compatibility and Node 26 engine requirements.
  [Satteri's JavaScript API remains unchanged](https://github.com/bruits/satteri/releases/tag/satteri-v0.11.1);
  [MapLibre 6.13](https://github.com/maplibre/maplibre-gl-js/releases/tag/v6.13.0)
  retains the copied shared-module file for compatibility while making the worker
  self-contained. Existing map imports/copy paths remain supported through 6.17.
  Updated remote CI and release-platform qualification remain required; no deployment.

- **Implemented locally (2026-11-14): Descriptive GitHub workflow names.** Workflow
  labels now describe tests/type/browser checks, test coverage reports, Dependabot
  dependency inventory patches, release build/qualification/publication, and
  security scans/dependency review. Filenames, triggers, jobs and required check
  names are unchanged. GitHub's managed `Dependabot Updates` entry is unchanged.

- **Completed (2026-11-14): Retired GitHub workflow cleanup.** With explicit owner
  approval overriding the earlier history-retention decision, deleted all 11 runs
  of `issue-292-native-rehearsal` and `issue-304-native-qualification`, including
  their logs/artifacts. GitHub's workflow listing no longer contains either
  registration. CI, coverage, dependency inventory, release, security and
  Dependabot Updates remain active and unchanged.

- **Implemented locally (2026-11-13): GitHub automation and test quality.** Read-only workflow
  permissions, immutable action pins, PR-only cancellation and bounded jobs; stable-main/green-CI
  release eligibility, native candidate ownership/restore + legal checks and digest-only promotion.
  Adds four-mode populated build fixtures, real Chromium authoring/recovery/publication smoke,
  computed accessible-name checks, weekly coverage, CodeQL, dependency review and grouped
  Dependabot updates with a protected-base-generated inventory patch. Patches the XML/parser
  dependency alerts and regenerates the legal inventory. Removes redundant wiring/decorative
  assertions, reuses compiled editor test scripts without sharing mutable state, and scopes backup
  column assertions to the active schema. The repository token default is read-only and the two
  obsolete issue-specific workflow registrations are disabled; history is retained. No push,
  release or deployment was performed. Native Linux/DHI candidate execution and remote CI remain
  required before release. Contract, commands and runtime evidence:
  `docs/superpowers/specs/2026-11-13-github-automation-hardening.md`.

- **Implemented (2026-11-13):** **Software license and source page, capsule account trigger, & thin scrollbars** (`uploader/public/auth.js`, `uploader/public/license.html`, `uploader/public/admin.css`, `uploader/scripts/copy-legal.mjs`). Moved **Software license and source** into `#cmsAccountMenu`'s panel (above **Log out**), linking to `/admin/license.html`; the account trigger is a `44px` capsule showing the avatar, single-line username, role, and chevron; restored `scrollbar-width: thin` on `.cms-workspace` and `.cms-nav-group`; `copy-legal.mjs`'s standalone `/legal/*.html` and `/admin/legal/*.html` indexes also use matching Mist gradient + frosted card styling.
 - **Implemented (2026-11-13):** **Admin Tinted Paper & Capsules (3B)** across all admin pages and dialogs (`uploader/public/admin.css`). Inputs, textareas, selects, file inputs, filter triggers (`.admin-select__trigger`), and `.slug-preview` fields use paper wells (`#f6f8fa` / `rgb(255 255 255 / 0.76)` in the Story details rail) with `--radius-lg` top corners and a `1.5px` bottom ledger rule that lifts to `--surface` and `--studio-accent` on focus; custom checkboxes/radios use `--studio-accent` with `forced-colors` fallback; action buttons, command-bar controls, row action links, and `.excerpt-assist__generate` use `999px` capsules while preserving unboxed `.editor-title-input`, segmented tabs, flat list/tab triggers, and menu items.
 - **Implemented (2026-11-13):** **Admin shell gradient & frosted workspace** (`uploader/public/admin.css`). `.cms-app-shell` uses a neutral-gray rule-of-thirds diagonal gradient (`#d0d4da` bottom-left → `#dbdfe4` at `(1/3, 1/3)` → `#fbfbfd` top-right, with `--shell-muted: #4b525c` for AA contrast in the sidebar/masthead), and `.cms-workspace` uses `68%` translucent frosted white (`backdrop-filter: blur(16px) saturate(112%)`), extended to the Story editor's `.editor-workspace`, `.editor-commandbar`, and `.editor-inspector` backdrop.

- **Implemented (PR #580 for #579, 2026-11-12):** **Draft with AI** fills an empty story
  language from the author's list of trip events. Browser-direct through a fourth AI
  assignment (`draftingProviderId`/`Model`/`TimeoutMs`/`Prompt`, `/ai-config?purpose=drafting`,
  editable instructions with Reset under Settings → AI models → Story drafting); opt-in,
  per-opening context (date, country, region, hero and picked-photo Media captions, a
  whole-km straight-line route; never coordinates); strict `{title, excerpt, bodyMarkdown}`
  output with forbidden-substring checks backed by a renderer differential test; plain-text
  preview and an explicit, re-checked Apply that never saves or publishes and fills the slug
  only for a never-published story with an automatic slug. No route, schema or server egress.
  Design, four-round AI design review (approved in round 4 by `anthropic/claude-opus-5-5`,
  high; Astra was unavailable with `usage_limit_reached`) and the scoped design-gate exception:
  `docs/superpowers/specs/2026-11-12-issue-579-ai-post-drafting.md`. **Downgrade note for the
  release author:** an older app drops the four `drafting*` keys from `settings.json` on its
  next settings write; copy `settings.json` first to keep custom drafting instructions.

- **Implemented (PR for #566, 2026-11-11):** Posts bulk actions float in a bar fixed at the
  foot of the workspace (centred over it, never the sidebar; `--menu-shadow`; `--surface` at a
  measured 95% floor, no blur — 13.58:1 ink, 5.53:1 accent, 3.03:1 outline over a black
  thumbnail, sampled in Chrome). Its runway is a slot after the list reserved from the first
  admin render and never shrinking, so selecting or unticking never moves a row (Δ = 0 measured
  at 1440, 844×390, 390 and 320×256); `inert` travels with `hidden`, Escape closes Review
  selection then clears, and Clear selection focuses a checkbox already in view without
  scrolling (only when none is in view does it scroll select-all into view). The
  five filters use the new reusable `admin-select.js` (APG select-only combobox over the hidden
  native `<select>`, which stays the source of truth and receives `input` + `change`). Row
  checkboxes fade in on hover and stay when focused, checked, in selection mode, or without
  hover. Media's bulk bar is unchanged (scoped to `.posts-page`). Design, five-round
  independent AI review (`anthropic/claude-fable-5-2`, approved) and the scoped
  design-approval exception:
  `docs/superpowers/specs/2026-11-11-issue-566-posts-bulk-bar-filters-design.md`. Not run:
  VoiceOver, WebKit and Firefox.

- **Implemented locally:** editor clean-up (#569, 2026-11-11; design, AI-approval record and
  acceptance tracker in `docs/superpowers/specs/2026-11-11-issue-569-editor-cleanup-design.md`).
  Hero and title image are chosen from the media library only: the Replace-photo disclosure,
  file inputs, upload buttons, `uploadHero()` and the title-image upload handler are gone, and
  **Choose from library** is always visible; a missing-hero publish jump focuses it. The hero's
  Suggest alt text is removed (body photos keep upload and Suggest). The Excerpt help text is
  removed; the AI disclosure is now a muted line under **Generate excerpt with AI** and that
  button's `aria-describedby` (new key `editor.chrome.excerptDisclosure`; 11 orphaned keys
  removed). Each stop row has one controls line that never wraps: an icon **Find
  coordinates** button · Via point · the travel-mode select (its **Continue by** label is
  visually hidden), with the profile note, lookup status and results below it. Routing
  values are unchanged. Client-only: no slug, route, schema or API change.

- **Implemented locally (PR, not merged):** configurable Article translation prompt (#567,
  2026-11-11, high risk; design, scoped AI-approval exception and review record in
  `docs/superpowers/specs/2026-11-11-issue-567-translation-prompt.md`).
  - **Setting.** `settings.json` gains `translationPrompt` (default
    `DEFAULT_TRANSLATION_PROMPT` in `uploader/src/translation-prompt.ts`). It must be visible
    plain text of at most 4000 UTF-16 units and is never coerced.
  - **Settings UI.** Under Article translation → Advanced settings, with a character count,
    an inline error and **Reset instructions to default**.
  - **`/ai-config?purpose=translation`** now also returns `prompt`.
  - **Transport.** `LLM.translateArticle` puts the prompt first, then the code-owned suffix:
    faithful direction, untrusted-input guard and JSON contract. `parse()` is unchanged. With
    the default prompt, every pre-#567 sentence is sent byte-identically; only the first two
    sentences swap places.
  - **Consent.** A prompt change between disclosure and run shows `translationConfigChanged`.
  - **Upgrade.** Existing installs read the default with no migration write.
  - **Release notes:** say that `settings.json` is outside DB dumps and that a downgrade to a
    pre-#567 version drops `translationPrompt` on its next settings write.

- **Implemented locally:** admin consistency review fixes (2026-11-10, owner-requested
  Impeccable critique + audit; decisions and invariants in
  `docs/superpowers/specs/2026-11-10-admin-consistency-review-fixes.md`). On the road:
  Media re-reads processing photos and settles tiles in place; save conflicts compare
  field by field with the resolving actions first; offline/recovery panels are styled
  notices in plain sentences; focus survives saves, moderation and deletes; the phone
  drawer takes focus on open. One system: one language chip on Posts, Pages, Journeys and
  locale tabs; one `.commandbar` for story, journey and page editors; the page editor uses
  the story editor's Visual / Markdown manuscript (build exception extended, no Gallery
  picker on pages); neutral navy confirmations with red reserved for live-site and
  destructive actions; in-page prompts replace `prompt()`/`confirm()`; the picker keeps its
  footer on screen; Media counts and filters photos without alt text instead of tagging
  tiles; inspector titles are uppercase everywhere; command bars stay 32px on all pointers
  (owner decision, `DESIGN.md`). Words and formats: one date format, pluralised counts,
  one inline error pattern, "story" as the one noun, outcome sentences without release
  ids. Tokens: radius steps, status pairs, sunken surface and a `--z-*` scale replace raw
  values in `admin.css`. New shared scripts `admin-ui.js` and `manuscript-bar.js`; additive
  read fields `GET /media?alt=missing` → `altMissing` and journey list `omitted`. Uploader:
  147 Vitest files (4,521 tests) pass and typecheck passes; `data-owner.integration` needs
  the native `owned-flock` build and does not load here. Site: 53 files (927 tests) pass.
  Not run locally: `astro check` and the Postgres-backed integration suites (no database).
  Verified in Chrome against working-tree assets at 1440, 1100, 820 and 390px; the two
  server fields are covered by Vitest only.

- **Implemented locally:** GitHub repository renamed `laboef1900/simonswanderlust` →
  `laboef1900/wanderlust-studio` (2026-11-10, owner-requested); GitHub redirects old URLs.
  Current references follow: `NOTICE` and the served legal pages' upstream link, the
  Dockerfile `org.opencontainers.image.source` label, `check-image-legal.mjs`'s expected
  repository, the `ci.yml` native/packaged owner guards (they would otherwise skip on the
  renamed repository), and README/install links. The public domain `simonswanderlust.com`,
  the `simonswanderlust-images` npm name (#291 decision), historical `simonswanderlust-app`
  image references and dated records are unchanged. Owner checkout folder renamed to
  `wanderlust-studio`; Compose already pins `COMPOSE_PROJECT_NAME`, so volumes are unchanged.
  Docs follow-up: current docs call the single app "the app" / Wanderlust Studio instead of
  the pre-merge "image uploader" (`uploader/README.md` heading and stale `image uploader
  listening` log line, authoring workflow, CLAUDE.md, project/security references); the
  `uploader/` directory, photo-"uploader identity" fields and history entries keep the name.
  The pre-rebuild research/decision memos at the root (`*-research.md`, `BLOG.md`,
  `CONCLUSION.md`, `site-analysis-and-recommendations.md`) were removed; git history keeps them.

- **Implemented locally:** backend UI proportion and consistency refinement
  (2026-11-09, owner-requested Impeccable critique follow-up). Reduced top masthead
  height from `4rem` (64px) to `3rem` (48px) with a proportional 26px brand mark and
  compact 30px View site action, reclaiming 16px of vertical height across all admin
  surfaces. Tightened workspace `.cms-topbar` padding from 95px–117px down to 77px.
  Collapsed the inflated Editor command bar status row by eliminating unreset `<p>`
  margins (reducing sticky command bar height from 108px to 89px). Unified button
  baselines across command bars (removed ragged 36px/30px mixing in `journey-editor.html`
  and `about.html`), scaled More Actions dropdown buttons and Settings jump buttons to
  compact `--control-h-sm` (30px), added `btn-sm` to auxiliary refresh and preview
  controls, and removed redundant stacked hairlines in Settings AI models.
  Tightened desktop control tokens (`--control-h: 2.25rem` / `36px`, `--control-h-sm: 1.875rem` /
  `30px`; `2.75rem` / `44px` preserved for `@media (pointer: coarse)`), removed
  desktop `44px` overrides and `100%`-width button stretches (`Suggest with AI`,
  `Calculate route`, `Import GPX`), and applied compact `--control-h-sm` sizing to
  inspector, pager, and repeating row actions. All 146 uploader Vitest test files
  (4,399 tests) and 53 site test files (927 tests) pass; uploader typecheck passes.
  Verified live in Brave.

- **Implemented locally:** OpenAI kind and Anthropic endpoint compatibility in Settings → AI models
  (2026-11-08, owner-requested). Prefills the official `https://api.openai.com/v1`
  endpoint and uses existing per-provider credentials and browser-direct transport.
  Reviews, excerpts, photo descriptions and article translation recognize the kind;
  missing-key checks apply before provider calls. For Anthropic endpoints, omits `response_format`
  (which returns 400 on `api.anthropic.com` for `json_object`) and vision `temperature` (which returns
  400 below 1 on Claude 4.7+), and updates `unsupportedResponseFormat` to recognize Anthropic's exact
  validation error string. Regression coverage includes persisted settings, real provider routes, key
  isolation, response_format omission/fallback, and editor consent. Verified live in Brave on the live site.

- **Implemented locally:** borderless Visual manuscript focus (2026-11-07,
  owner-requested). Removed the enclosing focus outline; the existing steel-blue
  native blinking caret marks the insertion point, and the writing surface uses
  the text cursor. Toolbar and other control focus rings remain unchanged.
  Working-tree CSS was exercised in Chromium at 1440px and 390px: keyboard entry,
  typing, native undo, visible caret and no horizontal overflow. No server writes.
  This is styling-only; content, saving and focus order are unchanged.
  Uploader typecheck and full suite pass (4,297 passed; 647 database-dependent tests
  skipped). Local Astro check is blocked by missing `DATABASE_URL`. The design
  detector flags only the existing, explicitly required Inter font. Not deployed.

- **Implemented and locally verified:** protected AI article translation (#550,
  2026-11-07). Independent provider/model/timeout assignment; browser-direct text-only
  inference; latest unsaved DE↔EN content within the same pair; explicit consent,
  complete structural validation, review/replacement confirmation and atomic draft apply.
  Galleries, image identities, occurrence overrides, Media authority, manual slugs,
  shared/publication fields and unrelated target fields are preserved. Visual/Markdown,
  full-field Undo, recovery and optimistic save conflicts use the existing editor pipeline.
  Independent design/security approval used `openai-codex/gpt-6-astra` (high), under the
  owner-authorized issue-specific exception. Both full local test suites were executed;
  corrections and previously skipped database suites were rerun separately against disposable
  PostgreSQL 18. Uploader typecheck and Astro check passed (155 files, no diagnostics).
  Actual Chromium exercised all four direction/mode combinations through save/reopen/preview,
  failure/cancel/stale/consent/coverage handling, full-draft recovery and real save conflict;
  desktop/phone views and keyboard controls were verified with a free local provider fixture.
  Independent PR review additionally caught the AI-settings recovery fragment and
  metadata-only Visual gallery refresh; both were reproduced and corrected, with
  navigation and real-engine regressions plus actual browser before/after verification.
  No production data, paid inference or publication. Detailed evidence and the single
  acceptance checklist are in the #550 design/plan; final PR review and CI are recorded on
  the PR. Not merged or deployed.

- **Implemented locally:** Anthropic in Settings → AI models → Add provider → Kind
  (2026-11-07, owner-requested). Prefills the official `/v1` endpoint and uses existing
  per-provider credentials and browser-direct transport. Reviews, excerpts and photo
  descriptions recognize the kind; missing-key checks apply before provider calls.
  Existing Custom Anthropic providers are unchanged. Regression coverage includes
  persisted settings, real provider routes, key isolation and editor consent.
  Chromium exercised the actual Add form, missing-key feedback, save, model discovery,
  assignment and a parsed excerpt against intercepted provider responses on an isolated
  runtime; no live Anthropic credentials or production writes were used.
  Uploader typecheck passed; full suite: 4,297 passed, 647 skipped without
  `TEST_DATABASE_URL`. Astro check: 153 files, zero errors/warnings/hints against the
  local database through a temporary loopback tunnel. CI and deployment not run.
  Contract and downgrade precautions: the Anthropic-kind addendum in
  `docs/superpowers/specs/2026-10-19-ai-provider-registry-design.md`.

- **Implemented locally:** rich-text post editor (2026-11-07), following the owner's
  reference and explicit Visual-with-Markdown choice. Tiptap Visual is the default;
  EasyMDE remains an editable source mode over the same synchronous Markdown draft.
  Untouched source is preserved, unsupported syntax and raw HTML stay inert, and galleries
  retain their directives through the existing Media picker. The owner approved the
  editor-only self-hosted esbuild exception; the rest of the admin stays vanilla. See the
  [spec](../superpowers/specs/2026-11-07-rich-text-post-editor.md).
  Browser smoke used a real post with writes intercepted (503): mode roundtrip, DE/EN,
  gallery insertion/edit/cancel, mobile focus and overflow, formatting, typing, undo/redo,
  safe raw HTML/source preservation and latest save payload were exercised without stored changes.
  Screenshots: `.impeccable/review/editor-rich-desktop.png` and
  `.impeccable/review/editor-rich-mobile.png`. Site tests: 872 passed, 7 skipped;
  Astro check: 153 files clean. Uploader typecheck and full suite pass: 4,293 tests;
  647 skipped without TEST_DATABASE_URL. Production dependency audit: zero vulnerabilities.
  Independent review found three Markdown edge cases (link cursor offsets, literal image-alt
  entities and unterminated fences); regressions reproduced them before the fixes and pass
  afterward. Browser checks confirm source repair restores Visual editing. The substitute
  finish reviewer scored all three fixes resolved; its verdict was `ship` for those fixes.
  Human review of the authoring boundary remains required before release. Not deployed.

- **Implemented locally:** compact article save feedback (2026-11-06). Successful draft
  saves, including receipt-confirmed recovery, use the existing command-bar status rather
  than duplicating it in a full-width recovery panel with **Check again**. Uncertain saves,
  conflicts and account recovery retain their controls; newer edits remain unsaved.
  Page-editor feedback and persistence/publication behavior are unchanged.
  Editor regressions cover ordinary acknowledgements, lost responses, newer edits and failures.
  Uploader typecheck and full suite pass: 4,253 tests; 647 skipped without TEST_DATABASE_URL.
  Desktop (1440px) and mobile (390px) browser smoke used working-tree assets and intercepted
  save responses, with no server writes: successful save hides the panel; failed reconciliation
  exposes Check again; a manual receipt check hides it without replaying a write. No horizontal
  overflow. Astro check could not load without DATABASE_URL; the saved local validation
  database connection also refused connections. The detector's existing dynamic-image and
  typography findings are limited by unresolved absolute stylesheet URLs. Not deployed.

- **Implemented locally:** laptop-first CMS refinement (2026-11-06). Owner chose to retain
  Editorial desk and permitted regrouping across writing, photography, journeys and navigation.
  Desktop readiness is a counted Publish checklist with the existing field jumps and keyboard
  dismissal; title sizing and placeholder contrast are tightened. Media gives unused inspector
  space back to photos, folds uploads without hiding the queue, folds folders initially on
  phones, and adds Enter/detail navigation plus a guarded Back to photos. The selected-photo
  inspector pins on laptops; phone entry starts at the photograph rather than mid-form.
  Journeys uses compact bilingual rows, truthful publication/dormant state, story counts and
  enabled-locale title search. The license link is visually secondary but keeps its touch target.
  Existing Desk, Posts and Settings workflows remain intentionally unchanged beyond shared
  chrome; no new dashboard, routing, permissions, persistence or publication behavior was added.
  New copy is in both dictionaries; DESIGN.md records the changed interactions.
  Uploader typecheck and full suite pass: 4,253 tests, 647 skipped without TEST_DATABASE_URL.
  The final media navigation suite passes 94 tests. Site: 872 pass, 7 skip.
  Database-backed Astro check reports zero errors/warnings/hints.
  Browser smoke used working-tree overrides against localhost at 1366px and 390px; Media,
  Editor, Journeys and Settings had no horizontal overflow. Tested real photos, actual empty
  journeys and clearly labelled intercepted journey fixtures; search/clear, checklist jumps,
  Escape/menu focus, Enter/photo navigation and cancelled/confirmed metadata discard passed.
  No page errors were observed. Server mutations were blocked; only the read-only gallery
  analysis POST was allowed. No content was saved, published or sent to an AI provider.
  The detector ran once: thick advisory borders and the audit heading level were corrected.
  Inter is intentional; unresolved absolute stylesheet URLs and dynamic image placeholders
  limit the static detector's typography/image findings. No production deployment or physical-device
  qualification is claimed. Rollback is frontend/copy-only; persistent data is unchanged.
  Pushed as PR [#546](https://github.com/laboef1900/simonswanderlust/pull/546) into `dev`.
  The local app was rebuilt from `2b6a022` and recreated alone; Docker reports healthy,
  with environment values and persistent mounts preserved. All six changed UI assets served
  over HTTP match the source SHA-256 checksums. Browser smoke without overrides at 1366px
  and 390px verified upload disclosure, photo details/return focus, phone folder disclosure,
  checklist open/Escape and the actual empty journey catalogue; no page errors were observed.
  No content was saved or published. The previous image remains available under
  `ghcr.io/laboef1900/wanderlust-studio:local-before-cms-refinement` for local rollback.
  PR checks are the authoritative CI result; build output also reports two moderate site
  dependency vulnerabilities and existing license-notice review warnings, outside this UI change.

- **Implemented locally:** writing-first Desk refinement (2026-11-06; distill, layout, clarify,
  adapt and polish). Persistent New post and contextual Continue editing lead authoring; backup
  advice moves above writing. Healthy publication sections are compact, nonzero exceptions stay
  visible, and native Publication details holds full diagnostics and the unchanged confirmed
  rebuild. Running/failed/unavailable build evidence stays visible outside it. Malformed or
  unknown observations never become zero-count reassurance, and refresh preserves disclosure
  state and keyboard focus. New copy lives in both i18n dictionaries. Standalone Desk actions
  have 44px targets; absent thumbnails no longer reserve empty phone panels.
  Uploader typecheck and full suite pass: 4,250 tests, 647 skipped without integration DB.
  Site suite: 872 pass, 7 skip. Database-backed Astro check: zero errors/warnings/hints.
  Browser smoke used working-tree asset overrides against the local app, actual empty-state
  observations and intercepted populated/unavailable fixtures at 1440/780/390/320px.
  DE/EN phone layouts, refresh recovery, retained disclosure, rebuild cancellation and menu
  focus restoration were exercised; no writes were attempted and no page errors were observed.
  The detector reports no findings but cannot resolve the absolute stylesheet URLs.
  The temporary database bridge and browser tabs are closed. No code was deployed, pushed or
  published; no CI or physical-device qualification is claimed. Rollback is the frontend/copy
  change only; there is no schema, route, persisted-state or publication-pipeline migration.

- **Implemented, PR #544 open:** Settings critique refinement (2026-11-06, all six requested passes).
  All seven tabs retain the Editorial desk identity. Unsaved-work tracking names independent
  save scopes, protects page exit, confirms discard, preserves failed saves and never stores
  field values/keys/files in browser storage. Identity text and image selections remain
  independent. Save bars stack below the measured dirty notice; phone testing caught and
  removed a bottom-bar overlap. Navigation rows summarize effective DE/EN labels and expand
  for editing without losing focus on reorder. Identity has public/profile/admin groups;
  Site separates publishing, backup/import settings and routing. Backup history is explicitly
  unknown when no success is recorded, independently of existing files; empty archives and
  recovery limitations are visible. AI settings group assignments and advanced controls by
  author task. Seconds retain exact millisecond API values. Unchanged language mode cannot
  trigger a redundant rebuild. Save scope, timing and comment saved state are explicit.
  Uploader: 4,236 tests pass, 647 skip without integration DB; final focused Settings run
  passes 380 tests and TypeScript passes. Site: 872 tests pass with two workers, 7 skip;
  an earlier concurrent run timed out in the unrelated gallery partition corpus.
  Database-backed Astro check reports zero errors/warnings/hints; its temporary proxy closed.
  Browser smoke used working-tree asset overrides, checked all seven tabs at desktop and
  390px, native beforeunload cancellation, retained cross-tab edits, navigation reorder/focus,
  and intercepted failed saves. No saved settings, backups, publication or paid AI requests
  were triggered. The detector reports the two hidden dynamic comparison images and cannot
  resolve the absolute CSS URL; these are not rendered broken-image boxes.
  Pushed on `feature/settings-ux-refinement`, stacked on editor PR #543; retarget to `dev`
  after #543 merges. The local `app` container now runs code commit `15d4da8`, built as
  `ghcr.io/laboef1900/wanderlust-studio:local`. Its healthcheck passes, all six served Settings
  assets match the committed files, and direct browser smoke confirms desktop/390px rendering
  and retained cross-tab changes without asset overrides. The published release is unchanged.
  Existing app configuration and persistent data remain in place; only `app` was recreated.
  Rollback image: `ghcr.io/laboef1900/wanderlust-studio:local-before-settings-15d4da8`.
  No production deployment or physical-device qualification is claimed.

- **Implemented locally:** article-editor consent and remediation refinement (2026-11-06,
  28/40 critique follow-up, all five recommended actions). Opening Story review runs local
  checks only; provider kind/endpoint/model, sent fields and possible charges appear above
  the checks. **Review with AI** is explicit, credentials are not retained while awaiting
  that action, and changed configuration requires redisclosure and another click. The
  alt-text backlog is a four-photo visual queue with language filtering, paging and
  **Next unresolved**; missing previews remain actionable. Filtering does not mark the
  draft dirty. Mobile has a visible **Details** label and tighter title/manuscript spacing.
  Regression coverage includes consent, configuration changes, stale asynchronous work,
  bounded queues, empty filters, safe thumbnails and keyboard focus. Uploader typecheck and
  4,232 tests pass (647 skipped; database integration was not enabled). Site: 872 tests pass;
  database-backed Astro check has zero errors/warnings/hints. Working-tree asset overrides
  exercised the live article at 1440/900/720/390/320px, with 44px phone tools, no horizontal
  overflow, queue paging/filtering, both locale tabs and Escape focus restoration.
  A focused 320px check confirms the full provider/data disclosure is above the visible AI
  action. No article was saved/published and the one explicit provider attempt was blocked
  before transmission; no usage was incurred. Temporary browser recovery data and the
  database-check proxy were removed. This round is not deployed or pushed; no CI result
  or physical-device qualification is claimed.
- **Implemented locally:** second article-editor critique refinement (2026-11-06, 29/40
  snapshot; desktop inspector first). Hero thumbnail and excerpt lead the inspector; key
  facts fold behind a live count and published permalinks read as quiet references without
  changing their locks. Phones retain Photo/Gallery/Rendered while less-used tools live in a
  Format tray; Review story moves into More and returns focus there on dismissal. The action
  now reads **Save & preview**, preserving save-before-preview, while **Rendered / Write**
  switches the unsaved body view. Alt-text review stays accessible and advisory, with separate
  missing-description and improvement counts. No content, routes, persistence or publishing
  contracts changed. Regression coverage exercises folded facts, responsive keyboard access,
  review focus restoration and audit classification. Browser verification uses working-tree
  asset overrides against the local stack, not a deployment. Verified desktop/intermediate
  and 390/320px touch layouts, both locale tabs, rendered mode and keyboard dismissal;
  no article content was saved. Uploader typecheck and 4,225 tests pass (647 skipped;
  `TEST_DATABASE_URL` was unset); final editor DOM run passes all 223 tests.
  Site: 872 tests pass; database-backed Astro check reports zero errors/warnings/hints.
  The detector's six dynamic-image warnings and CSS-unresolved hierarchy warning are
  not rendered defects. No physical-device qualification or CI result is claimed.
- **Implemented, PR #542 open:** post editor critique
  actions (2026-11-06; impeccable critique of the editor, 27/40, all five priority issues
  and the minor list). The manuscript has its own pinned toolbar (EasyMDE's is off): stroke
  icons for formatting, labelled **Photo** and **Gallery**, the gallery-Markdown toggle and a
  **Rendered view** toggle; a roving `role="toolbar"` that pins under the command bar and
  scrolls sideways on phones. **Photo** opens an overlay tray (upload, suggest alt, choose
  from library) that inserts at the cursor and returns the caret; the old image row below
  the story is gone. Story details shrank from ~4,100px to ~1,900px: Expedition details is
  closed with a summary line (date · code · region · stops, or "Missing …") instead of
  auto-opening; Route along stops and GPX route fold with their status in the summary;
  key-fact values wrap and grow; the slug prefix sits above the slug. Gallery widgets show
  only alt text per photo, one Edit in Media link per gallery and the help line once. Review
  groups a gallery's missing alt text into one finding with Open Media; the banner reads
  "Alt text to review: N photos". The command bar puts actions before status in tab order,
  re-checks the live site with a small icon, hides More actions on desktop unless it holds
  Unpublish, and shows a one-line status on phones (pinned chrome 219px → 186px including the
  toolbar). Floating menus use one `--menu-shadow` instead of border plus blur; the inspector
  column no longer animates its width. Save draft names ⌘S/Ctrl+S; on a live story Publish
  reads "Publish changes" (owner-chosen wording; "changes" folds visually on phones but
  stays in the accessible name). No routes, schema, slugs
  or server behaviour changed. Not done: a Media link pre-filtered to the gallery's photos
  (Media has no URL filters yet). Uploader/site Vitest and `tsc` pass; verified in Chrome at
  1440 and 390px against the local stack. Files: `uploader/public/{editor.html,admin.css,
  editor-galleries.js,editor-review.js,editor-linter.js,editor-gpx.js}`,
  `site/src/i18n/ui.ts`, `DESIGN.md`, `uploader/test/{editor-dom,admin-pages}.test.ts`.
- **Implemented, PR #541 open:** Wanderlust Studio
  admin critique follow-up (2026-11-06; impeccable critique 27/40, all five priority issues).
  Media is photo-first: larger titled tiles with a quiet "No alt text" tag, a detail panel that
  opens with the photo and camera line, selection-shortcut hints, one AI entry per scope, and
  Rename/Delete disabled on All photos. The editor's gallery widget shows Media alt text as
  text (no empty read-only boxes), key facts stack label over value, Preview sits in the
  command bar, the pre-publish alt review is a neutral notice, and all editor chrome is
  English in both locale tabs. Posts hero thumbnails are 6×4rem. Import, AI models,
  Site & backups and waypoint help were cut to one line each with details in disclosures
  (privacy notes stay visible). The journey editor uses the story editor's command bar and
  locale tabs; Pages are flat rows; Users lists accounts first; fieldsets never draw a box;
  Journeys has its own icon. Settings opens on Site identity; backups-off is flagged on
  Settings and the admin Desk. No routes, schema, slugs or server behaviour changed. Uploader
  and site Vitest suites and `tsc` pass; verified in Chromium at 1440 and 390px (editor also
  at 320px) against a throwaway Postgres instance. Files: `uploader/public/{admin.css,media-browser.js,
  media.html,editor.html,editor-galleries.js,editor-title-image.js,editor-linter.js,
  editor-review.js,gallery-metadata-warnings.js,posts.html,index.html,import.html,
  settings.html,users.html,pages.html,journey-editor.html,journey-editor.js,journeys.css,
  auth.js}`, `site/src/i18n/ui.ts`, `DESIGN.md`.
- **Implemented, PR #540 open:** travel map page refinement (2026-11-06), driven by two
  impeccable critiques (21/40, then 26/40). Trips are keyboard-focusable DOM pins showing
  their travel-log entry number (oldest = N°01, as `entryNumberOf`), explained by a legend.
  Pins whose badges would touch fold into a count badge that zooms them apart, or lists them
  when they share one spot. The basemap now shows place names in the page language
  (`layers(…, { lang })`; protomaps emits no labels without it) and a graticule with IBM Plex
  Mono degree labels shared with the homepage chart (`graticuleTicks`/`degreeLabel`).
  Popups show the story's smallest hero variant. Escape closes them and returns focus to the
  opener. Locating from the region-grouped ledger zooms to ≥5. Region filters ("All" resets)
  scroll in one row on mobile. The full map has the basemap `error` fallback, a scripted-only
  loading label, `cooperativeGestures`, no world copies or rotation. Slugs, routes, schema and
  content are unchanged. Files: `site/src/components/pages/MapPage.astro`,
  `site/src/scripts/travel-map.ts`, `site/src/scripts/map-overlays.ts`,
  `site/src/lib/map-data.ts`, `site/src/lib/map-chart.ts`, `site/src/lib/images.ts`,
  `site/src/styles/global.css`, `site/src/i18n/ui.ts`.
- **Done:** release build tolerates Debian snapshot throttling (2026-11-05, owner-approved
  build-pipeline change). The v0.20.0 release run failed four times in `native-build` because
  `snapshot.debian.org` answered GitHub runners with `503 No healthy backends`, and
  `container-toolchain.mjs` ran apt with `Acquire::Retries=0`. It now uses `Acquire::Retries=5`
  (apt's own backoff); the snapshot, package pins and signed-index verification are unchanged.
  Local check: apt 3.0.3 (trixie) fails on one 503 with `0` and recovers with `5`. New recipe
  hash in `docs/superpowers/specs/2026-10-27-issue-304-weak-connection-write-contract.md`.
- **Implemented, release verification pending:** Direct Anthropic browser access (2026-11-04,
  owner-approved high-risk transport change). Existing Custom providers at
  `https://api.anthropic.com/v1` now send the browser opt-in and API-version headers for
  model discovery, reviews, excerpts, captions and photo details. Other origins retain
  their existing headers; no stored settings, keys or server routes change. Uploader tests
  and typecheck pass; Chromium exercised Settings Test and all inference operations against
  a CORS-gated fixture. Live Anthropic preflight succeeds, but authenticated production
  inference and deployment are not claimed. Spec:
  `docs/superpowers/specs/2026-11-04-anthropic-browser-access.md`.
- **Done:** admin sidebar account trigger is avatar-only. The wrapping name/role/chevron badge
  is replaced by a steel-blue avatar button; name and role head the upward account panel above
  Log out. Markup in `uploader/public/auth.js` (text still set via `textContent`, #131), styles
  in `uploader/public/admin.css`, shell description in `DESIGN.md`.
- **Implemented, owner approval pending (High risk):** bundled OSRM street routing whose
  regions follow the stories. The app maps the country of every story with two or more stops
  to one Geofabrik extract; `osrm-fetch` downloads it and `osrm` (`osrm-backend` v26.11.0) builds
  and serves one memory-mapped graph per country and mode, one build at a time. No `.env` region
  list. `ROUTING_INTERNAL_ORIGINS` (`http://osrm:5100-5999`) is the operator-only exemption from
  the `safeFetch` private-address guard; legs bound OSRM snapping to 5 km. Specs:
  `docs/superpowers/specs/2026-11-03-osrm-compose-routing-design.md`,
  `docs/superpowers/specs/2026-11-04-osrm-automatic-regions-design.md`.
- **Implemented, owner approval pending (High risk):** #513 stop routing. Stories without a
  published GPX track can show a line along their ordered stops: per-leg car/bike/foot/straight,
  via points (never public), straight dashed fallbacks for unroutable legs. Computed only in the
  admin via `safeFetch` against owner-configured OSRM endpoints (default empty = disabled);
  stored as `posts.stop_route` with a fingerprint; Publish ships only a fresh route and never
  beside a GPX track. Dump v15. Spec:
  `docs/superpowers/specs/2026-11-03-issue-513-stop-routing-design.md`.
- **Implemented, qualification pending:** #309 journey authoring under the owner-approved
  #308 contract. Separate journey, locale and ordered-member tables; author draft editing,
  admin-only publication/unpublication/deletion; permanent per-locale URL history and explicit
  secondary omission. The language lock includes dormant journey publication. Story removal
  scrubs every working and retained snapshot reference inside the same transaction. Recovery
  format v14 carries all three tables; every restore into this schema needs a journey-aware,
  security-compliant reader, including pre-v14 recovery sets. Public output belongs to #310.
  Full suites, runtime/browser qualification, CI and actual-target reverse-collision evidence
  remain release gates; no deployment or owner-content operation is implied.
- **Done:** Phase 1 (skeleton) + Phase 1b (expedition-log layer) — merged to `main`.
- **Done:** Phase A (Postgres CMS foundation) — Postgres Content Layer loader, body-image pipeline,
  runtime `blog-builder` service, compose/volume wiring — merged to `main`.
- **Done:** Phase B (in-admin editor) — DE/EN tabbed editor (EasyMDE), slug-lock, inline photo
  upload, Save draft, Publish (triggers rebuild), Export all (MDX backups to `/data/backup`).
- **Done:** Phase 2 (WordPress import) — in-admin WXR importer; upload WP export → draft posts
  created with slugs preserved and images re-hosted.
- **Done:** Phase 3 (MapLibre travel map) — map page (`/karte/` + `/en/map/`) plotting all trips as
  pins with popups; homepage `MapTeaser` wired to the map; per-story lazy mini-maps (pin + stops);
  self-hosted PMTiles basemap (zero third-party requests), served at `/map/` by the app;
  progressive enhancement with text/link fallback.
- **Done:** Security hardening — auth rate-limiting, admin-only publish, SSRF/timeout/size-cap on
  remote fetches, path-traversal guards, body-HTML sanitization, security headers. See `SECURITY.md`.
- **Done:** Single-app-container merge + DB backup — collapsed the 4-container stack (nginx /
  blog-builder / uploader / db) into 2 services (`app` / `db`); the `app` container serves the blog,
  admin, and images from one process and runs `astro build` in-process; added a scheduled/on-demand,
  retention-pruned Postgres backup feature (CLI-only restore). See `ARCHITECTURE.md` and
  `docs/superpowers/specs/2026-07-03-single-app-container-design.md`.
- **Implemented, integration qualification pending:** #279 first-run Desk checklist under the
  owner-approved #278 Q1–Q5/P1–P2 contract and separately approved `GET /auth/me` context.
  Postgres `onboarding_state` is install-wide operational state; Identity is optional and
  only Photo/Story/Publish count toward explicit permanent Finish. Hide survives restarts;
  Show is Desk-only; authors retain ordinary draft/upload affordances. Boot captures prior
  evidence before cleanup and classifies before listen. Every supported restore retires via
  the permanent off-DB `onboarding.restore-retired` fence: native restore before GPX staging,
  SQL/host/clone recovery before replacement/activation. Fresh native targets use offline
  `prepare-native-restore`; `onboarding-retire` is fence-only and its lease ends on exit.
  Keep all writers stopped with auto-start disabled across recovery commands. No reset or
  data-deletion shortcut. `/setup`, `/login`, `/auth/status`, auth limits and session policy
  remain unchanged. The recorded pre-merge uploader suite/typecheck and actual browser
  setup → upload → draft → publish → Finish with unsaved identity passed their exercised scope;
  merged-head integration checks, CI and final implementation review are not claimed here.
  See `ARCHITECTURE.md`, `SECURITY.md`, `DESIGN.md` and
  `docs/superpowers/specs/2026-10-27-issue-278-first-run-onboarding.md` for contract/evidence limits.
- **Done:** Editable About page + baked-in travel map basemap (v0.5.0).
- **Done:** AI feature removal + conformance hardening (July 2026) — removed the LM Studio
  caption/batch-uploader feature entirely; settings endpoints became admin-only; a global error
  handler logs unexpected errors server-side and returns sanitized 500s; PR CI added.
- **Done:** AI alt-text restored (2026-07-05) — editor-integrated "Suggest alt text" buttons
  (DE/EN hero + body) + photo uploader, browser-direct to local LM Studio; LM config in the JSON
  settings store; read-only `GET /ai-config` for non-admin authors. See
  `docs/superpowers/specs/2026-07-05-ai-alt-text-editor-integration-design.md`.
- **Done:** Stack upgrade (July 2026) — Node 22 → 26 (DHI images, engines, CI), Postgres 17 → 18,
  Astro 6 → 7 (+ `@astrojs/mdx` 7; `compressHTML: 'true'` kept for v6 whitespace behavior), Fastify
  plugins (`multipart` 10, `static` 9.1.3 — security fix), sharp 0.35, TypeScript 6 + Vitest 4 in
  both apps; CI now also runs the full `astro build`.
- **Done:** Phase 0 of the media-library work (2026-07-26) — published image variants now carry an
  EXIF allow-list instead of full metadata (no GPS/XMP/IPTC), `POST /upload` rejects multi-file
  requests with 413 instead of silently dropping files, an explicit `requestTimeout` is set, and a
  new `audit-exif` CLI subcommand reports the stored corpus's actual EXIF/GPS exposure (found 102
  variants with EXIF, zero with GPS). A `strip-gps` remediation subcommand was deliberately **not**
  built, and its trigger never fired. The "server corpus unaudited" caveat was retired 2026-07-29
  (#68 closed as obsolete): there is no production deployment, and the WXR importer re-hosts via
  `processImage`, so imported photos clear `allowedExif()` at encode time — the allow-list is
  **upstream** of the importer. The 2026-07-29 WXR import then re-hosted 665 photos from other
  devices/years through it. See
  `docs/superpowers/specs/2026-07-26-media-library-and-galleries-design.md`.
- **Done:** Backend rework, epic #69 (2026-07-28) — four approved issues, landed as PRs #76–#79:
  - **#65 galleries** — a fenced ```gallery block rendered as a photo grid, with per-line
    `| WxH | alt="…" | caption="…"` metadata lifted into the `images` map on save and re-attached by
    the MDX exporter. Gallery URLs are allow-listed by **origin equality** (never a prefix match)
    because the markup is injected *after* `rehype-sanitize`; the `images` map is validated at the
    `posts.ts`/`pages.ts` store chokepoint rather than in `validateDraft`, since the WXR importer
    bypasses the latter.
  - **#63 posts list** — hero thumbnails, client-side search/filter/sort (extracted to
    `public/posts-filter.js` so it is testable), and `POST /posts/bulk` with one rebuild per batch
    and per-post failure reporting. Also fixed a live bug: `pgPostStore` formatted the `date` column
    with `toISOString()`, walking a post's trip date back a day per re-save on any host east of UTC.
  - **#64 + #73 media library** — `media`/`media_folders` tables, virtual folders, bulk
    drag-and-drop upload with an **async encode queue** (concurrency 2), a shared build/encode mutex
    (`work-lock.ts`) where a build preempts the encode backlog, a publish gate that refuses while a
    referenced photo is not `ready`, disk↔database reconciliation, backup dump **v3**, `GET /media`
    at session level **with GPS/uploader redaction for non-admins**, a `/data` free-space
    precondition (507) and `mem_limit`/`memswap_limit` on the app container.
  - **#70 duplicate post** — "New from this one": structure copies, identity resets, slugs asked for
    up front. Zero server change.
  - **Review fixes** — nine findings from the PR re-review: the gallery fence normalizer became a
    line scanner (the old regex rewrote a nested ```gallery example and missed CommonMark's
    longer-closing-fence rule), the media-sync missing-file sweep now paginates past the 200-row
    page cap, `mediaSync.run()` is sequenced before `encodeQueue.recover()`, `POST /media/retry`
    rolls back its status flip on a failed enqueue, `memoryMediaStore.upsert` mirrors the pg
    `ON CONFLICT` clause, and `duplicatePayload` deep-copies the structures it carries.
- **Done:** #75 gallery picker (2026-07-28) — "Insert / edit gallery" on both locale tabs of the
  editor opens the media library in multi-select mode with an ordering strip, and writes the same
  ```gallery text an author would type by hand (no server change; `normalizeGalleryFences` still
  lifts the metadata at the store chokepoint). Two invariants carry the weight, both with
  `@ai-warning`s and tests: the picker seeds its selection from the POST, not from whichever library
  page is loaded, or editing an older post's gallery silently drops the photos the library never
  paged into view; and `public/gallery-fence.js`'s fence scanner must agree with `rewriteFences` in
  `src/body-content.ts` about what a gallery is and where it ends — `test/gallery-fence-parity.test.ts`
  runs both over one corpus, and is the only thing keeping the duplicated rule honest.
- **Done:** #66 gallery polish (2026-07-29) — three layout modes selected by a `#layout:` line
  **inside** the fence (an info-string argument on the opener is unimplementable: the info string
  is discarded before `body-images.ts` ever sees it), plus a `<dialog>` lightbox on all three.
  `site/src/lib/gallery-layout.ts` holds the justified-row partition and the directive reader,
  pure and `astro:`-free because draft preview runs it under `tsx`. An unknown or missing mode
  falls back to the default — `breakout` at the time, `column` since 2026-09-20 (see the story
  spread entry below). The last row is capped at the
  height of the row **above** it, emitted as a container percentage — a fixed-pixel cap computed
  at the design width left the remainder 450px tall beside 210px rows on a tablet. The mode is
  chosen in #75's picker (`layouts`/`layout` options; `GalleryFence.layoutOf`/`withLayout`), whose
  directive round-trip is the risk the #66 review named and is now tested against the renderer's
  own reader. `preview.test.ts`'s CSS parity guard was **strengthened**, not weakened: it now
  scrapes selectors nested inside `@container` blocks too, where the new breakpoints live.
  Lightbox CSS lives with its island rather than in `global.css`, so it is not dead CSS
  hand-mirrored into `preview.ts` — the lightbox does not run in draft preview at all.
- **Done:** WordPress content import (2026-07-29) — the real WXR export imported: 9 DE/EN pairs,
  **665 photos re-hosted**, all under their live WordPress slugs. Required fixing the importer,
  which silently dropped every gallery: Elementor renders galleries as bare `<a href>` anchors with
  no usable `<img>`, so Turndown produced empty `[](url)` links that the re-host pass never matched.
  `wp-content.ts` now folds Elementor slideshows into ```gallery fences using the widget's own
  `data-elementor-lightbox-slideshow` (grouping) and `-title` (alt), and re-hosts once per
  translation pair. Ten published stub posts were deleted first — eight were fictional placeholders
  with no WordPress counterpart, and two carried **wrong EN slugs** (`4-days-in-bucharest`,
  `sun-and-adventure-rhodes`) that violated the SEO slug contract; the import restored the real
  ones. Imported posts are drafts with placeholder `country`/`region`/`coordinates` that
  `validateForPublish` rejects until an author completes them.
- **Done:** #87 fix — `country` and `keyFacts` moved from `PostShared` to `PostLocale`
  (2026-07-30). Both were app-layer fields shared across the DE/EN pair even though the `posts`
  table already stores them per row, so `upsertDraft`'s two `writeLocale` calls always wrote
  whichever locale saved last into both rows, and `get()` read the DE row's values back for both —
  the English page silently showed the German country name after any save. `stops[].name` stays
  shared for now: unlike `country`/`keyFacts`, it mixes geographic (non-prose) lat/lng with a
  translatable name in one array, and a correct per-locale split needs either duplicated
  coordinates (drift risk) or index-parallel per-locale name arrays (desync risk on reorder) — a
  bigger design decision than this fix, left for a follow-up if it's ever prioritized. The
  `posts` table and the Astro loader (`postgres-loader.ts`) were already per-row/per-locale;
  only the uploader's `PostShared`/`PostLocale` split, the editor UI, MDX export, and the WXR
  importer's placeholder needed to change.
- **Done:** #85 WXR importer hardening (2026-07-30) — the importer survives a real export.
  Four decorators around the existing `rehost` seam, in a load-bearing order pinned by tests:
  `sharedRehost( resume+tally( retry( pace( rehostImage ) ) ) )`. Retry and pacing MUST stay below
  `sharedRehost`, which memoises **rejected** promises. Pacing is an **elapsed gate**, so a
  fetch+encode that already outlasted the delay pays nothing. Retry covers only transient
  `FetchError`s, classified off new additive `kind`/`status`/`code` tags rather than message text —
  never a `sharp` decode or an `ENOSPC`, and never `ENOTFOUND`.
  **Resumability is derived from disk, with no state file**: the importer's keys are deterministic
  and un-hashed (every other write path appends `-<hash8>` via `contentHashKey`), so
  `/data/images` *is* the record and `walkStorageKeys` already indexes it. Fail-closed on a partial
  variant set; the hero slot is never resumed because its key encodes no URL identity. Blast radius
  is bounded by `retryBudget` (retries only, so a large export still works), a per-host
  consecutive-failure breaker, and a single-flight 409 on `POST /import` — needed because "run it
  again" is now the documented recovery path. Warnings come from one place instead of three, carry a
  stable reason instead of the raw undici message (which leaked an RFC1918 oracle to non-admin
  authors), and are capped. See
  `docs/superpowers/specs/2026-07-30-wxr-import-hardening-design.md` and `SECURITY.md`.
- **Done:** #96 per-import cap on distinct images (2026-08-25) — bounds the first-attempt
  amplification that #85 deliberately did not claim to cover. The re-host cache is scoped per
  translation pair, so one attachment URL referenced from N groups is fetched N times, and a 25 MiB
  export can reach roughly 40,400 fetches of one third-party URL that **keeps answering** (the
  per-host breaker cuts that to ~20 only when the target is *failing*). `importWxr` now counts the
  distinct (pair, url) re-host operations BEFORE fetching anything and, if the total exceeds
  `maxImages` (default 20,000), throws `ImportTooLargeError` — no work performed, no partial state;
  the `/import` route maps it to a 400 naming the count. 20,000 sits well above a legitimate export
  (the real one was 665 photos) and well below the attack. See `SECURITY.md` (SSRF section).
- **Done:** #100 honest post-tier counters in `ImportSummary` (2026-08-25) — the old single
  `skipped` conflated four unrelated outcomes, so a re-run of an already-published export read
  the same as an export rejected at the import boundary. The summary now names each bucket —
  `imported`, `updated`, `skippedPublished`, `rejected` (a missing translation or an unsafe
  slug, i.e. the path-traversal defence firing), `failed` (a thrown `upsertDraft`) — and every
  group lands in exactly one, so the buckets sum to the group count. `POST /import` 400s only
  when the export yields no groups at all: an all-published re-run is a 200 with
  `skippedPublished`, and `import.html` shows each bucket by name with a dedicated callout for
  `rejected` — the same treatment #85 gave un-hosted photos.
- **Done:** #117 rescan re-queues what it finds (2026-09-05) — `POST /media/rescan` ran only the
  disk sync, which inserts a crashed upload (original on disk, no variants) as `processing`; only
  `encodeQueue.recover()` re-seeds the queue from that status, and it was called from the boot
  chain alone, so an admin's Rescan stranded exactly the rows it discovered until the next restart
  (`/media/retry` skips `processing`). `createReconciler` in `media-sync.ts` is now the single
  entry point — sync **then** recover — for both boot and the route, and the report carries a
  `recovered` count. See `docs/superpowers/specs/2026-09-05-rescan-reconcile-design.md`.
- **Done:** #119 empty slug = unset (2026-09-05) — the write-DE-first workflow broke at the
  second post: the editor sends `en.slug: ''` while the EN title is blank, and both stores plus
  `posts_locale_slug_idx` treated `''` as a taken slug (`duplicate_slug`). `''` is now the
  per-locale "no slug yet" sentinel: exempt from `validateDraft`'s format check and from the
  duplicate pre-check, and the unique index is partial (`WHERE slug <> ''`), migrated on boot by
  a DROP+CREATE in one transaction when the pre-#119 non-partial form is found. Real slugs stay
  unique, `validateForPublish` still refuses `''`, and `exportPost` no longer writes
  `trips/en/.mdx`. See `docs/superpowers/specs/2026-09-05-empty-slug-unset-design.md`.
- **Done:** #99 pair identity in the WXR importer (2026-09-05) — `importWxr` matched an incoming
  group to a stored post through one flat map of *both* slugs of every post, so a group whose EN
  slug equalled an unrelated post's DE slug bound to that post's `translationKey` and `upsertDraft`
  overwrote it (Golden Rule 2). Pair identity is now the (DE slug, EN slug) tuple matched as a
  unit: both slugs owned by one pair → `updated`; no overlap → new pair; **any** other overlap —
  one slug matches, the two slugs belong to two different posts, or a cross-locale namesake — is
  `rejected` before any fetch with a warning naming the owner, and the same rule holds between
  groups of one export. The namesake is rejected rather than admitted because the re-host keys are
  `trips/<slug>/…` with no locale segment (#85's disk-derived resume depends on them), so a new
  pair would write its photos over the existing post's variant files. See
  `docs/superpowers/specs/2026-09-05-wxr-import-pair-identity-design.md`.
- **Done:** #97 `POST /import` is admin-only (2026-09-06) — the last session-level surface that
  wrote gigabytes under `/data` and made outbound fetches the server does not choose. The
  preHandler flipped to `requireAdmin`, `import.html` gates on `ensureAuthed({ admin: true })`,
  and the "Import WXR" nav entry is admin-only so an author never sees a link that bounces them.
  It also resolves the #90 coherence gap: the `importDelayMs`/`importRetries` knobs in `/settings`
  were admin-only while the import they governed was not. See
  `docs/superpowers/specs/2026-09-05-import-require-admin-design.md`.
- **Done:** #95 import encodes take the work-lock (2026-09-06) — `rehostImage` now runs its
  sharp encode + variant writes under `workLock.runShared()`, so a multi-minute WXR import can no
  longer run `sharp` beside `astro build` in one `mem_limit`'d container; a waiting Publish preempts
  the import at the next photo boundary, exactly as it does the encode queue. The **fetch stays
  outside** the lock — a stalling source host must not delay a Publish. The single process-wide
  lock is threaded `main.ts` → `buildServer({ workLock })` → `importWxr({ lock })`; a route test
  pins that it is the SAME instance the builder and queue hold. See
  `docs/superpowers/specs/2026-09-05-import-work-lock-design.md`.
- **Done:** #118 variant-set completeness + atomic writes (2026-09-05) — media-sync called a key
  "present" on its **first** variant file, so a crash after `-640.avif` alone was backfilled as
  `ready`, the publish gate passed it, and the live `<picture>` 404'd on `-1280.webp`; a partial
  restore of `/data/images` likewise left `ready` rows `ready` because the `-orig` counted. The
  walk now records the full `(width, format)` set per key and `isCompleteSet` checks it against
  `variantWidths(intrinsic) × FORMATS`, with the intrinsic width **probed from the retained
  original** — never the largest surviving variant, because variants are written in ascending
  width and a top-truncated set is indistinguishable from a complete set for a smaller photo.
  Backfill: complete → `ready`; partial with original → `processing` (re-queued by the same
  reconcile pass); partial without → `missing`. The prune demotes a `ready` row the same way
  (`demoted` in the report), with a no-probe fast path against the row's own recorded width.
  `storage.ts` writes originals and variants to a `.part-<hex>` temp and renames into place, so
  a truncated file can never carry a final name — which also closes the WXR resume gap #85 left.
  See `docs/superpowers/specs/2026-09-05-variant-set-completeness-design.md`.
- **Done:** #125 CommonMark image destinations in the WXR importer (2026-09-05) — Turndown writes
  `![alt](src "title")` (Elementor titles every image with its filename), escapes `(`/`)`, wraps a
  spaced destination in `<…>` and escapes `]` in alt; the importer's naive regex captured
  `src "title"` as the URL, so `safeFetch` requested a bogus address and the common single-image
  case was "download failed" and left hot-linked. `markdownImages` in `wp-content.ts` now parses
  the Turndown-producible subset of CommonMark and decodes the destination; both extraction sites
  (`buildLocale` and #96's `rehostUrlSet`) use it, keeping the pre-flight count honest. Classic
  `[gallery ids]` and `[caption]` shortcodes expand before Turndown through the existing Elementor
  gallery pipeline instead of surfacing as escaped junk. See
  `docs/superpowers/specs/2026-09-05-wxr-import-image-destinations-design.md`.
- **Done:** #122 slug auto-derivation guard (2026-09-05) — the editor re-derived the slug from
  the title on every keystroke of an unpublished post, so fixing a title typo in a WXR-imported
  draft silently replaced its live WordPress slug (Golden Rule 2). Derivation now only fills an
  *automatic* slug (new post; turned off by typing into the field or by any loaded slug, back on
  when the field is cleared), and a save that changes an existing draft's non-empty slug asks the
  author with both URLs named, sending `confirmSlugChange: true`; `POST/PUT /posts` refuse such a
  rename without the flag (409 `slug_change_unconfirmed`), so no client can rename a draft by
  accident. Filling an unset (`''`) slug never asks. See
  `docs/superpowers/specs/2026-09-05-slug-derive-guard-design.md`.
- **Done: #110 bounded site build (2026-09-05)** — `astro build` was spawned with no deadline
  under the exclusive build/encode lock, so a child hung on a silently unresponsive Postgres held
  every later publish, rebuild and encode until a manual restart while `/health` stayed green.
  `build.ts` now SIGKILLs the child after `BUILD_TIMEOUT_MS` (15 min) and reports a distinct
  `BuildTimeoutError`; both Content Layer loaders read through `site/src/lib/loader-pool.ts` with
  connection/query timeouts so the hung-DB case fails in about a minute. The child's stderr
  stays in server logs; since #297 callers receive a fixed failure code and safe copy.
  The release copy stages into `releases/.<stamp>.partial` and renames into place (a
  release dir is complete or absent), with leftovers swept at the next run; the boot-time build
  retries with backoff (`bootstrapRelease`) and `/health` reports `release` as information, never
  a verdict. See `docs/superpowers/specs/2026-09-05-build-timeout-and-recovery-design.md`.
- **Implemented, unmerged: #297 build reporting (2026-10-29)** — build attempts persist in
  unserved `site/build-state.json`; restart marks a previous running attempt interrupted.
  Admin-only/no-store `GET /rebuild/status`, Desk and Settings report the attempt separately
  from the observed live release. Editor/About preserve acknowledged save tokens after
  rebuild failure; CLI output is classified and points to server logs. Neither metadata
  failure nor post-promotion pruning changes a successful promotion. See
  `docs/superpowers/specs/2026-10-27-issue-297-publish-recovery-design.md` for qualification
  evidence and remaining PR/stack gates.
- **Done:** #113 images archive safety (2026-09-06) — the incremental `images-*.tar` no longer
  leaks its multi-GB `.tmp` on a failed or interrupted run (unlinked in `catch` and from a
  synchronous `process.on('exit')` hook, so `docker stop`'s SIGTERM is covered; a SIGKILL
  leftover is swept at boot and before each run), refuses with a recorded `lastError` when the
  estimated tar plus the `/upload` reserve would not fit `/data`, and derives its mtime cutoff
  from the archives on disk when `state.json` is corrupt, missing, or hand-emptied of tars —
  incremental from the newest stamp, or a fresh full chain — instead of re-tarring ~11 GB.
  `readState` validates every field (a garbage timestamp used to become `NaN` and silently drop
  files from the chain). `POST /backups` answers 409 while a run is in flight, and the schedule
  is anchored to UTC-day / Monday-week windows instead of drifting an hour per day. See
  `docs/superpowers/specs/2026-09-05-images-archive-safety-design.md`.
- **Done:** #114 `restore` CLI safeguards (2026-09-06) — the CLI went from argv straight to the
  `DELETE`s. It now refuses file names outside `BACKUP_FILE_RE`, rejects unrestorable versions
  (`readDump`, shared with `restoreDatabase`) before doing anything, prints the target database
  (never the credentials) plus the dump's and the live per-table counts, requires the literal
  `yes` or `--yes`, and writes a pre-restore dump via `dumpDatabase` into
  `${BACKUP_DIR:-/data/backup}/db` **before** the transaction — aborting if that dump fails
  (Golden Rule 3). One trap worth knowing: dump names have one-second resolution and
  `atomicWrite` renames over an existing file, so a back-to-back undo, two scripted `--yes` runs,
  or a scheduled backup landing in the same second would have overwritten the pre-dump (or the
  file being restored). The no-clobber rule therefore lives in `dumpDatabase` itself, shared by
  every writer, and it is atomic across processes — the finished temp file is published with
  `link(2)`, which fails with `EEXIST` where `rename` would clobber, and a taken name advances
  to the next free second (`createdAt` keeps the real time). See `docs/superpowers/specs/2026-09-05-restore-cli-confirmation-design.md`.
- **Done:** #92 async WordPress import with a progress endpoint (2026-09-06) — `POST /import`
  now runs only the pre-flight on the request path (parse, group validation, the #96 cap, the
  #94 free-space check — every refusal keeps its status code) and hands the multi-minute run to
  `import-jobs.ts`, answering 202; `import.html` polls the admin-only `GET /import/status`.
  `importWxr` became `prepareImport(...).run()` with a progress callback. Progress and outcome
  live in a new **`import_jobs`** table (operational state: excluded from backups, pruned to 20
  rows); boot marks a row the previous process left `running` as `interrupted`, and the page
  says "run it again" — #85's resume makes that free for photos already on disk. Deliberately
  NOT on `encode-queue.ts`: the whole import under `runShared` would hold every Publish off for
  its duration, the opposite of #95. See
  `docs/superpowers/specs/2026-09-05-async-import-job-design.md`.
- **Done:** #126 re-runs merge into existing drafts (2026-09-05) — `importWxr` rebuilt every
  matched draft pair from the export (placeholders and all) and `upsertDraft` overwrote every
  column, while `import.html` promised that re-running was safe and #85 made re-running the
  documented recovery path for un-hosted photos. A re-run over an existing draft is now a **URL
  substitution over the author's stored pair**: `shared`, per-locale fields, body text, alt edits,
  removed photos and a hand-picked hero survive; only the WordPress URLs this run re-hosted are
  swapped in (via the same `applyRehosts` pass `buildLocale` uses on a fresh body), and an empty
  hero slot takes the recovered featured image. The wholesale rebuild is opt-in
  (`overwriteDrafts` multipart field → `ImportDeps.overwriteDrafts`; a checkbox with a scope-naming
  confirm on the page) for "I changed it in WordPress and re-exported". Skip-by-default was
  rejected because it would have made the safe action useless and the useful one destructive. See
  `docs/superpowers/specs/2026-09-05-wxr-import-merge-existing-drafts-design.md`.
- **Done:** #93 `safeFetch` re-validates redirect hops and resolves hostnames (2026-09-05) — the
  SSRF chokepoint no longer lets undici follow a redirect blind. `redirect: 'manual'` plus a
  hand-rolled hop loop (cap 5): every `Location` is resolved against the current hop and put
  through the same scheme/credential/literal check as the first URL, then the hostname is resolved
  (`dns.lookup`, all records) and refused if *any* answer is internal — one `net.BlockList` covers
  loopback, RFC1918 (which the old literal check did **not** block), CGNAT, link-local, multicast,
  the IPv6 equivalents and IPv4-mapped forms. One `AbortController` spans every lookup and hop;
  redirect bodies are cancelled so the byte cap applies where the bytes are. No new `FetchError`
  kind: a refused hop is `blocked`, the hop cap is `http` with the 3xx status, a resolver failure
  is `network` with its code, so #85's retry classifier is untouched. The #90 decision to decline
  this ("WP media URLs legitimately redirect") holds in spirit — hops are followed, just judged
  first — and was verified against a live redirecting `node:http` server. Residual: DNS rebinding
  proper (zero-TTL flip between the check and undici's connect-time lookup) is narrowed, not
  closed; pinning needs `undici` as a dependency and was declined. See
  `docs/superpowers/specs/2026-09-05-safe-fetch-redirects-design.md` and `SECURITY.md`.
- **Done:** #109 login lockout redesign + single password policy (2026-09-05) — the per-account
  lock on `/login` was a self-service denial of service: five failures from anywhere locked the
  public admin username for 15 minutes, correct password or not, so an unauthenticated client
  could keep the admin out indefinitely. The budget is now **100 failures / 15 min across all
  sources**, ten times the per-IP limit, so a single address is cut off long before it can lock
  anyone while a distributed guess is still bounded to 100 per window (NIST SP 800-63B §5.2.2).
  Both limiter maps are bounded (10 000 keys, expiry-ordered O(1) eviction that can only forget a
  counter, never refuse) and usernames are capped at 64 so attacker-sized keys never enter them.
  The 12–1024 password rule moved into `hashPassword` (`assertPasswordPolicy`), so the routes, both
  stores and the CLI `set-password` recovery path — which used to accept a 1-character admin
  password — share one rule. See `docs/superpowers/specs/2026-09-05-login-lockout-design.md` and
  `SECURITY.md` (*Rate limiting*).
- **Done:** #124 no inline `style` in author markup + draft-preview CSP (2026-09-05) — the
  sanitize schema allowed unconstrained `style` on `span`/`code`/`pre` for Shiki's colours, and
  since Astro passes raw HTML through, an author could ship a full-viewport overlay with a
  third-party `url()` to every reader page and the preview. Shiki now emits **classes** instead:
  `site/src/lib/shiki-classes.ts` registers a transformer in both `astro.config.mjs` and
  `MARKDOWN_OPTIONS` (still lockstep-tested) and generates `SHIKI_CSS` from the same theme
  object, inlined by `Base.astro` and by `preview.ts`; `style` is off the schema for every
  element. `GET /posts/:tk/preview` carries a deny-by-default CSP (`default-src 'none'`,
  images from the app's own origin, inline styles only, no scripts). See
  `docs/superpowers/specs/2026-09-05-sanitize-style-csp-design.md` and `SECURITY.md`.
- **Done:** #133 media store input hardening (2026-09-06) — four defects with one shape: the
  memory store accepted input Postgres or the filesystem rejected, so the unit suite never saw
  the 500. `POST /upload` now validates the folder and the versioned key **before**
  `storeOriginal` (a bad folder used to leave an orphan original the reconcile adopted as an
  anonymous `processing` row); `cleanText` strips `\p{C}` like `normalizeTags` (a NUL in a title
  was a pg-only 500); `assertSafeKey` caps keys at `MAX_KEY_LEN` = 200 chars and
  `MAX_KEY_DEPTH` = 8 segments — a cross-lane contract every key producer (the un-hashed WXR
  `trips/<slug>/<name>`, #98) must fit inside; and `renameFolder`/`deleteFolder` run their check
  and both rewrites in one transaction, so media rows can never point at a folder the tree does
  not list. See `docs/superpowers/specs/2026-09-06-media-store-input-hardening-design.md`.
- **Done:** #91 publish gate refuses un-hosted body images (2026-09-06) — a failed WXR re-host
  left the WordPress URL in the body, and nothing stopped publishing it: `validateForPublish`
  looks only at the hero and `notReadyPhotos` filtered a foreign origin out (`srcToKey` → null),
  so the live page hot-linked the old domain (inline image) or silently lost the photo (gallery
  line) — and after the DNS cutover both 404. `foreignImageUrls(body, imageOrigin)` in
  `publish-gate.ts` **renders** the body with the build's own `renderMarkdown` and reads every
  `img`/`source` URL and gallery line from the sanitized hast tree (`analyzeRenderedBody` in
  `site/src/lib/body-images.ts`, before `images` resolution) whose origin is not the image host, by
  **origin equality** on the URL *resolved against that host* — a browser gives an origin-less
  reference the page's, so `//old.example/a.jpg` hot-links and `https:old.example/a.jpg` does not;
  `POST /posts/:tk/publish` and the bulk action refuse (409, count + up to five examples) before
  the media-store check. Rendering instead of scanning is the lesson of the review: three rounds
  of a text scanner each found a fresh divergence from the renderer (code spans across blocks,
  backticks inside attributes, `&colon;`, …), and every one was a silent bypass or a false refusal
  on a named-sensitive surface — two parsers of one grammar cannot be kept in agreement by tests.
  The `images` map is deliberately not consulted (never pruned, no UI to fix a stale key). See
  `docs/superpowers/specs/2026-09-06-publish-gate-foreign-images-design.md` and `SECURITY.md`.
- **Done:** #137 revisions die with their post (2026-09-06) — `post_revisions` has no foreign
  key (`posts` is keyed `(translation_key, locale)`) and `remove()` deleted only `posts`, so up
  to 20 full-body snapshots of a deleted post stayed readable by any author holding a revision
  URL, and — being excluded from backups by design — were never pruned either.
  `pgPostStore.remove` now deletes post and revisions in one transaction — two statements, not a
  data-modifying CTE, whose shared snapshot would miss a revision committed by a save the delete
  had to wait for — `ensureSchema` sweeps orphans left by earlier deletes once per
  boot, and `GET /posts/:tk/revisions/:id` 404s when the post is gone, like the list route. See
  `docs/superpowers/specs/2026-09-06-delete-post-revisions-design.md` and `SECURITY.md`.
- **Done:** #129 blog serving no longer depends on the session store (2026-09-06) — a global
  `onRequest` hook resolved the `sid` cookie against Postgres on every request, so while the
  database was down or hung every public page and image the owner's own browser loaded (the
  admin cookie has `path=/` on the shared host) answered a sanitized 500 while anonymous readers
  were fine — the opposite of the "blog stays up without the DB" design `/health` is built on.
  `createAuthn(users, sessions)` now hands each route its preHandler (`optionalAuth`,
  `requireAuth`, `requireAdmin`) and only a route that declares one queries for a session; the
  blog, image host, basemap and `/admin/*` static pages never do. A failing store on a guarded
  route stays a 500, never "anonymous". When this lands on `dev`, `/health` (#132: disk figure for
  admins only) must declare `optionalAuth` — its own test fails otherwise. See
  `docs/superpowers/specs/2026-09-06-lazy-session-resolution-design.md` and `SECURITY.md`.
- **Done:** Story spread + column galleries by default (2026-09-20) — the owner asked whether
  the WordPress post layout (an opening row of intro / facts / contents / photo, and galleries
  the same width as the text) should carry over. The spread was rebuilt rather than ported:
  from `lg` the story page is the 1112px content box split into a reading column
  (`--container-story-column`, 648–728px) and a **floated rail** (`--container-story-rail`,
  18–21rem) holding Contents, Key Facts and the route map open, with the arrival stamp moved
  to the top-right corner above it; below `lg` the same three are collapsed disclosures stacked
  above the article, exactly as before, plus the map, which used to sit after the body. A float
  and not a grid because the article is one rendered body that cannot be split around a
  sidebar, and `clear: right` on the wide gallery modes keeps them from running under the rail
  (a gallery's own formatting context does **not** avoid the float — it sits outside the
  article's inline range; measured). The WordPress body width itself (1140px, ~140 characters a
  line) was deliberately not copied. `DEFAULT_GALLERY_MODE` flipped `breakout` → `column` in
  both trees (`gallery-layout.ts`, `gallery-fence.js`, the picker's option order), so every
  fence without a directive flips on the next rebuild — that is the intent, and the picker now
  writes `#layout: breakout` for a gallery that should stay wide. On a desktop a break-out spans
  the whole spread from the column's left edge (`100cqw`) instead of centring on a column that no
  longer sits at the centre. The rail's disclosures are opened by a synchronous inline script on
  a `≥ 64rem` viewport (no-JS desktop: collapsed but working), and `initStoryContents` takes the
  same media query so a section link in the rail focuses the heading without collapsing the list.
  See `DESIGN.md` (Layout → The story spread; Break-out; Story contents; Story Opening).
- **Done:** Opening spread only, centred body, square galleries (2026-09-20) — the rail now
  sits beside the story's **first section** alone (`site/src/lib/story-opening.ts` cuts the
  loader's rendered HTML at the first top-level heading that has content before it, so an
  intro heading + paragraphs + first photo make the opening, and the Cuyabeno double-`##`
  start is one opening rather than an empty one); the rest of the story runs **centred at
  50rem** (`--container-story-wide`) with the divider and pagination on the same measure.
  `.story-spread` (float container, `display: contents` below `lg`) is the rail's containing
  block, so it stays off the centred body while the mobile contents strip still spans the
  whole story; `#story-body` became the class `.story-body` on both articles. The story
  hero lost the `N°` (homepage hero keeps it) and carries the coordinates on the field line
  beside date · country. Galleries are partitioned to a **square** (`partitionRows`: row
  count nearest the width, evenest rows within it by DP, every row fills, order preserved)
  with a **168px floor** on multi-photo rows so a 37-photo gallery grows tall rather than
  becoming a contact sheet; the only remaining `--jgal-maxw` cap holds a lone portrait at the
  square's height. `COLUMN_WIDTH` is now 800 (the wider column), so column `sizes` hints never
  under-fetch. Published pages change on the next rebuild. See `DESIGN.md` (The story spread;
  Story Opening; Galleries).
- **Done:** Imported story semantics + import/publish guards (2026-09-20) — all 18 locale rows
  from the nine WordPress story pairs were normalized in the working copy after a database dump:
  per-locale facts moved from `Eckdaten` / `Key data` body blocks into `keyFacts`, empty legacy
  TOC headings disappeared, 43 Elementor `Heading:` + subtitle pairs became one
  `Heading — Subtitle`, Galápagos opening hard breaks became paragraphs, and both Cuyabeno body
  H1s became H2s. The filename-pattern alts on 1,047 unique captionless gallery photos were
  cleared to explicit decorative alts rather than replaced with invented descriptions; the
  warning-only alt audit now reports future filename alts. Hero focus was set for the two portrait
  heroes and the Galápagos iguana, and four curator-selected Galápagos/Cuyabeno fences opt into
  `#layout: breakout` without removing photos. `htmlToMarkdown` now repairs the imported structure,
  while `validateForPublish` refuses real body H1s (but ignores fenced examples). Published
  snapshots remain unchanged until the author publishes each story. See
  `docs/superpowers/specs/2026-09-20-imported-content-semantics-design.md`.
- **Done:** One measure for the story spread and body (2026-09-20) — the opening spread
  (column + rail, 1112px) and the centred body below it (800px) now share `--container-story-wide`
  = `60rem` (960px): the spread shrank, the body grew, and their edges meet. Inside the spread
  the rail is a fixed `18rem` and the column the remainder (`39rem`, 624px); the hero title grid
  is the same 960px box. The rail's inner `max-height` + `overflow-y: auto` is gone — it put a
  second scrollbar beside the page's — so a rail taller than the opening simply sets the spread's
  height. `COLUMN_WIDTH` in `gallery-layout.ts` is 960 (three landscapes a row still clear the
  168px floor: 208px). Published pages change on the next rebuild. See `DESIGN.md`.
- **Done:** Admin shell + AI provider registry (2026-10-19, branch `feature/admin-ui-shell`).
  The admin shell is exactly the viewport: masthead and sidebar never scroll, the gray canvas
  gutter stays visible, and `.cms-workspace` is the one scroll container (`--cms-workspace-h`
  sizes sticky descendants such as the editor inspector), with a minimal shadow on every side.
  The masthead's Content/Media/Manage links and the sidebar's "My journal" header are gone; Log
  out lives in an account menu on the user badge at the sidebar's foot. The editor's page title
  is visually hidden (still the page's `h1`); Story details collapses with a panel icon into a
  slim right-hand rail on desktop, and on phones the drawer opener is the last command-bar
  action — never left of More actions. Settings became vertical tabs (AI models · Images ·
  Comments · Site & backups, mirrored in the URL hash); Images gained **Compare quality**
  (admin-only `POST /settings/image-preview`, in-memory, no EXIF, work-lock + single-flight —
  `docs/superpowers/specs/2026-10-19-image-quality-preview-design.md`). The posts list's "New
  from this one" duplicate (#70) was removed, and with it `posts-duplicate.js` and
  `AdminConfirm.askFields`. **HIGH risk, owner-approved:** the single shared `ai_api_key` was
  replaced by a provider registry — named providers with their own base URL and their own
  encrypted key, a default, and per-use-case assignments — with a boot migration that copies the
  old key envelope to the providers that used it (no decryption) and keeps
  `settings.json.pre-ai-registry`. Model fields are dropdowns filled automatically from each
  assigned provider's `/models` (owner decision). `/ai-config`'s consumer shape is unchanged. See
  `docs/superpowers/specs/2026-10-19-ai-provider-registry-design.md`, `SECURITY.md` (*Secrets*)
  and `DESIGN.md` (Admin authoring). **HIGH risk, owner-approved:** four new regions — Asia,
  Africa, Oceania, Antarctica (DE/EN slugs `asien`/`asia`, `afrika`/`africa`,
  `ozeanien`/`oceania`, `antarktis`/`antarctica`) — with an idempotent widening of
  `posts_region_check`; a region page is built and linked only once its locale has a published
  story (`liveRegions` in `site/src/lib/trips.ts`). See
  `docs/superpowers/specs/2026-10-19-new-regions-design.md`.
- **Done:** Single-language publishing and primary-language configuration, epic #282 (#283
  contract, owner-approved 2026-10-27; #284 uploader and #285 site merged to `dev` 2026-11-01;
  docs closed 2026-11-01). **HIGH risk, owner-approved**, including the Golden Rule 2 amendment
  for EN at root. Four modes — DE+EN DE-primary (simonswanderlust.com, byte-identical route set
  pinned against the pre-change baseline), DE+EN EN-primary, DE-only, EN-only — stored in the
  Postgres singleton `site_language` (`uploader/src/db.ts`; `uploader/src/language.ts` owns the
  store and transition rules). Both locale rows of a story still exist; an absent locale is
  `slug = ''` + `omitted = true`, made unpublishable by the `posts_omitted_unpublished` CHECK.
  `GET /language` is session-level, `PUT /language` admin-only (`uploader/src/server.ts`); the
  primary is locked at the first story/journey publish (`locked_at`, also derived from any
  retained `published_at`), after which only *adding* the secondary is allowed — changing the
  primary is 409 `language_primary_locked`, removing a locale 409 `language_locale_published`
  — so **no mode change moves a published URL** (`uploader/test/language-mode.integration.test.ts`
  compares the URL set before/after every transition). Mode changes, publishes, page saves and
  draft saves serialize on `site_language … FOR UPDATE` first, then pair/journey/namespace
  locks; the rebuild runs only after commit. `uploader/src/build.ts` hands the child
  `SITE_LANGUAGE_JSON` from the same exported `REPEATABLE READ` snapshot as content;
  `site/astro.config.mjs` → `resolveBuildLanguage` re-reads `site_language` and fails the build
  on a mismatch. Routes come from one dynamic page (`site/src/pages/[...path].astro`,
  `publicRoutes`) and `localePrefix`; the EN-at-root map word is `/travel-map/` because the app
  owns `/map/*`. Single-language builds contain no absent-locale route, link, feed, `hreflang`,
  switcher item or retained text (`site/test/built/routes.test.ts` marker grep). Comments are
  bound to the committed published locale set (`getPublishedLocales`; `POST` 400 generic, `GET`
  filtered; admin queue keeps and labels hidden rows). Dump **v12** (`LANGUAGE_DUMP_VERSION`)
  carries `site_language` + `posts[].omitted`; restore replaces the live mode and the CLI needs
  `--accept-language-change` on a locked install whose mode differs; boot writes a
  pre-migration recovery set first. WXR import skips disabled-locale items, MDX export writes
  enabled non-omitted rows only, legacy WP redirects apply to DE-primary installs only. The
  first-run language step (#281) is a conditional add-on, not required by #282. See
  `docs/superpowers/specs/2026-10-27-issue-283-language-mode-contract.md` (§21–24 hold the
  #284/#285 qualification evidence), `SECURITY.md` (*Language modes — reconfirmation and
  leakage review*), `ARCHITECTURE.md` (*Language modes*) and `DESIGN.md` (*Language switcher
  per mode*).
- **Implemented, release pending:** #347 native image decoder hardening (2026-10-27,
  owner-approved). Both locks resolve sharp 0.35.5 / libvips package 1.3.4; uploader's
  install-script permission follows sharp 0.35.5. DHI ARM64 and emulated AMD64 candidates
  loaded the patched heif/rsvg/vips versions and passed JPEG/AVIF/SVG upload, served-variant,
  private-original, EXIF-free preview and rescan checks. Formats and EXIF privacy stay unchanged.
  Recovery is roll-forward only; a new image release/deployment is still required.
  See `docs/superpowers/specs/2026-10-27-issue-347-sharp-codec-upgrade.md`.
- **Done:** Configurable site identity, epic #272 (#273 design, #274 text identity, #275 logo /
  favicon, #276 canonical domain). Closing evidence 2026-11-01: a fresh-install runtime scan on
  `dev` `976f31a` found zero unclassified `Simon|simonswanderlust|Wanderlust` matches in the
  release or the served admin; the remaining ones are #291 software name/copyright/notice texts
  and #293 compose host defaults. The allow-list is data
  (`docs/site-identity-branding-allowlist.json`) read by two regression scans —
  `site/test/empty-build.integration.test.ts` (every file of the zero-content build, all four
  language modes) and `uploader/test/branding-scan.test.ts` (every served admin page/script) —
  so a newly hardcoded owner name fails CI. See `docs/site-identity-branding-allowlist.md`.
- **In progress:** Reader comments (epic #202, spec #203) — design spec landed 2026-09-14
  (`docs/superpowers/specs/2026-09-14-comments-design.md`, incl. an ASVS L1 exception record).
  #205 admin moderation queue landed: `uploader/public/comments.html` (served at
  `/admin/comments.html`, admin-only, rows painted with `textContent`, Delete/Spam confirm via
  `admin-confirm.js`) and `uploader/src/comments-admin.ts` (`AdminComment` — a type kept
  separate from `PublicComment` — and the `/moderation/comments*` routes registered in
  `server.ts`, all `requireAdmin`; author replies are inserted `approved` + `is_author` as flat
  siblings). Route tests: `uploader/test/comments-admin.test.ts`.
  #206 public API landed: `uploader/src/comments-public.ts` — `GET /comments?tk=` (approved
  only, both locales merged oldest-first, `{ enabled, comments[] }` with the pinned public key
  set) and `POST /comments` (rate limit → honeypot 204 → Origin/Referer equality 403 →
  `invalid_comment` 400 → 404 → `comments_disabled` 409 → pending 201 `{ ok: true }`), no session
  preHandler, its own limiter maps, no email accepted, no comment field logged. Route tests:
  `uploader/test/comments-public.test.ts`. The high-risk bullet, the PII sentence and the ASVS
  target sentence above were updated in that phase.
  **Owner approval recorded 2026-09-29**, together with the production wiring the phases had
  missed: `main.ts` never passed `pgCommentStore`/`pgCommentAdminStore` to `buildServer`, so a
  deployed container answered 503 on every comment route while every suite (which injects stores
  directly) stayed green. `uploader/test/main-boot.integration.test.ts` now boots the real
  `src/main.ts` against Postgres and walks a comment from `POST` to moderation to public list.
- **Done, closed by the owner (#291, epic #290, 2026-11-01):** software license
  AGPL-3.0-only, content/brand rights and the `wanderlust-studio` image name (owner-approved
  2026-10-27). The committed third-party inventory must match both lockfiles
  (`uploader/test/legal-assets.test.ts` fails otherwise — regenerate with
  `node uploader/scripts/generate-third-party-inventory.mjs`). **Release checklist:** before a
  release is announced for third-party installs, run `uploader/scripts/check-image-legal.mjs`
  against each published platform image with `--revision <tag commit>`; see the spec's
  *Release-time artifact gate* (`docs/superpowers/specs/2026-10-27-software-content-brand-rights-design.md`).
- **Historical backlog snapshot (2026-07-29; not a current roadmap):** Phase 4 was
  DNS cutover; #67 (the original AI-authoring proposal) and #72 (host-side Traefik
  timeout investigation) were deliberately excluded from the backend rework.
  #68 (production EXIF audit) was closed as obsolete on 2026-07-29. Later entries
  above record the shipped AI authoring features; use current issues for open work.
- **Filed out of #85 and deliberately excluded from it** (each with its reason in the §Scope table of
  `docs/superpowers/specs/2026-07-30-wxr-import-hardening-design.md`):
  - **#91 publish gate rejects leftover `wp-content` URLs** — **done 2026-09-06** (see the Done
    bullet above).
  - **#92 move the import off the request path** onto `encode-queue.ts`/`work-lock.ts` with a progress
    endpoint (#85's "Better" option). Progress state that survives a restart likely means a new table,
    so it is a schema change and high-risk in its own right.
  - **#93 `safeFetch` re-asserts on redirect hops** — **done 2026-09-05** (see the Done bullet
    above); the #90 decline is recorded in the spec's "Why this exists".
  - **#94 `/data` free-space precondition on `/import`** (`/upload` has one; an import writes ~11 GB).
  - **#95 import encodes take `work-lock`**, so sharp cannot run beside `astro build`.
  - **#97 `/import` → `requireAdmin`** (every comparable surface already is).
  - **#98 `nameFromUrl` non-injectivity** — `foo.jpg`/`foo.png` collide on one key. Any fix must keep
    keys deterministic; #85's disk-derived resume depends on that.

- **Done:** #293 supported third-party [installation guide](../install.md) (merged 2026-11-01)
  — platforms as rehearsed (#292), requirements cited only from measurements, secrets,
  uid-1000 data, the verified one-hop nginx example, blog domain via Settings (#276), first run,
  links to the #298 upgrade and backup runbooks. Compose now **requires** `PUBLIC_BASE_URL` and
  `IMG_HOST` (`:?`, no owner-host fallback) and `uploader/.env.example` leaves them empty: a
  server `.env` without both refuses to start. The second-person install criterion was waived by
  the owner (recorded on #293).
- **Done, closed by the owner without a recorded device run (#300–#302, epic #299,
  2026-11-01):** the owner-approved mobile acceptance matrix
  (`docs/superpowers/specs/2026-10-27-mobile-acceptance-matrix-design.md`) and the G5 run sheet
  (`docs/superpowers/plans/2026-11-01-issue-300-device-test-script.md`) remain the checklist for
  the owner's own testing on all systems, Android included. #301: Media refuses before transfer
  what the server would refuse or cannot decode — over 25 MiB, HEIC/HEIF (shipped sharp decodes
  only AVIF-HEIF), non-images — naming each reason; transferred rows never claim encoding; a
  keep-this-tab-open note shows only while transfers are unsettled
  (`docs/superpowers/specs/2026-11-01-phone-media-upload-audit.md`). #302: Preview opens its tab
  inside the tap (fallback link if blocked), DraftGuard also stashes on `visibilitychange` →
  hidden (#138 keys/#22 generations unchanged), Publish/Unpublish shown to admins only, 16px
  field text and 24px checkboxes on coarse pointers (`--control-font`)
  (`docs/superpowers/specs/2026-11-01-phone-compose-audit.md`).
- **Done, closed by the owner without a recorded screen-reader pass (#310, epic #307,
  2026-11-01):** public DE/EN journey pages (`/rundreisen/…`, `/en/journeys/…`, routes
  owner-approved 2026-11-01), ordered published-only membership, story journey strips beside the
  unchanged chronological pager, progressive overview map. The owner tests himself; the script
  `docs/superpowers/plans/2026-11-01-issue-310-screen-reader-script.md` and fixture
  `uploader/scripts/journey-sr-fixture.mjs` remain available.
- **Done, closed by the owner (#296, epic #294, 2026-11-01):** offsite contract (Veeam
  whole-server backup, ≥14 daily restore points, escrow); the restore drill is covered by the
  owner's regular restore test, not recorded here.
- **G6 waived by the owner (2026-11-01):** production `/data` is a local XFS disk; local-filesystem
  `flock` is generic kernel code, so the deployment-mount run was waived for this mount (record,
  risk and review date in the #304 spec). The packaged harness takes `--data-root` and passed on
  native amd64/arm64 ext4 runners; the run sheet
  `docs/superpowers/plans/2026-11-01-g6-deployment-mount-qualification.md` applies again if
  `/data` moves to another filesystem, network/FUSE storage or another server.
- **Implemented, review pending (#514):** the About editor edits the equipment line
  (`identity.aboutGear`) per enabled locale in its own section with its own Save. UI-only:
  it reads `GET /settings/identity` and writes the full loaded identity back through the
  unchanged admin-only `PUT /settings/identity` with its revision, so normalization, the
  200-code-point limit, retained disabled-locale text, 409 conflicts and the next-build
  publication timing are the existing #274 contract. No schema, route, snapshot or public
  rendering change; Settings → Site identity keeps editing the same value.
- **Implemented (2026-11-02, branch `feature/editor-inspector-visibility`):** editor Story details
  moved inside the manuscript's ruled frame as a tinted, flush-pinned column (tinted rail when
  collapsed; drawer unchanged below 74rem, its header no longer lets content show above it).
  Hero image and title image are collapsible sections with one shared box (preview, alt,
  status, Replace photo, Adjust framing) and a summary thumbnail; title image gains the
  `editor.titleImage.replace` copy key. Excerpt textareas auto-fit their text (`fitTextarea`,
  shared with the title). No route, schema or payload change.
- **Implemented, PR pending (#512, owner decision 2026-11-03: options 1+2):** the editor's
  Route caption (`fmRoute`) moved from Expedition details into the GPX route section, with help
  text naming its only public placement ("Published route", beside a published GPX track) and a
  live, non-blocking advisory when a non-blank caption has no published track (none attached,
  attached but unpublished, or detached). `GET/PUT/DELETE /posts/:tk/route` add a read-only
  `published` flag; the editor re-reads it after Publish/Unpublish. Payload, storage, snapshot,
  MDX export and public rendering are unchanged (option 3 out of scope).
- **Implemented, PR pending (#570, 2026-11-11):** Media photo details store and show focal
  length (and 35 mm equivalent), aperture, ISO and shutter speed; a fullscreen viewer (native
  dialog, ←/→, Escape, `F` on a tile); a **Versions** list read from the variant files on disk
  (`GET /media/items/*?versions=1`); the storage key is no longer shown. Originals stay private:
  size only, no link. High-risk design approved by an independent AI reviewer under a scoped,
  recorded exception ([spec](../superpowers/specs/2026-11-11-issue-570-media-details-design.md)).
  **Release facts:** five nullable `media` columns (`focal_length`, `focal_length_35mm`,
  `f_number`, `iso`, `exposure_time`) are added automatically on boot; run
  `docker compose exec app node --import tsx src/cli.ts backfill-exif` once after upgrading to
  fill existing photos from their originals (and again after a rescan that inserted rows, e.g.
  after a WordPress import); dumps stay v15 with the new keys optional (older
  dumps restore them as NULL); recovery is roll-forward only. `allowedExif()` and GPS
  redaction are unchanged.
- **Implemented, PR pending (#568, AI-reviewed design under a scoped owner exception):** the
  story editor chooses published languages in a **Publish** dialog instead of the secondary tab's
  "Publish this story in …" checkbox. Primary and already-published languages are locked on;
  an unpublished secondary can be deselected (kept as a private draft, `omitted = true`). The
  confirmed selection is frozen and the save intent captured while the dialog is still open,
  then saved through the normal draft save and published; Cancel changes nothing. Gaps are checked
  for exactly the selected languages (the button gates only the primary, published languages and
  Expedition details). Translation now also works into an unselected language. The translate
  action reads **Translate** with a shared AI icon (`AdminIcons.ai()`), accessible name
  "Translate with AI". No route, schema or `posts.omitted` semantics change. Spec:
  `docs/superpowers/specs/2026-11-11-issue-568-publish-language-choice.md`.
