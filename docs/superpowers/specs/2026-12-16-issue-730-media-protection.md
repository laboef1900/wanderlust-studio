# Protect in-use photos (#730) — design r4

High risk: irreversible media removal, build/promotion and private release state. Applies to
`laboef1900/wanderlust-studio` #730, #700, #702 and #703 on `dev` (`b51fd8e`).

## Contract and order

One admin decision: **do not unlink a photo while saved content or the served site needs it,
or when the served set cannot be established.** A database publish is not a promotion. A saved
portrait is not a page edit. Neither the gallery description projection (#318), publication
digests (#316) nor a last-build result proves a photo is unused. No data migration, route,
slug, publication trigger, permission, public output or backup format change.

After independent design approval, implement A, B and U against these contracts, then integrate
A+B at the routes (C), exercise the combined journey (E), verify both trees and review the full
PR. No new package or service.

### A — saved content and hosted identity (#702, #703)

- Keep a single indexed matcher behind batch and single lookup in `media-files.ts` (single can
  use a one-item batch). Match the **whole** canonical hosted path, not basenames or suffixes.
  For registered HTTP(S) hero/title fields, image-map entries, journey heroes and portraits use
  the site's `retargetImageOrigins` rule: replace only the origin, retain the complete pathname.
  Reuse the pure retarget operation rather than porting a divergent rule. Resolve to the
  configured base, respecting path segment boundaries including a configured prefix. Do not
  invent an old mount prefix or strip arbitrary directories. No changes to stored data,
  renderer output, the gallery allow-list or the current-host validation for new writes.
- Plain body text/links don't register another host. Preserve current-host direct links and
  `-<digits>.avif`, `.webp`, `.jpeg` variants (including URL query/fragment); do not confuse
  sibling, longer, nested, look-alike origin, extension or filename matches. Map membership
  protects registered inline/gallery keys independently of the body. Avoid per-photo scans of
  all bodies or eagerly rendering all Markdown on each Media request.
- Preserve per-story working and published flags, stranded/omitted rows, pages, working and
  retained journey snapshots. Extend the usage inputs with the full validated identity's
  `aboutPortrait` map, not the active-locale build projection. One `usedIn` ref per saved
  locale: `{kind:'portrait', key:locale, working:true, published:false}`. No alt, URL, other
  identity data or inactive manuscript text. This supersedes the deletion limitation in #653 §8.
- Append one distinct `{kind:'release', working:false, published:false}` per protected key in
  the served inventory, not per rendered occurrence. These two new ref variants carry no
  content title; existing post/page/journey objects keep their key/title/flags. Do not count
  unknown state as an invented use. Preserve #318's separate story-only impact semantics.

### B — what is actually served (#700)

- Use the completed **rendered output of this build**, not a later database read, gallery-only
  manifest or comparison of clocks. Before flipping `current`, derive a set of safe storage keys
  from the staged release's generated HTML. Read each regular HTML file one at a time; parse
  actual attributes with the existing site HTML parser (no regex over serialized markup, no
  execution/fetch, no symlink traversal). Account for every rendered hero, title, inline image,
  gallery/lightbox, page, journey, portrait and social image, including `src`, `srcset`, direct
  variant links and `og:image`. Resolve URLs with browser semantics, including escaped attributes,
  relative paths against the document route, query/hash and percent encoding. Match only the
  build's configured image origin/base at a path boundary and **actual variant** names; use the
  existing hosted URL/key and safe-key validators. A foreign host with the same path is not
  evidence. Store keys, never hostnames, so later host changes don't detach a live reference.
  This is a storage dependency set only, not a second classifier for publication version, gallery
  reach or caption inheritance. No deployed route is inferred from prose or code samples.
- A separate private sidecar (e.g. `site/manifests/<stamp>.media.json`) keeps strict V1
  publication manifests compatible. Schema `{schema:1, stamp, keys:string[]}`, unique safe
  keys, exact stamp and shape, 8 MiB maximum, bounded regular-file reads. Use existing stamp
  grammar, same-directory temporary + atomic rename, ownership checks before every mutation,
  sweep and prune with its release following #397. Do not include private state inside `current`.
  No partial inventories: missing evidence, scan/read errors, unhandled filesystem entries,
  malformed/oversized output or write failure leave the inventory unavailable. Log a bounded
  diagnostic, not content, absolute paths or errors. Optional inventory failure alone cannot
  fail a build or change promotion semantics; lease loss and cancellation still fence work.
- Observe `current` on each usage request. Confirmed absent link → no release; an unexpected
  target, non-link, unreadable link or legacy/missing/invalid inventory → unknown. Only trust
  a matching release under `releases/`; never follow arbitrary link targets. A valid inventory
  yields a set, including a known empty set. Do not cache failed reads. Prefer a fresh bounded
  read on delete. Host write access to `/data` remains trusted. Sole commit point is successful
  `rename(tmpLink, current)`; a failed/pending build, failed prune, restart or rollback never
  selects an inventory by recency. Export a reader returning none / unknown / known with keys.

### C — route integration and races (#730)

- One usage corpus/decision for authenticated list, item GET/PATCH and admin DELETE. For every
  item return `usedIn` plus `usageUnavailable: true` if protection evidence is incomplete
  (omitted or false otherwise). Keep known DB refs visible on unknown release. An independent
  impact failure must not suppress usage, nor can a failed enrichment undo an acknowledged
  PATCH. No raw errors, identity fields, stamps, GPS or uploader leaks. Keep author redaction,
  no-store observations and existing auth/role boundaries.
- Recompute under per-key encode admission. Never queue an irreversible decision across a
  promotion: if the process-wide `workLock` has an exclusive build running/waiting, refuse
  (409 busy, retry after build); otherwise enter its shared section without yielding, hold
  through final corpus/current read, encoding check, unlink and receipt/row removal. The real
  app supplies the same lock as the builder, which acquires exclusive **before** capturing its
  snapshot through promotion. No private replacement lock. Require the lock for deletion;
  provide it in deleting test fixtures. Preserve processing/active-queue, storage owner and
  safe-key guards. No ownership of a caller's earlier GET observation is assumed.
- Normal in-use 409 with `usedIn` (include `usageUnavailable` when applicable) precedes any
  unlink. Distinguish snapshot-only republish, saved portrait replacement and live-only rebuild
  advice. Unknown alone blocks deletion with a clear recovery response; reads remain useful.
  No deletion on corpus failure. No change to unrelated content writers: the guard observes
  saved data at its read points; it does not promise referential integrity for a new save racing
  after that read or a later author entering an already-deleted URL. The lock specifically
  closes the in-flight build snapshot → promotion window, under single-owner storage.

### U — Media and picker (Operate, Editorial Desk)

Reuse the compact usage line and photo inspector; show saved About portrait with DE/EN, working,
published snapshot and live site separately. Explain incomplete live evidence without suggesting
zero use, and how an admin can recover by rebuilding. Do not conflate processing, a stale
observation, or unavailable evidence with confirmed use. Maintain conditional editing, focus,
keyboard, role visibility, irreversible confirmation and refresh without discarding edits.
Use safe text nodes and the existing copy pipeline from `site/src/i18n/ui.ts` in both locales;
no new visual system. Ensure the picker understands the new variants too. Test narrow wrapping,
visible/accessible reasons and server refusal after stale UI.

## Challenge, verification and recovery

Why not infer release usage from the current database? A failed republish or story removal can
leave **only** the old HTML referencing X. Why not trust an empty or old manifest? It has no
proof of completeness. The conservative cost is that upgraded sites without the new sidecar
must successfully rebuild before deleting an otherwise unused file. No automatic rebuild.

- Test both matchers and list/detail/delete with two origins, complete paths, sibling and
  unrelated links, registered inline/gallery, working/published story and journey, page,
  portrait-only, shared and retained locales. Confirm original, variants, settings and rows
  survive refusal; replace one, clear last, and still honor any live use.
- Exercise real link swaps: X → Y pending, fail, retry, removal + failed rebuild, release-only
  and last-reference deletion. Cover malformed/missing and legacy inventories, failed write,
  pruning and lease fences, both lock orderings and unauthorized/non-admin calls.
- Real local Postgres + Fastify + Astro and Chromium: save, publish, observe Media and served
  photos across changes, refusal and recovery. Check desktop/phone, keyboard, console/network,
  types, both affected Vitest suites with DB integration, and required CI on the final PR.
- Recovery: inspect storage permissions, space and ownership, then use the normal admin rebuild
  and refresh Media. Never hand-edit the inventory, delete releases to unlock a photo or bypass
  the ownership fence. Before manual release rollback ensure its photos are still present;
  inactive releases are not retention roots. If reverting code on a supported image, suspend
  photo deletes until protection is restored; old code ignores the sidecar and reopens the
  original risks. Keep `/data`, originals, backups and database intact.

## Approval boundary

`CLAUDE.md` → Change Risk and Required Rigor, High row, “Explicit human approval”, as applied
**only to design before coding**, is replaced by independent AI approval for this repository
and #730/#700/#702/#703 under the owner's explicit authorization in the 2026-12-16 request.
Reason: autonomous design gate. Risk: missed intent, destructive race or privacy regression.
Controls: separate strong reviewer of the exact revision, renewed approval for material changes,
failure and recovery tests, independent full-diff review, protected CI and unmerged PR. Expires
at final handoff or abandonment. No other waiver: human approval of the change before merge
remains required (CLAUDE.md Git Workflow, Definition of Done, #700).

Independent reviewer: OMP `openai-codex/gpt-6.3-astra`, high, Orca `ctx_29f4b707e226`
(r1 changes required) and `ctx_921398fb5eb9` (**r2 approved** at
`772692196658571595be4c6f6b5044393658acb3`, 2026-12-16). Bound concurrent cold body
rendering as well as cache memory. This approval covers the design, not a merge.

## r1 review dispositions — normative for r2

The independent high-effort GPT-6.3 Astra review of `ed9db599f4` required changes. Both
findings apply even before a site's first promotion. The following extend the assignments above.

1. **Direct body aliases (A, integrated by C).** Plain text matching alone misses e.g.
   `![photo](photo-640.webp)` at `/en/story/`. Carry each working/snapshot slug in both
   `posts.ts` usage producers; the snapshot supplies its own slug. Use the current language
   configuration, `publicPath` and `bodyImageKey` as in #334. Resolve About at its fixed route,
   general pages at their localized slug, a retained secondary at its prefixed path (include it
   for path computation only), a slugless draft at the locale root until a slug is assigned.
   Read sanitized image sources including raw `picture`/`srcset` from the existing Markdown
   renderer for candidate bodies after registered retargeting. Skip bodies without a possible
   Markdown image or HTML tag (`!` or `<`); key a bounded source cache by the exact retargeted
   body or its digest, not by the story ID or published version. Resolve cached sources afresh
   against each route/base. Never cache failures. No per-item rendering loop. Merge the resulting
   protected keys with existing saved-reference matches before both single and batch decisions.
   A owns this preparation including the post-store projection, related helpers and fixture
   tests. C passes language and base, and fails closed on preparation errors. Test root-relative,
   protocol-relative, path-relative, escaped/entity, percent-encoded, query, fragment and
   `srcset` references, foreign negatives, draft edits and snapshot-only use before promotion.
2. **Fresh saved portraits (C).** The synchronous identity cache can lag a committed save if
   commit acknowledgement is lost. For usage, add a dedicated authoritative portrait read to
   `site-identity.ts`: read the singleton from Postgres, validate with `identityFromRow`, return
   its full portrait map only; mirror in memory. Don't mutate or depend on the settings cache.
   Require the store for deletion (supply in deleting fixtures). Missing/invalid/unreadable
   evidence must never become permission: keep known refs, indicate unavailable usage on reads
   and refuse deletion. Exercise stale-cache versus newer committed data, failed reads and
   recovery across list/detail/delete, including a PostgreSQL regression. C owns this store
   change and its tests in addition to the routes.
3. **Page wording (U).** Label page references as saved page content, not published snapshots:
   the historic flags on a page do not establish publication. Unknown usage can include an
   unavailable saved-source read; do not promise that a rebuild alone remedies every failure.

## r3 — saved link resolution and ordered inspector evidence

Additional review of #730/#702 found that an HTML character reference can hide the end
of a direct link from a text scanner. A photo can also appear unused on returning to a tile
when an old list arrives after that tile's newer detail response. Retain r2 except as below:

- **Saved sources:** extend the bounded candidate filter to links (`[` as well as `!` and
  `<`). Include sanitized anchor destinations, with browser URL resolution, not just image
  attributes. A navigation path is not a photo: count direct hosted variants, not arbitrary
  relative slugs. Preserve the existing exact current-host literal URL contract, including
  pasted bases, but treat each complete destination as a unit. Never pick an embedded
  current-host URL out of an unrelated host's path, query or fragment (including `//host`).
  Apply path decoding exactly once, accounting for the Markdown processor's own decoding of
  local paths. No rendering, publishing, sanitizer, origin policy or gallery policy changes.
  Exercise entity-escaped and relative link destinations, compact references, nested foreign
  negatives and single/double encoding before first promotion; prove list/detail/delete agree.
- **Inspector:** preserve the newest usage evidence **per photo**, not just for the currently
  open inspector. Reconcile a pending list with newer results even across A → B → A changes,
  without an unbounded history of previously browsed items. Neither late list nor late detail
  may remove a known refusal, overwrite edits or enable an unsafe action. Exercise both orders
  including selection changes, refusal and later legitimate recovery.
- **Guidance:** when a saved portrait's language is disabled, explain that editing requires
  enabling it first; do not initiate a language change or suggest bypassing validation.
  Distinguish a temporary busy build from a usage refusal with a machine-readable reason and
  localized retry advice. Keep existing HTTP statuses, admin permissions and error redaction.
  Exercise German and English, including the actual busy response.

These changes retain the dependency graph, approval boundary and recovery procedure above.

Independent design review: OMP `openai-codex/gpt-6.3-astra` high, Orca `ctx_7950872f37e7`,
**r3 approved** at `da7d5ef7c350a726a32a9331d7182e1a2b3901a6`. Preserve source provenance
before caching and cover a refusal that arrives while another photo is selected.

## r4 — coexistence with the updated Media inspector

`dev` now includes [Media recovery](2026-12-16-issue-733-media-recovery.md) at `f3b264ab4d`.
This is a base update, not another issue in the hierarchy. Preserve both contracts:

- Key usage and encoding observations by photo and order. Keep the receipt for a successful
  conditional save scoped to the current form, not its key. Check form identity before
  adopting metadata; do not adopt stale processing status or replace an edit baseline on
  refresh. Preserve the current form during edits, focus, recovery and keyboard interactions.
  On automatic filtering keep the detached saved receipt as specified in #733; on explicit
  removal retire only the deleted photo and its own form, not a newer selection.
- Retain #733's view identity, move receipts, stale-grid warning and recovery controls.
  A failed reconciliation must not imply a failed delete. Preserve focus after deletion
  across empty pages and delayed reloads without overriding subsequent keyboard actions.
  A refusal refreshes usage only. Keep per-key admission and all server decisions unchanged.
- One controller owner reconciles both branches and preserves the union of picker and
  inspector tests. No new persistence, provider call, session privilege or identity data.
  Run the real Media recovery and protection journeys together, including desktop and phone,
  plus all affected tests. Preserve the existing rollback procedure and require independent
  review against the updated base.

Independent design review: OMP `openai-codex/gpt-6.3-astra` high, Orca `ctx_40a8b6f3d746`,
**r4 approved** at `59c8a472d5c73d245786510359167cb7178aa3f3` against `f3b264ab4d`.
Verify that the form guard precedes metadata adoption and that a failed relist reports
grid staleness separately from the acknowledged deletion.
