import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { BROWSER_MAP, OS_MAP, parse } from 'bowser';
import { isbot } from 'isbot';
import { Reader, type CountryResponse } from 'mmdb-lib';
import type { FastifyRequest } from 'fastify';
import type { PageView, Source } from './analytics.js';
import { SESSION_COOKIE } from './authn.js';
import { isPlainObject } from './request-guards.js';

const browsers = new Set(Object.values(BROWSER_MAP));
const systems = new Set(Object.values(OS_MAP));
const fields: Record<string, true> = { path: true, referrer: true, utm_source: true, utm_medium: true, utm_campaign: true };
const address = /(?:\d{1,3}\.){3}\d{1,3}/;

/** A session hint is enough to opt out; no Postgres lookup on a public asset or beacon. */
export function optedOut(req: FastifyRequest): boolean {
  const h = req.headers;
  return Object.hasOwn(req.cookies, SESSION_COOKIE) || h.dnt === '1' || h.dnt === 'yes' || h['sec-gpc'] === '1'
    || [h.purpose, h['sec-purpose'], h['x-purpose'], h['x-moz']].some(value => value && /prefetch|prerender/i.test(String(value)));
}

export function eligibleAgent(ua: string): boolean {
  return ua.length <= 1024 && !!ua.trim() && !isbot(ua);
}

export function classifyAgent(ua: string): Pick<PageView, 'device' | 'browser' | 'os'> | null {
  if (!eligibleAgent(ua)) return null;
  const { browser, os, platform } = parse(ua);
  const device = platform.type;
  if (device === 'bot') return null;
  // Bowser's generic fallback can derive a name from arbitrary input. Persist only known labels.
  return {
    device: device === 'desktop' || device === 'mobile' || device === 'tablet' ? device : 'other',
    browser: browser.name && browsers.has(browser.name) ? browser.name : 'other',
    os: os.name && systems.has(os.name) ? os.name : 'other',
  };
}

/** Operator-provided country database only. Missing, invalid and unmapped all mean unknown. */
export function countryLookup(file: string) {
  let loaded: Promise<Reader<CountryResponse> | null> | undefined;
  return async (ip: string): Promise<string> => {
    loaded ??= readFile(file).then(bytes => new Reader<CountryResponse>(bytes)).catch(() => null);
    try {
      const country = (await loaded)?.get(ip)?.country?.iso_code;
      if (country && /^[A-Z]{2}$/.test(country)) return country;
    } catch { /* A bad local record must not cost the view or expose a lookup argument. */ }
    return 'unknown';
  };
}

function trafficSource(host: string | null, source: string | null, medium: string | null): Source {
  const name = (source || host || '').toLowerCase();
  const channel = medium?.toLowerCase();
  if (/^(?:social|social-media|paid-social|social-network)$/.test(channel ?? '')) return 'social';
  if (/^(?:organic|search|paid-search|cpc|ppc)$/.test(channel ?? '')) return 'search';
  if (/(^|\.)(google|bing|yahoo|duckduckgo|ecosia|baidu|yandex|startpage|brave)(\.[a-z]{2,6}){0,2}$/.test(name)) return 'search';
  if (/(^|\.)(facebook|instagram|linkedin|twitter|x|tiktok|pinterest|reddit|youtube|threads|bsky|mastodon|t|youtu)(?:\.(?:com|net|org|social|app|co|be|de|ch))?$/.test(name)) return 'social';
  return name || channel ? 'other' : 'direct';
}

function campaign(value: unknown): string | null | undefined {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^[\p{L}\p{N} ._+\-]{1,100}$/u.test(value) || address.test(value)) return undefined;
  return value.trim() || null;
}

type Beacon = Pick<PageView, 'path' | 'referrer' | 'utmSource' | 'utmMedium' | 'utmCampaign' | 'source'>;
export function publicAnalyticsPath(url: string): string | null {
  const path = url.split(/[?#]/, 1)[0]!;
  if (!path.startsWith('/') || path.length > 512 || path.includes('//')) return null;
  const decoded = decodeURIComponent(path);
  if (/[/]{2}|[\\?#:@%\p{C}]|(?:^|\/)\.{1,2}(?:\/|$)/u.test(decoded) || address.test(decoded)
    || /^\/(?:admin|preview|api|posts|pages|login|setup)(?:\/|$)/i.test(decoded) || decoded === '/404.html') return null;
  return path;
}

export function parseBeacon(raw: unknown, site: string): Beacon | null {
  const data: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!isPlainObject(data) || Object.keys(data).some(key => !Object.hasOwn(fields, key)) || typeof data.path !== 'string') return null;
  const path = publicAnalyticsPath(data.path);
  if (!path) return null;

  let referrer: string | null = null;
  if (data.referrer != null && data.referrer !== '') {
    if (typeof data.referrer !== 'string' || data.referrer.length > 253) return null;
    const host = data.referrer.toLowerCase();
    if (!isIP(host) && !host.startsWith('[')) {
      if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z][a-z0-9-]{0,62}$/.test(host) || address.test(host)) return null;
      if (host !== site) referrer = host;
    }
  }
  const utmSource = campaign(data.utm_source);
  const utmMedium = campaign(data.utm_medium);
  const utmCampaign = campaign(data.utm_campaign);
  if (utmSource === undefined || utmMedium === undefined || utmCampaign === undefined) return null;
  return { path, referrer, utmSource, utmMedium, utmCampaign, source: trafficSource(referrer, utmSource, utmMedium) };
}
