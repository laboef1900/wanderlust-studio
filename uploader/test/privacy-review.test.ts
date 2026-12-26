import { beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultProviders, type AiProvider } from '../src/ai-providers.js';
import { cleanupPeriods, RAW_RETENTION_DAYS, SPAM_RETENTION_HOURS } from '../src/retention-periods.js';
import { createSettingsStore, defaultSettings, type FileSettingsStore, type Settings } from '../src/settings.js';

/**
 * Issue #287 D8: the Privacy page may be out of date after statistics, comments, Comment check, its
 * provider or the cleanup periods change. The reminder survives restarts, off-and-back-on, and is cleared
 * only by acknowledging the version that is pending.
 */

const HOSTED: AiProvider = { id: 'hosted', name: 'Hosted', kind: 'custom', baseUrl: 'https://llm.example.com/v1' };
const OTHER: AiProvider = { id: 'other', name: 'Other', kind: 'custom', baseUrl: 'https://other.example.com/v1' };
const CHECK_ON: Partial<Settings> = {
  aiProviders: [...defaultProviders(), HOSTED, OTHER],
  commentCheckProviderId: 'hosted', commentCheckModel: 'small-model', commentCheckEnabled: true,
};

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'privacy-review-'));
  path = join(dir, 'settings.json');
});

const open = (periods = cleanupPeriods()): FileSettingsStore =>
  createSettingsStore({ path, defaults: defaultSettings(), log: () => {}, periods });

describe('cleanup periods', () => {
  it('are the constants the maintenance code enforces, as whole days', () => {
    expect(cleanupPeriods()).toEqual({ statisticsRetentionDays: RAW_RETENTION_DAYS, spamRetentionDays: SPAM_RETENTION_HOURS / 24 });
    expect(SPAM_RETENTION_HOURS % 24).toBe(0);
  });
});

describe('privacy review baseline', () => {
  it('is not pending on a new install, after a reload, or after an unrelated change', () => {
    const store = open();
    expect(store.privacyReview()).toBeNull();
    store.update({ backupRetention: 5, lmModel: 'other-model' });
    expect(store.privacyReview()).toBeNull();
    expect(open().privacyReview()).toBeNull();
  });

  it('takes an existing install without review state as its baseline', async () => {
    await writeFile(path, JSON.stringify({ analyticsEnabled: true, commentsEnabled: true }));
    expect(open().privacyReview()).toBeNull();
    expect(open().privacyReview()).toBeNull();
  });

  it('persists the baseline so a later upgrade that changes the cleanup periods is noticed', () => {
    expect(open({ statisticsRetentionDays: 90, spamRetentionDays: 30 }).privacyReview()).toBeNull();
    expect(open({ statisticsRetentionDays: 90, spamRetentionDays: 30 }).privacyReview()).toBeNull();
    const upgraded = open({ statisticsRetentionDays: 60, spamRetentionDays: 30 });
    expect(upgraded.privacyReview()).not.toBeNull();
  });
});

