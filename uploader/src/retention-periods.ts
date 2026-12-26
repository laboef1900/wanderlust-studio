/**
 * The cleanup periods the app actually enforces, in one dependency-free module so the settings store,
 * the maintenance SQL and the admin API read the same numbers.
 */

/** Raw views kept: today plus the 89 preceding Zurich days (analytics-store.ts prunes older days). */
export const RAW_RETENTION_DAYS = 90;

/** Housekeeping deletes spam this long after it entered Spam; the page discloses the date. */
export const SPAM_RETENTION_HOURS = 720;

export interface CleanupPeriods {
  statisticsRetentionDays: number;
  spamRetentionDays: number;
}

export function cleanupPeriods(): CleanupPeriods {
  return { statisticsRetentionDays: RAW_RETENTION_DAYS, spamRetentionDays: SPAM_RETENTION_HOURS / 24 };
}
