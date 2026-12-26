import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { fixedWindowLimiter, rateLimitPreHandler, accountLockoutLimiter, rollingWindowLimiter, MAX_KEY_LENGTH } from '../src/rate-limit.js';

describe('fixedWindowLimiter', () => {
  it('allows up to max per window, then blocks', () => {
    let t = 1000;
    const lim = fixedWindowLimiter({ max: 3, windowMs: 100, now: () => t });
    expect(lim.check('ip')).toBe(true);
    expect(lim.check('ip')).toBe(true);
    expect(lim.check('ip')).toBe(true);
    expect(lim.check('ip')).toBe(false);
  });
  it('resets after the window elapses', () => {
    let t = 0;
    const lim = fixedWindowLimiter({ max: 1, windowMs: 100, now: () => t });
    expect(lim.check('ip')).toBe(true);
    expect(lim.check('ip')).toBe(false);
    t = 101;
    expect(lim.check('ip')).toBe(true);
  });
  it('tracks keys independently', () => {
    const t = 0;
    const lim = fixedWindowLimiter({ max: 1, windowMs: 100, now: () => t });
    expect(lim.check('a')).toBe(true);
    expect(lim.check('b')).toBe(true);
    expect(lim.check('a')).toBe(false);
  });

  // The map is bounded by maxKeys, not by the (attacker-chosen) number of
  // distinct keys: at the cap the OLDEST window is evicted, which an
  // unbounded map would never do, so the evicted key gets a fresh bucket (#109).
  it('caps tracked keys and evicts the oldest live window at the cap', () => {
    const lim = fixedWindowLimiter({ max: 1, windowMs: 100, maxKeys: 2, now: () => 0 });
    expect(lim.check('a')).toBe(true);
    expect(lim.check('b')).toBe(true);
    expect(lim.check('a')).toBe(false); // exhausted while tracked
    expect(lim.check('c')).toBe(true); // third key evicts 'a'
    expect(lim.check('a')).toBe(true); // forgotten → fresh window (evicts 'b')
    expect(lim.check('c')).toBe(false); // 'c' was still tracked
  });

  it('evicts expired windows before live ones', () => {
    let t = 0;
    const lim = fixedWindowLimiter({ max: 1, windowMs: 100, maxKeys: 2, now: () => t });
    lim.check('a');
    t = 50;
    lim.check('b');
    t = 120; // 'a' expired, 'b' live
    expect(lim.check('c')).toBe(true); // sweeps 'a', keeps 'b'
    expect(lim.check('b')).toBe(false);
  });

  it('stays bounded under many distinct keys', () => {
    const lim = fixedWindowLimiter({ max: 1, windowMs: 100, maxKeys: 1000, now: () => 0 });
    for (let i = 0; i < 50_000; i++) lim.check(`k${i}`);
    expect(lim.check('k49999')).toBe(false); // newest still tracked
    expect(lim.check('k0')).toBe(true); // oldest long evicted
    expect(lim.check('k48999')).toBe(true); // 1000th-newest evicted by the insert above
  });
});

describe('rateLimitPreHandler', () => {
  it.each([false, true])('finishes an async-send refusal before downstream work (array: %s)', async (array) => {
    let now = 0;
    let handlerRuns = 0;
    let subsequentRuns = 0;
    const app = Fastify();
    app.addHook('onSend', async (_req, _reply, payload) => { await Promise.resolve(); return payload; });
    const guard = rateLimitPreHandler(fixedWindowLimiter({ max: 1, windowMs: 100, now: () => now }));
    app.post('/', {
      preHandler: array ? [guard, async () => { subsequentRuns++; }] : guard,
    }, async () => { handlerRuns++; return { ok: true }; });
    try {
      expect((await app.inject({ method: 'POST', url: '/' })).statusCode).toBe(200);
      expect(handlerRuns).toBe(1);
      expect(subsequentRuns).toBe(array ? 1 : 0);

      const refused = await app.inject({ method: 'POST', url: '/' });
      expect(refused.statusCode).toBe(429);
      expect(refused.json()).toEqual({ error: 'too many attempts, please wait and try again' });
      expect(handlerRuns).toBe(1);
      expect(subsequentRuns).toBe(array ? 1 : 0);

      now = 100;
      expect((await app.inject({ method: 'POST', url: '/' })).statusCode).toBe(200);
      expect(handlerRuns).toBe(2);
      expect(subsequentRuns).toBe(array ? 2 : 0);
    } finally {
      await app.close();
    }
  });
});

