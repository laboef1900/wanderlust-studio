import { readFileSync } from 'node:fs';
import { Window } from 'happy-dom';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { BEACON } from '../src/analytics-beacon.js';

const consent = readFileSync(new URL('../../site/public/statistics-consent.js', import.meta.url), 'utf8');
const key = 'wanderlust.statistics.v1';

function visit({ path = '/story/', missing = false, search = '', dnt = '0', gpc = false, hidden = false,
  choice = 'allow', expires = Date.now() + 60000, enabled = true } = {}) {
  const send = vi.fn<(url: string, body: string) => void>();
  const dom = new Window();
  dom.document.body.innerHTML = `<li hidden data-statistics-settings><button></button></li>
    <aside hidden id="statistics-consent"><button data-dismiss></button><p hidden data-storage-error></p>
    <button data-choice="decline"></button><button data-choice="allow"></button></aside>`;
  const localStorage = dom.localStorage;
  if (choice) localStorage.setItem(key, JSON.stringify({ choice, expires }));
  const document = Object.assign(new EventTarget(), {
    querySelector: dom.document.querySelector.bind(dom.document),
    currentScript: { dataset: missing ? { missing: '1' } : {} },
    referrer: 'https://example.org:3040/private?email=reader#fragment', hidden, prerendering: hidden,
  });
  const window = new EventTarget();
  runInNewContext(consent + (enabled ? BEACON : ''), {
    localStorage,
    URL, URLSearchParams, window, document, addEventListener: window.addEventListener.bind(window),
    location: { pathname: path, search }, navigator: { sendBeacon: send, doNotTrack: dnt, globalPrivacyControl: gpc },
  });
  const click = (selector: string) => dom.document.querySelector(selector)!.dispatchEvent(new dom.Event('click'));
  const panel = dom.document.querySelector('aside')!;
  return { document, send, panel, localStorage, click };
}

describe('static journal beacon', () => {
  it('waits for consent, supports withdrawal and never counts the same page twice', () => {
    const v = visit({ choice: '' });
    expect(v.panel.hidden).toBe(false);
    expect(v.send).not.toHaveBeenCalled();
    v.click('[data-dismiss]');
    expect(v.localStorage.getItem(key)).toBeNull();
    v.click('li button');
    v.click('[data-choice=decline]');
    expect(v.send).not.toHaveBeenCalled();
    v.click('li button');
    v.click('[data-choice=allow]');
    expect(v.send).toHaveBeenCalledTimes(1);
    v.click('li button');
    v.click('[data-choice=decline]');
    expect(JSON.parse(v.localStorage.getItem(key)!).choice).toBe('decline');
    expect(v.send).toHaveBeenCalledTimes(1);
  });

  it.each([{ choice: 'decline' }, { enabled: false }, { dnt: '1' }, { gpc: true }])('stays silent for %j', options => {
    const v = visit(options);
    expect(v.panel.hidden).toBe(true);
    expect(v.send).not.toHaveBeenCalled();
  });

  it('asks again instead of counting an expired opt-in', () => {
    const v = visit({ expires: 1 });
    expect(v.panel.hidden).toBe(false);
    expect(v.send).not.toHaveBeenCalled();
  });
  it('sends only the public path, hostname and explicit campaign fields once, under 1 KB', () => {
    expect(Buffer.byteLength(BEACON)).toBeLessThan(1000);
    const { document, send } = visit({ search: '?private=omit&utm_medium=social&utm_campaign=New+York&utm_source=instagram&utm_term=omit' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(send).toHaveBeenCalledTimes(1);
    const [url, body] = send.mock.calls[0]!;
    expect(url).toBe('/api/analytics');
    expect(JSON.parse(body)).toEqual({ path: '/story/', referrer: 'example.org', utm_source: 'instagram', utm_medium: 'social', utm_campaign: 'New York' });
  });

  it('counts a prerendered 404 only when displayed, under the requested path', () => {
    const { document, send } = visit({ missing: true, hidden: true, path: '/old-link', search: '?token=omit' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(send).not.toHaveBeenCalled();
    document.hidden = document.prerendering = false;
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toBe('/api/analytics/404');
    expect(JSON.parse(send.mock.calls[0]![1]).path).toBe('/old-link');
  });

  it.each([{ path: '/admin' }, { path: '/admin/editor.html' }, { path: '/posts/tk/preview' },
    { path: '/pages/about/preview' }, { search: '?preview=1' }, { dnt: '1' }, { dnt: 'yes' }, { gpc: true }])('never sends for %j', options => {
    expect(visit(options).send).not.toHaveBeenCalled();
  });
});
