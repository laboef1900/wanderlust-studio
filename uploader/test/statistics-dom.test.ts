import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { editorDocument, type EditorElement } from './editor-dom-harness.js';
import { ui } from '../../site/src/i18n/ui.js';

const html = readFileSync('public/statistics.html', 'utf8');
const copyOf = (locale: 'de' | 'en') => Object.fromEntries(Object.entries(ui[locale])
  .filter(([key]) => key.startsWith('editor.chrome.'))
  .map(([key, value]) => [key.slice('editor.chrome.'.length), value]));
const en = (key: string) => ui.en[`editor.chrome.${key}` as keyof typeof ui.en];

const day = (date: string, views: number, visitors: number) => ({ day: date, views, visitors });
const trafficDay = (date: string, views: number, missing: number) => ({ day: date, views, missing });
// Overall traffic, counted by the server. Counting began on 22 Dec, so the
// detailed history of the 20th and 21st has no overall counterpart.
function traffic(overrides: Record<string, unknown> = {}) {
  return {
    current: { views: 150, storyViews: 110, missing: 4 },
    previous: { views: 130, storyViews: 100, missing: 6 },
    daily: [
      trafficDay('2026-12-20', 0, 0), trafficDay('2026-12-21', 0, 0), trafficDay('2026-12-22', 30, 1), trafficDay('2026-12-23', 20, 0),
      trafficDay('2026-12-24', 40, 2), trafficDay('2026-12-25', 35, 1), trafficDay('2026-12-26', 25, 0),
    ],
    stories: [
      {
        translationKey: 'internal-traffic-key', views: 100,
        languages: [{ locale: 'en', path: '/en/trips/zurich/', views: 30 }, { locale: 'de', path: '/reisen/z%C3%BCrich/', views: 70 }],
      },
      { translationKey: 'bern-key', views: 10, languages: [{ locale: 'en', path: '/en/trips/bern/', views: 10 }] },
    ],
    journeys: [{ name: '/rundreisen/alps/', views: 20 }, { name: '/en/journeys/coast/', views: 60 }],
    destinations: [{ name: '/reiseziele/schweiz/', views: 90 }],
    languages: [{ name: 'en', views: 50 }, { name: 'de', views: 100 }],
    since: '2026-12-22',
    comparable: false,
    ...overrides,
  };
}
const noTraffic = () => traffic({
  current: { views: 0, storyViews: 0, missing: 0 }, previous: { views: 0, storyViews: 0, missing: 0 },
  daily: [], stories: [], journeys: [], destinations: [], languages: [], since: null,
});
function report(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    current: { views: 120, visitors: 62 },
    previous: { views: 100, visitors: 80 },
    daily: [
      day('2026-12-20', 10, 6), day('2026-12-21', 40, 20), day('2026-12-22', 0, 0), day('2026-12-23', 5, 3),
      day('2026-12-24', 30, 15), day('2026-12-25', 20, 10), day('2026-12-26', 15, 8),
    ],
    stories: [{
      translationKey: 'internal-key-never-shown', views: 90,
      languages: [
        { locale: 'en', path: '/en/trips/zurich/', views: 30 },
        { locale: 'de', path: '/reisen/z%C3%BCrich/', views: 60 },
      ],
    }],
    sources: [{ name: 'search', views: 70 }, { name: 'direct', views: 50 }],
    countries: [{ name: 'CH', views: 80 }, { name: 'unknown', views: 40 }],
    devices: [{ name: 'mobile', views: 90 }, { name: 'desktop', views: 30 }],
    broken: [{ path: '/old/', count: 4, lastSeen: '2026-12-25' }],
    traffic: traffic(),
    ...overrides,
  };
}
const noDetail = (overrides: Record<string, unknown> = {}) => report({
  current: { views: 0, visitors: 0 }, previous: { views: 0, visitors: 0 },
  daily: [], stories: [], sources: [], countries: [], devices: [], ...overrides,
});
const empty = (enabled: boolean) => noDetail({ enabled, broken: [], traffic: noTraffic() });

type Request = { url: string; method: string; body?: string; signal?: AbortSignal };
interface Options {
  search?: string;
  statistics?: (range: string, signal: AbortSignal | undefined, index: number) => Promise<Response> | Response;
  settings?: (body: string) => Promise<Response> | Response;
  auth?: () => Response;
}

async function settle() { for (let turn = 0; turn < 4; turn++) await nextTurn(); }

