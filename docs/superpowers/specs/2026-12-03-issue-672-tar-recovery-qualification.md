# Qualify tar 8 recovery across the writer upgrade (#672)

Design revision 2. Base: `890d4b1fce5794f4a2d2e14cdec6a3dc8ebc2a11` (`dev`). #673 already migrated the image writer, lockfile and legal inventory. Do not repeat that upgrade. This is qualification of a high-risk backup boundary, not a new restore mechanism.

## Plan and contract

1. Reuse the disposable whole-blog rehearsal in `uploader/test/restore-rehearsal.integration.test.ts`. It currently boots both source and target from the same uploader. Allow the operator to select a **trusted local uploader checkout** for the source process only, using a test-only environment variable. Default to this checkout. Keep all target boots, the restore CLI, tar extraction and assertions on the candidate. Bind no public services. Do not use this option in server code. Do not install old tar as a project dependency or commit backup bytes.
2. Qualify two journeys separately: (a) a known-good pre-migration application at `12f3dfae24fc2d974e33c1e893dd287686e09578` with its own installed lock and native addon produces a synthetic full recovery set; the candidate restores it, and (b) the candidate produces and restores a fresh set. Isolate the source and target from each other and from owner data. Schema/seed compatibility in this rehearsal is specifically for the two adjacent writer revisions, not a general arbitrary-version compatibility promise. Verify restored originals/variants and private route data against source bytes, using the existing whole-blog assertions and adding any missing byte checks. Document how to reproduce both modes in the rehearsal runbook.
3. Use the existing settlement suite for vanished input, destination open/write/close failures, cancellation, temp cleanup, prior archive/cutoff and retry. Check source-handle closure on destination failure with real input; never infer descriptor closure merely from a successful unlink. Do not weaken the #430 close barrier or introduce a runtime change on an unexpected failure: stop for diagnosis and design review. A changed archive header or timestamp is not alone a format break: the contract is restored paths, contents, private boundaries and application usability.
4. Confirm installed dependency provenance in clean installs, then typecheck and run both the focused compatibility journeys and uploader suite with private PostgreSQL. Verify the PR's actual image build, E2E, site and protected CI contexts. Document how to check the installed tar in a qualified image by digest at release time; do not publish, tag, deploy or claim an installed production version. No schema, data-format, route, access-control or CI-policy change. Reconfirm the existing SECURITY.md backup and offline-restore boundaries.

## Trust, containment and approval

The alternate source is executable code: accept only a deliberately supplied local checkout with its own dependencies, never a URL or untrusted archive. Exercise only generated fixtures, with disposable database, unique schemas and fresh private directories. The source must fail visibly if unavailable; never silently substitute the candidate. Keep the dump and its named private route archive together. No production inputs, credentials, ingress or volumes. Roll back the qualification change by reverting its tests/docs, **not** by downgrading the fixed runtime. If verification fails, retain the last trusted recovery set and withhold release.

**R2 — prevent a false green.** An explicitly requested qualification must fail, not skip, without a disposable `TEST_DATABASE_URL`. For the legacy journey, require the clean historical source revision named above and verify the writer's own resolved package is `tar@7.5.23`; for the candidate require its own resolved package matches the patched lock. Reject a substituted path/revision or wrong installation before running a journey. Record one executed (not skipped) journey per pair. Ordinary non-Postgres unit runs may retain their existing skip behavior.

Construct both app subprocess environments and the restore CLI environment from an allowlist of synthetic rehearsal settings and strictly necessary runtime paths. Do not forward the parent environment, owner credentials, Node preload settings, routing control paths or service endpoints. Use isolated temp storage, loopback and the synthetic key only where needed. For the destination write failure, identify the source descriptor on a real multi-chunk input, demonstrate it is open at fault injection, and verify the **same** handle is closed when the operation settles. Absence of a temp path, a closed destination or eventual cleanup after the test is not that proof.

Design gate only: for `laboef1900/wanderlust-studio#672`, the owner explicitly authorized an independent Orca AI reviewer instead of the design-stage human pause under `CLAUDE.md` (“High” risk: “Explicit human approval”) and #672's high-risk plan. Reason: autonomous qualification of the already merged fix. Risk: AI may miss an invalid recovery proof. Controls: revision-specific independent design decision, reproducible real old/new source and candidate-only restore, separate final diff review and protected CI. Expires at final PR handoff or abandonment. This does not authorize a high-risk merge, release or deployment, or replace human approval outside design.

The coordinator confirmed independent design approval for revision 2 before implementation.
The approval covers the tests and runbook only; final review, protected CI and release
qualification remain separate gates.

## Acceptance checklist

| Requirement | Initial evidence / remaining proof |
| --- | --- |
| Patched dependency and inventory | #673 merged; only `tar@8.0.2` in uploader lock, none in site. Check clean install, tree and production audit. |
| Existing set restores | Run the pre-#673 writer with its own tar 7.5.23 and restore with this branch; record revision pair and results. |
| New set round-trips | Run the same journey entirely on this branch; check bytes and authenticated/private surfaces. |
| Failure settlement | Run source and destination failure, retry and cancellation checks; verify closed handles and no partial output. |
| Release qualification | Validate local checks and current-head PR CI including Playwright and Docker. Release operator checks actual candidate digest; rollout is outside this PR. |
| Dependabot #18–35 | GitHub alert API reports all 18 `fixed` for `uploader/package-lock.json` on 2026-12-02; none dismissed. |