describe('privacy review triggers', () => {
  it.each([
    ['statistics', { analyticsEnabled: true }],
    ['comments', { commentsEnabled: true }],
    ['Comment check', CHECK_ON],
  ] as [string, Partial<Settings>][])('%s on makes a review pending, off and on again make it pending again', (_name, on) => {
    const store = open();
    const reset = Object.fromEntries(Object.keys(on).map((k) => [k, defaultSettings()[k as keyof Settings]]));
    store.update(on);
    const first = store.privacyReview();
    expect(first).not.toBeNull();
    expect(store.acknowledgePrivacyReview(first!)).toBe(true);
    expect(store.privacyReview()).toBeNull();

    store.update(reset);
    const off = store.privacyReview();
    expect(off).not.toBeNull();
    expect(off).not.toBe(first);
    expect(store.acknowledgePrivacyReview(off!)).toBe(true);

    store.update(on);
    const back = store.privacyReview();
    expect(back).not.toBeNull();
    expect(back).not.toBe(off);
  });

  it('turning a feature off and back on before acknowledging still leaves a review pending', () => {
    const store = open();
    store.update({ analyticsEnabled: true });
    expect(store.acknowledgePrivacyReview(store.privacyReview()!)).toBe(true);
    store.update({ analyticsEnabled: false });
    store.update({ analyticsEnabled: true });
    expect(store.privacyReview()).not.toBeNull();
  });

  it('notices the explicit Comment check provider, its name and its destination, but not another provider', () => {
    const store = open();
    store.update(CHECK_ON);
    store.acknowledgePrivacyReview(store.privacyReview()!);

    store.update({ aiProviders: [...defaultProviders(), HOSTED, { ...OTHER, name: 'Renamed other' }] });
    expect(store.privacyReview()).toBeNull();

    store.update({ aiProviders: [...defaultProviders(), { ...HOSTED, name: 'Renamed' }, OTHER] });
    expect(store.privacyReview()).not.toBeNull();
    store.acknowledgePrivacyReview(store.privacyReview()!);

    store.update({ aiProviders: [...defaultProviders(), { ...HOSTED, name: 'Renamed', baseUrl: 'https://llm2.example.com/v1' }, OTHER] });
    expect(store.privacyReview()).not.toBeNull();
    store.acknowledgePrivacyReview(store.privacyReview()!);

    store.update({ commentCheckProviderId: 'other' });
    expect(store.privacyReview()).not.toBeNull();
  });

  it('ignores a change to the default provider or any unrelated field', () => {
    const store = open();
    store.update({ ...CHECK_ON, commentCheckEnabled: false, commentCheckProviderId: null });
    expect(store.privacyReview()).toBeNull();
    store.update({ aiDefaultProviderId: 'hosted', translationProviderId: 'other', commentCheckModel: 'x', commentCheckDailyLimit: 5 });
    expect(store.privacyReview()).toBeNull();
  });

  it('notices a change made while the app was not running', async () => {
    const store = open();
    store.update({ commentsEnabled: true });
    store.acknowledgePrivacyReview(store.privacyReview()!);
    expect(open().privacyReview()).toBeNull();

    const file = JSON.parse(await readFile(path, 'utf8')) as Settings;
    await writeFile(path, JSON.stringify({ ...file, analyticsEnabled: true }));
    expect(open().privacyReview()).not.toBeNull();
  });

  it('keeps a pending review across restarts until it is acknowledged', () => {
    const store = open();
    store.update({ analyticsEnabled: true });
    const version = store.privacyReview();
    expect(open().privacyReview()).toBe(version);
    expect(open().privacyReview()).toBe(version);
    expect(open().acknowledgePrivacyReview(version!)).toBe(true);
    expect(open().privacyReview()).toBeNull();
  });

  it('a retention change at an upgrade is pending until acknowledged and survives further restarts', () => {
    const before = { statisticsRetentionDays: 90, spamRetentionDays: 30 };
    const after = { statisticsRetentionDays: 90, spamRetentionDays: 14 };
    expect(open(before).privacyReview()).toBeNull();
    const upgraded = open(after);
    const version = upgraded.privacyReview();
    expect(version).not.toBeNull();
    expect(open(after).privacyReview()).toBe(version);
    expect(open(after).acknowledgePrivacyReview(version!)).toBe(true);
    expect(open(after).privacyReview()).toBeNull();
  });

  it('a rejected settings change records nothing', () => {
    const store = open();
    expect(() => store.update({ analyticsEnabled: true, backupRetention: 0 })).toThrow();
    expect(store.privacyReview()).toBeNull();
    expect(open().privacyReview()).toBeNull();
  });
});

describe('privacy review acknowledgement', () => {
  it('clears only the pending version, once', () => {
    const store = open();
    store.update({ analyticsEnabled: true });
    const version = store.privacyReview()!;
    expect(store.acknowledgePrivacyReview('nonsense')).toBe(false);
    expect(store.privacyReview()).toBe(version);
    expect(store.acknowledgePrivacyReview(version)).toBe(true);
    expect(store.acknowledgePrivacyReview(version)).toBe(false);
    expect(store.privacyReview()).toBeNull();
  });

  it('is stale after a newer change, which stays pending', () => {
    const store = open();
    store.update({ analyticsEnabled: true });
    const stale = store.privacyReview()!;
    store.update({ commentsEnabled: true });
    const current = store.privacyReview()!;
    expect(current).not.toBe(stale);
    expect(store.acknowledgePrivacyReview(stale)).toBe(false);
    expect(store.privacyReview()).toBe(current);
    expect(store.acknowledgePrivacyReview(current)).toBe(true);
  });

  it('is refused when nothing is pending and never changes settings', () => {
    const store = open();
    const before = store.get();
    expect(store.acknowledgePrivacyReview('pr-0')).toBe(false);
    store.update({ analyticsEnabled: true });
    const after = store.get();
    store.acknowledgePrivacyReview(store.privacyReview()!);
    expect(store.get()).toEqual(after);
    expect(before.analyticsEnabled).toBe(false);
  });
});

describe('privacy review state file', () => {
  it('holds no provider name, URL, model or prompt', async () => {
    const store = open();
    store.update({ ...CHECK_ON, analyticsEnabled: true });
    const text = await readFile(`${path}.privacy-review`, 'utf8');
    for (const secret of [HOSTED.name, HOSTED.baseUrl, 'llm.example.com', 'small-model', 'hosted']) expect(text).not.toContain(secret);
  });

  it.each(['{', '[]', JSON.stringify({ revision: 1, acknowledged: 2, observed: {} }), ''])('treats unreadable state %j as a pending review', async (bytes) => {
    expect(open().privacyReview()).toBeNull();
    await writeFile(`${path}.privacy-review`, bytes);
    const store = open();
    expect(store.privacyReview()).not.toBeNull();
    expect(store.acknowledgePrivacyReview(store.privacyReview()!)).toBe(true);
    expect(open().privacyReview()).toBeNull();
  });
});
