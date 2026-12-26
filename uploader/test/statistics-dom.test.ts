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
    ...overrides,
  };
}
const empty = (enabled: boolean) => report({
  enabled, current: { views: 0, visitors: 0 }, previous: { views: 0, visitors: 0 },
  daily: [], stories: [], sources: [], countries: [], devices: [], broken: [],
});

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
      parse(raw: unknown): { stories: { views: number; languages: { path: string }[] }[]; daily: { day: string }[]; countries: { name: string }[] };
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
  ])('rejects %s instead of drawing a partial report', (_name, overrides) => {
    expect(() => view.parse(report(overrides))).toThrow('invalid_statistics');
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
    const h = await statisticsPage({ statistics: () => Response.json(report({
      current: { views: 0, visitors: 0 }, previous: { views: 0, visitors: 0 }, daily: [], stories: [], sources: [], countries: [], devices: [],
    })) });
    expect(h.get('statsReport').hidden).toBe(true);
    expect(h.get('statsEmpty').hidden).toBe(false);
    expect(h.get('statsEmpty').textContent).toBe(en('statisticsEmpty'));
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