async function statisticsPage(options: Options = {}) {
  const dom = editorDocument(html.slice(html.indexOf('<body')));
  const document = Object.assign(dom.document, { documentElement: { lang: 'en' }, title: '' });
  const location = { pathname: '/admin/statistics.html', search: options.search ?? '', href: '' };
  const replaced: string[] = [];
  const requests: Request[] = [];
  let statisticsReads = 0;
  const context: Record<string, unknown> = {
    document, location, URLSearchParams, AbortController, setTimeout, clearTimeout, Intl,
    history: { replaceState: (_state: unknown, _title: string, url: string) => replaced.push(url) },
    EditorCopy: { en: copyOf('en'), de: copyOf('de') },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    fetch: async (url: string, init?: { method?: string; body?: string; signal?: AbortSignal }) => {
      requests.push({ url, method: init?.method ?? 'GET', body: init?.body, signal: init?.signal });
      if (url === '/auth/me') {
        return options.auth?.() ?? Response.json({ authenticated: true, userId: 'u1', username: 'admin', isAdmin: true, needsSetup: false });
      }
      if (url.startsWith('/api/statistics?range=')) {
        const range = url.slice(url.indexOf('=') + 1);
        return options.statistics ? options.statistics(range, init?.signal, statisticsReads++) : Response.json(report());
      }
      if (url === '/settings') return options.settings?.(init?.body ?? '') ?? Response.json({ analyticsEnabled: true });
      throw new Error('Unexpected request: ' + url);
    },
  };
  context.window = context;
  vm.createContext(context);
  for (const script of dom.scripts) {
    if (script.src === '/admin/editor-image-copy.js') continue;
    vm.runInContext(script.src ? readFileSync('public/' + script.src.slice('/admin/'.length), 'utf8') : script.text, context);
  }
  await settle();
  const get = (id: string): EditorElement => {
    const node = document.getElementById(id);
    if (!node) throw new Error('Missing #' + id);
    return node;
  };
  const rows = (id: string) => get(id).querySelectorAll('tr').map((row) => row.children.map((cell) => cell.textContent));
  const choose = async (range: string) => { get('statsRange').value = range; get('statsRange').fire('change'); await settle(); };
  return { document, location, requests, replaced, get, rows, choose, dom };
}

describe('Statistics helpers', () => {
  const view = (() => {
    const context: Record<string, unknown> = { Intl, AdminFormat: { date: (value: string) => value } };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(readFileSync('public/statistics.js', 'utf8'), context);
    return context.StatisticsView as {
      parse(raw: unknown): {
        stories: { views: number; languages: { path: string }[] }[]; daily: { day: string }[]; countries: { name: string }[];
        traffic: {
          stories: { views: number; languages: { path: string }[] }[]; journeys: { name: string }[]; languages: { name: string }[];
          since: string | null;
        };
      };
      coverage(parsed: unknown): { since: string | null; days: number; overall: number; detail: number; percent: string | null };
      changeText(current: number, previous: number, none: string): string;
      niceMax(max: number): number;
      share(views: number, total: number): { percent: number; text: string };
      labelStride(count: number): number;
      storyLabel(story: { languages: { path: string }[] }): string;
      countryName(code: string, locale: string, unknown: string): string;
    };
  })();

  it.each([
    [120, 100, '+20 (+20%)'], [62, 80, '\u221218 (\u221223%)'], [7, 0, '+7'], [100, 100, 'same'], [1001, 1000, '+1 (<1%)'],
  ])('compares %i with the previous %i', (current, previous, expected) => {
    expect(view.changeText(current, previous, 'same')).toBe(expected);
  });

  it.each([[0, 2], [3, 4], [9, 10], [37, 38], [120, 120], [121, 140]])('rounds the chart ceiling for %i up to an even %i', (max, expected) => {
    expect(view.niceMax(max)).toBe(expected);
    expect(view.niceMax(max) % 2).toBe(0);
  });

  it('shows a sub-percent share as <1% instead of rounding it away', () => {
    expect(view.share(1, 1000).text).toBe('<1%');
    expect(view.share(0, 1000).text).toBe('0%');
    expect(view.share(1, 0).text).toBe('0%');
  });

  it('thins axis labels with the number of days', () => {
    expect([7, 12, 30, 365].map((count) => view.labelStride(count))).toEqual([1, 2, 5, 31]);
  });

  it('keeps the busiest language leading each story and names it by a readable path', () => {
    const parsed = view.parse(report());
    expect(parsed.stories[0]!.languages.map((language) => language.path)).toEqual(['/reisen/z%C3%BCrich/', '/en/trips/zurich/']);
    expect(view.storyLabel(parsed.stories[0]!)).toBe('/reisen/zürich/');
    expect(JSON.stringify(parsed)).not.toContain('internal-key-never-shown');
  });

  it.each([
    ['a negative count', { current: { views: -1, visitors: 0 } }],
    ['a fractional count', { previous: { views: 1.5, visitors: 0 } }],
    ['a missing enabled flag', { enabled: undefined }],
    ['an unknown story language', { stories: [{ views: 1, languages: [{ locale: 'fr', path: '/x/', views: 1 }] }] }],
    ['a broken link without a date', { broken: [{ path: '/old/', count: 1 }] }],
    ['a report without overall traffic', { traffic: undefined }],
    ['a negative missing count', { traffic: traffic({ current: { views: 1, storyViews: 1, missing: -1 } }) }],
    ['overall traffic without story views', { traffic: traffic({ previous: { views: 1, missing: 0 } }) }],
    ['an overall day without a missing count', { traffic: traffic({ daily: [{ day: '2026-12-26', views: 1 }] }) }],
    ['an unknown overall story language', { traffic: traffic({ stories: [{ views: 1, languages: [{ locale: 'fr', path: '/x/', views: 1 }] }] }) }],
    ['an unnamed journey', { traffic: traffic({ journeys: [{ name: '', views: 1 }] }) }],
    ['a counting start that is not a day', { traffic: traffic({ since: 'yesterday' }) }],
    ['an undefined counting start', { traffic: traffic({ since: undefined }) }],
  ])('rejects %s instead of drawing a partial report', (_name, overrides) => {
    expect(() => view.parse(report(overrides))).toThrow('invalid_statistics');
  });

  it('orders overall rankings by views, leads each story with its busiest language and hides the story key', () => {
    const { traffic: overall } = view.parse(report());
    expect(overall.journeys.map((item) => item.name)).toEqual(['/en/journeys/coast/', '/rundreisen/alps/']);
    expect(overall.languages.map((item) => item.name)).toEqual(['de', 'en']);
    expect(overall.stories[0]!.languages.map((language) => language.path)).toEqual(['/reisen/z%C3%BCrich/', '/en/trips/zurich/']);
    expect(overall.since).toBe('2026-12-22');
    expect(JSON.stringify(overall)).not.toContain('internal-traffic-key');
  });

  describe('coverage of the detailed history', () => {
    const coverage = (overrides: Record<string, unknown>) => view.coverage(view.parse(report(overrides)));

    it('compares matching days from the first server count on, never the days before it', () => {
      // Detail of the 20th and 21st (50 views) is excluded; 22nd to 26th is 70 of 150.
      expect(coverage({})).toEqual({ since: '2026-12-22', days: 5, overall: 150, detail: 70, percent: '47%' });
    });

    it('skips a day only one side reports instead of dividing mismatched windows', () => {
      const detail = [day('2026-12-22', 0, 0), day('2026-12-24', 30, 15), day('2026-12-26', 15, 8)];
      expect(coverage({ daily: detail })).toMatchObject({ days: 3, overall: 95, detail: 45 });
    });

    it('is unavailable without a denominator: no counting start, no overall views, no matching day', () => {
      expect(coverage({ traffic: noTraffic() })).toMatchObject({ since: null, percent: null });
      expect(coverage({ traffic: traffic({ daily: traffic().daily.map((item) => ({ ...item, views: 0 })) }) })).toMatchObject({ overall: 0, percent: null });
      expect(coverage({ traffic: traffic({ since: '2027-01-01' }) })).toMatchObject({ days: 0, percent: null });
      expect(coverage({ daily: [] })).toMatchObject({ days: 0, percent: null });
    });

    it('may pass 100% because the two counts follow different rules, and keeps a trace as <1%', () => {
      expect(coverage({ daily: [day('2026-12-22', 300, 100)] })).toMatchObject({ detail: 300, overall: 30, percent: '1000%' });
      expect(coverage({ daily: [day('2026-12-22', 0, 0)], traffic: traffic({ daily: [trafficDay('2026-12-22', 1000, 0)] }) })).toMatchObject({ percent: '0%' });
      expect(coverage({ daily: [day('2026-12-22', 1, 1)], traffic: traffic({ daily: [trafficDay('2026-12-22', 1000, 0)] }) })).toMatchObject({ percent: '<1%' });
    });
  });

  it('names countries in the page language and leaves unknown codes visible', () => {
    expect(view.countryName('CH', 'en', 'Unknown')).toBe('Switzerland');
    expect(view.countryName('CH', 'de', 'Unbekannt')).toBe('Schweiz');
    expect(view.countryName('unknown', 'de', 'Unbekannt')).toBe('Unbekannt');
    expect(view.countryName('x', 'en', 'Unknown')).toBe('X');
  });
});

