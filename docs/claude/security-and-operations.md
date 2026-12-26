# Security and Operations

Moved verbatim from `CLAUDE.md`. Paths are relative to the repository root.

## Security, Privacy, and Robustness

Full security model: `SECURITY.md`. These patterns MUST be preserved when changing `uploader/`.

- **Security verification target:** **OWASP ASVS 5.0, Level 1.** L1 matches the risk profile
  (single admin, no third-party users, no payments). The app **does** store reader data since
  #206 (comment display name + body), which this rule says should raise the target to L2; that is
  covered by a **recorded exception** (waived rule, reason, risk, compensating controls, approver,
  review by 2027-03-14) in `docs/superpowers/specs/2026-09-14-comments-design.md`. Raise to L2 at
  the first of: reader accounts, email/notifications, or comments on a non-trip surface.
  Optional statistics add daily pseudonymous identifiers and traffic metadata. Treat them as
  reader data, not public content. See the 2026-12-26 private statistics spec for retention.
- **RASP:** deliberately **not enabled**. In-process attack detection/blocking was considered and
  declined — it adds a dependency and runtime overhead to a single-container, single-admin
  deployment whose exposure is already narrowed by session auth, rate limiting, and one published
  port. Revisit only if the app gains untrusted users.

### 1. API and Configuration (secure by default)

- **Authentication** — All mutating app endpoints require a valid session (HttpOnly cookie;
  username/password accounts in Postgres). The only exceptions are `POST /login`, first-run
  `POST /setup` (guarded by a zero-users check, a setup lock, and the login rate limiter),
  the public `GET`/`POST /comments` (#206: no session preHandler by design, Origin equality,
  signed single-use token, honeypot, dedicated limits, pre-moderation — see `SECURITY.md` *Public comments*),
  and the owner-approved, default-off `POST /api/analytics` and `/api/analytics/404` (2026-12-26;
  see `SECURITY.md` *Optional reader statistics*). The reports and toggle require admin access.
  Never infer safety from the HTTP method.
- **Authorization** — Authorize the exact action and resource in every handler, reads included.
  Publish, rebuild, page edits, settings, backups, user management, and the irreversible media
  operations (`DELETE /media/items/*`, `PATCH`/`DELETE /media/folders`, `POST /media/rescan`) are
  **admin-only**. Auth endpoints are rate-limited.
- **Password safety** — `uploader/src/users.ts` uses **scrypt** (`node:crypto`) with the cost
  parameters encoded in the stored hash (`scrypt$N$r$p$salt$hash`), which is what makes an upgrade
  path possible. Verification is `timingSafeEqual`. Do not swap the algorithm without a migration
  that can read existing hashes.
- **Infrastructure isolation** — Only the app's port `3000` is published; Postgres is reachable
  solely on the compose-internal network.
- **Hardened remote fetches** — WP-import fetches go through `safeFetch` (SSRF guard, timeout,
  streamed size cap). File access goes through path-traversal guards (`assertSafeKey`,
  `assertSafeFolder`). Keep these intact; re-assert at read boundaries that build paths from
  database content, not just at write boundaries.
- **Configuration** — Do NOT grow `.env`. Operational app settings live in a JSON settings
  store on the data volume (`uploader/src/settings.ts`, atomic-rename writes), managed via
  admin Settings. Site identity (names, localized text and About portraits, social links and
  canonical origin/logo/favicon fields) lives in Postgres with content and travels in DB dumps.
  `.env` is reserved for bootstrap values (`DATABASE_URL`/`POSTGRES_PASSWORD`, `PUBLIC_BASE_URL` —
  see `uploader/.env.example`). `SITE_IDENTITY_JSON` and `SITE_DATABASE_SNAPSHOT` are internal,
  unconditionally builder-set values, never operator settings.
