import { createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { BEACON } from './analytics-beacon.js';
import { classifyAgent, countryLookup, optedOut, parseBeacon } from './analytics-input.js';
import { releaseLookup } from './analytics-release.js';
import { registerTraffic } from './analytics-traffic.js';
import { commentAuthorityOrigin } from './comments-public.js';
import { fixedWindowLimiter } from './rate-limit.js';
import type { ReleaseObservation } from './release-manifest.js';
import { isPlainObject } from './request-guards.js';
import type { ServerContext } from './server-context.js';

const VIEW = '/api/analytics';
const MISSING = '/api/analytics/404';
export const isBeaconRoute = (url: string | undefined) => url === VIEW || url === MISSING;
const empty = (reply: FastifyReply) => reply.code(204).send();

export function registerAnalytics(
  { app, cfg, requireAdmin, isWritable }: ServerContext,
  blogOrigin: (req: FastifyRequest) => string | null,
  readManifest: () => Promise<ReleaseObservation>,
) {
  const store = cfg.analytics;
  const enabled = () => !!store && cfg.settings.get().analyticsEnabled === true;
  const lookup = releaseLookup(cfg.siteDir, readManifest);
  // stop() closes admission synchronously. Drain already accepted counts on
  // normal shutdown, but never start a write after loss of storage ownership.
  const traffic = store && registerTraffic(app, store, lookup, blogOrigin, enabled, () => cfg.isWritable?.() !== false);
  const country = countryLookup(join(dirname(cfg.storageDir), 'GeoLite2-Country.mmdb'));
  const clients = fixedWindowLimiter({ max: 60, windowMs: 60_000 });
  const total = fixedWindowLimiter({ max: 1200, windowMs: 60_000, maxKeys: 1 });
  const limitKey = randomBytes(32);
  let active = 0;

  app.get('/api/analytics.js', async (req, reply) => reply.type('application/javascript; charset=utf-8')
    .send(!optedOut(req) && enabled() ? BEACON : ''));

  for (const url of [VIEW, MISSING]) {
    app.post(url, {
      bodyLimit: 2048,
      // Includes Fastify parser errors and oversized bodies. Never forward a request or error to the logger.
      errorHandler: (_error, _req, reply) => { empty(reply); },
      onRequest: async (req, reply) => {
        if (!enabled() || optedOut(req) || !isIP(req.ip)) return empty(reply);
        const key = createHmac('sha256', limitKey).update(`${Math.floor(Date.now() / 60_000)}:${req.ip}`).digest('base64url');
        if (!clients.check(key) || !total.check('all')) return empty(reply);
        const origin = req.headers.origin;
        if (!origin || origin !== commentAuthorityOrigin(req.protocol, req.headers.host) || origin !== blogOrigin(req)
          || req.url !== url || !/^(?:text\/plain|application\/json)(?:;|$)/i.test(req.headers['content-type'] ?? '')) return empty(reply);
      },
    }, async (req, reply) => {
      // Keep a slow database or a burst from occupying the whole application pool.
      if (!store || active >= 3) return empty(reply);
      const ua = req.headers['user-agent'] ?? '';
      const client = classifyAgent(ua);
      if (!client) return empty(reply);
      const site = new URL(req.headers.origin!);
      const input = parseBeacon(req.body, site.hostname);
      if (!input) return empty(reply);
      active++;
      try {
        const page = await lookup(input.path);
        if (!page || page.known !== (url === VIEW)) return empty(reply);
        if (url === MISSING) {
          if (isWritable() && enabled()) await store.missing(input.path);
        } else {
          const ip = req.ip;
          const code = await country(ip);
          if (isWritable() && enabled()) await store.view({
            ...input, ...client, country: code, path: page.canonical,
            translationKey: page.story?.translationKey ?? null, locale: page.story?.locale ?? null,
          }, salt => createHmac('sha256', salt).update(ip).update('\0').update(ua).update('\0').update(site.origin).digest());
        }
      } finally { active--; }
      return empty(reply);
    });
  }

  for (const url of ['/api/statistics', '/api/statistics.csv']) {
    app.get(url, { preHandler: requireAdmin }, async (req, reply) => {
      const range = isPlainObject(req.query) && req.query.range;
      if (range !== '7d' && range !== '30d' && range !== '12m') return reply.code(400).send({ error: 'invalid_range' });
      if (!store) return reply.code(503).send({ error: 'statistics_unavailable' });
      await traffic?.flush();
      const report = await store.report(range);
      if (url.endsWith('.csv')) {
        // Numeric daily series only: never export paths, visitor hashes or reader-provided text.
        const rows = report.daily.map(({ day, views, visitors }, index) => {
          const counts = report.traffic.daily[index]!;
          const server = report.traffic.since && day >= report.traffic.since ? `${counts.views},${counts.missing}` : ',';
          return `${day},${server},${views},${visitors}`;
        });
        return reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="statistics-${range}.csv"`)
          .send(`date,server_views,server_404s,measured_views,daily_visitors\r\n${rows.join('\r\n')}\r\n`);
      }
      return { ...report, enabled: enabled() };
    });
  }
  return traffic;
}
