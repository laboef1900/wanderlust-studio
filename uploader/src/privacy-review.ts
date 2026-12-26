import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CleanupPeriods } from './retention-periods.js';
import type { Settings } from './settings.js';

// Store neither provider details nor form answers. A separate review ID, not
// the fingerprint, makes an on → off → on change invalidate earlier reviews.
function fingerprint(s: Settings, periods: CleanupPeriods): string {
  const provider = s.aiProviders.find(p => p.id === s.commentCheckProviderId);
  return createHash('sha256').update(JSON.stringify([
    s.analyticsEnabled, s.commentsEnabled, s.commentCheckEnabled,
    s.commentCheckProviderId, provider?.name, provider?.baseUrl,
    periods.statisticsRetentionDays, periods.spamRetentionDays,
  ])).digest('hex');
}

interface ReviewState { facts: string; pending: string | null }

export interface PrivacyReviewTracker {
  version(): string | null;
  observe(settings: Settings): void;
  acknowledge(version: string): boolean;
}

export function createPrivacyReviewTracker(path: string, initial: Settings, periods: CleanupPeriods, log: (msg: string) => void): PrivacyReviewTracker {
  function persist(next: ReviewState) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next));
    renameSync(tmp, path);
  }
  function record(facts: string, pending: string | null): ReviewState {
    const next = { facts, pending };
    // The settings write already succeeded. A failed advisory write must not
    // report a failed settings save; reconcile against the last file at boot.
    try { persist(next); }
    catch { log('Could not persist the Privacy review reminder. Check settings storage.'); }
    return next;
  }
  function load(): ReviewState {
    const facts = fingerprint(initial, periods);
    try {
      const stored: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (stored && typeof stored === 'object' && 'facts' in stored && stored.facts === facts && 'pending' in stored
        && (stored.pending === null || (typeof stored.pending === 'string' && /^[a-f0-9-]{36}$/.test(stored.pending)))) {
        return { facts, pending: stored.pending };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return record(facts, null);
      log('Cannot read Privacy review state. Review the current settings.');
    }
    return record(facts, randomUUID());
  }
  let state = load();
  return {
    version: () => state.pending,
    observe(settings: Settings) {
      const facts = fingerprint(settings, periods);
      if (state.facts !== facts) state = record(facts, randomUUID());
    },
    acknowledge(version: string) {
      if (state.pending !== version) return false;
      const next = { ...state, pending: null };
      persist(next);
      state = next;
      return true;
    },
  };
}
