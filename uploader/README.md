# Wanderlust Studio app (`uploader/`)

Self-hosted image service **and admin CMS** for the Astro blog: uploads a photo and generates
responsive AVIF/WebP variants (or JPEG for JPG uploads when conversion is off), and hosts the in-admin editor, the media library and the WordPress
import — and, since the single-app-container merge, **also serves the public blog itself**
and runs its Astro builds in-process (no separate build server). How it fits the rest of the
stack: [`../ARCHITECTURE.md`](../ARCHITECTURE.md). Security model: [`../SECURITY.md`](../SECURITY.md).

> Published variants carry an **eight-tag EXIF allow-list**, not the source metadata — no GPS, no
> XMP, no IPTC. The untouched `-orig` retains everything but is never served. Widening that list
> is a privacy change; see [`../SECURITY.md`](../SECURITY.md).

## Story editor

The post editor opens in Visual mode using self-hosted Tiptap; **Markdown** switches to
the editable EasyMDE source. Markdown is the canonical draft, updated synchronously from
visual edits and shared by save, recovery, review and publishing. Opening or switching
modes preserves unchanged source exactly. Unsupported syntax and raw HTML stay inert
and editable in Markdown; Visual paste is plain text. Galleries retain their directives,
order, captions and URLs and use the existing Media picker and metadata authority.
If Visual initialization fails, the Markdown editor remains available.

**Translate** (accessible name “Translate with AI”) uses the latest unsaved active language
to prepare the other enabled language of the same story, even when that language is not
selected for publication; it then stays a private draft. Which languages go live is chosen
in the Publish dialog. Configure its independent provider/model/timeout
under Settings → AI models → Article translation. **Advanced settings → Translation
instructions** sets house style (tone, form of address, glossary, place names, units), up to
4000 characters. It must contain visible text. Hidden control characters, which pasted text sometimes carries, are refused. **Reset instructions to default** restores the
default. The language direction, the untrusted-article guard and the JSON output format are
always appended by code and cannot be changed there. The instructions are sent to the
provider with every request. Opening the dialog is free of inference;
the explicit run action discloses destination, content and possible provider charges.
Review the full result and confirm replacement of existing target content before applying.
Both directions copy the source hero and title images with their framing and translate their
alt text, the country name and key fact labels and values alongside the manuscript. Numbers,
dates, units and filenames in these details stay as written. Missing source images and details
clear their counterparts on confirmed replacement. Finish incomplete image edits or fact rows
before translating. Slugs, shared waypoint names and routes, and publication state stay intact.
Media descriptions stay authoritative, while repeated-photo caption overrides, empty
overrides, hidden captions and gallery structure retain their occurrence-specific meaning.
Unsupported syntax and headings targeted by local fragments are preserved with a warning.

