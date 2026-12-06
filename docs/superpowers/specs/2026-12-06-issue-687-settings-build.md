# Settings: identify the running Studio build (#687)

Design revision 1 · `laboef1900/wanderlust-studio` · base `dev` at `05a457514816c6ecc4d12956ca4274aa2d5f12e8`. The release tag, not an npm package version, identifies what the operator installed. This is diagnostic text, not attestation.

## Plan and contract

1. Add the eligible `vX.Y.Z` tag to the existing native candidate build args. Reuse `SOURCE_REVISION` (full Git SHA) and set image defaults for just these two values in the Dockerfile's final runtime stage. No Compose/.env requirement, timestamp, Git subprocess, Docker socket, network lookup or change to source-release.json. Keep candidate eligibility, labels, native qualification, signing, promotion, publishing, permissions and caches intact.
2. Resolve only the named inputs once per server registration. Return `appInfo: { version, build }` on the existing admin-only `GET /settings`; `version` is a stable release tag, `build` the first ten lowercase hex characters of a valid full release SHA. In the absence of a valid release pair return `dev` / `unknown`. Treat malformed metadata as missing; don't log raw values. No database, settings-store, POST contract or public surface changes. Runtime environment overrides by the container operator are not a security boundary.
3. Settings → Site & backups: show a quiet read-only line or definition list near the top, separate from editable forms. Labels from the existing Settings copy path, English studio chrome with DE/EN dictionary parity. Use ordinary selectable text, `textContent`, no button, link, input, notification or new tab stop. Allow natural wrapping. Render only after successful loading; existing load error and session handling remain authoritative and must not masquerade as a development build. No dirty-state or publication effects.
4. Independent design review before implementation; local verification and one draft PR; independent complete-diff review, fixes and head-specific verification/CI before ready. Rollback: revert the additive change; no migration, data recovery or operator config cleanup.

## Acceptance checklist (implementation and execution evidence tracked in PR)

| Requirement | Planned evidence |
|---|---|
| Version and short build appear as selectable plain text | Actual admin login → Settings → Site & backups; desktop and narrow viewport, keyboard, copy/selection, console/network; load error doesn't show false values |
| Image gets tag and SHA on both native release builds | Review candidate args/final stage against eligibility; validate workflow and build metadata path without publishing; PR image job |
| Authenticated read, no writable or public build-info surface | Existing admin `GET /settings`: 401 anonymous, 403 author, admin gets only version/build in appInfo; save cannot alter identity |
| Correct metadata, safe fallback | Vitest with valid tag/SHA, no inputs, partial and malformed pairs; real app development fallback |
| Architecture docs if new endpoint | Not applicable: reuse `GET /settings`; document where operators find this information |

## Scoped design approval exception

Impeccable `reference/shape.md` (Confirm and stop) says “Present the brief for explicit confirmation or one correction round, then stop”. For the design gate of this repository's #687 only, the owner explicitly authorizes independent AI approval instead of pausing for human confirmation. Reason: unattended implementation of a specified, additive diagnostic display. Risk: wrong placement or misleading identity. Controls: revision-specific independent review against source, strict release pair validation, authenticated boundary, real browser/role verification and independent PR review. Expires at final PR handoff or abandonment. No policy, branch protection, release authorization or required human decision beyond design is waived. Treat release wiring conservatively; no merge or deployment.