describe('Statistics page', () => {
  it('compares the period with the previous one and labels multi-day visitors as daily visitors, summed', async () => {
    const h = await statisticsPage();
    expect(h.requests.filter((request) => request.url.startsWith('/api/')).map((request) => request.url)).toEqual(['/api/statistics?range=7d']);
    expect(h.get('statsTitle').textContent).toBe(en('statisticsTitle'));
    const [head, current, previous, change] = h.rows('statsOverview');
    expect(head!.join('|')).toContain('daily visitors, summed');
    expect(current).toEqual([en('statisticsRange7d'), '120', '62']);
    expect(previous).toEqual([en('statisticsPrevious7d'), '100', '80']);
    expect(change).toEqual([en('statisticsChange'), '+20 (+20%)', '\u221218 (\u221223%)']);
    expect(h.get('statsStatus').textContent).toBe(`Showing statistics for ${en('statisticsRange7d')}.`);
    expect(h.get('statsReport').getAttribute('aria-busy')).toBe('false');
    expect(h.get('statsSkeleton').hidden).toBe(true);
    expect(h.get('statsCsv').getAttribute('href')).toBe('/api/statistics.csv?range=7d');
  });

  it('draws one labelled bar per day, with every value also in a table', async () => {
    const h = await statisticsPage();
    const chart = h.get('statsChart');
    expect(chart.getAttribute('role')).toBe('img');
    expect(chart.getAttribute('aria-label')).toContain('120 views in total');
    expect(chart.getAttribute('aria-label')).toContain('peak 40 (21 Dec 2026)');
    const columns = chart.querySelectorAll('.stats-col');
    expect(columns).toHaveLength(7);
    expect(columns[1]!.title).toBe('21 Dec 2026: 40 views, 20 visitors');
    expect(columns[1]!.querySelector('.stats-col__views')!.style.height).toBe('max(2px, 100%)');
    expect(columns[2]!.querySelector('.stats-col__views')!.style.height).toBe('0');
    expect(h.get('statsLegend').textContent).toBe(`${en('statisticsViews')}${en('statisticsVisitors')}`);
    expect(h.rows('statsDaily').slice(1).map((row) => row.join('|'))).toContain('21 Dec 2026|40|20');
    expect(h.get('statsDailyScroll').getAttribute('tabindex')).toBe('0');
  });

  it('keeps the CSV and report on a known period when given an invalid range', async () => {
    const h = await statisticsPage({ search: '?range=12m%26extra%3D1' });
    expect(h.get('statsCsv').getAttribute('href')).toBe('/api/statistics.csv?range=7d');
    await h.choose('30d');
    await h.choose('invalid');
    expect(h.get('statsCsv').getAttribute('href')).toBe('/api/statistics.csv?range=30d');
    expect(h.requests.at(-1)?.url).toBe('/api/statistics?range=30d');
  });

  it('keeps a year of days daily: one bar each, dense, in a keyboard-scrollable region', async () => {
    const start = Date.UTC(2026, 0, 1);
    const daily = Array.from({ length: 365 }, (_, index) => day(new Date(start + index * 86_400_000).toISOString().slice(0, 10), index % 7, index % 3));
    const h = await statisticsPage({ search: '?range=12m', statistics: () => Response.json(report({ daily })) });
    expect(h.get('statsRange').value).toBe('12m');
    expect(h.requests.map((request) => request.url)).toContain('/api/statistics?range=12m');
    expect(h.get('statsChart').querySelectorAll('.stats-col')).toHaveLength(365);
    expect(h.get('statsChart').classList.contains('is-dense')).toBe(true);
    expect(h.get('statsChart').style.minWidth).toBe('1460px');
    expect(h.get('statsChartScroll').getAttribute('role')).toBe('region');
    expect(h.get('statsChartScroll').getAttribute('tabindex')).toBe('0');
    expect(h.get('statsChart').querySelectorAll('.stats-tick').filter((tick) => tick.textContent !== '').length).toBeLessThanOrEqual(31);
    expect(h.get('statsChartHeading').textContent).toBe(en('statisticsChartDaily'));
    expect(h.get('statsChart').getAttribute('aria-label')).not.toContain('month');
    expect(h.get('statsOverview').textContent).toContain(en('statisticsRange12m'));
  });

  it('shows the latest selected period when answers arrive out of order, and cancels the older read', async () => {
    const reads: { range: string; signal: AbortSignal | undefined; answer: PromiseWithResolvers<Response> }[] = [];
    const h = await statisticsPage({ statistics: (range, signal) => {
      const read = { range, signal, answer: Promise.withResolvers<Response>() };
      reads.push(read);
      return read.answer.promise;
    } });
    expect(h.get('statsSkeleton').hidden).toBe(false);
    expect(h.get('statsReport').hidden).toBe(true);
    reads[0]!.answer.resolve(Response.json(report()));
    await settle();
    await h.choose('30d');
    await h.choose('12m');
    expect(reads.map((read) => read.range)).toEqual(['7d', '30d', '12m']);
    expect(reads[1]!.signal!.aborted).toBe(true);
    reads[2]!.answer.resolve(Response.json(report({ current: { views: 999, visitors: 5 } })));
    await settle();
    reads[1]!.answer.resolve(Response.json(report({ current: { views: 1, visitors: 1 } })));
    await settle();
    expect(h.rows('statsOverview')[1]).toEqual([en('statisticsRange12m'), '999', '5']);
    expect(h.get('statsRange').value).toBe('12m');
    expect(h.get('statsCsv').getAttribute('href')).toBe('/api/statistics.csv?range=12m');
    expect(h.replaced).toEqual(['/admin/statistics.html?range=30d', '/admin/statistics.html?range=12m']);
  });

  it('names a failed read, drops figures of another period, and recovers with Retry', async () => {
    let failing = false;
    const h = await statisticsPage({ statistics: () => (failing ? Response.json({ error: 'x' }, { status: 500 }) : Response.json(report())) });
    failing = true;
    await h.choose('30d');
    expect(h.get('statsError').hidden).toBe(false);
    expect(h.get('statsError').getAttribute('role')).toBe('alert');
    expect(h.get('statsErrorText').textContent).toBe(en('statisticsError'));
    expect(h.get('statsReport').hidden).toBe(true);
    expect(h.get('statsStatus').textContent).toBe('');
    failing = false;
    h.get('statsRetry').click();
    await settle();
    expect(h.get('statsError').hidden).toBe(true);
    expect(h.rows('statsOverview')[1]![0]).toBe(en('statisticsRange30d'));
  });

  it('treats a malformed report as unavailable', async () => {
    const h = await statisticsPage({ statistics: () => Response.json({ enabled: true, current: { views: 'many' } }) });
    expect(h.get('statsError').hidden).toBe(false);
    expect(h.get('statsReport').hidden).toBe(true);
  });

  it('redirects an expired session to sign-in and keeps the period for the return', async () => {
    const h = await statisticsPage({ search: '?range=30d', statistics: () => Response.json({}, { status: 401 }) });
    expect(h.location.href).toBe('/login?next=' + encodeURIComponent('/admin/statistics.html?range=30d'));
  });

  it('paints reader-controlled strings as text and never shows a story key', async () => {
    const hostile = '/<img src=x onerror=alert(1)>/';
    const h = await statisticsPage({ statistics: () => Response.json(report({
      stories: [{ translationKey: 'internal-key-never-shown', views: 3, languages: [{ locale: 'de', path: hostile, views: 3 }] }],
      broken: [{ path: '/<script>x()</script>', count: 2, lastSeen: '2026-12-25' }],
      sources: [{ name: '<b>other</b>', views: 1 }],
    })) });
    expect(h.document.querySelector('img')).toBeNull();
    expect(h.document.querySelector('b')).toBeNull();
    expect(h.get('statsStories').textContent).toContain(hostile);
    expect(h.get('statsReport').textContent).not.toContain('internal-key-never-shown');
    expect(h.get('statsBroken').textContent).toContain('/<script>x()</script>');
  });

  it('combines German and English into one story named by its readable path, expandable by language', async () => {
    const h = await statisticsPage();
    const rows = h.get('statsStories').querySelectorAll('tr');
    expect(rows).toHaveLength(4); // header, story, DE, EN
    const story = rows[1]!;
    const toggle = story.querySelector('button')!;
    expect(toggle.textContent).toContain('/reisen/zürich/');
    expect(toggle.textContent).toContain('DE · EN');
    expect(story.children[1]!.textContent).toBe('90');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(rows[2]!.hidden).toBe(true);
    expect(rows[3]!.hidden).toBe(true);
    expect(toggle.getAttribute('aria-controls')).toBe(`${rows[2]!.id} ${rows[3]!.id}`);
    toggle.click();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(rows[2]!.hidden).toBe(false);
    expect(rows[2]!.textContent).toContain('/reisen/zürich/');
    expect(rows[2]!.children[1]!.textContent).toBe('60');
    expect(rows[3]!.textContent).toContain('/en/trips/zurich/');
    toggle.click();
    expect(rows[2]!.hidden).toBe(true);
  });

  it('groups sources and devices in words, countries by name, and lists broken links with count and date', async () => {
    const h = await statisticsPage();
    expect(h.rows('statsSources').slice(1).map((row) => row.slice(0, 2).join('|'))).toEqual([`${en('statisticsSourceSearch')}|70`, `${en('statisticsSourceDirect')}|50`]);
    expect(h.rows('statsDevices').slice(1).map((row) => row.slice(0, 2).join('|'))).toEqual([`${en('statisticsDeviceMobile')}|90`, `${en('statisticsDeviceDesktop')}|30`]);
    expect(h.rows('statsCountries').slice(1).map((row) => row.slice(0, 2).join('|'))).toEqual(['Switzerland|80', `${en('statisticsCountryUnknown')}|40`]);
    expect(h.rows('statsSources')[1]![2]).toBe('58%');
    expect(h.rows('statsBroken')[1]).toEqual(['/old/', '4', '25 Dec 2026']);
    expect(h.get('statsBrokenSection').hidden).toBe(false);
  });

  it('keeps a long ranking short behind one Show all toggle', async () => {
    const countries = Array.from({ length: 12 }, (_, index) => ({ name: ['CH', 'DE', 'AT', 'FR', 'IT', 'ES', 'NL', 'BE', 'SE', 'NO', 'DK', 'FI'][index]!, views: 20 - index }));
    const h = await statisticsPage({ statistics: () => Response.json(report({ countries })) });
    const body = () => h.get('statsCountries').querySelectorAll('tr').slice(1);
    const more = h.get('statsCountries').querySelector('button')!;
    expect(body().filter((row) => !row.hidden)).toHaveLength(8);
    expect(more.textContent).toBe('Show all 12');
    more.click();
    expect(body().filter((row) => !row.hidden)).toHaveLength(12);
    expect(more.textContent).toBe(en('statisticsShowFewer'));
    expect(more.getAttribute('aria-expanded')).toBe('true');
    more.click();
    expect(body().filter((row) => !row.hidden)).toHaveLength(8);
  });

  it('closes an expanded story when Show fewer hides its row', async () => {
    const stories = Array.from({ length: 12 }, (_, index) => ({
      translationKey: `k${index}`, views: 100 - index,
      languages: [{ locale: 'de', path: `/a${index}/`, views: 60 }, { locale: 'en', path: `/en/a${index}/`, views: 40 }],
    }));
    const h = await statisticsPage({ statistics: () => Response.json(report({ stories })) });
    const root = h.get('statsStories');
    const more = root.querySelector('.stats-more')!;
    more.click();
    const last = root.querySelectorAll('.stats-toggle')[11]!;
    last.click();
    expect(last.getAttribute('aria-expanded')).toBe('true');
    more.click();
    expect(last.getAttribute('aria-expanded')).toBe('false');
    expect(root.querySelectorAll('tr').filter((row) => !row.hidden && row.classList.contains('stats-lang'))).toHaveLength(0);
  });

  it('shows an empty period as a sentence, and still lists broken links', async () => {
    const h = await statisticsPage({ statistics: () => Response.json(noDetail({ traffic: noTraffic() })) });
    expect(h.get('statsReport').hidden).toBe(true);
    expect(h.get('statsTraffic').hidden).toBe(true);
    expect(h.get('statsEmpty').hidden).toBe(false);
    expect(h.get('statsEmpty').textContent).toBe(en('statisticsEmpty'));
    expect(h.get('statsDetailEmpty').hidden).toBe(true);
    expect(h.get('statsCoverage').hidden).toBe(true);
    expect(h.get('statsBrokenSection').hidden).toBe(false);
  });
});

