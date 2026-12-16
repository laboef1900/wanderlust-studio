# Protect in-use photos (#730) — design r1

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