describe('accountLockoutLimiter', () => {
  it('locks account after max failed attempts and clears on success', () => {
    let t = 1000;
    const lim = accountLockoutLimiter({ max: 3, windowMs: 1000, now: () => t });
    expect(lim.isLocked('simon')).toBe(false);
    lim.recordFailure('Simon');
    lim.recordFailure('simon');
    expect(lim.isLocked('SIMON')).toBe(false);
    lim.recordFailure('simon');
    expect(lim.isLocked('simon')).toBe(true);

    // Clears on successful login
    lim.recordSuccess('Simon');
    expect(lim.isLocked('simon')).toBe(false);
  });

  it('resets lock after windowMs elapses', () => {
    let t = 1000;
    const lim = accountLockoutLimiter({ max: 2, windowMs: 500, now: () => t });
    lim.recordFailure('user');
    lim.recordFailure('user');
    expect(lim.isLocked('user')).toBe(true);

    t = 1501;
    expect(lim.isLocked('user')).toBe(false);
  });

  it('caps tracked accounts: an eviction forgets failures, never locks (#109)', () => {
    const lim = accountLockoutLimiter({ max: 1, windowMs: 1000, maxKeys: 2, now: () => 0 });
    lim.recordFailure('a');
    lim.recordFailure('b');
    expect(lim.isLocked('a')).toBe(true);
    lim.recordFailure('c'); // evicts 'a'
    expect(lim.isLocked('a')).toBe(false);
    expect(lim.isLocked('b')).toBe(true);
    expect(lim.isLocked('c')).toBe(true);
  });

  it('bounds key length: an over-long account is tracked under its hash, disjoint from every verbatim key', () => {
    // A 1 MiB username must not cost the map 1 MiB — but it must still lock,
    // and its hash must not alias a real ≤ 64-char username.
    const lim = accountLockoutLimiter({ max: 1, windowMs: 1000, now: () => 0 });
    const long = 'a'.repeat(100_000);
    lim.recordFailure(long);
    expect(lim.isLocked(long)).toBe(true);
    expect(lim.isLocked(long.toUpperCase())).toBe(true); // normalised before hashing
    expect(lim.isLocked(long.slice(0, 64))).toBe(false); // not a truncation
    expect(lim.isLocked(long.slice(0, MAX_KEY_LENGTH + 1))).toBe(false);
    const hex = createHash('sha256').update(long).digest('hex'); // a legal 64-char username
    expect(lim.isLocked(hex)).toBe(false);
    lim.recordSuccess(hex);
    expect(lim.isLocked(long)).toBe(true); // success on the hex name did not clear the long one
  });
});

