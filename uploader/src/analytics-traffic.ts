import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AnalyticsStore, TrafficCount } from './analytics.js';
import { eligibleAgent, optedOut, publicAnalyticsPath } from './analytics-input.js';
import { zurichDay } from './analytics-maintenance.js';
import type { releaseLookup } from './analytics-release.js';
import { commentAuthorityOrigin } from './comments-public.js';

/** The response has already gone out. Only known release metadata or a pathless
 * miss can enter the batch; no request object is queued while resolving a page. */
export function registerTraffic(
  app: FastifyInstance, store: AnalyticsStore, lookup: ReturnType<typeof releaseLookup>,
  blogOrigin: (request: FastifyRequest) => string | null,
  enabled: () => boolean, writable: () => boolean,
) {
  const pending = new Map<string, TrafficCount>();
  const resolving = new Set<Promise<void>>();
  let writing: Promise<void> | undefined;
  let stopped = false;

  function increment(day: string, page: Awaited<ReturnType<typeof lookup>>) {
    const path = page?.canonical ?? '';
    const translationKey = page?.story?.translationKey ?? null;
    const key = `${day}\0${path}\0${translationKey ?? ''}`;
    const current = pending.get(key);
    if (current) current.views++;
    else if (pending.size < 4096) pending.set(key, {
      day, path, translationKey, locale: page?.locale ?? null, kind: page?.kind ?? 'missing', views: 1,
    });
  }

  function countPage(day: string, path: string) {
    if (resolving.size >= 64) return;
    const task = lookup(path).then(page => {
      if (page?.known) increment(day, page);
    }).catch(() => { /* A missing or rotating release costs only this count. */ })
      .finally(() => resolving.delete(task));
    resolving.add(task);
  }

  function observe(req: FastifyRequest, status: number) {
    if (stopped || !enabled() || !writable() || optedOut(req)) return;
    const dest = req.headers['sec-fetch-dest'];
    if (dest && dest !== 'document' && dest !== 'iframe') return;
    const origin = commentAuthorityOrigin(req.protocol, req.headers.host);
    if (!origin || origin !== blogOrigin(req) || !eligibleAgent(req.headers['user-agent'] ?? '')) return;
    if (req.query && Object.hasOwn(req.query, 'preview')) return;
    const path = publicAnalyticsPath(req.url);
    if (!path) return;
    const day = zurichDay(Date.now());
    if (status === 404) {
      // A missing image, feed or API resource can also receive the HTML error document.
      if (!dest && !req.headers.accept?.includes('text/html')) return;
      if (/^\/(?:_astro|_identity|map|health|media|comments)(?:\/|$)|\.(?!html?$)[^/]+$/i.test(decodeURIComponent(path))) return;
      increment(day, null);
    } else countPage(day, path);
  }

  app.addHook('onResponse', (req, reply, done) => {
    try {
      if (req.method === 'GET' && (reply.statusCode === 200 || reply.statusCode === 404)
        && reply.raw.writableEnded && !reply.raw.errored && /^text\/html\b/i.test(String(reply.getHeader('content-type')))) {
        observe(req, reply.statusCode);
      }
    } catch { /* Never log metadata or propagate optional measurement failures. */ }
    done();
  });

  async function flush() {
    if (resolving.size) await Promise.all(resolving);
    while (writing) await writing;
    if (!pending.size || !writable()) return;
    const batch = Array.from(pending.values());
    pending.clear();
    // The outcome of a failed additive write may be ambiguous. Never replay it.
    writing = store.countTraffic(batch).catch(() => {
      console.warn('Server traffic counters could not be saved.');
    }).finally(() => { writing = undefined; });
    await writing;
  }

  const timer = setInterval(() => { if (!writing && pending.size) void flush(); }, 5000).unref();
  async function stop() {
    stopped = true;
    clearInterval(timer);
    await flush();
  }
  app.addHook('onClose', stop);
  return { flush, stop };
}
