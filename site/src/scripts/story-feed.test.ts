// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { enhanceFeed } from './story-feed';

function mount() {
  document.body.innerHTML = `<main>${[2, 3, 3, 2].map(n => `<div data-batch>${'<a href="/story/">Story</a>'.repeat(n)}</div>`).join('')}
    <div hidden data-feed-controls><button>More</button><span role="status" data-message="Added {count}"></span></div></main><footer><a href="/about/">About</a></footer>`;
  enhanceFeed(document.querySelector('main')!);
  return document.querySelector('button')!;
}
const visible = () => document.querySelectorAll('[data-batch]:not([hidden]) a');
afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, '');
  document.body.replaceChildren();
});

it('keeps the entire list visible when observation is unavailable', () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  expect(mount().parentElement?.hidden).toBe(true);
  expect(visible()).toHaveLength(10);
});

it('reveals the next batch on demand and restores the same depth on return', () => {
  let intersect: () => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      intersect = () => callback([{ isIntersecting: true }]);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  const button = mount();
  expect(visible()).toHaveLength(2);
  document.querySelector<HTMLElement>('footer a')!.focus();
  intersect!();
  expect(visible()).toHaveLength(2);
  button.focus();
  button.click();
  expect(visible()).toHaveLength(5);
  expect(document.querySelector('[role=status]')?.textContent).toBe('Added 3');
  expect(document.activeElement).toBe(visible()[2]);
  const restored = mount();
  expect(visible()).toHaveLength(5);
  intersect!();
  expect(visible()).toHaveLength(8);
  expect(document.querySelector('[role=status]')?.textContent).toBe('Added 6');
  intersect!();
  expect(visible()).toHaveLength(10);
  expect(restored.hidden).toBe(true);
  expect(document.querySelector('[role=status]')?.textContent).toBe('Added 8');
});