- **Identity contract (#274)** — Use the shared `site/src/lib/site-identity.ts` validator for
  full stored DE/EN maps before projecting active locales. Seeds are one-time and leave
  `saved_at` NULL; new author replies use the cached author name, never the login username.
  Saves persist without rebuilding; public text changes on Publish/Rebuild. Dumps v11 include
  identity/assets; pre-identity restores recover legacy text and retain a live canonical origin.
  Asset APIs/rendering remain #275; canonical editing/SEO, comment-origin wiring and unconfigured
  noindex remain #276. Do not widen #274 into those children or claim their controls are active.
  See the approved 2026-10-27 identity spec and `docs/site-identity-branding-allowlist.md`.
  For #653, a changed portrait needs a canonical variant base under the install's image
  origin/base path and a safe key. Preserve unchanged entries across host changes; validate
  portable dump values and retarget the active portrait to the build's current image origin.

### 2. Framework and Output Safety

- Treat every Fastify route as a public HTTP endpoint: authenticate/authorize *inside* the handler
  chain and validate input payloads immediately.
- Post body HTML is sanitized before rendering. Anything injected via `set:html` in `site/` must be
  escaped or sanitized — XSS applies even to a static site.
- **Markup injected after `rehype-sanitize` inherits none of its protections.** The gallery and
  picture nodes are injected post-sanitize, so their guards are load-bearing: allow-list image URLs
  by **origin equality** (never a prefix match), coerce alt/caption with `String()`, and validate
  dimensions before they reach markup arithmetic.
- Serialize explicit response shapes. `GET /media` and the item routes redact GPS and uploader
  identity for non-admins (`redactForNonAdmin`) — never return a raw row.
- Never return raw database, stack, or infrastructure errors. The global error handler logs the
  detail server-side and returns a sanitized message.

### 3. Privacy and Sensitive Data

- **Photo EXIF is the sensitive surface.** Published variants carry an EXIF allow-list, not full
  metadata — no GPS, XMP, or IPTC. Originals retained under `/data` may still hold GPS; that is why
  `GET /media` redacts `lat`/`lng` for non-admins. The `audit-exif` CLI subcommand reports actual
  exposure across the stored corpus.
- Never log secrets, session tokens, password material, or GPS coordinates.
- High-risk changes MUST update or explicitly reconfirm the relevant section of `SECURITY.md`.

### 4. AI/LLM Security

- AI captions, editorial review, excerpts, article translation and story drafting are browser-direct.
  Do not proxy author workflows through the server. The sole exception is **Comment check**
  (including its admin sample test), under `docs/superpowers/specs/2026-12-26-comment-spam.md`.
  Require an explicit remote provider, public HTTPS, validated connection addresses,
  no redirects, a bounded budget and a deadline. Never send reader metadata.
- Model output is untrusted; it MUST NOT reach commands, queries, or authorization decisions.
- AI destinations live in the **provider registry** (`settings.json` `aiProviders`, one
  assignment per use case: Story review & excerpts, Photo descriptions, Article translation,
  Story drafting).
  Each remote provider owns one encrypted key (`app_secrets` `ai_provider_key:<id>`); slot
  names come only from validated registry ids (`slotFor`). `GET /ai-config` and its
  `?purpose=caption` / `?purpose=translation` / `?purpose=drafting` variants return a key only together with its
  owning provider's base URL, to authenticated authors in request-local browser memory.
  Local providers never hold or read a key. Never persist keys in browser storage, logs,
  or draft backups. Config and credential responses are `no-store`.
  Translation's authenticated prepare/validate routes are bounded, read-only source analysis,
  not inference or persistence. Translation requires explicit consent, complete structural
  validation and reviewed application; it never automatically retries, saves or publishes.
  Translation's system message starts with the admin-editable `translationPrompt` (#567, readable by any authenticated author through `/ai-config`): trusted
  house guidance, visible plain text of at most 4000 characters, validated without coercion at every
  reader. Code always appends the direction, the untrusted-input guard and the JSON contract,
  so the prompt never changes what the parser accepts. A prompt change requires renewed consent.
  Story drafting (#579) follows the same pattern with `draftingPrompt` (same rule) and only runs
  for an empty story language. Its context is opt-in per item and allow-listed in the transport
  (no coordinates, image URLs or Media rows); its output must be exactly `{title, excerpt,
  bodyMarkdown}` and free of HTML, entities, escapes, images, links, autolink literals, fences and
  front matter (defense in depth, checked against the real renderer); it is applied only by an
  explicit, re-checked Apply, never retries, saves or publishes, and fills a slug only for a
  never-published story with an automatic slug. A follow-default assignment discloses the default
  provider's key to authors on request.
- Provider/key management (`/ai-providers*`, incl. the admin-only `/credential` read for
  Settings Test) and settings writes remain admin-only. Settings responses expose only key
  presence; `ENCRYPTION_KEY` is separately escrowed. Missing master key allows local
  workflows; malformed supplied values refuse boot.
- Settings.json and Postgres saves can partially commit: secret first, settings second.
  Preserve explicit partial-failure reporting and local caption isolation. See the
  approved #214 spec, the 2026-10-19 provider-registry spec, and `SECURITY.md` for
  key-binding, author-disclosure, migration and recovery risks.


## Runtime and Operations (`app` container)

Applies to the `uploader/` runtime; `site/` is static output and exempt.

### 1. State, Logs, and Schema Changes

- **State in backing services** — Durable data lives in Postgres or under `/data` (releases,
  images, backups), never only in process memory or the container filesystem. In-memory state
  (encode queue, work lock) MUST be reconstructible — `encodeQueue.recover()` re-seeds from
  `status = 'processing'` on boot, and `media-sync` reconciles disk against the database.
- **Logs as event streams** — Log to `stdout`/`stderr` only (Docker captures them); no log files.
- **Schema changes** — `uploader/src/db.ts` owns the schema via idempotent
  `CREATE TABLE IF NOT EXISTS` bootstrap plus additive migrations; evolve it there. No hand-run SQL
  against the live DB. Destructive or irreversible changes require explicit approval, a verified
  backup, and a recovery plan.

### 2. Observability

- Logs are plain text to stdout today, with no correlation IDs, metrics, or traces. That is
  **accepted** for a single-container, single-admin deployment — do not add a telemetry stack
  without a reason tied to an actual operational failure.
- If telemetry is ever added: bounded correlation context only, and never secrets, GPS, or
  unbounded attacker-controlled values as attributes.

### 3. Resilience

- Every external call needs a timeout and defined cancellation behavior — `safeFetch` already
  enforces timeout plus a streamed size cap, and Fastify has an explicit `requestTimeout`.
  **`requestTimeout` bounds only how long the server waits to *receive* a request, not how long a
  handler may run** — long operations (bulk publish, full rebuild) are bounded by the reverse proxy,
  not by this process.
- Retry only transient failures, with bounded attempts. Re-encoding is idempotent (variants
  overwrite the same filenames), which is what makes `POST /media/retry` safe.
- When a status flip precedes a fallible enqueue, **roll it back on failure** — otherwise the row
  is stranded in `processing` with nothing queued.
- Health: `/health` (DB-probing, used by the compose healthcheck); `restart: unless-stopped` covers
  crashes. Degrade gracefully when an optional dependency is down — never crash the app over one.
- Shutdown drains in-flight work best-effort; it can be SIGKILLed mid-drain, so no step may depend
  on the drain completing. `encodeQueue.recover()` heals the remainder on next boot.
- Security, authorization, and integrity failures MUST NOT fall back to weaker defaults.

### 4. CI/CD and Software Supply Chain

- `.github/workflows/ci.yml` keeps the protected-branch check names and runs types, both
  test suites with PostgreSQL, a full build, four-mode populated release contracts and
  a real Chromium login/edit/recovery/publish smoke. Actionlint and release-policy tests
  run in the uploader gate. Superseded PRs cancel; main-push qualification does not.
- Workflow tokens default to read-only, checkout credentials are not persisted, jobs have
  deadlines, and third-party actions are pinned by SHA. Dependabot updates actions/npm weekly.
  Its inventory workflow executes only the protected base's generator on proposed lockfile
  data and supplies a reviewable patch; maintainers must apply/review it before the normal
  inventory-freshness gate passes. It does not commit or auto-merge changes.
- `security.yml` runs CodeQL and PR dependency review (moderate and above). GitHub secret
  scanning and push protection are enabled. Weekly/manual coverage reports supply evidence,
  not arbitrary percentage gates or another costly PR test run.
- `release.yml` accepts only stable tags at the current protected main tip with successful
  CI for that exact revision. It builds native amd64/arm64 candidates once, qualifies their
  ownership/restore behavior and legal assets, and promotes their immutable digests only
  after both pass and eligibility is rechecked. Deployment mounts still require their own
  qualification. The image is never rebuilt on the server.
- **Remaining supply-chain gaps:** no installed-image SBOM, provenance attestation or
  image signing. The lockfile/license inventory is not a substitute for these artifacts.
- **Backups** — Postgres backups run scheduled/on-demand to `/data/backup/db` with retention
  pruning (admin Settings page); restore is CLI-only — see `ARCHITECTURE.md`.