describe('Statistics tracking setting', () => {
  it('offers to turn tracking on when it is off, and says so in the empty state', async () => {
    const h = await statisticsPage({ statistics: () => Response.json(empty(false)) });
    expect(h.get('statsTracking').hidden).toBe(false);
    expect(h.get('statsTracking').className).toContain('notice-info');
    expect(h.get('statsTrackingState').textContent).toBe(en('statisticsTrackingOff'));
    expect(h.get('statsTrackingToggle').textContent).toBe(en('statisticsTrackingTurnOn'));
    expect(h.get('statsEmpty').textContent).toBe(en('statisticsEmptyOff'));
    expect(h.get('statsBroken').textContent).toBe(en('statisticsBrokenEmpty'));
  });

  it('saves the opposite value, reflects the saved state, and keeps focus on the button', async () => {
    const h = await statisticsPage({
      statistics: () => Response.json(empty(false)),
      settings: (body) => Response.json({ analyticsEnabled: JSON.parse(body).analyticsEnabled }),
    });
    const button = h.get('statsTrackingToggle');
    button.focus();
    button.click();
    expect(button.disabled).toBe(true);
    expect(h.get('statsTrackingOut').textContent).toBe(en('statisticsTrackingSaving'));
    await settle();
    expect(h.requests.filter((request) => request.url === '/settings').map((request) => [request.method, request.body]))
      .toEqual([['POST', '{"analyticsEnabled":true}']]);
    expect(button.disabled).toBe(false);
    expect(h.document.activeElement).toBe(button);
    expect(h.get('statsTrackingState').textContent).toBe(en('statisticsTrackingOn'));
    expect(h.get('statsTracking').className).not.toContain('notice-info');
    expect(button.textContent).toBe(en('statisticsTrackingTurnOff'));
    expect(h.get('statsTrackingOut').textContent).toBe(en('statisticsTrackingSavedOn'));
    expect(h.get('statsEmpty').textContent).toBe(en('statisticsEmpty'));
    button.click();
    await settle();
    expect(h.requests.filter((request) => request.url === '/settings').map((request) => request.body).pop()).toBe('{"analyticsEnabled":false}');
    expect(h.get('statsTrackingOut').textContent).toBe(en('statisticsTrackingSavedOff'));
  });

  it.each([['an error status', () => Response.json({ error: 'x' }, { status: 500 })], ['a reply without the setting', () => Response.json({})]])(
    'keeps the shown state and names the failure after %s', async (_name, settings) => {
      const h = await statisticsPage({ settings });
      h.get('statsTrackingToggle').click();
      await settle();
      expect(h.get('statsTrackingOut').textContent).toBe(en('statisticsTrackingFailed'));
      expect(h.get('statsTrackingState').textContent).toBe(en('statisticsTrackingOn'));
      expect(h.get('statsTrackingToggle').disabled).toBe(false);
    });

  it('does not let a report that was read before the change undo it', async () => {
    const reads: PromiseWithResolvers<Response>[] = [];
    const h = await statisticsPage({
      statistics: (_range, _signal, index) => {
        if (index === 0) return Response.json(report({ enabled: false }));
        const read = Promise.withResolvers<Response>();
        reads.push(read);
        return read.promise;
      },
      settings: () => Response.json({ analyticsEnabled: true }),
    });
    await h.choose('30d');
    h.get('statsTrackingToggle').click();
    await settle();
    expect(h.get('statsTrackingState').textContent).toBe(en('statisticsTrackingOn'));
    reads[0]!.resolve(Response.json(report({ enabled: false })));
    await settle();
    expect(h.get('statsTrackingState').textContent).toBe(en('statisticsTrackingOn'));
    expect(h.get('statsTrackingToggle').textContent).toBe(en('statisticsTrackingTurnOff'));
  });
});

