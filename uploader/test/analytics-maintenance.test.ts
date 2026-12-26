import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextMidnight, scheduleAnalytics } from '../src/analytics-maintenance.js';

const HOUR = 3_600_000;
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Zurich analytics housekeeping', () => {
  it.each([
    ['2026-03-28T23:00:00Z', 23], ['2026-10-24T22:00:00Z', 25], ['2026-12-24T23:00:00Z', 24],
  ] as const)('respects the civil day starting %s', (iso, hours) => {
    const start = Date.parse(iso);
    expect(nextMidnight(start)).toBe(start + hours * HOUR);
    expect(nextMidnight(start + 12 * HOUR)).toBe(start + hours * HOUR);
    expect(nextMidnight(start - 1)).toBe(start);
  });

  it('catches up on startup, retries a failed midnight run, then stops before the pool closes', async () => {
    vi.useFakeTimers({ now: new Date('2026-06-01T21:59:59Z') });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const maintain = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('private failure')).mockResolvedValue(undefined);
    const stop = scheduleAnalytics({ maintain, view: vi.fn(), missing: vi.fn(), countTraffic: vi.fn(), report: vi.fn() }, () => true);
    await vi.advanceTimersByTimeAsync(999);
    expect(maintain).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(maintain).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private failure');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(maintain).toHaveBeenCalledTimes(3);
    await stop();
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(maintain).toHaveBeenCalledTimes(3);
  });
});
