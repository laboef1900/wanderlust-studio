# Release history and maintainer checklist

[Back to Wanderlust Studio](../README.md) · [Canonical upgrade and recovery runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery)

Historical release notes follow. They record release-specific changes, not a promise that an old image is a safe downgrade target. The current recovery runbook and release gate take precedence over historical rollback statements.

### Cutting a release

**v0.35.0 — Hybrid statistics and Studio settings** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.35.0`).

- **Statistics** (#783): See daily server page counts separately from detailed
  visitor statistics. Readers can allow or decline detailed measurement and
  change their choice in the footer. Declining leaves aggregate counting on;
  Do Not Track and Global Privacy Control request headers stop both layers.
- **Settings** (#782): Find related settings together, save changes more safely
  and rebuild the journal once after making several changes.
- **Upgrade:** If statistics are enabled, turn them off **before upgrading**.
  Capture a matched backup, set `IMAGE_TAG=0.35.0` and follow the
  [upgrade runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery).
  Update each privacy page and rebuild the journal to publish the new consent
  controls before re-enabling statistics.
- **Recovery:** Roll forward only. To stop both measurements without losing
  existing statistics, turn tracking off in Studio.

**v0.34.0 — Privacy guidance, comment moderation and journal statistics** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.34.0`).

- **Privacy pages** (#779): Start from German and English examples and check
  each language’s answers before publishing.
- **Reader comments** (#778): Apply moderation rules and optionally use AI
  checks to help review submissions.
- **Journal statistics** (#777): Enable private readership statistics in
  Studio if needed. Collection is off by default.
- **Search titles** (#776): Set a separate Google title for each language
  without changing the visible story heading or URL.
- **Upgrade:** Capture a matched backup before upgrading. After publication,
  set `IMAGE_TAG=0.34.0` and follow the [upgrade runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery).
  Review your privacy notice before enabling statistics or AI moderation.
- **Recovery:** Use a v17-capable reader for new backups. Pre-v16 dumps lack
  Google title overrides; pre-v17 dumps lack the new moderation metadata.
  **Roll forward only; no supported downgrade.**

**v0.33.0 — Photo-folder AI drafting and preview parity** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.33.0`).

- **Photo-folder AI drafting** (#772): Select a Media library folder (with
  optional subfolders, thumbnail selection, and `header-*` title-image picker)
  when drafting a new story or inserting photos into an existing story while
  preserving existing text verbatim. Analyses small (`<= 640px`) variants in
  batches via the configured vision model with per-photo Postgres caching
  (`media_photo_analysis`), compiles ID-only single photos and
  `#captions: hidden` galleries server-side, populates `images` maps for both
  locales, and displays a sandboxed rendered preview with warnings and unused
  photo lists before applying.
- **Article preview parity and Key Facts card** (#771): Matches the Studio
  article preview layout and styles to the live story page and displays Key
  Facts as a full-width bordered card on both the live page and preview.
- **Story review modal UX** (#770): Improves the Story review modal apply CTA,
  copy, and interaction flow.
- **Upgrade:** Additive schema change only: startup creates the operational
  cache table `media_photo_analysis` (`CREATE TABLE IF NOT EXISTS`), cleared
  automatically on database restore and omitted from dumps; no constraint,
  data, settings, Compose, bootstrap or proxy changes. After publication, set
  `IMAGE_TAG=0.33.0` and follow the [upgrade runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery).
  Rebuild explicitly if you want the updated Key Facts card layout published on
  the live site; deployment alone leaves existing pages intact. Keep the same
  Postgres major; [major upgrades are separate](../ARCHITECTURE.md#upgrading-a-postgres-major-eg-17--18).
- **Recovery:** Writer v15; readers accept v1–v15 (`media_photo_analysis` is an
  operational cache and not included in dumps). Older dumps lack later fields:
  v1–v9 cannot recover private routes and pre-v15 dumps lack stop routes. Freeze
  writes and capture a matched v15 dump, settings, bootstrap secrets and keys,
  full image chain and private route companions. Reserve space for capture,
  restore staging and undo, and new full archives. No version-pair recovery
  rehearsal claimed; **roll-forward only; no supported downgrade.**

**v0.32.0 — Media picker fullscreen preview** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.32.0`).

- **Media picker fullscreen preview** (#767): Preview photos at their largest
  variant directly inside the library photo picker using **Space** or **F** on
  a focused tile, or the toolbar **Preview** button. Step through photos on the
  current page with **← / →**, toggle selection directly from the preview bar,
  and dismiss with **Space**, **F**, **Esc**, or **Close** while keeping the
  picker open. **Enter** continues to select in the grid.
- **Public styling and documentation** (#766): Clears border and shadow styling
  drift on the About and Map pages and syncs product and design documentation.
- **Upgrade:** No schema, constraint, data or settings migrations; no Compose,
  bootstrap or proxy changes. After publication, set `IMAGE_TAG=0.32.0` and
  follow the [upgrade runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery).
  Rebuild explicitly if you want the updated About and Map page styles
  published on the live site; deployment alone leaves existing pages intact.
  Keep the same Postgres major; [major upgrades are separate](../ARCHITECTURE.md#upgrading-a-postgres-major-eg-17--18).
- **Recovery:** Writer v15; readers accept v1–v15. Older dumps lack later
  fields: v1–v9 cannot recover private routes and pre-v15 dumps lack stop
  routes. Freeze writes and capture a matched v15 dump, settings, bootstrap
  secrets and keys, full image chain and private route companions. Reserve
  space for capture, restore staging and undo, and new full archives. No
  version-pair recovery rehearsal claimed; **roll-forward only; no supported
  downgrade.**

**v0.31.0 — Journey AI assist and dependency updates** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.31.0`).

- **Journey editor AI** (#763): Generate journey titles and introductions from
  assigned stories and translate journey copy between enabled locales directly
  in Studio.
- **Dependencies and CI** (#758, #759, #760): Bumps the `postcss-selector-parser`
  override to 6.1.6, refreshes non-major dependencies across `site/` and
  `uploader/` (`astro` 7.5.2, `shiki` 4.7.0, `maplibre-gl` 6.23.0, `fastify`
  5.12.10, `@tiptap/*` 3.35.3, `tar` 8.1.12), updates CI actions, and records
  reviewed Linux notice evidence for `@rolldown/binding-linux-{x64,arm64}-gnu`
  1.5.1.
- **Upgrade:** No schema, constraint, data or settings migrations; no Compose,
  bootstrap or proxy changes. After publication, set `IMAGE_TAG=0.31.0` and
  follow the [upgrade runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery).
  Replacing the app image updates the site build tools (`astro`, `shiki`,
  `maplibre-gl`). Rebuild explicitly if you want public pages rebuilt with the
  updated dependencies; deployment alone leaves existing pages intact. Keep the
  same Postgres major; [major upgrades are separate](../ARCHITECTURE.md#upgrading-a-postgres-major-eg-17--18).
- **Recovery:** Writer v15; readers accept v1–v15. Older dumps lack later
  fields: v1–v9 cannot recover private routes and pre-v15 dumps lack stop
  routes. Freeze writes and capture a matched v15 dump, settings, bootstrap
  secrets and keys, full image chain and private route companions. Reserve
  space for capture, restore staging and undo, and new full archives. No
  version-pair recovery rehearsal claimed; **roll-forward only; no supported
  downgrade.**

**v0.30.2 — HTML parser security patch** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.30.2`).

Updates `parse5` from 7.3.0 to 8.1.1 and `hast-util-from-html` from 2.0.3 to
2.1.0 in the site build (#755). This fixes a high-severity denial of service in
the parser that processes post HTML. No application or schema changes from
v0.30.1. Set `IMAGE_TAG=0.30.2`, then rebuild the site.

**v0.30.1 — version-only patch** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.30.1`).

Both packages move to 0.30.1. No application, dependency or schema changes
from v0.30.0. Existing installations can skip this update.

**v0.30.0 — travel journal** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.30.0`).

- The homepage connects published journey stops, introduces the author from
  the edited About page and reveals older stories as readers scroll. Without
  JavaScript, all stories remain available (#750).
- Stories automatically use an itinerary for two or more visible stops, a
  photo essay for two or more galleries otherwise, or the journal layout.
  Published URLs stay the same.
- **Upgrade:** No schema, data or settings migration. After publication, set
  `IMAGE_TAG=0.30.0`, follow the [upgrade runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery)
  and rebuild the site to publish the new layouts. Review the first paragraph
  of each localized About page before rebuilding.
- **Recovery:** Backup format unchanged (writer v15, readers v1–v15). Capture
  a matched recovery set before upgrading. **Roll-forward only; no supported downgrade.**

**v0.29.3 — security and dependency updates** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.29.3`).

- v0.29.2 was tagged but never published. Its native package checks identified
  missing notice evidence for Astro and Rolldown. This release includes the
  reviewed Linux binding records and upstream notices for both architectures.

- Both SVG optimizer paths now use `css-what` 8.1.0, fixing three selector
  vulnerabilities (#697). Includes site, Studio and CI dependency updates (#745).
- **Upgrade:** No schema, constraint, data or settings migrations; no Compose,
  bootstrap or proxy changes. Set `IMAGE_TAG=0.29.3` after publication and follow
  the [upgrade runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery).
  Replacing the app image updates the build tools. Rebuild explicitly to publish
  pages with the new dependencies; deployment alone leaves existing pages intact.
  Keep the same Postgres major; [major upgrades are separate](../ARCHITECTURE.md#upgrading-a-postgres-major-eg-17--18).
- **Recovery:** Writer v15; readers accept v1–v15. Dumps v1–v9 cannot recover
  private routes and pre-v15 dumps lack stop routes. Freeze writes and capture a
  matched v15 dump, settings, bootstrap secrets and keys, full image chain and
  private route companions. Reserve space for capture, restore staging and undo,
  and new full archives. No version-pair rehearsal; **roll-forward only; no supported downgrade.**

**v0.29.1 — publishing, editing and photo safety** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.29.1`).

- Studio preserves pending edits, rechecks destructive actions and protects photos
  referenced by saved content or live pages (#736–#738). Publishing reports the
  actual release state (#735). Story validation, translation and export preserve
  authored details (#742). Builds and backup listings repeat less work (#741).
- **Upgrade:** No schema, constraint, data or settings migrations; no Compose,
  bootstrap or proxy changes. After publication set `IMAGE_TAG=0.29.1` and follow
  the [upgrade runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery).
  Rebuild explicitly to generate the live photo-reference manifest and publish
  updated pages. Deployment alone does neither. Keep the same Postgres major;
  [major upgrades are separate](../ARCHITECTURE.md#upgrading-a-postgres-major-eg-17--18).
- **Recovery:** Writer v15; readers accept v1–v15. Older dumps lack later fields:
  v1–v9 cannot recover private routes and pre-v15 dumps lack stop routes. Freeze
  writes and capture a matched v15 dump, settings, bootstrap secrets and keys,
  full image chain and private route companions. Reserve space for capture,
  restore staging and undo, and new full archives. No version-pair recovery
  rehearsal claimed; **roll-forward only; no supported downgrade.**

**v0.29.0 — appearance, story images, and build information**

- Readers and editors can follow the system appearance or choose light or dark mode (#688).
- An optional title image appears directly after the hero (#689). Article translation
  preserves story images and expedition details (#691).
- Studio Settings shows the running version and build (#690).
- **Upgrade:** Once published, set `IMAGE_TAG=0.29.0` and follow the
  [upgrade runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery). Rebuild
  the public site to publish the appearance and article layout changes.

**v0.28.2 — security and dependency maintenance** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.28.2`).
Includes the changes tagged `v0.28.1`, whose tag did not produce a package or GitHub
Release. This release supplies the missing `sharp-libvips` 1.3.5 notices (#681).

- **Security** (#670, #669): Resolves patched `glob` (GHSA-qxr8-q827-836c) and uploader
  `minimatch` 11.0.10.
- **Backups** (#671, #673, #674): The image archive writer moves to `tar` 8; backup
  recovery is qualified across the upgrade.
- **Dependencies** (#675, #676, #678): Refreshes CI action pins, both npm trees, and
  `@fastify/static` 11.
- **Upgrade:** Set `IMAGE_TAG=0.28.2` once published. No Compose, `.env`, schema, or
  dump-format change (writer v15). No site rebuild required. Capture a write-frozen
  backup using the [recovery runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery);
  roll-forward only.

**v0.28.0 — About portraits, draft recovery, and editor AI improvements**
(linux/amd64 and linux/arm64, `ghcr.io/laboef1900/wanderlust-studio:0.28.0`).
Includes the dependency and CI updates from `v0.27.1`, whose tag did not produce a package
or GitHub Release. This release supplies the missing native binding notices.

- **About pages** (#654): Pick a Media Library portrait and alt text independently for each
  language. The compass remains where no portrait is set. The migrated text and photo
  are not applied automatically.
- **Home map** (#656): Selected pins display their story titles above the other pins.
- **Draft saves and recovery** (#663): The editor confirms completed saves and only offers
  recoverable edits that differ from the saved draft.
- **Editor AI** (#664): Article translation shows progress; story-review follow-up questions
  stay separate from facts intended for the article.
- **Upgrade:** Set `IMAGE_TAG=0.28.0` once published. No Compose, `.env`, or dump-format
  change (writer v15). Use **Rebuild site now** to pick up public rendering changes.
  Capture a write-frozen backup using the
  [recovery runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery). Prefer
  roll-forward; the [About portrait rollback](claude/project-status.md#project-status-and-remaining-phases)
  describes how to remove the optional identity field before starting an older reader.

**v0.27.1 — dependency and CI maintenance** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.27.1`). Updates both npm dependency trees
(#642, #648), upgrades Preact and the uploader TypeScript toolchain (#646, #644),
and refreshes CI action pins (#647).

- **Upgrade:** Set `IMAGE_TAG=0.27.1` after the package is published. No Compose,
  bootstrap, proxy, schema, constraint, data, or settings migrations. No site
  rebuild required for the upgrade; rebuilding later uses the updated toolchain.
- **Recovery:** Dump writer stays v15 and readers accept v1–v15; v1–v9 cannot
  recover private GPX routes. Before upgrading, capture a single write-frozen
  generation with the database dump and its private-route companion, complete
  image chain, settings, Compose and `.env`, and separately escrowed key.
  Reserve capacity for capture, restore staging, the undo set and a new full
  archive. Follow the [recovery runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery)
  to restore into an isolated target with a qualified image before activation.
  A release-specific backward rehearsal is not established: **roll-forward
  only; no supported downgrade.** The release workflow qualifies packaged
  ownership and restore on both architectures; it does not rehearse an
  in-place upgrade of an existing installation.

**v0.27.0 — internal link picker, AI story-review answers, signed releases** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.27.0`). Changes since v0.26.2 (PRs #636–#639):

- **Editor internal links** (#637): one shared link dialog (`uploader/public/link-dialog.js`) offers the
  active locale's page catalog alongside a free address. Visual mode keeps TipTap's link contract;
  Markdown mode asks `POST /internal-links/analyze` for the exact CommonMark node
  (`site/src/lib/markdown-link-selection.ts`), so only a link's destination is retargeted — references,
  definitions, images, code and HTML blocks are refused. `GET /internal-links` serves the catalog. Article
  translation now remaps internal link and definition destinations to the published counterpart
  (`site/src/lib/article-translation.ts`) and leaves unmapped targets unchanged with a warning.
- **AI story review** (#630/#636): the review is a centered modal; `practicalDetails` is now a separate
  schema field with labelled answer boxes, optional notes and outbound disclosure. New
  `reviewUpdatePrompt` setting: the model integrates those answers into the article, shown as a
  line-level diff with a read-only preview, explicit **Apply updated article** and a guarded Undo.
  Fences/galleries, images, links/references, raw HTML, heading order and the no-new-H1 rule are
  checked deterministically before an update can be applied.
- **Release and CI hardening** (#639): branch protection now requires all six CI jobs. A new `image` job
  builds the release image (no push) when image inputs change. `release.yml` keyless-signs each qualified
  candidate digest and attests a CycloneDX SBOM, then signs the promoted index digest and verifies that
  signature against the release workflow's OIDC identity before creating the GitHub Release (fail-closed);
  both SBOMs are attached as assets. SLSA provenance is explicitly not claimed.
- **Test harness** (#638): the editor DOM harness keeps a terminated `<script>` assigned through
  `innerHTML` as an inert node, so the hostile-input injection assertions fail if markup reaches the page
  that way. No production code changed.

Upgrade notes for v0.26.2 → v0.27.0 (the [release recovery checklist](../ARCHITECTURE.md#release-recovery-checklist)):

- **Image and deployment:** apply this release's image tag (`0.27.0`). Both `site/` and `uploader/`
  package manifests are updated to `0.27.0`.
- **Schema, dumps and settings:** no schema, constraint, data, or dump-format change; writer stays **v15**
  and reads v1–v15 (`v1–v9` cannot supply private GPX routes). The new review-update instruction lives in
  the existing settings storage; the code-owned default applies until an author customizes it.
- **Compose and `.env`:** no changes.
- **Reserved routes:** `internal-links` is now an app-owned route segment, so no page slug may use it.
- **Rebuild:** not required — the link picker, review update and link remapping are admin-side, and already
  published pages render unchanged.
- **Recovery:** roll-forward only; no supported downgrade (capture a generation-coherent backup per
  the checklist before upgrading).

**v0.26.2 — gallery EXIF lightbox, draft navigation guard, security hardening** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.26.2`). Both `v0.26.0` and `v0.26.1` failed in release
qualification before publishing (`v0.26.0` hit `docker image inspect --platform` on the runner Docker
CLI; `v0.26.1` hit unreviewed notice-gap entries from the #593/#594 dependency upgrades): there is no
`v0.26.0` or `v0.26.1` image or GitHub Release. Changes since v0.25.0 (PRs #591–#606, #624, #625,
#627, #628, #631, and the legal notice-gap review):

- **Gallery lightbox EXIF** (#606): displays camera and exposure metadata (focal length, aperture, shutter
  speed, ISO) in the public gallery lightbox, backed by the existing `media` exposure columns.
- **Admin Studio & Media** (#601, #605): prompts to save or discard unsaved story drafts on navigation;
  narrows the admin sidebar, unifies workspace centering, and moves media upload into a toolbar modal
  with folder selection.
- **Security & hardening** (#624, #625, #627): resolves CodeQL findings across backup/media path
  containment, linear-time markdown/gallery parsing, explicit JSON content types on translation routes,
  URL-scheme checks on editor/settings previews, and rate limiting on GPX and backup download routes.
- **CI, docs, legal notices & dependencies** (#591–#600, #602–#604, #631): Astro 7.4.12, `entities`
  9.0.0, Vitest 5.1.0, `@fastify/rate-limit`, refreshed `README.md` / `docs/releases.md`, Playwright /
  native CI checks, `check-image-legal.mjs` container-first platform inspection, and verified
  notice-gap coverage in `docs/third-party-evidence.json` +
  `uploader/scripts/vendor-licenses/2026-11-18-dep-upgrade-gap-NOTICES.txt`.

Upgrade notes for v0.25.0 → v0.26.2 (the [release recovery checklist](../ARCHITECTURE.md#release-recovery-checklist)):

- **Image and deployment:** apply this release's image tag (`0.26.2`). Both `site/` and `uploader/`
  package manifests are updated to `0.26.2` (from `0.24.0`, as `v0.25.0` did not bump them).
- **Schema and settings:** no schema, constraint, data, or settings migrations.
- **Dumps:** writer stays **v15**; reads v1–v15 (`v1–v9` cannot supply private GPX routes).
- **Compose and `.env`:** no changes.
- **Rebuild:** deploying does not rebuild; trigger **Publish** on a story or **Settings → Rebuild site
  now** to ship the gallery lightbox EXIF display on already-published pages.
- **Recovery:** roll-forward only; no supported downgrade (capture a generation-coherent backup per
  the checklist before upgrading).

**v0.23.0 — AI story drafts from trip events** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.23.0`). Changes since v0.22.0 (PR #580):

- **Draft with AI** (#579): an empty story language can be drafted from a list of trip events. The author
  ticks which story details to share, reviews a plain-text preview and applies it as an unsaved edit.
  Spec: `superpowers/specs/2026-11-12-issue-579-ai-post-drafting.md`.
- **Settings:** a new Story drafting assignment (provider, model, timeout, editable instructions with Reset).

Upgrade notes for v0.22.0 → v0.23.0 (the [release recovery checklist](../ARCHITECTURE.md#release-recovery-checklist)):

- **Image and deployment:** apply this release's image tag (`0.23.0`).
- **Schema:** no changes. Drafting settings live in the existing settings storage and need no migration.
- **Compose and `.env`:** no changes.
- **Rollback to v0.22.0:** supported by reverting the image tag; unused drafting settings are ignored.
- **Privacy:** when Story drafting follows the default provider, signed-in authors receive that provider's key
  for the one request (see `SECURITY.md`).

**v0.22.0 — publish-time language choice, media exposure details, posts bulk bar** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.22.0`). Changes since v0.21.3 (PRs #571, #572, #573, #574, #575):

- **Publish languages** (#574): choose which languages to publish in the Publish dialog, plus a Translate action (#567/#568).
- **Media details** (#573): photo exposure settings (focal length, aperture, ISO, shutter) parsed from EXIF, a
  `backfill-exif` CLI for older rows, version listing and a viewer (#570).
- **Posts list** (#575): floating bulk-action bar, filter menus and hover checkboxes (#566).
- **Editor** (#572): one-line stop controls with icon Find coordinates (#569).

Upgrade notes for v0.21.3 → v0.22.0 (the [release recovery checklist](../ARCHITECTURE.md#release-recovery-checklist)):

- **Image and deployment:** apply this release's image tag (`0.22.0`).
- **Schema:** additive only — five nullable `media` exposure columns added by `ensureSchema` on boot
  (`ADD COLUMN IF NOT EXISTS`, no row rewrite). Optionally run `backfill-exif` to fill older photos.
- **Compose and `.env`:** no changes.
- **Rollback to v0.21.3:** supported by reverting the image tag; the extra nullable columns are ignored.

**v0.21.3 — Admin Studio UI/UX overhaul and repository rename** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.21.3`). Changes since v0.21.2 (PRs #562, #563):

- **Admin Studio UI/UX overhaul** (#563): shared `admin-ui.js` / `manuscript-bar.js` modules,
  consistency review fixes across admin pages (spec:
  `superpowers/specs/2026-11-10-admin-consistency-review-fixes.md`), and updated
  `DESIGN.md` / `PRODUCT.md` conventions.
- **Media alt-text filter** (#563): `GET /media?alt=missing` lists ready photos with no DE/EN alt
  text, and the response carries an `altMissing` count for the Media page.
- **Repository rename** (#562): repository is now `laboef1900/wanderlust-studio`; legacy
  uploader naming and pre-rebuild research memos removed from docs.

Upgrade notes for v0.21.2 → v0.21.3 (the [release recovery checklist](../ARCHITECTURE.md#release-recovery-checklist)):

- **Image and deployment:** apply this release's image tag (`0.21.3`).
- **Compose, `.env`, and schema:** no Compose changes, no `.env` changes, no schema migrations, and no
  dump-format changes (writer stays v15); no site rebuild required.
- **Rollback to v0.21.2:** fully supported by reverting the image tag.

**v0.21.2 — backend UI proportions and design consistency** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.21.2`). Changes since v0.21.1 (PRs #558, #559):

- **Admin UI refinements** (#559): reduced masthead height to 48px, unified button sizing and
  proportions across admin pages, introduced `.btn-sm` hierarchy, consolidated Review story into
  More actions, and aligned gallery and settings controls.
- **Brand accents and UI conventions** (#558): documented and aligned brand palette accents
  (`--red: #d23b30`, `--navy: #263b51`), contrast requirements, and editorial desk design rules
  across admin surfaces and documentation.

Upgrade notes for v0.21.1 → v0.21.2 (the [release recovery checklist](../ARCHITECTURE.md#release-recovery-checklist)):

- **Image and deployment:** apply this release's image tag (`0.21.2`).
- **Compose, `.env`, and schema:** no Compose changes, no `.env` changes, no schema migrations, and no
  dump-format changes (writer stays v15); no site rebuild required.
- **Rollback to v0.21.1:** fully supported by reverting the image tag.

**v0.21.1 — OpenAI provider kind and Anthropic endpoint compatibility** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.21.1`). Changes since v0.21.0 (PR #555):

- **OpenAI provider kind** (#555): dedicated OpenAI option in Settings → AI models with endpoint
  prefilling (`https://api.openai.com/v1`), credential management, and registration across reviews,
  excerpts, photo descriptions, and article translation.
- **Anthropic endpoint compatibility** (#555): omits `response_format` and vision `temperature`
  when querying `https://api.anthropic.com` to adhere to Anthropic's OpenAI-compatible endpoint
  constraints, and adds fallback error recognition for `response_format.type` validation errors.

Upgrade notes for v0.21.0 → v0.21.1 (the [release recovery checklist](../ARCHITECTURE.md#release-recovery-checklist)):

- **Image and deployment:** apply this release's image tag (`0.21.1`).
- **Compose, `.env`, and schema:** no Compose changes, no `.env` changes, no schema migrations, and no
  dump-format changes (writer stays v15); no site rebuild required.
- **Rollback to v0.21.0:** fully supported by reverting the image tag.

**v0.21.0 — visual manuscript editing, AI translation and editorial desk** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.21.0`). Changes since v0.20.0 (PRs #540–#552):

- **Visual post editor with Markdown source toggle** (#548, #552): rich-text manuscript writing powered
  by Tiptap as the default editor surface with an EasyMDE Markdown source toggle. Retains clean Markdown
  persistence, safe HTML preservation, gallery directives, and borderless focus.
- **Protected AI article translation** (#550, #551): in-browser DE↔EN story translation using configured
  AI providers. Preserves galleries, media references, occurrence overrides, and frontmatter, with full
  review and draft apply confirmation.
- **Anthropic provider kind** (#549): dedicated Anthropic option in Settings → AI models with endpoint
  prefilling (`https://api.anthropic.com/v1`), browser-direct transport, and model discovery.
- **Editorial desk, media and settings refinements** (#541–#547): prioritized writing desk, pinned
  manuscript toolbar, folded story details, photo-first media drawer, and task-oriented settings layout.
- **Interactive map polish** (#540): place names, pin clustering, graticule lines, photo popups, region
  filters, and expedition log ledger.

Upgrade notes for v0.20.0 → v0.21.0 (the [release recovery checklist](../ARCHITECTURE.md#release-recovery-checklist)):

- **Image and deployment:** apply this release's image tag (`0.21.0`).
- **Compose, `.env`, and schema:** no Compose changes, no `.env` changes, no schema migrations, and no
  dump-format changes (writer stays v15); no site rebuild required.
- **Rollback to v0.20.0:** fully supported by reverting the image tag.

**v0.20.0 — street-routing regions follow the stories** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.20.0`). Changes since v0.19.1 (PR #523):

- **Automatic routing regions** (#523): no `.env` region list. When a story has two or more
  stops, the app resolves its country to one Geofabrik extract (ambiguous codes are
  unsupported, never guessed), and the bundled OSRM downloads, builds and serves car, bike and
  foot for that country, one build at a time. Countries no longer used stop serving. A leg
  between two countries is a flagged straight line. The editor shows preparing, failed or
  unsupported in both languages
  ([spec](superpowers/specs/2026-11-04-osrm-automatic-regions-design.md)).
- **Allow-list:** `ROUTING_INTERNAL_ORIGINS` accepts one host with a port range
  (`http://osrm:5100-5999`); exact origins are unchanged and malformed ranges refuse boot.
  Settings → Street routing URLs are now optional external services, used only where no bundled
  country is ready.

Upgrade notes for v0.19.1 → v0.20.0 (the [release recovery checklist](../ARCHITECTURE.md#release-recovery-checklist)):

- **Image, Compose and `.env`.** Apply this release's `docker-compose.yml` with the image.
  `osrm-prepare` and `osrm-car` / `osrm-bike` / `osrm-foot` are replaced by the long-running
  `osrm-fetch` and `osrm`. Remove `OSRM_PBF_URLS` and `OSRM_PREPARE_MEM_LIMIT` from `.env`;
  optionally set `OSRM_MEM_LIMIT` (default `4g`, the peak of the largest single country). Run
  `docker compose up -d --remove-orphans` to drop the old OSRM containers.
- **Settings:** clear the `http://osrm-*:5000` Street routing URLs; those hosts are no longer
  allow-listed. No settings migration is written.
- **Network:** `app` fetches the Geofabrik index (`download.geofabrik.de`, via `safeFetch`,
  cached 24 h); `osrm-fetch` needs outbound HTTPS to Geofabrik and the Debian mirror.
- **Map data:** the first start deletes v0.19.x's merged graph from the `osrm` volume;
  countries are rebuilt from the stories ([install §4g](install.md#4g-street-routing-bundled-osrm)).
  The volume stays rebuildable map data, not recovery material.
- **Schema, dumps and rebuild:** no schema, dump-format (writer stays v15) or image-archive
  change; no site rebuild required.
- **Rollback to v0.19.1:** supported (same schema and dump format) together with v0.19.x's
  Compose file and an `OSRM_PBF_URLS` list in `.env`; its `osrm-prepare` rebuilds the merged
  graph, then re-enter the `http://osrm-*:5000` Settings URLs.

**v0.19.1 — direct Anthropic provider and sidebar account trigger** (linux/amd64 and
linux/arm64, `ghcr.io/laboef1900/wanderlust-studio:0.19.1`). Changes since v0.19.0
(PRs #524–#526):

- **Direct Anthropic** (#525): a Custom AI provider at `https://api.anthropic.com/v1` now lists
  models and runs reviews, excerpts and captions from the browser. For that exact HTTPS origin
  only, requests carry Anthropic's browser-access opt-in and API-version headers
  ([spec](superpowers/specs/2026-11-04-anthropic-browser-access.md)). Existing providers,
  stored keys and assignments are kept.
- **Admin sidebar** (#524): the account trigger is the avatar alone; name and role head the
  account panel above Log out, so long usernames no longer wrap.
- **Docs** (#526): authoring workflow documents the reload-pending Save/Publish refusal and
  the Save-draft-and-attach-route scope.

Upgrade notes for v0.19.0 → v0.19.1: swap `IMAGE_TAG` only. No Compose, `.env`, schema,
settings, dump-format (writer stays v15) or image-archive change; no rebuild required.
Rollback to v0.19.0 is supported (same schema and dump format).

**v0.19.0 — street routing for stops** (linux/amd64 and linux/arm64,
`ghcr.io/laboef1900/wanderlust-studio:0.19.0`). Changes since v0.18.1 (PRs #511, #515–#520):

- **Stop routing** (#513): stories without a published GPX track can show a line along their
  ordered stops, per leg by car, bike, foot or straight, with via points that never appear
  publicly. Unroutable legs fall back to flagged, dashed straight lines (#517).
- **Bundled OSRM** (#519, #520): the Compose stack downloads and merges the OpenStreetMap
  extracts listed in `OSRM_PBF_URLS` and runs `osrm-car` / `osrm-bike` / `osrm-foot`
  (memory-mapped). The app reaches them only through the exact-origin allow-list
  `ROUTING_INTERNAL_ORIGINS`. Every leg bounds snapping to 5 km, so stops outside the map data
  become flagged straight legs instead of a false road at the extract's edge.
- **Editor:** Story details framed with the manuscript, collapsible image sections (#515); the
  Route caption is scoped to the GPX route section (#512, #516); About Me equipment is editable
  (#514, #518). Release evidence for v0.18.1 recorded (#511).

Upgrade notes for v0.18.1 → v0.19.0 (the [release recovery checklist](../ARCHITECTURE.md#release-recovery-checklist)):

- **Image, Compose and bootstrap.** Apply this release's `docker-compose.yml` with the image.
  Set **`OSRM_PBF_URLS`** (one or more HTTPS `.osm.pbf` extracts) in `.env` **before any
  Compose command**: without it every command, including `stop`, `run` and the restore
  runbook, fails to interpolate. Optional `OSRM_PREPARE_MEM_LIMIT` (default `4g`) bounds the
  graph build. New services: `osrm-fetch` (digest-pinned `debian:trixie-slim`; installs `curl`
  and `osmium-tool` from Debian at run time, so it needs outbound HTTPS to the Debian mirror
  and the extract host), `osrm-prepare`, and `osrm-car` / `osrm-bike` / `osrm-foot` (no host
  ports). `app` gains the literal `ROUTING_INTERNAL_ORIGINS`. The proxy topology,
  `TRUSTED_PROXY` and Postgres 18 are unchanged. The first full `up -d` downloads and builds
  (the app does not wait); then set **Settings → Street routing** to
  `http://osrm-car:5000`, `http://osrm-bike:5000`, `http://osrm-foot:5000`
  ([install §4g](install.md#4g-street-routing-bundled-osrm)).
- **Capacity.** The graph build sizes the host. Measured peaks (arm64): Costa Rica + Ecuador
  (158 MB) 3.5 GB with a 1.1 GB graph per mode; Mexico + Costa Rica + Ecuador (780 MB) exceeded
  12 GB. Choose `OSRM_PBF_URLS` against a measured build. The `osrm` volume is rebuildable map
  data, not recovery material.
- **Schema migrations** (forward and additive at boot, no `DROP`, no data rewrite):
  `posts.stop_route jsonb` (`ADD COLUMN IF NOT EXISTS`).
- **Settings migration:** none. Three new keys `routingCarUrl` / `routingBikeUrl` /
  `routingFootUrl` default to empty (routing disabled); no migration copy is written.
- **Dumps:** the writer is **v15** (adds the private `posts.stop_route` and
  `published_snapshot.stop_route`); this release reads v1–v15. v0.18.1 reads only v1–v14, so no
  dump taken after the upgrade restores on it. v1–v9 still cannot supply private GPX routes.
  No image-archive format or cutoff change.
- **Recovery material:** before upgrading, capture one generation on v0.18.1 under a write
  freeze, per the [canonical runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery):
  the v14 dump with its route archive, the complete image chain, `settings.json`, Compose and
  `.env`, and the separately escrowed `ENCRYPTION_KEY` association.
- **Rebuild:** not required. Deploying does not rebuild; published stories carry no stop route
  until an author calculates one and publishes. The next Publish or **Settings → Rebuild site
  now** ships the new mini-map rendering.
- **Recovery direction: roll-forward only; no supported downgrade.** v0.18.1 cannot read v15
  dumps.
- **Evidence (2026-11-03, bounded):** disposable local rehearsal on macOS Docker Desktop
  (arm64 Linux VM, Compose 5.6.1), separate project, volumes and data directory:
  1. Published `0.18.1` (`sha256:6a12b5fb85be…`) fresh install: setup, one bilingual draft with
     two stops, and a v14 dump.
  2. This release's Compose and `.env` (Costa Rica), then `up -d --no-deps app` with a candidate
     image built from `8c67a0f` (the version-bump commit; the tagged image is a later build).
     Result: healthy, `posts.stop_route` added, draft intact, routing URLs empty.
  3. Full `up -d`: the OSRM fetch and build exited 0. Saving the routing URLs returned 200 and
     `POST /posts/:tk/stop-route` returned a road leg.
  4. A v15 dump (2 `stop_route` rows).
  5. An offline `restore --yes` of the **v14** dump on the new image verified a pre-restore set,
     restored 1 user and 2 posts, and after restart the draft was intact with no stop route.

  Not covered: native Linux, amd64, a production-size corpus, images, GPX archives, comments
  or a TLS proxy.

**v0.18.1 — first release as `ghcr.io/laboef1900/wanderlust-studio`** (linux/amd64 and
linux/arm64). The `v0.18.0` tag's release workflow failed before publishing (it overrode the
Dockerfile's digest-pinned DHI bases with floating tags, which the native-build stage
refuses): there is no v0.18.0 image or GitHub Release. The product is now **Wanderlust
Studio**; the software is AGPL-3.0-only and stories, photos and the blog's brand are
excluded (`NOTICE`). Changes since v0.17.1 (PRs #401–#508; the GitHub release lists each one):

- **Site identity** in Settings: site and author name, canonical blog origin, taglines,
  social links, logo and favicons (#433, #454, #478).
- **Language modes:** DE+EN, EN+DE, DE-only or EN-only, chosen at first run (#476, #477, #482).
- **Editable pages** (About, Contact, Privacy, Legal notice) with draft/publish and
  configurable navigation (#484, #485).
- **Journeys:** ordered groups of stories with their own localized pages and overview maps
  (#490, #491).
- **First-run onboarding** with role-safe empty states (#474, #483).
- **Truthful writes and publication:** ambiguous saves and uploads are reconciled, draft
  recovery is isolated, and Publish reports the actual build outcome and release inclusion
  (#479, #486–#488).
- **Phone authoring:** compose, preview and background stash on a phone; Publish is
  admin-only there; unusable phone photos are refused before transfer (#500, #501).
- **Licensing:** `LICENSE`, `NOTICE`, `/legal/` and `/admin/legal/` notice pages, OCI
  license labels and a third-party inventory (#455, #499).
- **Security:** sharp 0.35.5 (libvips 8.18.7, libheif 1.23.5, librsvg 2.63.2) for untrusted
  AVIF/SVG input (#403); patched production dependencies and explicit proxy trust (#404);
  fresh consent per destructive confirmation (#401); atomic last-admin deletion (#414).
- Fixes across the editor, galleries, media library, comments moderation, WordPress import,
  backups, maps and public-page contrast (WCAG AA).

Upgrade notes for v0.17.1 → v0.18.1 (the [release recovery checklist](../ARCHITECTURE.md#release-recovery-checklist)):

- **Image, Compose and bootstrap.** Apply this release's `docker-compose.yml` together with
  the image. `IMAGE_TAG` (no default), `PUBLIC_BASE_URL` and `IMG_HOST` are now required in
  `.env`; the old `simonswanderlust.com` defaults are gone. Compose sets
  `TRUSTED_PROXY: docker-gateway`, valid only for a host TLS proxy → loopback port →
  Compose bridge; the old hop-count setup does not satisfy it and other topologies are
  unsupported. Postgres stays at 18.
- **Schema migrations** (forward and additive at boot, no `DROP`): new tables
  `site_identity`, `site_identity_assets`, `site_language`, `site_nav`, `journeys`,
  `journey_locales`, `journey_members`, `onboarding_state` and `upload_receipts`; `pages`
  gains `slug`/`status`/`published_at` (About becomes published); `posts` gains `omitted`
  with the `posts_omitted_unpublished` check; `posts`/`pages` gain `last_save_id`/`last_save_by`;
  orphaned `page_revisions` rows are deleted. An existing install is seeded with the legacy
  identity (`Simon's Wanderlust`, `https://simonswanderlust.com`), DE-primary DE+EN, default
  navigation, and onboarding retired.
- **Settings migration:** with the legacy identity, a valid `settings.json` without
  `reviewPrompt` gets the previous brand-specific review prompt written into it (no copy is
  kept; the key was absent). An unreadable or invalid file is left alone. Nothing else changes.
- **Dumps:** the writer is **v14** (identity v11, language v12, pages/navigation v13,
  journeys v14); this release reads v1–v14. v0.17.1 reads only v1–v10, so no dump taken
  after the upgrade restores on it. v1–v9 still cannot supply private GPX routes. A ≤ v10
  restore seeds the legacy identity and DE+EN. No image-archive format or cutoff change.
- **Recovery material:** before upgrading, capture one generation on v0.17.1 under a write
  freeze, per the [canonical runbook](../ARCHITECTURE.md#app-upgrades-and-supported-recovery):
  the v10 dump with its route archive, the complete image chain, `settings.json`, Compose and
  `.env`, and the separately escrowed `ENCRYPTION_KEY` association.
- **Rebuild:** deploying does not rebuild. The blog keeps serving its v0.17.1 output until
  the next Publish or **Settings → Rebuild site now**. Rebuild once after verifying the
  upgrade (check **Settings → Site identity** first) to ship the `/legal/` pages, map
  attribution and rendering fixes.
- **Recovery direction: roll-forward only; no supported downgrade.** v0.17.1 lacks #347's
  codec floor and cannot read v11+ dumps or the new tables.
- **Evidence:** no v0.17.1 → v0.18.1 upgrade rehearsal was run for this release. Existing
  evidence covers a DHI candidate pair at dump v10 (#298, 2026-10-29), the native v0.17.1
  clean install ([record](2026-10-29-clean-install-rehearsal.md)) and N13 → N14 restores
  during the journeys work. Treat this upgrade as unrehearsed and capture recovery first.

**v0.17.1** (last release as `ghcr.io/laboef1900/simonswanderlust-app:0.17.1`) fixed
stale-locale gallery reloads, end-of-story galleries, antimeridian route framing, publish
readiness against rendered images and incremental image-archive boundaries. Its first image
backup after upgrading created a full image archive.

Upgrading from before v0.17.0: GPX recovery requires the private v10 database dump **and
its matching route archive**. Restore is offline: stop the app before running the restore
CLI, then restart it after inspecting the result. API clients calling
`POST /posts/:tk/publish` must send `baseUpdatedAt` and `baseRouteVersion`; the bundled
editor already does so. GPX originals, elevation and timestamps stay private but are
readable by authenticated authors. Publish creates a simplified, four-decimal 2D route;
explicitly adopted waypoints remain shared stops at their exact coordinates.
Deploying does not publish drafts or rebuild the live blog. Route precision is not
anonymization: remove sensitive points and inspect separately adopted stops before Publish.

**Historical v0.15.0 migration/recovery note — not a supported downgrade target.**
The v0.14.1 → v0.15.0 transition migrated `settings.json` and the legacy stored AI key into
the provider registry, retaining `settings.json.pre-ai-registry`, and widened the region
constraint. Before such a migration, the recovery point must include an old-app pre-deploy
dump and matching pre-upgrade settings/bootstrap with separate master-key escrow.
Recovering the legacy registry/key arrangement would require **both** that pre-deploy dump
and the pre-upgrade settings (or a verified matching `settings.json.pre-ai-registry`), plus
the exact target schema and release-specific procedure. A post-upgrade dump does not undo the
registry migration even when its format version is unchanged; a migration copy is not a
snapshot of later settings edits.

Every retained story would also need a region accepted by the old renderer. A pre-upgrade
snapshot may remove newer region values at the cost of losing later edits; there is **no
automatic region reassignment, slug change or owner-content rewrite**. Otherwise retain a
compatible secure release and repair forward. These old tags are historical, not current
security-supported recovery targets. The owner amended the historical downgrade rehearsal
criterion on 2026-10-28: qualify supported upgrade/roll-forward recovery instead, and report
backward recovery as unsupported/pending until an eligible pair exists. No historical
downgrade or region-reassignment rehearsal is claimed.

**Release gate:** complete the [release recovery checklist](../ARCHITECTURE.md#release-recovery-checklist)
before tagging. Notes must state schema/settings migrations (including “none”), dump writer
and reader versions/fidelity exclusions, full recovery material and capacity, actual
Compose/bootstrap/proxy changes, explicit rebuild requirements, and release-specific
recovery steps with evidence or **“roll-forward only; no supported downgrade.”** Eligibility
is limited to the immediately previous security-supported, rehearsed pair; none is established
today. #347's patched codec floor is mandatory and its recovery remains roll-forward only.
An app upgrade does not authorize a [Postgres-major change](../ARCHITECTURE.md#upgrading-a-postgres-major-eg-17--18).

Each release is a separate, owner-authorized action. Satisfy the release gate above before
tagging; generated notes alone do not qualify.

1. On a `feature/*` branch from `dev`, choose an unused next release version and
   update both apps' package and lockfile versions. Keep `IMAGE_TAG` explicit (no
   historical default); document the new version and the
   `ghcr.io/laboef1900/wanderlust-studio` package in the release notes.
2. Merge a green PR into `dev`, then a green release PR from `dev` into `main`.
3. Only with owner release authorization, create and push a **new** `vX.Y.Z` tag
   on the merged `main` commit. Do not recreate `v0.17.1` or replay earlier releases.
4. Confirm the workflow published the version for both architectures under the
   new name, record its digest and verify package visibility/access for intended
   installers. Only then may an operator set that version as `IMAGE_TAG` and
   pull/deploy with the new Compose file. Existing private `.env` files must be
   updated deliberately, not copied over or silently rewritten.

Never push directly to protected branches, tag an unmerged feature branch or replace a
published tag. Only stable tags at the current `main` tip with green CI for that revision
are eligible. The workflow builds once per native amd64/arm64 architecture, qualifies those
exact images (ownership/restore and legal assets), then promotes their digests to version,
minor and `latest` tags in `ghcr.io/laboef1900/wanderlust-studio` and creates the GitHub Release.
Staging candidate tags are not deployment tags. See the
[automation contract and test commands](superpowers/specs/2026-11-13-github-automation-hardening.md).
It requires repository variable `DHI_USERNAME` and secret
`DHI_TOKEN` to pull the hardened base images. Verify the workflow before deployment;
publishing a release does not deploy it or rebuild the live blog.

See the [image-name cutover record](superpowers/specs/2026-10-27-issue-291-image-name-cutover.md)
for scope, retained history and recovery constraints.