describe('rollingWindowLimiter', () => {
  const MIN = 60_000;
  const burst = { windows: [{ max: 3, windowMs: 10 * MIN }, { max: 10, windowMs: 24 * 60 * MIN }] };

  it('has no boundary to straddle: three at the end of one window do not buy three more at its start', () => {
    let t = 0;
    const lim = rollingWindowLimiter({ ...burst, now: () => t });
    for (const at of [9 * MIN, 9 * MIN + 1000, 9 * MIN + 2000]) { t = at; expect(lim.check('ip')).toBe(true); }
    t = 10 * MIN; // a fixed window starting at 0 would reset here
    expect(lim.check('ip')).toBe(false);
    t = 19 * MIN - 1;
    expect(lim.check('ip')).toBe(false);
    t = 19 * MIN; // the first of the three has now left the rolling window
    expect(lim.check('ip')).toBe(true);
    expect(lim.check('ip')).toBe(false);
  });

  it('ages hits out one at a time, to the millisecond', () => {
    let t = 0;
    const lim = rollingWindowLimiter({ ...burst, now: () => t });
    for (const at of [0, MIN, 2 * MIN]) { t = at; expect(lim.check('ip')).toBe(true); }
    t = 10 * MIN - 1;
    expect(lim.check('ip')).toBe(false);
    t = 10 * MIN;
    expect(lim.check('ip')).toBe(true); // the hit at 0 is exactly one window old
    expect(lim.check('ip')).toBe(false);
    t = 11 * MIN;
    expect(lim.check('ip')).toBe(true);
  });

  it('applies the long window on top of the short one, and recovers when hits age out of it', () => {
    let t = 0;
    const lim = rollingWindowLimiter({ ...burst, now: () => t });
    let allowed = 0;
    // Three every ten minutes for two hours: the short window never blocks, the day window does.
    for (let step = 0; step < 12; step++) {
      t = step * 10 * MIN;
      for (let i = 0; i < 3; i++) if (lim.check('ip')) allowed++;
    }
    expect(allowed).toBe(10);
    t = 24 * 60 * MIN - 1;
    expect(lim.check('ip')).toBe(false);
    t = 24 * 60 * MIN; // the three hits at 0 are a day old; the day still holds seven
    expect(lim.check('ip')).toBe(true);
    expect(lim.check('ip')).toBe(true);
    expect(lim.check('ip')).toBe(true);
    expect(lim.check('ip')).toBe(false);
  });

  it('does not remember refused requests, so hammering never extends a lockout', () => {
    let t = 0;
    const lim = rollingWindowLimiter({ windows: [{ max: 1, windowMs: 100 }], now: () => t });
    expect(lim.check('ip')).toBe(true);
    for (t = 1; t < 100; t += 7) expect(lim.check('ip')).toBe(false);
    t = 100;
    expect(lim.check('ip')).toBe(true);
  });

  it('tracks keys independently', () => {
    const lim = rollingWindowLimiter({ windows: [{ max: 1, windowMs: 100 }], now: () => 0 });
    expect(lim.check('a')).toBe(true);
    expect(lim.check('b')).toBe(true);
    expect(lim.check('a')).toBe(false);
  });

  it('caps tracked keys: an eviction forgets a counter, it never locks anyone out', () => {
    const lim = rollingWindowLimiter({ windows: [{ max: 1, windowMs: 100 }], maxKeys: 2, now: () => 0 });
    expect(lim.check('a')).toBe(true);
    expect(lim.check('b')).toBe(true);
    expect(lim.check('a')).toBe(false);
    expect(lim.check('c')).toBe(true); // the longest-idle key, 'a', makes room
    expect(lim.check('a')).toBe(true); // forgotten → fresh budget (evicts 'b')
    expect(lim.check('c')).toBe(false); // still tracked
  });

  it('evicts expired keys before live ones', () => {
    let t = 0;
    const lim = rollingWindowLimiter({ windows: [{ max: 1, windowMs: 100 }], maxKeys: 2, now: () => t });
    lim.check('a');
    t = 50;
    lim.check('b');
    t = 120;
    expect(lim.check('c')).toBe(true); // 'a' expired and goes first
    expect(lim.check('b')).toBe(false);
  });

  it('stays bounded under many distinct keys', () => {
    const lim = rollingWindowLimiter({ windows: [{ max: 1, windowMs: 100 }], maxKeys: 1000, now: () => 0 });
    for (let i = 0; i < 50_000; i++) lim.check(`k${i}`);
    expect(lim.check('k49999')).toBe(false);
    expect(lim.check('k0')).toBe(true);
  });
});
