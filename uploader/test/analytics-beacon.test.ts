import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { BEACON } from '../src/analytics-beacon.js';

function visit({ path = '/story/', missing = false, search = '', dnt = '0', gpc = false, hidden = false } = {}) {
  const send = vi.fn<(url: string, body: string) => void>();
  const document = Object.assign(new EventTarget(), {
    currentScript: { dataset: missing ? { missing: '1' } : {} },
    referrer: 'https://example.org:3040/private?email=reader#fragment', hidden, prerendering: hidden,
  });
  const window = new EventTarget();
  runInNewContext(BEACON, {
    URL, URLSearchParams, window, document, addEventListener: window.addEventListener.bind(window),
    location: { pathname: path, search }, navigator: { sendBeacon: send, doNotTrack: dnt, globalPrivacyControl: gpc },
  });
  return { document, send };
}

describe('static journal beacon', () => {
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