describe('Overall traffic and detailed history', () => {
  const views = en('statisticsViews');

  it('compares overall traffic with the previous period, separately from the detailed comparison', async () => {
    const h = await statisticsPage({ statistics: () => Response.json(report({
      traffic: traffic({ since: '2026-12-01', comparable: true }),
    })) });
    expect(h.get('statsTraffic').hidden).toBe(false);
    expect(h.get('statsTrafficHeading').textContent).toBe(en('statisticsTrafficHeading'));
    expect(h.get('statsTrafficHelp').textContent).toBe(en('statisticsTrafficHelp'));
    const [head, current, previous, change] = h.rows('statsTrafficOverview');
    expect(head!.slice(1)).toEqual([views, en('statisticsTrafficStoryViews'), `${en('statisticsTrafficMissing')} ${en('statisticsTrafficMissingNote')}`]);
    expect(current).toEqual([en('statisticsRange7d'), '150', '110', '4']);
    expect(previous).toEqual([en('statisticsPrevious7d'), '130', '100', '6']);
    expect(change).toEqual([en('statisticsChange'), '+20 (+15%)', '+10 (+10%)', '\u22122 (\u221233%)']);
    // The detailed comparison keeps its own figures; nothing is added across the two.
    expect(h.rows('statsOverview')[1]).toEqual([en('statisticsRange7d'), '120', '62']);
    expect(h.get('statsTraffic').textContent).not.toContain('Visitors');
    expect(h.get('statsTraffic').textContent).not.toContain('/old/');
  });

  it('draws overall views per day with missing pages in the table, not in the views', async () => {
    const h = await statisticsPage();
    expect(h.get('statsTrafficSince').textContent).toBe('Counted since 22 Dec 2026. Earlier days show no overall figures.');
    expect(h.rows('statsTrafficOverview')).toHaveLength(2);
    const chart = h.get('statsTrafficChart');
    expect(chart.getAttribute('role')).toBe('img');
    expect(chart.getAttribute('aria-label')).toContain('150 views in total');
    expect(chart.getAttribute('aria-label')).toContain('peak 40 (24 Dec 2026)');
    const columns = chart.querySelectorAll('.stats-col');
    expect(columns).toHaveLength(5);
    expect(columns[2]!.title).toBe('24 Dec 2026: 40 views, 2 missing pages');
    expect(columns[2]!.querySelectorAll('span')).toHaveLength(1);
    expect(h.get('statsTrafficLegend').textContent).toBe(views);
    const table = h.rows('statsTrafficDaily');
    expect(table[0]).toEqual([en('statisticsColDate'), views, en('statisticsTrafficMissing')]);
    expect(table.slice(1).map((row) => row.join('|'))).toContain('24 Dec 2026|40|2');
    expect(h.get('statsTrafficDailyScroll').getAttribute('tabindex')).toBe('0');
    // The detailed chart is still its own picture.
    expect(h.get('statsChart').querySelectorAll('.stats-col')).toHaveLength(7);
    expect(h.get('statsChart').getAttribute('aria-label')).toContain('120 views in total');
  });

  it('ranks overall stories by language, and languages, journeys and destinations by views', async () => {
    const h = await statisticsPage();
    const stories = h.get('statsTrafficStories').querySelectorAll('tr');
    expect(stories).toHaveLength(5); // header, story, DE, EN, a one-language story
    const toggle = stories[1]!.querySelector('button')!;
    expect(toggle.textContent).toContain('/reisen/zürich/');
    expect(toggle.textContent).toContain('DE · EN');
    expect(stories[1]!.children[1]!.textContent).toBe('100');
    expect(toggle.getAttribute('aria-controls')).toBe(`${stories[2]!.id} ${stories[3]!.id}`);
    expect(stories[2]!.hidden).toBe(true);
    toggle.click();
    expect(stories[2]!.hidden).toBe(false);
    expect(stories[2]!.children[1]!.textContent).toBe('70');
    expect(stories[4]!.textContent).toContain('/en/trips/bern/');
    // The detailed story list is a different table with its own, unrelated row ids.
    const ids = [...stories, ...h.get('statsStories').querySelectorAll('tr')].map((row) => row.id).filter(Boolean);
    expect(new Set(ids).size).toBe(ids.length);
    expect(h.get('statsTraffic').textContent).not.toContain('internal-traffic-key');

    const pairs = (id: string) => h.rows(id).slice(1).map((row) => row.slice(0, 2).join('|'));
    expect(pairs('statsTrafficLanguages')).toEqual([`${en('statisticsLanguageDe')}|100`, `${en('statisticsLanguageEn')}|50`]);
    expect(h.rows('statsTrafficLanguages')[1]![2]).toBe('67%');
    expect(pairs('statsTrafficJourneys')).toEqual(['/en/journeys/coast/|60', '/rundreisen/alps/|20']);
    expect(pairs('statsTrafficDestinations')).toEqual(['/reiseziele/schweiz/|90']);
    expect(h.get('statsTrafficLanguagesHeading').textContent).toBe(en('statisticsTrafficLanguages'));
    expect(h.get('statsTrafficJourneysHeading').textContent).toBe(en('statisticsTrafficJourneys'));
    expect(h.get('statsTrafficDestinationsHeading').textContent).toBe(en('statisticsTrafficDestinations'));
  });

  it('labels the detailed part as historical and not necessarily opted in, and not part of the overall figures', async () => {
    const h = await statisticsPage();
    expect(h.get('statsDetailHeading').textContent).toBe(en('statisticsDetailHeading'));
    expect(h.get('statsDetailHelp').textContent).toContain('not necessarily opted in');
    expect(h.get('statsDetailHelp').textContent).toContain('not part of the overall traffic');
    expect(h.get('statsDetail').hidden).toBe(false);
    expect(h.get('statsReport').hidden).toBe(false);
    expect(h.get('statsBrokenSection').hidden).toBe(false);
  });

  it('explains coverage as an approximate comparison on matching days, never as an acceptance rate', async () => {
    const h = await statisticsPage();
    const note = h.get('statsCoverage');
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain('holds 70 of 150 overall views since 22 Dec 2026: about 47%.');
    expect(note.textContent).toContain('Only days with both figures are compared.');
    expect(note.textContent).toContain('can exceed 100%');
    expect(note.textContent).not.toMatch(/accept(ance)? rate|consent rate|opt-in rate/i);
  });

  it('shows coverage as unavailable when there is no overall count to compare with', async () => {
    const h = await statisticsPage({ statistics: () => Response.json(report({ traffic: noTraffic() })) });
    expect(h.get('statsTraffic').hidden).toBe(true);
    expect(h.get('statsReport').hidden).toBe(false);
    expect(h.get('statsEmpty').hidden).toBe(true);
    expect(h.get('statsDetailEmpty').hidden).toBe(true);
    expect(h.get('statsCoverage').hidden).toBe(false);
    expect(h.get('statsCoverage').textContent).toBe(en('statisticsCoverageUnavailable'));
  });

  it('keeps overall traffic when the detailed history is empty, with a zero coverage rather than a hidden page', async () => {
    const zeroFilled = traffic().daily.map((item) => day(item.day, 0, 0));
    const h = await statisticsPage({ statistics: () => Response.json(noDetail({ daily: zeroFilled })) });
    expect(h.get('statsTraffic').hidden).toBe(false);
    expect(h.get('statsReport').hidden).toBe(true);
    expect(h.get('statsEmpty').hidden).toBe(true);
    expect(h.get('statsDetailEmpty').hidden).toBe(false);
    expect(h.get('statsDetailEmpty').textContent).toBe(en('statisticsDetailEmpty'));
    expect(h.get('statsCoverage').textContent).toContain('holds 0 of 150 overall views since 22 Dec 2026: about 0%.');
    expect(h.get('statsBrokenSection').hidden).toBe(false);
  });

  it('counts a period that only has missing pages as overall traffic, without naming a path', async () => {
    const only = traffic({
      current: { views: 0, storyViews: 0, missing: 3 }, previous: { views: 0, storyViews: 0, missing: 0 },
      daily: [trafficDay('2026-12-26', 0, 3)], stories: [], journeys: [], destinations: [], languages: [], since: '2026-12-26',
    });
    const h = await statisticsPage({ statistics: () => Response.json(noDetail({ broken: [], traffic: only })) });
    expect(h.get('statsEmpty').hidden).toBe(true);
    expect(h.rows('statsTrafficOverview')[1]).toEqual([en('statisticsRange7d'), '0', '0', '3']);
    expect(h.get('statsTrafficStories').textContent).toBe(en('statisticsStoriesEmpty'));
    expect(h.get('statsTrafficJourneys').textContent).toBe(en('statisticsNone'));
    expect(h.get('statsCoverage').textContent).toBe(en('statisticsCoverageUnavailable'));
  });

  it('paints overall paths and language names as text', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const h = await statisticsPage({ statistics: () => Response.json(report({ traffic: traffic({
      journeys: [{ name: hostile, views: 2 }], destinations: [{ name: '/<script>x()</script>', views: 1 }],
      languages: [{ name: '<b>fr</b>', views: 1 }],
      stories: [{ translationKey: 'k', views: 1, languages: [{ locale: 'en', path: '/<i>x</i>/', views: 1 }] }],
    }) })) });
    expect(h.document.querySelector('img')).toBeNull();
    expect(h.document.querySelector('b')).toBeNull();
    expect(h.document.querySelector('i')).toBeNull();
    expect(h.get('statsTrafficJourneys').textContent).toContain(hostile);
    expect(h.get('statsTrafficDestinations').textContent).toContain('/<script>x()</script>');
    expect(h.get('statsTrafficLanguages').textContent).toContain('<b>fr</b>');
    expect(h.get('statsTrafficStories').textContent).toContain('/<i>x</i>/');
  });

  it('drops both parts when the next period cannot be read', async () => {
    let failing = false;
    const h = await statisticsPage({ statistics: () => (failing ? Response.json({ error: 'x' }, { status: 500 }) : Response.json(report())) });
    failing = true;
    await h.choose('30d');
    for (const id of ['statsTraffic', 'statsDetail', 'statsReport', 'statsEmpty']) expect(h.get(id).hidden).toBe(true);
    failing = false;
    h.get('statsRetry').click();
    await settle();
    expect(h.get('statsTraffic').hidden).toBe(false);
    expect(h.rows('statsTrafficOverview')[1]![0]).toBe(en('statisticsRange30d'));
  });
});