Translation never retries automatically, saves, publishes or uploads images. Cancellation,
draft/locale/configuration changes and invalid or truncated results apply nothing. After
application, **Undo translation** restores the complete target patch until another edit
invalidates that recovery point; ordinary body undo and draft recovery also remain available.
Use the existing **Save draft** / **Save & preview** flow and normal save-conflict handling.
Source limits are 100,000 manuscript characters and 2,000 text slots; the reviewed output is
bounded and must preserve the original document structure. See the
[#550 design](../docs/superpowers/specs/2026-11-07-issue-550-ai-article-translation.md).

**Draft with AI** appears between the title and the story while the active language has no
title, excerpt or body. List the trip events (one per line, up to 50, each up to 500
characters), tick any story details to send (date, country, region, the hero photo's Media
caption, captions of photos you pick from Media, and the first/last stop with a rounded
straight-line distance; coordinates are never sent), then choose **Generate draft**. The
result appears as plain text; **Apply to story** fills the empty title, excerpt and story (and
the permalink only for a story that was never published) and leaves saving and publishing to
you. Cancel, errors and stale results change nothing and keep your events. Configure the
independent provider/model/timeout under Settings → AI models → Story drafting; **Advanced
settings → Drafting instructions** sets voice, person, length and structure (default: a
first-person story of about 800–1500 words, up to 4000 characters, with **Reset instructions
to default**). The language, the untrusted-data guard, the no-invention rule and the JSON
format are always appended by code. Like translation, drafting sends `max_tokens: 32768` and
`response_format: json_object` with no fallback and no retry, so a provider that rejects either
fails that one request; the editor then shows its generic provider-failure message (the
provider's own error text is never displayed). With the provider left on
**Follow default**, every signed-in author's browser receives the default provider's API key for
drafting requests. See the
[#579 design](../docs/superpowers/specs/2026-11-12-issue-579-ai-post-drafting.md).

The owner approved a build-only bundler exception for this editor on 2026-11-07:
`npm run copy:vendor` uses esbuild to bundle its TypeScript into a self-hosted asset.
Other admin code remains vanilla; there is no editor CDN. Dependency controls and the
review point are in the [rich-text spec](../docs/superpowers/specs/2026-11-07-rich-text-post-editor.md).

## Contract

Filenames: `{key}-{width}.{format}` at widths 640/1280/1920 (plus the source's
own width, never upscaled), formats `avif` + `webp` by default or `jpeg` for JPEG-only images.
Image references carry `format: 'jpeg'` for the latter; omission preserves the existing
modern-format contract. Must match the blog's `site/src/lib/images.ts`. `/upload` and the CLI
hash the original bytes **and encoding settings** into a short key suffix (`…/hero-<hash8>`),
so changing the photo or encoding profile mints a new URL and old URLs keep serving —
which is what justifies serving variants with a
one-year immutable cache. (WP-import rehost keys stay deterministic so
re-imports are idempotent.) The untouched upload is additionally persisted as
`{key}-orig.<ext>` next to the variants, so the images dir is a complete media
archive (and future re-encodes stay possible). Originals exist only for uploads
made from this version onward; earlier uploads exist as variants only.

### Image conversion settings

Open **Settings → Images**:

- **Convert JPG images to WebP and AVIF** is on by default. Turn it off to create responsive
  JPEG variants from new JPG uploads. JPEG output still corrects orientation, strips GPS and
  uses the same metadata allow-list; it is not a public copy of the original.
- **WebP quality** and **AVIF quality** accept whole numbers from 1 to 100; defaults are 75
  and 55. Higher values generally mean larger files. These controls do not change JPEG output
  (quality 90), and non-JPEG uploads still produce both modern formats.
- **Save image settings** saves this section independently of pending AI or backup edits.
  No redeploy is needed. Existing photos are not automatically reprocessed, and queued uploads
  retain their captured settings through retries/restarts. The CLI reads the same settings store.
- **Compare quality** encodes one test photo with the current (possibly unsaved) WebP or AVIF
  quality through the same encoder as real uploads, at `min(photo width, 1920)` px, and shows
  the original and the result side by side with pixel size, file size and the saving (plus a
  synchronized **1:1 pixels** view). Admin-only `POST /settings/image-preview`; nothing is
  stored, logged or added to the library, the result carries no EXIF, and the encode runs under
  the shared work-lock (a site build goes first) with one preview at a time (429 otherwise).
  See `docs/superpowers/specs/2026-10-19-image-quality-preview-design.md`.

New import work uses the settings; complete body/gallery variant sets are reused regardless
of the current preference. The importer's explicit **overwrite existing drafts** option still
has its existing featured-image overwrite semantics. Untouched originals remain private.
Backup v7 preserves each media item's format and encoding profile.

---

## Install & run locally (Docker — recommended)

**Prerequisite:** Docker Desktop (or any Docker Engine) running. Check with
`docker info`.

```bash
# 1. From the monorepo root (the docker-compose.yml lives there, not in uploader/),
#    create your env file from the app's template:
cp uploader/.env.example .env

# 2. Set these in .env (Compose derives DATABASE_URL from the Postgres values; leave it unset):
#    POSTGRES_PASSWORD=<long-random-string>
#    PUBLIC_BASE_URL=http://localhost:3000
#    IMG_HOST=localhost:3000
#    IMAGE_TAG=local

# 3. Build the image (compose has no build: key, so `--build` is a no-op) and
#    start the containers in the background:
docker build -t ghcr.io/laboef1900/wanderlust-studio:local .
IMAGE_TAG=local docker compose up -d

# 4. First run — open /login to create the first admin account:
open http://localhost:3000/login      # macOS (or just browse to the URL)
```

After the local build, set `IMAGE_TAG=local` in your private `.env` for subsequent
Compose commands. This tag exists locally only; do not try to pull it from GHCR.

On first run, when no users exist, `/login` shows a "Create the first admin"
form. Fill in a username and password; the form closes once any user exists. Setup/login
take you to the existing publishing **Desk**, not a snippet/frontmatter workflow.

The Desk keeps **New post** in its header and offers **Continue editing** for the latest draft.
Backup-off advice appears near the top for admins. **Publication** shows known differences and
nonzero story/media counts; unknown or unavailable observations are not treated as all-clear.
Use its **Refresh** action to reread publication observations. **Publication details** retains
the full counts and build history, explains rebuild scope, and contains **Rebuild site now**
with its existing confirmation. Failed/running/unavailable build status remains visible even
when details are closed. Photo processing and the live-site link remain independent below.
Opening details or refreshing never publishes anything; saved drafts stay private.

On a genuinely fresh installation the admin Desk offers this checklist:

1. **Admin account created** — informational, already done after setup.
2. **Name your blog — Optional** — opens Settings → Site identity. Only an explicit save
   completes it; leaving seeded identity untouched never blocks Finish or Publish.
3. **Upload your first photo** — opens Media. Upload and wait until a photo is ready;
   processing is not completion, and failed/missing photos link to the existing retry workflow.
4. **Write your first story** — opens the existing editor (or your newest saved story).
   Pick the uploaded hero, fill the required locale/story fields and **Save draft**.
   The checklist creates no post, slug or sample content for you.
5. **Publish it** — explicitly Publish in the editor after its normal validation and
   confirmation. This rebuilds the public site; saving a draft never publishes.

Progress counts only the three required photo/story/publish steps and reflects current data.
Deleting the only ready photo/story or unpublishing the only publication regresses progress.
**Hide checklist** is install-wide and survives browser changes/restarts; **Show setup checklist**
appears only in the Desk header. Once the three required steps are done, explicit **Finish**
permanently retires the checklist after confirmation; Publish alone never finishes it.
A hidden complete checklist stays hidden until you Show it. Nothing reopens it after Finish.

Authors retain normal upload/draft actions but never receive the checklist or admin setup CTAs.
Upgrades, restored installations and zero-user installations with existing content/data are
excluded; absence of a checklist is not an error or a reason to erase data. There is no reset.
On context/checklist failure use the displayed read-only Retry; uncertainty is not logout or
an empty checklist. No language placeholder is added by this feature.

Recovery is offline: every JSON/SQL/host/clone restore permanently retires onboarding.
For a fresh JSON target use `prepare-native-restore [--yes]`, not an HTTP boot for schema;
SQL/filesystem recovery uses fence-only `onboarding-retire` before replacement and verifies
the final root again before activation. Keep all writers stopped and auto-start disabled
between commands—the CLI lease ends on exit. Follow
[the complete recovery procedure](../ARCHITECTURE.md#database-dumps); never delete retirement
metadata, old volumes or owner content to make setup look fresh.

Uploaded variants — plus the untouched original as `{key}-orig.<ext>` — are
written to `./uploader/data/images/` on the host (a bind mount of `/data`), so they survive
container restarts. `uploader/data/` is git-ignored. Note that it (images,
site releases, and the in-app backups) lives on the same disk as everything
else: for disaster recovery, keep a host-level offsite backup of it — see
[`../ARCHITECTURE.md`](../ARCHITECTURE.md#backups--disaster-recovery).

**Manage the container:**

```bash
docker compose logs -f      # follow logs
docker compose restart      # restart after an .env change
docker compose down         # stop and remove the container (keeps ./data)
```

**Quick end-to-end check** (log in via cookie jar, then upload):

```bash
node -e "require('sharp')({create:{width:1600,height:1067,channels:3,background:'#357'}}).jpeg().toFile('/tmp/sample.jpg')"
# Log in (stores the session cookie in cookies.txt), then upload with it.
curl -s -c cookies.txt -X POST http://localhost:3000/login \
  -H 'content-type: application/json' \
  -d '{"username":"simon","password":"YOUR_PASSWORD"}'
OWNER_ID=$(curl -s -b cookies.txt http://localhost:3000/auth/me | node -e "let s='';process.stdin.on('data',b=>s+=b).on('end',()=>process.stdout.write(JSON.parse(s).userId))")
UPLOAD_ID=$(node -p "require('node:crypto').randomUUID()")
curl -s -b cookies.txt -X POST http://localhost:3000/upload \
  -F "expectedOwnerId=$OWNER_ID" -F "uploadId=$UPLOAD_ID" -F retryGeneration=0 \
  -F key=trips/smoke/hero -F alt="Smoke" -F file=@/tmp/sample.jpg
# An accepted response names the hash-versioned src/key; wait for Media status ready
# before requesting that src's variants. On an unknown response, GET the receipt:
curl -s -b cookies.txt "http://localhost:3000/upload/receipts/$UPLOAD_ID"
```

## Run locally without Docker (Node)

**Prerequisite:** Node 26, local Postgres, and Xcode command-line tools on macOS (or the
qualified Linux compiler/toolchain). The native lock artifact is required, not optional.

```bash
npm install
npm run build:native
DATABASE_URL=postgres://images:YOUR_PASSWORD@127.0.0.1:5432/images \
  STORAGE_DIR=./data/images PUBLIC_BASE_URL=http://localhost:3000 npm start
# -> "app listening on :3000", open /login to create the first admin
```

For an isolated feature worktree, set absolute writable paths for `STORAGE_DIR`,
`SETTINGS_PATH`, `SITE_DIR` and `SITE_APP_DIR`, plus `HOST=127.0.0.1` and a separate
`PORT`. Set `MAP_DIR` to the self-hosted basemap assets. Use a dedicated database;
integration tests require a different `TEST_DATABASE_URL`, never the content database.
An empty `SITE_DIR` starts a build from `SITE_APP_DIR`, so check both paths before launch.

The production build inputs live in `.github/native-owner/`: the owned C binding and
its qualified compiler/container recipes are preserved byte-for-byte. The historical
qualification wording and `/proof` build-stage path in those files are retained to
preserve that source identity; they do not install a proof worker in the app.
`npm run build:native` uses pinned Node 26.12.1 headers and writes the addon, ABI/build
record, header/license provenance and Node license into `uploader/native/`. The root
Dockerfile builds these with the pinned DHI indices and Debian snapshot in an isolated
stage; neither its native build driver nor the test subprocesses ship in the runtime.

The permanent `owned flock · native amd64` / `owned flock · native arm64` CI jobs build
the current checkout on standard public native Ubuntu runners and run:

```sh
# From uploader/, after dependencies in both trees and build:native are installed.
# TEST_DATABASE_URL must name an owned, disposable PostgreSQL 18 fixture.
npm test -- --project integration test/data-owner.integration.test.ts test/storage-owner.integration.test.ts test/gpx-main-boot.integration.test.ts
```

These are host-runner regressions, not production-image or deployment-mount qualification.
The descriptor suite covers invalid/closed/non-file descriptors, live/stopped contention,
stable inodes, clean close, SIGKILL, ordinary-child noninheritance and deliberately inherited
last-close exclusion. Product ownership/main suites retain real PG-loss, admission failure,
draining app/offline-restore exclusion and graceful native release coverage.

Native binding qualification inherited from #304 covers macOS arm64/APFS and native
DHI/glibc amd64+arm64 ext4 bind/named volumes. The actual deployment mount must pass the
same process/descriptor/PG-loss/restore matrix before deployment or enablement; a successful
lock acquisition is not filesystem qualification. Docker Desktop sharing, NFS/SMB/FUSE
and musl are not approved. Never delete or replace the stable `.storage-owner.lock` beside
the images directory. See [write ownership](../ARCHITECTURE.md#write-reconciliation-and-storage-ownership-305).

---

## Deploy to your server

Follow the [installation guide](../docs/install.md). It is the single supported path:
`.env` secrets and the required `PUBLIC_BASE_URL`/`IMG_HOST`, the uid-1000 data directory,
pulling or building the image, the one-hop TLS proxy (`Host` preserved,
`X-Forwarded-Proto`/`X-Forwarded-For` overwritten, 25 MiB bodies, read timeout above the
900-second build deadline), the blog domain in **Settings → Site identity**, and first run.
Compose's literal `TRUSTED_PROXY: docker-gateway` trusts only loopback and the discovered
bridge gateway at hop zero; do not put it in `.env`.

Reader comments compare `Origin` (or `Referer` when `Origin` is absent) with the saved
public domain by exact origin equality. Without a saved domain they fall back to the trusted
scheme plus raw `Host`, never `PUBLIC_BASE_URL`, `IMG_HOST` or `X-Forwarded-Host`; the
explicit server override, used by tests, stays highest. See
[SECURITY.md — Public comments](../SECURITY.md#public-comments).

Before a public cutover, check on the target server: the observed proxy peer, `Secure` on an
HTTPS login, independent login-limit buckets from two external networks, and a synthetic
comment from the blog form after four seconds (201, held for moderation; the image origin, third parties
and lookalike hosts get 403).

The admin panel is reachable directly at `https://blog.example.com/admin/` — the same process
serves it, so there's nothing to proxy to separately anymore.

The landing page is the publishing **Desk**: it features the most recently edited draft pair,
lists published trips with saved changes, reports the photo-processing count, and links to the
current live site. Those three data sources load independently. If posts, queue status, or health
is unavailable, only that section shows a retry; unknown queue/release state is never presented as
an idle queue or as confirmation that no release exists.
The optional first-run checklist sits above these existing sections; it does not replace them.
Eligible admins can configure Language after Account: choose DE-only, EN-only or either
primary language with both enabled, review the URL consequences and explicitly Save.
The section shows persisted configuration, not a completed task; only Photo, Story and Publish
are required for Finish. Publication history makes it read-only here; use Settings for allowed
secondary-language activation. If configuration saves but rebuilding fails, the prior release
stays live: use Settings' explicit Rebuild rather than resaving. Existing/restored/finished
installs and authors do not receive this onboarding section.
Protected pages share read-only `GET /auth/me`, returning exactly
`{ authenticated: true, userId, username, isAdmin, needsSetup: false }` with `no-store`.
Only a 401 redirects to login; other context failures offer retry without logging out.
`/setup`, `/login` and `/auth/status` keep their existing contracts.

### Security notes

Full details in [`../SECURITY.md`](../SECURITY.md); the essentials:

- **Public hosting requires the documented host TLS proxy.** Forwarded headers are accepted
  only from an allow-listed immediate peer, never from an arbitrary bridge container.
  Host-local processes remain inside the trust boundary. The proxy must preserve `Host`,
  overwrite forwarded protocol and supply the accepted client as rightmost XFF. Never expose
  port 3000 directly or broaden trust to a subnet to compensate for misconfiguration.
- **Password-verifying endpoints are rate-limited** per client IP (`/login`, `/setup`, and the
  authenticated `POST /users/me/password`: 10 requests per 15 minutes) to slow brute-force; they
  share one bucket, so failed current-password guesses count against login attempts from that IP.
  `/login` also locks an account after 100 failed attempts within 15 minutes from any addresses —
  ten times the per-IP budget, so one client cannot lock the admin out (#109); the lock is
  in-memory and `docker compose restart app` clears it. Passwords are 12–1024 characters
  everywhere, including the CLI reset; usernames at most 64.
- **Publishing is admin-only.** Non-admin accounts can create and edit drafts but cannot publish
  to the public site or change a published slug; only admins can publish.
- **WordPress import is admin-only and SSRF-guarded.** Only admins can run `/admin/import.html`
  (it creates drafts, writes under `/data`, and fetches from the host named in the export);
  remote image fetches reject internal/loopback addresses, time out, and cap the download size;
  imported slugs are validated before anything is written.

## GPX routes

**Story details → GPX route** accepts a `.gpx` file up to 5 MiB. Authors can inspect,
trim by point count/distance, remove whole segments, and explicitly attach the result.
The self-hosted map has a no-basemap grid and a local SVG fallback; no GPX operation
calls a remote tile, geocoder or AI provider. Publishing remains admin-only.

- On a new post, **Save draft and attach route** saves the form first. If attachment
  then fails, the saved draft remains and the preview can be retried. On an existing
  post, **Attach route** saves only the private route, not unsaved text or metadata.
- A confirmed replacement deletes the superseded original. **Detach route** keeps the
  latest original for **Load original again**. Post deletion removes it; old backups
  remain subject to retention. Failed file cleanup is reported and retried.
- Closing/discarding a preview cancels its staged original. Abandoned staging expires
  after one hour. Preview geometry, source metadata, selections and tokens never enter
  browser draft storage or text revisions.
- Waypoints start unchecked. Explicitly adopted stops keep exact coordinates and one
  shared name for DE/EN, independently of route trimming. Save them through the normal
  draft action; closing the route dialog does not undo adoption.
- The solid preview is the actual public candidate: separate runs, 25 m simplification,
  four-decimal 2D coordinates, at most 100 runs / 2,000 vertices / 64 KiB. Wait for validation;
  collapsed/over-limit candidates require more trimming or replacement, not weaker precision.
  These limits are not anonymization. The server derives and checks the same candidate.
- Only admin Publish copies the artifact into both locale snapshots. Route edits and
  detachment remain draft-only through Save and Rebuild. A failed build keeps the old
  static release served; a later rebuild uses the committed snapshot.
- Story maps and their localized per-run textual alternatives use only the public artifact.
  MDX exports working-copy prose but only the last published track; overview maps stay pin-only.
- Private originals and dump/archive recovery sets retain removed locations, elevation,
  timestamps and source metadata. Download paired private recovery files from Settings;
  keep them confidential. MDX is not a private-route backup.

See the [approved contract](../docs/superpowers/specs/2026-10-23-gpx-route-import-design.md)
for the private (#313) and public snapshot (#314) boundaries.
For offline restore, verified undo sets and `storage_read_only` recovery, follow
[Database dumps](../ARCHITECTURE.md#database-dumps). A running app prevents restore;
do not bypass the ownership/session drain checks.

## Editable pages

The admin-only **Pages** catalogue at `/admin/pages.html` opens the incumbent
`about.html?key=…` editor for the closed About/Contact/Privacy/Legal kinds. About
keeps its fixed URLs and cannot be unpublished/deleted. Other pages start as
drafts; publication locks each enabled locale's slug permanently through unpublish.
Draft saves do not build; published saves/revision restores, Publish, unpublish
and published deletion commit then build once. A committed HTTP 200 response with
`build.ok: false` means the new DB state is saved and the old release is still
serving: retry **Rebuild site now** after repair. PUT includes its owner/save receipt;
an actual 5xx remains Unknown and follows the one-probe/manual-check contract.

Language settings' **Prepare translations** opens the explicit inactive-locale
workflow without exposing those fields in ordinary editing. Activation validates
all published pages and stamps newly public locales atomically. Deletion confirms
paths, revisions, inbound navigation and possible body links; only typed navigation
references and page revisions are removed. Photos and prose links are untouched.
Logical dump v13 preserves page lifecycle metadata and `site_nav`; MDX is still
posts-only. Public generic page and navigation rendering (#289) is part of the site build; this section covers the admin/API side.
See [authoring](../docs/authoring-workflow.md#editable-pages) and the
[#287 implementation interface](../docs/superpowers/specs/2026-10-27-issue-287-pages-navigation.md).

## Journeys

Authors use the Journeys catalogue and editor to group up to 50 existing stories in manual
order, including draft stories. Move-up/down controls support keyboard reordering. Both
locale working copies are retained; primary content is required at Publish, while a
never-published secondary can be explicitly omitted. Save never updates the live snapshot.
Only admins publish, unpublish or delete. Publication validates every requested locale,
including a nonblank plain-text introduction and a canonical unsuffixed hero backed by a
ready media row. Per-locale slugs remain locked after first publication, even after unpublish.
The review lists missing fields and lets you return to them. Canceling a slug change
stops publication. If the draft saves but publication fails, keep editing that same
draft. A successful build can omit a journey whose only members are drafts.
The story editor shows its claiming journey read-only. Deleting a journey leaves stories
and their URLs untouched; deleting a story removes every journey reference transactionally.

Logical dumps from **v14** on back up `journeys`, `journey_locales` and `journey_members`, including
retained snapshots/history and working order. Export all remains stories-only; journeys
have no MDX export, preview or revision history. Use the
[offline recovery procedure](../ARCHITECTURE.md#database-dumps), never a live restore.
Every restore into a journey schema needs a journey-aware, security-compliant reader even
when the input predates v14: old input clears journeys and restores its matching language
state in the same transaction. The verified pre-restore set is the undo. Preserve stopped
writers, exclusive ownership, private archive validation and explicit cross-mode consent.
Rollback keeps additive tables inert and patched codecs/ownership safeguards intact;
an older reader accepting the dump version is not sufficient schema compatibility.
Public journey pages and member strips are rendered by the site build (#310).

## Media library

`/admin/media.html` is the browsable store behind every photo the blog serves — one row per
storage key, not per variant file. Bulk drag-and-drop upload, virtual folders (a `media_folders`
table; moving a photo re-labels it, it does not move bytes on disk), search, and per-item alt text
that the gallery picker reuses.

The Media page shows 60 photos per page. If deleting or moving photos removes the current
last page, its reload steps backwards to the new last page instead of showing an empty
library with a non-zero total. An empty result resets pagination to page 1 (the page label
is hidden and both navigation buttons are disabled). Corrective requests keep the same
load-sequence ticket, so a newer folder/filter selection wins even if an older correction
arrives later. This was exercised against the real app and Postgres with 63 generated,
encoded photos: confirmed deletion from a 61-photo folder, moving both rows off page 2,
emptying a folder while on page 2, and a delayed correction racing a newer search.

Re-uploading the same file preserves its existing non-root folder, including when recovering
a `failed` or `missing` photo, even if the recovery attempt is refused by a full queue.
A ready photo or a failed/missing photo being re-created may adopt the upload's selected
folder only while still in the root; the upload response reports the stored folder.
Processing and `queue_full` recovery retain all stored metadata, including a root folder.
Other recovery keeps existing title, alt, caption and tags when the upload supplies no
replacement metadata.

The shared image picker in `public/media-picker.js` exposes read-only folder navigation
for title images, heroes, and galleries. It uses `MediaApi.folderTree`, the Media page's
folder styles, and the existing `/media/folders` endpoint. Folder views include descendants;
search and pagination stay scoped to the folder. Selection/order survives folder changes,
and stale list responses cannot repaint a newer view. Folder loading is independent of photo
loading, so a failed folder request does not prevent searching all photos. At narrow widths
the folder list becomes a native disclosure. `test/media-picker-dom.test.ts` exercises these
behaviors against the real in-memory store's filters.

Encoding is **asynchronous**: an upload lands, its row goes `processing`, and `encode-queue.ts`
works the backlog at concurrency 2. A build preempts the queue — both take the same mutex in
`work-lock.ts`, so a publish never competes with an encode. Rows survive restarts: the boot pass
and `POST /media/rescan` both run `createReconciler` (`media-sync` reconciles disk against the
database — backfilling rows for keys already on disk, harvesting alt text by exact URL match,
flagging rows whose files have vanished, and demoting a `ready` row whose variant set is no
longer complete for its original's width — and then `encodeQueue.recover()` re-seeds the queue
from `status = 'processing'`). Variant and original files are written atomically (temp +
rename), so a crash never leaves a truncated file under a final name.

The Media grid refreshes automatically when uploads complete, with a 200 ms debounce for
bursts. **Clear finished** is not needed to show the accepted photos; queue entries stay
visible until cleared. Refreshes retain the current folder, search, status filter, sort and
page, so a photo outside that query will not appear there. Selections still in view and
unsaved detail edits survive the refresh; switching to another photo still asks before
discarding edits. Keyboard focus stays on the same visible photo even if its sort position
changes. The refresh preserves whichever photo is focused when the response is rendered,
not when the request started, and does not pull focus away from search, upload, folder,
queue or detail controls. A focused detail field keeps its caret and selection even before
the first edit; explicit **Save details** still refreshes the saved values and clears the
unsaved state. If an automatic completion refresh overtakes an explicit Save or folder
change, the winning response still completes that explicit update rather than retaining
an old detail baseline or folder navigation. Arrow and Space navigation continue from the
restored photo.
The queue's **done** means the upload was accepted, not that encoding has
finished: the grid displays the status returned by the server, including **processing**.
This is a completion-triggered refresh, not continuous polling for encoding progress.

The backlog admits at most 200 waiting jobs, in addition to the two running jobs. When an
upload receives **429** because that backlog is full, a new photo keeps its original as
`failed` / `queue_full`, not stranded `processing`; an existing photo's prior status/error is
restored unless another request already admitted or completed its job. Once capacity returns,
bounded receipt recovery finishes retained uploads without retransmitting their bytes.
Use **Check again** for transfer evidence; an admin can run **Rescan** after a recovery error.
Media **Retry** still re-encodes retained failed originals under #348's contract. A new explicit
upload can also repair an older orphan, but an unresolved upload is never automatically resent.
Upload, Retry, and boot/rescan recovery serialize admission and refusal rollback for the
same key, including the awaited status write. Recovery re-reads the row after waiting rather
than admitting a stale `processing` snapshot. Re-uploading a `queue_full` photo changes only
its status and restores its original; curated folder, localized descriptions, title, tags,
and the saved encoding profile are retained even across repeated refusals.
Recovery starts each admitted job immediately, so a later candidate's database read failure
does not strand earlier admissions. The rescan still reports the error; already admitted
photos finish independently, while remaining `processing` photos can recover on a later rescan.

Upload IDs remain bound to the original account, byte hash, initial fields and frozen
encoding profile. Missing receipts are Unknown, not authorization to resend. A retry is
offered only after the server proves a nonrecoverable attempt and advances its generation.
Deletion makes all receipts for that media key terminal (`gone`). The Media batch stays
on screen after session expiry: sign in in a second tab, then explicitly resume as the
same account. Files stay only in this tab's memory; leaving/reloading loses that queue.
Completed transfer evidence remains visible even if another file pauses the batch.

Three consequences worth knowing:

- **Publishing is gated on encode state.** A post referencing a photo that is not yet `ready` is
  refused rather than published with a broken image.
- **Deleting requires a photo to be unused in saved content and on the live site.**
  `DELETE /media/items/*` refuses (409) while a working copy, published snapshot, saved page,
  journey, About portrait (including retained languages), or the active release needs the photo.
  Registered photos keep their identity when the image host changes. Removing a photo from a
  draft is not enough: publish the change and wait for a successful rebuild. A failed build
  leaves the old release protected. If live usage is unknown after an upgrade, rebuild once
  and refresh Media. A persistent warning calls for checking storage and database health,
  not deleting files manually. Deletion also refuses while the photo is `processing` or queued /
  in flight: the running job would write variants under the deleted key and the next rescan would
  resurrect it as a `ready` row with no original. Should a row still vanish mid-encode, the queue
  discards the result and unlinks what it wrote instead of writing `ready` into thin air.
- **`GET /media` redacts for non-admins** — GPS (`lat`/`lng`) and uploader identity are stripped.
  Never return a raw row.

Irreversible operations (`DELETE /media/items/*`, `PATCH`/`DELETE /media/folders`,
`POST /media/rescan`) are admin-only.

## Statistics

**Upgrading an enabled site:** turn tracking off before deploying. Update the privacy notice
in every published language and rebuild the journal to publish the revised consent controls
before re-enabling. The switch starts both measurements, including on older pages.

Overall traffic counts eligible HTML responses by page, language and Zurich day, plus a
separate 404 total without paths. No visitor IDs or browser storage are needed for this.
Readers can allow or decline additional measurement and change their choice in the footer.
Either choice lasts six months in that browser. Declining stops beacons, not overall counters.
The latter can miss cached visits or dropped batches and include automated requests.
Coverage compares measured views with server views on overlapping dates, not the share
of readers who consented. It can exceed 100%. The first day may be partial. Older beacon
data may predate consent and is never backfilled into overall traffic.

Tracking starts **off**. After upgrading, publish or rebuild once to add the deferred script
to the current journal and its 404 page. Review your privacy notice and Traefik logging, then
open **Statistics** as an admin to turn collection on. Further changes take effect without
rebuilding. Serve the journal and `/api/analytics*` on the same origin; keep the configured
immediate proxy policy and forward the original Host and protocol.

For country counts, provide your own readable **GeoLite2-Country.mmdb** beside the images
directory (`/data/GeoLite2-Country.mmdb` by default). Restart the app after adding or replacing
it. The app never downloads this file. Without it, countries appear as unknown.

The Desk shows seven days. Statistics compares 7 days, 30 days or 12 months including today
with the preceding period. Days follow Europe/Zurich. A returning reader counts again the
next day. Expand a story to compare languages. CSV separates server views and 404s (blank
before counting began) from measured views and daily visitors. Detailed broken-link
reports are separate from the pathless counter and limited to 200 distinct paths a day. Collection
skips signed-in browsers, bots, DNT and Global Privacy Control. Turning tracking off keeps
history and daily cleanup running. Raw views expire after 90 calendar days; daily totals stay
in Postgres and are not included in Studio's content backups.

## Comment moderation

Rebuild the static blog once on upgrade so the reader form sends its single-use
story token. Forms expire after 24 hours; a resend keeps the reader's text.
**Settings → Comments** holds the editable spam terms. A filled honeypot or a
submission under four seconds goes to Spam. Other checks combine evidence in
the name and text. Links remain plain text. Limits are three submissions per
ten minutes and ten per 24 hours per address, counted in memory only.

The admin-only **Comments** queue shows Pending, Approved and Spam. Only **Approve**
makes a reader comment public. Author replies publish immediately. **Mark as spam**
starts a 30-day recovery window; **Not spam** returns it to Pending. A manual
decision wins over any later result. Confirmed individual or bulk deletion is
permanent; existing backups can retain deleted comments.

**Settings → AI models → Comment check** is off by default. Choose a public HTTPS
provider and model explicitly. Review provider terms, cost and the site's privacy
notice before enabling. Test uses sample data. The background worker sends only
comment text, published title and language, never the separate name, IP or user agent.
Clear rule spam skips AI. Only a spam verdict at confidence ≥0.9 moves a comment to
Spam. Other verdicts remain Pending. Failures show **Not checked** with at most
two automatic retries. **Check again** requests a fresh check for eligible Pending
rows. All attempts, including tests, count towards the UTC daily limit (default 100).

Approving does not rebuild the site — comments are runtime data, never baked by `astro build`.
All views are oldest-first by timestamp and UUID, with **50 comments per page** and
**Previous / Next** controls. `GET /moderation/comments?status=pending|approved|spam&offset=N`
returns `{ comments, hasMore }` with `Cache-Control: no-store`; offset defaults to zero,
must be a single nonnegative decimal safe integer with room to add 50, and invalid
pagination returns 400 only after authorization. A page beyond the end is empty.
Successful moderation (including Reply) and filter changes restart at page one;
cancelled confirmations do not. Other moderators can shift offsets between reads,
so restart traversal to see the current state rather than treating pages as a snapshot.
Every admin row remains reachable; the public thread's oldest-500 response cap is unchanged.
Deletion and unapproval take effect on the next public comment read, without a rebuild.

Unsent author replies stay in memory, keyed by comment ID, while this page is open.
Only one reply can be sending per comment ID: its submit button stays disabled even
when filtering or moderation recreates the row, and becomes available again after
success or failure so a later intentional reply or retry is possible.
Moderation actions, paging and switching filters preserve other replies;
hidden rows recover their own draft when shown again. A successful reply clears only
the submitted text, preserving newer edits made while it was sending; failed replies
keep their input. List refreshes restore the active row control and textarea selection
when that row remains visible, or focus the status filter when it disappears. Drafts
are not saved to browser storage or the server: navigating away or reloading the page
discards them.
Paging focuses the page indicator. While loading, or after a failed page request,
old rows and paging actions are unavailable; reselect the filter to retry from page one.
An externally emptied page keeps Previous available.

## Galleries

Several photos render as one grid from a fenced ```` ```gallery ```` block, one image URL per line.
Authors get it from **"Insert / edit gallery"** on either locale tab, which opens the library in
multi-select mode with an ordering strip; the button writes exactly the text a person would type by
hand. Valid per-line `| WxH | alt="…" | caption="…"` metadata is lifted into the post's
`images` map at the store chokepoint (`normalizeGalleryFences`), leaving bare URLs.
If any field is malformed, the whole line is saved unchanged without applying any
of its metadata. Successful post/page saves return transient `galleryWarnings`;
the editor shows a persistent repair link. This is not a new Publish refusal, and
preserved malformed captions may remain invisible. Hand-written quotes and pipes
use `&quot;` and `&#124;`, not `\"` or a literal `|` inside the quoted value.

Gallery identity is server-authoritative (`site/src/lib/gallery-source.ts`), using
the actual Satteri parser features and shared sanitized render predicate. Tildes,
indentation, list/quote containers, extra info words and raw HTML gallery markup
receive the same save/export/audit coverage as canonical fences. Source edits
preserve outside bytes, container prefixes and the HTML entity layer.

`POST /gallery/analyze` is session-authenticated, nonpersisting and `no-store`.
It accepts `{ bodyMarkdown }` under the existing post-body limit and returns that
exact snapshot plus UTF-16 block/line spans. Visual tools require successful analysis;
offline/failing analysis leaves raw Markdown editable and offers retry. A stale
picker selection never replaces newer text. The body-content normalization and
rewriting APIs, export, audit, import extraction and browser analysis are asynchronous.

Manual descriptions for photos absent from Media keep their latest pending value per
photo and locale. Save (and therefore Publish/Preview) waits for source analysis and
all pending descriptions, including edits made in another locale while it waits.
Unrelated source edits trigger fresh ranges rather than dropping the description.
A failed analysis leaves the value available for retry and does not send a post write.
Loading a post or restoring a revision discards the former form's pending descriptions
and cancels a Save that was still waiting for them.
If the session expires during analysis, the existing local draft recovery also
retains those pending descriptions, including explicit empty values. After login,
**Restore** re-analyzes the restored source before applying them; **Save draft**
remains a separate action. Recovery-only values are never sent in the post payload.


Three layout modes, selected by a `#layout:` line **inside** the fence — `column` (default,
justified rows aligned to body text), `breakout` (justified rows wider than the story column), and
`slider`. All three get a `<dialog>` lightbox. An unknown or absent directive falls back to
`column` (the default was `breakout` until 2026-09-20; the picker writes `#layout: breakout` for
a gallery that should stay wide). The directive lives inside the fence rather than on the opener
because an info-string argument is discarded before the renderer ever sees it.

Author-facing detail is in [`../docs/authoring-workflow.md`](../docs/authoring-workflow.md).

> **Gallery markup is injected *after* `rehype-sanitize`**, so it inherits none of its protections.
> URLs are allow-listed by **origin equality** (never a prefix match), alt/caption are coerced with
> `String()`, and dimensions are validated before reaching markup arithmetic. Validation lives at
> the `posts.ts`/`pages.ts` store chokepoint, not in `validateDraft` — the WXR importer bypasses
> the latter.

## AI alt-text (browser-direct providers)

Settings → **AI models** keeps a **Providers** list (Local LM Studio by default; add
OpenRouter, DeepSeek, Anthropic, OpenAI, or any custom HTTP(S) OpenAI-compatible endpoint, each with its own
name, base URL and, for remote providers, its own encrypted API key) and a **Use case
assignments** grid. **Photo descriptions** (alt text and media details) picks a provider —
or follows the default — and a model; its prompt/timeout/output budget/max edge are independent
of review.
Select a **vision-capable model**; a provider's model list does not guarantee image support.

The editor and photo uploader send a resized JPEG and caption prompt directly from
the browser to that provider, with that provider's own key. The server does not proxy
photo requests. Use only photos you intend to share with the selected provider; usage charges may
apply.

The use-case **Model** fields are dropdowns filled from the provider's own model list. When the
AI models tab opens, and whenever a row's provider changes (or its refresh button is pressed),
the browser lists models (`GET <baseUrl>/models` only — never a completion) for each assigned
provider; remote providers use their stored key, fetched request-locally from the admin-only
`GET /ai-providers/:id/credential`. A saved model the provider does not list stays selectable,
and **Other model ID…** takes any ID by hand (for example when browser CORS blocks the list).
**Test** on a provider row (or **Test connection** in its edit form) lists models on demand,
with the typed key if one is entered. Listing sends no photo and does not verify vision
support. Custom providers must allow browser CORS. Local LM Studio providers never hold or
receive a key.

**Direct Anthropic:** choose **Anthropic** in **Add provider → Kind**. This prefills
`https://api.anthropic.com/v1`; enter an Anthropic API key, then use **Test** and assign
the desired Claude model to each use case. Existing Anthropic Custom providers continue
to work without migration or key re-entry. For this exact
HTTPS origin, the client adds Anthropic's browser-access opt-in and API-version headers
to model discovery and all AI requests. Completions use Anthropic's documented
OpenAI-compatible endpoint. A successful model listing does not verify model access,
vision capability or available billing credit; organization CORS restrictions or an
invalid key can still cause failures.

**Pending provider keys.** An Add/Edit form keeps its masked, unsaved key when you
use **Set default**, **Save AI settings**, or delete another provider. These actions
do not submit that key. **Save provider** and confirmed **Remove stored key** clear
the originating form's key at request handoff, even if the request fails; a late
response cannot discard a different form you opened meanwhile. Cancel, changing
forms, switching Add to Local LM Studio, and leaving/reloading the page discard it.
There is no browser-storage recovery of a key.

When editing a provider's URL, a typed replacement is saved for that provider at
the new URL; a blank key keeps the stored key and asks before moving it to a
different URL. Declining confirmation preserves the form. If settings cannot be
refreshed after another action, the open form stays visible, but Save, Remove key,
Test and registry actions are blocked. Follow the reload-required message; reloading
discards unsaved input. An unknown or partial save outcome is not retried
automatically: inspect the freshly loaded provider state before submitting again.

**Maximum output tokens** sets the per-photo output ceiling for both editor/uploader
alt-text suggestions and media-library AI details (single and bulk). Default **8,000**;
allowed range **256–32,768**, whole numbers only. Reasoning models spend this same budget
on thinking and the final answer: DeepSeek exhausted the former fixed 1,000-token
photo-details limit before returning any metadata. A higher ceiling permits more work
and may increase provider charges and latency; the chosen model must support it.
This does not toggle thinking or change the separate caption timeout. Existing settings
files without the field use 8,000; saved values survive restart.

Alt-text suggestions discard case-insensitive `<think>…</think>` blocks, including
an unfinished block through the end of the reply. A `finish_reason: "length"` reply
is refused even if it contains valid-looking caption JSON. Body-photo fields and
hosted-gallery alt text retain their existing value on refusal; the token-limit
hint names **Maximum output tokens** rather than suggesting a connection problem.
Gallery suggestions still require explicit acceptance before changing Markdown.

Non-secret settings (`aiProviders`, `aiDefaultProviderId`, `captionProviderId`, `lmModel`,
`captionTimeoutMs`, `captionMaxTokens`, `captionMaxEdge`, `captionPrompt`) live in settings.json.
Authenticated `GET /ai-config?purpose=caption` resolves `captionBaseUrl` and provides
`captionApiKey` only for a remote photo provider. Local captions remain usable with broken or
missing remote credentials. Editor suggestions fill editable alt text, never autosave/publish.
See `docs/superpowers/specs/2026-10-19-ai-provider-registry-design.md`.

**Media library photo details.** `public/media-ai.js` (pure rules, unit-tested) and
`public/media-ai-dialog.js` (bulk dialog) use the same caption config, key and display
variant to call `LLM.describePhoto`, which asks for `{title, altEn, altDe, captionEn,
captionDe, tags}`; the saved caption prompt is house guidance for the alt fields only.
`LLM.parsePhotoDetails` keeps bounded single-line text and normalized tags, and never
invents a missing field. **Suggest with AI** in the detail panel fills empty fields and
offers the rest beside their text; **Save details** still saves. The bulk dialog (selected
photos, or every photo in the current folder/filter view) **does save**, photo by photo
through `PATCH /media/items/*`: by default only empty fields, re-checked against the row
just before each save, so re-running continues a stopped run. **Replace text that is
already filled in** is opt-in per run. A suggestion never clears a field, Stop sends no
further save, and three failures in a row stop the run. Library metadata changes no
published story. See `docs/superpowers/specs/2026-10-18-media-ai-details-design.md`.

**Gallery photo CORS:** before contacting a model, the browser downloads the hosted
display variant and resizes it. When the editor and image host use different origins,
the image response must allow that read. Public variants carry
`Access-Control-Allow-Origin: *`; authenticated APIs and private originals do not.
An image may display normally while JavaScript cannot read it. A console error naming
the image URL and a missing CORS header means inference has not started, even if
**Test connection** succeeds. Deploy the app fix to the service serving `IMG_HOST`.
If a browser or reverse proxy still serves an older immutable response without the
header, bypass the browser cache (DevTools → Network → Disable cache) while retrying,
and invalidate any proxy-cached response for the affected variant. No site rebuild,
image re-encode, provider change or key replacement is required for this fix.

### Editorial-review client API (#213)

`public/llm.js` also exports
`LLM.reviewStory(baseUrl, model, prompt, story, apiKey, timeoutMs, signal?)` and
`LLM.parseEditorialReview(content)`. The story is an active-locale snapshot:
`{ locale: 'de' | 'en', title, excerpt, markdown, heroAlt, heroSrc }`, with string text
fields. It is sent as untrusted JSON in a user message, separate from the review prompt.
`src/editorial-review.ts` exports `EditorialReviewResult`, `DEFAULT_REVIEW_PROMPT`,
`EDITORIAL_REVIEW_SCHEMA`, and the matching pure parser.

The parser accepts JSON wrapped in prose/fences or preceded by `<think>` reasoning,
but rejects missing fields, wrong types/statuses, and extra keys. Whitespace runs
(including newlines and tabs) become one space before other Unicode controls are
removed and outer whitespace is trimmed, preserving word boundaries in suggestions.
Text is capped at 1,000 UTF-16 units, and each list at 10 strings of 200 units
(without splitting surrogate pairs). Empty strings/lists are allowed;
title suggestions and the suggested excerpt are optional. Alt-text observations use
`practicalDetails`, because the agreed result contract has no separate alt-text section.
Parsing also bounds synchronous work: raw output may contain at most 128 Ki UTF-16
units, with at most 32 open objects and 128 completed object candidates. A single
string-aware traversal still recovers a valid review after unmatched prose braces;
it never repeatedly scans the same suffix. Exceeding a bound rejects the response,
rather than blocking the browser before its deadline/cancellation handler can run.

Review calls use a 60-second default deadline (positive values up to 600,000 ms),
covering response reads and at most one fallback without `response_format` after an
HTTP 400 explicitly identifying that parameter as unsupported. Cancellation rejects
with `AbortError`; deadline expiry with `TimeoutError`. Other failures are sanitized,
without provider error text, draft content or keys. Redirects are refused, cookies are
omitted, and OpenRouter attribution is attached only for hostname `openrouter.ai`.
Base URLs must be HTTP(S) with no credentials, query or fragment.

`public/editor-review.js` integrates this client with the editor's **Review Story**
drawer (#215). Captions and model discovery also use request-local credentials when remote.

### Country coordinates and excerpt assistance

`public/country-coordinates.js` resolves German/English country names or ISO2 codes against
`public/country-centers.js`, an offline table of approximate label points from public-domain
Natural Earth v5.1.2. `node scripts/build-country-centers.mjs` regenerates the table from
the pinned upstream GeoJSON. No runtime geocoding or provider request is involved.
Committed country edits fill empty coordinates/ISO codes; subsequent edits follow only
session-owned automatic values. Saved/manual values are retained, conflicting locale
countries are refused, and **Use country center** is an explicit replacement action.

`public/editor-excerpt.js` fetches the existing `/ai-config` and calls
`LLM.suggestExcerpt(baseUrl, model, guidance, { locale, title, markdown }, apiKey?, timeoutMs?, signal?)`.
It shares Story Review's provider, model, prompt-as-editorial-guidance, timeout, and key.
The dedicated task asks for 100–160 characters in the active language; the parser accepts
only `{"excerpt":"…"}` with plain text up to 300 characters, rejecting rather than
truncating invalid output. The shared review transport preserves its cancellation,
redirect, credential, and response-format fallback rules.

The generator previews the suggestion next to the locale's excerpt. A muted line under
**Generate excerpt with AI** (the button's `aria-describedby`) discloses that this language's
unsaved title and story go to the Story Review provider and that charges may apply. Explicit acceptance
is required; no request saves or publishes. Draft edits, locale switches, and loading a
different post invalidate results, with a second snapshot comparison on acceptance.
Provider failure leaves the current excerpt untouched. New chrome lives in both locales
of `site/src/i18n/ui.ts`.


### AI providers and encrypted credentials (#214, registry 2026-10-19)

Settings → **AI models** → **Use case assignments** → **Story review & excerpts** picks a
provider from the Providers list (or follows the default) and a model. The excerpt generator
uses these same settings. Review instructions/timeout sit below the grid and stay separate
from captions. The default provider on a fresh install is Local LM Studio; remote inference
is optional. **Save AI settings** saves assignments, models, prompts and timeouts; no
inference occurs on save.

For remote credentials, privately generate a master key with `openssl rand -hex 32`, store
its 64 hex characters as `ENCRYPTION_KEY` in the untracked root `.env`, and recreate the
app container so Compose injects it. Never share its output or `docker compose config`
output containing it. Leave the variable **unset**, not empty, for local-only use.
Malformed supplied keys refuse boot; missing keys permit local startup/captions but
encrypted operations report `ENCRYPTION_KEY not configured in .env`.

Each remote provider has its own masked **API key** field in its Add/Edit form. OpenRouter,
DeepSeek, Anthropic and OpenAI require one; Custom endpoints may be keyless; Local LM Studio providers never hold one. Blank leaves a stored key
untouched; **Remove stored key** explicitly deletes it after confirmation. "Key stored" means
stored, not tested. Postgres stores AES-256-GCM ciphertext; **every signed-in author receives
the key of the provider assigned to a browser use case, in browser memory**, for direct provider calls.
Comment check alone does not grant authors access to a provider key. The assigned
providers receive review/excerpt content, translation text, drafting context or resized caption photos; use provider-side limits
and revoke/reissue a credential after suspected exposure.

A key is bound to its provider: switching a use case to another provider sends that
provider's key. Editing a provider's base URL while it holds a key asks for confirmation,
naming both URLs. **Set default** confirms when it moves a use case that follows the default
to another destination. A provider can be deleted only when it is neither the default nor
assigned. Prefer HTTPS for custom endpoints. Browser CORS/mixed-content failures are not
bypassed by a server proxy.

**Test review** tests the selected review provider, model, instructions and timeout
from the browser with a built-in sample, never an author's draft. It does not save settings
or keys. A successful test requires a valid structured review, not just a reachable endpoint.
Provider usage charges may apply. A remote provider's stored key comes from the admin-only
`GET /ai-providers/:id/credential`, request-local. Missing required keys are caught before
provider calls. Authentication, credit, rate-limit and timeout failures do not display
provider response bodies. Editing a review field cancels the running test and clears its
result. Testing never runs automatically on load, selection or save. This review test does
not verify a caption model's image support.

Provider/key saves are not atomic across disk/Postgres. If the key commits and settings
fail, the new key can remain associated with the old URL (or a removed key with a provider
that still exists). The UI clears the typed key and reloads on partial/unknown outcomes;
inspect the provider and deliberately replace/remove the key before remote use. Local caption
config never reads secrets.

**Upgrade:** the first boot of the registry release converts a pre-registry settings.json
into providers (keeping `settings.json.pre-ai-registry`) and copies the old shared key to the
remote providers that used it, then deletes the old slot. Take **Back up now** before
deploying: rollback is the older image + that dump + the `.pre-ai-registry` copy.

**Recovery:** v6 and later DB dumps include encrypted secrets, not the master key or settings.json.
Escrow the master key separately offsite and keep historical keys for historical dumps.
Absent secrets in legacy v1–v5 preserve live rows; an empty v6-or-later array intentionally clears
them. Follow the [offline restore procedure](../ARCHITECTURE.md#database-dumps): stop every app
and maintenance writer, confirm the CLI's target/counts, and retain its verified undo set.
Reconcile the providers in settings.json before restarting remote use; a restored
pre-registry `ai_api_key` row is never read — re-enter keys per provider.

To rotate a provider key, replace it in that provider's form then revoke the old one externally.
To rotate the master key, back up DB/settings and escrow the old key, pause remote use,
install a new generated key/recreate the app, re-enter each provider credential, verify
deliberately with non-sensitive content, and take a new backup. Changing only the master
key does not re-encrypt old rows. Lost master keys require reissued provider credentials.
Full misuse cases and rollback: [#214 design](../docs/superpowers/specs/2026-09-19-encrypted-ai-review-secrets-design.md)
and [registry design](../docs/superpowers/specs/2026-10-19-ai-provider-registry-design.md).

### Review Story in the editor (#215)

Choose **Review Story** directly in the editor's top command bar, beside Save draft
and Publish, to review the active DE or EN tab's **unsaved** title, excerpt,
hero alt text and Markdown. Five deterministic checks appear immediately; editorial
suggestions arrive asynchronously from the provider selected in Settings. Opening the
drawer starts that browser-direct request, sending the active-locale snapshot to that
provider. Use only content you intend to share with it.

**Apply suggested title** and **Apply suggested excerpt** change only that locale's form
field and mark the draft dirty. Loaded or manually entered slugs stay unchanged; a new
automatic slug still derives from the title. Body prose is never replaced. Save draft
or Publish remains an explicit, separate action; warnings and provider failures do not
gate either action or bypass their existing validation.

Quick-check links jump to the relevant body editing target or the hero alt field.
Escape/Close returns focus to Review Story; a jump instead focuses its editing target.
The drawer traps keyboard focus, scrolls on narrow screens and respects reduced motion.

Closing, changing locale/post, restoring a draft, or editing the reviewed fields cancels
and invalidates that review. **Review again** captures a fresh snapshot. Cancellation
cannot recall content already sent to a provider. Late responses cannot apply to a
different draft. Results and credentials are not persisted by the drawer.

If the provider is offline, refuses access, times out or returns malformed output, the
quick checks remain available with recovery guidance. Admins can follow **Open AI
settings** where appropriate; authors are directed to their administrator. Missing
OpenRouter/DeepSeek/Anthropic/OpenAI keys refuse the request locally; a keyless custom endpoint is allowed.

## Deterministic editorial checks

`public/editor-linter.js` exposes `window.EditorLinter` for one unsaved locale; load
`gallery-fence.js` first. It is a pure, network-free advisory module, not a save/publish
gate, and supplies the Review Story drawer's immediate quick checks.

Await `lintStory({ title, excerpt, markdown, heroSrc, heroAlt })`, or the body-dependent
`lintHeadings`, `lintAltText`, and `lintInternalLinks` checks. `lintTitle` and
`lintExcerpt` remain synchronous.
The title check counts Unicode code points in the search preview (aim for 30–60),
including the site-name suffix when the Google title is empty. Review Story also checks
for matching titles on other stories in the same language, using saved drafts and
published versions. The excerpt target (100–160) uses the field's JavaScript string length,
including spaces. The linter result contains each check, `pass`, and `warningCount` (individual
findings, not categories). Findings have stable `code` values and readable `message`s;
alt findings identify `target: 'hero' | 'inline' | 'gallery'`. Markdown `line` values are
**1-indexed**; subtract one for CodeMirror. Hero and document-wide link findings have no line.

ATX headings and inline image/link syntax ignore parser-established code blocks
through the same asynchronous `GalleryFence.scanFences` used by the picker.
Headings are checked before inline syntax; inline image/link checks hide code spans
without crossing blank lines or ATX headings. Gallery metadata uses
`GalleryFence.parse` on the analysis's logical content, never a second block scanner.
Inline checks cover `![alt](url)` / `[label](path)`, including
escaped labels, optional titles, and angle destinations; reference links and raw HTML are
outside this check. Another-story links can be root-relative or path-relative, not remote
URLs, fragment-only links, or query-only links. Alt checks flag missing/whitespace-only text,
not generic wording; they inspect the supplied markdown rather than the saved `images` map.

Await `findImage(markdown, src)` to locate a body image's editable alt label using
the inline scanner outside authoritative gallery/code ranges. It returns `{ start, end, line }` (zero-based string offsets,
exclusive end, one-based line), or `null` when the image is absent. Code examples
and ordinary links are not repair targets.

## Editor titles and save state

Article titles grow and wrap in the editor while remaining single-line values in
saved posts. Pasted line breaks become spaces; loaded and manually chosen slugs
are not re-derived when the title changes.

**Save draft** and **Cmd/Ctrl+S** share the command bar's live status. A confirmed
unchanged draft reports **No changes to save** without writing. During preparation
and saving the button reads **Saving…**; the manuscript stays editable. A receipt
shows the save time or explains that newer edits remain unsaved. If an edit
arrives while gallery descriptions are being prepared, review and save again.
Correct a refused save and retry; for an unknown outcome use **Check again**.
Save & preview, Save & leave, Publish and GPX still perform their own required writes.
Each command needs its own receipt. A confirmed earlier write cannot open the preview,
leave the editor or publish a later unconfirmed draft. Unfinished key facts, waypoints,
coordinate pairs and photo alt text remain protected locally after saving the other fields.
Complete or remove them and save again. An incomplete server manuscript blocks writes
until the entire pair loads; missing publication status alone does not block draft saving.
A browser recovery stash is not a server save, and saving a published post's draft
does not change its live version.
Restoring a local draft retains the saved-version token it was edited against.
While the editor checks that version, **Checking…** replaces **Save draft**.
Typing stays available. An early save shortcut sends nothing and queues nothing;
choose **Save draft** after the check or use the recovery controls if it finds a conflict.
A stale restore gets a conflict rather than overwriting a newer server version.
An existing post's stash without a usable version can be restored for copying, but
cannot be saved: copy the needed text, reload, and decline the restore to return to
the saved version. If the post has since been published, its current live slugs are
kept. A failed restore keeps its original stash and blocks saving the partial form.

## Alt-text audit (advisory)

The saved-draft audit flags empty descriptions, descriptions that repeat the
locale's title, and imported filename-pattern descriptions. It covers both
locales' heroes plus body and gallery photos in the `images` map.

The editor initially shows only a compact **Alt-text review** disclosure with the
photo count and an **optional** label. Expanding it groups issues by locale and
reason. Each photo button selects the correct locale and focuses that gallery
photo's alt field, selects the inline Markdown image's alt label, or opens the
hero alt field. Gallery links also restore visual previews when raw Markdown is
showing. A photo removed from the current draft produces a refresh-after-save
message instead of sending the author to an unrelated field.

The audit refreshes after saving. Its disclosure state and focused issue survive
a refresh when that issue remains; resolving every issue hides the disclosure.
The warning stays within the writing column, leaving the pinned Story details
panel and its collapse icon available beside it.

It is a **warning, never a gate**: `src/alt-audit.ts` is pure, is not part of `validateForPublish`,
and touches none of `publish-gate.ts`'s 409 paths — every WordPress-imported post stores the post
title as its hero alt, so refusing would strand the whole imported corpus. `GET /posts/:tk/alt-audit`
serves it before publishing; `POST /posts/:tk/publish` carries the same shape as `altAudit` in its
success reply, so the editor can name what just went live undescribed.

## CLI upload (Phase 2 migration)

This is an **offline storage writer**: stop app/maintenance writers first and supply
`DATABASE_URL` as well as the correct shared storage path. It acquires native then PG
ownership and refuses active app sessions, just like restore; it does not bypass admission.

```bash
DATABASE_URL=postgres://images:YOUR_PASSWORD@127.0.0.1:5432/images \
  STORAGE_DIR=./data/images PUBLIC_BASE_URL=https://img.example.com \
  npm run upload -- ./photo.jpg trips/bucharest-2024/hero "Old town at dusk"
```

Prints the paste-ready `heroImage:` snippet and writes all variants (plus the
untouched `-orig` original) under `STORAGE_DIR`.

## CLI rebuild

Rebuild the live blog from the current database without signing in:

```bash
docker compose exec app node --import tsx src/cli.ts rebuild
```

Use it after something changed the database behind the app's back — a `restore`, or a hand-run
`UPDATE`. Normal publishing needs none of this: Publish, unpublish, delete and page saves all
trigger a build themselves and wait for it.

It asks the **running** app over loopback (minting and immediately revoking a one-request admin
session) rather than spawning its own `astro build`. That is deliberate: `work-lock.ts` makes a
build and image encoding mutually exclusive within one process, and `docker-compose.yml` sizes
`mem_limit` as `max(build, encode) + baseline` on exactly that assumption — a second, unlocked
builder could OOM the container. It exits non-zero on a failed build and prints a fixed
failure code/reason plus `docker compose logs app`; raw generator diagnostics stay in
server logs. Its temporary admin session is removed on both success and failure.

Admins can inspect the latest attempt and the independently observed live release on
Desk or Settings (`GET /rebuild/status`, admin-only and `no-store`). The latest record
survives restart in unserved `SITE_DIR/build-state.json`; a previously running attempt
becomes interrupted, not successful merely because an older release exists. After fixing
the cause, use **Rebuild site now** or this CLI command explicitly.

A failed rebuild can follow a successful CMS mutation. Follow the saved/published/deleted
acknowledgement; do not repeat that mutation to repair generation. The previous release
remains served until another build promotes a replacement.

## CLI exposure backfill (#570)

Photos uploaded before #570 have no stored focal length, aperture, ISO or shutter speed. Fill
them from the retained originals once after upgrading, with the upgraded app running (its boot
adds the columns):

```bash
docker compose exec app node --import tsx src/cli.ts backfill-exif
```

It reads each photo's private `-orig` file and writes only those five columns; titles, alt text,
status, camera, lens, capture time and GPS are never touched. It is idempotent: a second run
reports `updated: 0`. Photos without a retained original keep empty values. Exit codes: `0`
done (missing originals are normal for older imports), `2` some keys were unreadable, had more
than one original or an unsafe key (see the log), `1` the schema is not migrated yet. Logs name
keys and reasons only, never metadata values or paths. Photos that reconcile adds later — a
rescan after a WordPress import or a restored image archive — also start without these values;
run `backfill-exif` again after such a rescan.

## CLI password reset (recovery)

Forgot a password? Reset it from the host — the runtime image has no shell, so use the exec form:

```bash
docker compose exec app node --import tsx src/cli.ts set-password <username>
```

Prompts for the new password when it is omitted (input is echoed), enforces the same 12–1024
character policy as the web forms, and invalidates that user's sessions. Routine rotation while
logged in uses the "Change my password" card on
`/admin/users.html`. Full recovery notes (including the last-resort `DELETE FROM users;` →
`/setup` fallback) are in [`../ARCHITECTURE.md`](../ARCHITECTURE.md).

The admin-only Users page reports list-load errors separately from account actions.
**Reload users** clears obsolete rows and their Remove buttons before fetching; a failed
request or unreadable JSON response leaves an explicit error, not an apparently empty
successful list. Reloading does not discard entries in the Add user or password forms.
After an account is added or removed, its refresh supersedes any older list request;
late responses cannot hide the new account or restore a deleted account's Remove button.
Both forms support Enter to submit, disable their submit button while waiting, and
re-enable it after success or failure. A transport failure preserves the entries and
reports that the outcome could not be confirmed: reload the list before retrying Add user,
since a lost response does not prove the server rejected the change. The admin UI remains
English; these status and recovery messages come from the shared DE/EN copy registry.

## Develop

`npm install` · `npm run build:native` · `npm test` · `npm run typecheck` · `npm run dev`
