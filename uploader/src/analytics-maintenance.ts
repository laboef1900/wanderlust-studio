import type { AnalyticsStore } from './analytics.js';

const timeZone = 'Europe/Zurich';
const date = new Intl.DateTimeFormat('sv-SE', { timeZone });
const hour = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' });

/** ISO calendar day, shared by collection, reports and cleanup. */
export const zurichDay = (at: Date | number) => date.format(at);

/** Zurich switches after 00:00 UTC, so the offset at that instant is still local midnight's. */
export function nextMidnight(now: number): number {
  const tomorrow = Date.parse(zurichDay(now) + 'T00:00:00Z') + 86_400_000;
  return tomorrow - Number(hour.format(tomorrow)) * 3_600_000;
}

/** Run even while tracking is off. A failed cleanup cannot block boot, nor wait a day to retry. */
export function scheduleAnalytics(store: AnalyticsStore, writable: () => boolean) {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let pending: Promise<void>;
  async function run() {
    if (stopped || !writable()) return;
    const deadline = nextMidnight(Date.now());
    let next = deadline;
    try { await store.maintain(); }
    catch {
      console.warn('Statistics maintenance failed; retrying in one minute.');
      next = Math.min(deadline, Date.now() + 60_000);
    }
    if (!stopped && writable()) {
      timer = setTimeout(() => { pending = run(); }, Math.max(1, next - Date.now())).unref();
    }
  }
  pending = run();
  return () => {
    stopped = true;
    clearTimeout(timer);
    return pending;
  };
}
