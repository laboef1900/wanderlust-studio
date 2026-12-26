# Per-language story search title

High risk: additive posts migration, published snapshots and recovery format.

- Each working locale accepts optional `seoTitle` text. Trim whitespace; blank or absent clears it. Reject non-strings, embedded line breaks, control characters and more than 120 Unicode code points with a post validation error. The 30–60 target and duplicates are advice only. No uniqueness constraint, slug derivation or AI writes.
- Store as nullable `posts.seo_title`, migrated before snapshot creation. Do not rewrite existing rows or snapshots. Missing historical snapshot keys compare equal to null only. Keep the existing pair lock, version checks, revisions, browser recovery and per-language publish selection. A draft change cannot affect a rebuild until published.
- Export the optional value in MDX. Native dump v16 carries working and frozen values independently. Validate both before restore; older dumps have no override. Revisions remain a local safety net outside dumps, as before.
- Only the story document title can use the override, as escaped text, never raw HTML. Unset uses the existing localized site-name suffix. Article headings, social and structured metadata, lists, feeds, canonical and language links continue to use existing inputs. Preview text is untrusted too: use text nodes and the configured canonical origin, never fetch Google. Compare the effective title with other stories in the same language, not this story's own published version.
- Verify legacy missing keys, clears, malformed input and hostile HTML, stale saves, revision recovery, independent publication, dump round trips, and rendered metadata. A failed save or restore must not partially change either locale. No new permissions; existing authenticated editing, admin publication and offline restore boundaries apply.

Recovery: retain a verified pre-upgrade backup. To contain rendering problems revert the title selection and rebuild; keep the nullable column and snapshots. Use a v16-capable reader for new backups. Avoid editing with an older client during rollback, as it cannot preserve the new field. No destructive downgrade migration.
