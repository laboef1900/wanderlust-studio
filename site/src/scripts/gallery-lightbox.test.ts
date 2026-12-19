// @vitest-environment happy-dom
//
// The only DOM-environment suite in either tree — every other browser-code test
// here runs pure logic in a `vm` sandbox (posts-filter.js, gallery-fence.js).
// That precedent does not stretch to this island: what needs locking down IS
// the DOM behaviour — which keys move the lightbox, when a control is disabled,
// that revealing the slider buttons never writes layout, and that a
// modifier-click still follows the link. happy-dom implements <dialog>
// including showModal/close and focus, which is what makes this testable at all.
import { beforeEach, describe, expect, it } from 'vitest';
import { initGalleries, type GalleryLabels } from './gallery-lightbox.js';
import { STORY_BODY_SIZES, transformBodyImages } from '../lib/body-images.js';

const labels: GalleryLabels = {
  slider: 'Photo gallery, scrolls horizontally',
  viewer: 'Photo viewer',
  close: 'Close',
  prev: 'Previous photo',
  next: 'Next photo',
  position: 'Photo {current} of {total}',
};

const item = (n: number, caption = '', exif = '') => `
  <figure class="jgal__item" style="--r:1.5000"${exif ? ` data-exif="${exif}"` : ''}>
    <a href="https://img.test/p${n}-3000.webp">
      <picture>
        <source type="image/avif" srcset="https://img.test/p${n}-640.avif 640w">
        <source type="image/webp" srcset="https://img.test/p${n}-640.webp 640w">
        <img src="https://img.test/p${n}-1280.webp" alt="photo ${n}" width="3000" height="2000">
      </picture>
    </a>
    ${caption ? `<figcaption class="jgal__cap">${caption}</figcaption>` : ''}
  </figure>`;

function mountJustified(count = 3): HTMLElement {
  document.body.innerHTML = `
    <div class="jgal jgal--breakout not-prose">
      <div class="jgal__row">
        ${Array.from({ length: count }, (_, i) => item(i, i === 0 ? 'Day one' : '', i === 0 ? 'FUJIFILM X-T4 · XF16-80mmF4 · 29 mm · f/6.4 · 1/1600 s · ISO 200' : '')).join('')}
      </div>
    </div>`;
  return document.querySelector('.jgal') as HTMLElement;
}

function mountSlider(count = 3): HTMLElement {
  document.body.innerHTML = `
    <div class="jgal jgal--slider not-prose">
      <div class="jgal__track" tabindex="0">
        ${Array.from({ length: count }, (_, i) => item(i)).join('')}
      </div>
      <button type="button" class="jgal__nav jgal__nav--prev" hidden data-jgal-nav="prev">‹</button>
      <button type="button" class="jgal__nav jgal__nav--next" hidden data-jgal-nav="next">›</button>
    </div>`;
  return document.querySelector('.jgal') as HTMLElement;
}

const dialog = () => document.querySelector<HTMLDialogElement>('dialog.jgal__lb');
const lbButton = (cls: string) => dialog()?.querySelector<HTMLButtonElement>(`.jgal__lb-${cls}`) ?? null;
const liveText = () => dialog()?.querySelector('.jgal__lb-live')?.textContent ?? '';
const shownSrc = () => dialog()?.querySelector<HTMLImageElement>('.jgal__lb-img')?.getAttribute('src') ?? '';

/** A plain primary click, the only gesture that should open the lightbox. */
function click(el: Element, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
  el.dispatchEvent(event);
  return event;
}

function press(key: string): void {
  dialog()?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

const photos = () => [...document.querySelectorAll<HTMLAnchorElement>('.jgal__item a')];

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('initGalleries — degradation and inertness', () => {
  it.each(['column', 'breakout', 'slider'])('preserves built empty-alt link names and positional navigation in %s', async (mode) => {
    const src = 'https://img.test/photo';
    document.body.innerHTML = await transformBodyImages(`<pre><code class="language-gallery">#layout: ${mode}\n${src}\n${src} | caption-override="Visible caption"\n${src}</code></pre>`, { [src]: { width: 3000, height: 2000, alt: '' } }, 'https://img.test', { locale: 'de', inlineSizes: STORY_BODY_SIZES }, );
    const expected = ['Foto 1 von 3 öffnen', 'Visible caption', 'Foto 3 von 3 öffnen'];
    expect(photos().map((link) => link.getAttribute('aria-label'))).toEqual(expected);
    initGalleries(document, labels);
    expect(photos().map((link) => link.getAttribute('aria-label'))).toEqual(expected);
    for (const link of photos()) {
      expect(link.querySelector('img')?.alt).toBe('');
      expect(link.href).toBe(`${src}-3000.webp`);
      for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
        expect(click(link, init).defaultPrevented).toBe(false);
      }
    }
    expect(dialog()).toBeNull();
    expect(click(photos()[2]!).defaultPrevented).toBe(true);
    expect(liveText()).toBe('Photo 3 of 3');
    expect(shownSrc()).toBe(`${src}-1280.webp`);
    expect(dialog()?.querySelector('img')?.getAttribute('alt')).toBe('');
    press('ArrowLeft');
    expect(liveText()).toBe('Photo 2 of 3');
    expect(dialog()?.querySelector('.jgal__lb-cap')?.textContent).toBe('Visible caption');
    click(lbButton('close')!);
    expect(photos().map((link) => link.getAttribute('aria-label'))).toEqual(expected);
  });

  it('does nothing at all on a page with no gallery', () => {
    document.body.innerHTML = '<article><p>Just prose.</p></article>';
    initGalleries(document, labels);
    expect(dialog()).toBeNull();
  });

  it('creates no dialog until a photo is actually clicked', () => {
    mountJustified();
    initGalleries(document, labels);
    expect(dialog()).toBeNull();
  });

  it('leaves the anchors as real links for modifier and middle clicks', () => {
    mountJustified();
    initGalleries(document, labels);
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }]) {
      const event = click(photos()[0]!, init);
      expect(event.defaultPrevented, JSON.stringify(init)).toBe(false);
    }
    expect(dialog()).toBeNull();
  });
});

describe('initGalleries — lightbox', () => {
  it('opens on the clicked photo and suppresses the navigation', () => {
    mountJustified(3);
    initGalleries(document, labels);
    const event = click(photos()[1]!);
    expect(event.defaultPrevented).toBe(true);
    expect(dialog()?.open).toBe(true);
    expect(shownSrc()).toBe('https://img.test/p1-1280.webp');
    expect(liveText()).toBe('Photo 2 of 3');
  });

  it('shows the decoded grid candidate until the larger image loads', () => {
    mountJustified(1);
    const gridImage = photos()[0]!.querySelector('img')!;
    Object.defineProperties(gridImage, {
      currentSrc: { value: 'https://img.test/p0-640.webp' },
      complete: { value: true },
      naturalWidth: { value: 640 },
    });
    initGalleries(document, labels);
    click(photos()[0]!);

    const frame = dialog()?.querySelector('.jgal__lb-frame');
    const thumbnail = frame?.querySelector<HTMLImageElement>('.jgal__lb-thumb');
    const large = frame?.querySelector<HTMLImageElement>('.jgal__lb-img');
    expect(thumbnail?.getAttribute('src')).toBe('https://img.test/p0-640.webp');
    expect(large?.getAttribute('src')).toBe('https://img.test/p0-1280.webp');
    expect(frame?.classList.contains('is-ready')).toBe(false);

    large?.dispatchEvent(new Event('load'));
    expect(frame?.classList.contains('is-ready')).toBe(true);
  });

  it.each([
    { state: 'unrequested lazy image', currentSrc: '', complete: false, naturalWidth: 0 },
    { state: 'loading candidate', currentSrc: 'https://img.test/p1-640.webp', complete: false, naturalWidth: 640 },
    { state: 'broken candidate', currentSrc: 'https://img.test/p1-640.webp', complete: true, naturalWidth: 0 },
    { state: 'missing candidate URL', currentSrc: '', complete: true, naturalWidth: 640 },
  ])('omits the thumbnail for $state on navigation', ({ currentSrc, complete, naturalWidth }) => {
    mountJustified(2);
    Object.defineProperties(photos()[1]!.querySelector('img')!, {
      currentSrc: { value: currentSrc },
      complete: { value: complete },
      naturalWidth: { value: naturalWidth },
    });
    initGalleries(document, labels);
    click(photos()[0]!);
    press('ArrowRight');
    expect(dialog()?.querySelector('.jgal__lb-thumb')).toBeNull();
    expect(shownSrc()).toBe('https://img.test/p1-1280.webp');
    expect(liveText()).toBe('Photo 2 of 2');
  });

  it('carries alt, caption and EXIF across, and hides an empty caption or missing EXIF', () => {
    mountJustified(3);
    initGalleries(document, labels);
    click(photos()[0]!);
    expect(dialog()?.querySelector('.jgal__lb-img')?.getAttribute('alt')).toBe('photo 0');
    expect(dialog()?.querySelector('.jgal__lb-cap')?.textContent).toBe('Day one');
    expect((dialog()?.querySelector('.jgal__lb-cap') as HTMLElement).hidden).toBe(false);
    expect(dialog()?.querySelector('.jgal__lb-exif')?.textContent).toBe('FUJIFILM X-T4 · XF16-80mmF4 · 29 mm · f/6.4 · 1/1600 s · ISO 200');
    expect((dialog()?.querySelector('.jgal__lb-exif') as HTMLElement).hidden).toBe(false);
    click(lbButton('next')!);
    expect((dialog()?.querySelector('.jgal__lb-cap') as HTMLElement).hidden).toBe(true);
    expect((dialog()?.querySelector('.jgal__lb-exif') as HTMLElement).hidden).toBe(true);
  });

  it('shows EXIF in the lightbox even when gallery captions are hidden', async () => {
    const src = 'https://img.test/photo';
    const exif = 'Leica Q2 · 28 mm · f/2.8 · 1/250 s · ISO 400';
    document.body.innerHTML = await transformBodyImages(
      `<pre><code class="language-gallery">#captions: hidden\n${src}</code></pre>`,
      { [src]: { width: 3000, height: 2000, alt: 'Mountain', caption: 'Hidden caption' } },
      'https://img.test',
      { locale: 'en', inlineSizes: STORY_BODY_SIZES },
      new Map([[src, { alt: 'Mountain', caption: 'Hidden caption', exif }]]),
    );
    initGalleries(document, labels);
    click(photos()[0]!);
    expect((dialog()?.querySelector('.jgal__lb-cap') as HTMLElement).hidden).toBe(true);
    expect(dialog()?.querySelector('.jgal__lb-exif')?.textContent).toBe(exif);
    expect((dialog()?.querySelector('.jgal__lb-exif') as HTMLElement).hidden).toBe(false);
  });

  it('offers every source format the item had, so the lightbox is not webp-only', () => {
    mountJustified(1);
    initGalleries(document, labels);
    click(photos()[0]!);
    const types = [...(dialog()?.querySelectorAll('source') ?? [])].map((s) => s.getAttribute('type'));
    expect(types).toEqual(['image/avif', 'image/webp']);
  });

  it('keeps a JPEG-only slide JPEG-only in the lightbox', () => {
    mountJustified(1);
    const photo = photos()[0]!;
    photo.href = 'https://img.test/p0-3000.jpeg';
    const picture = photo.querySelector('picture')!;
    picture.querySelectorAll('source').forEach((source) => source.remove());
    const source = document.createElement('source');
    source.type = 'image/jpeg';
    source.srcset = 'https://img.test/p0-640.jpeg 640w';
    picture.prepend(source);
    picture.querySelector('img')!.src = 'https://img.test/p0-1280.jpeg';
    initGalleries(document, labels);
    click(photo);
    expect(shownSrc()).toBe('https://img.test/p0-1280.jpeg');
    expect([...dialog()!.querySelectorAll('source')].map((node) => node.type)).toEqual(['image/jpeg']);
    expect(dialog()!.innerHTML).not.toMatch(/\.(?:avif|webp)/);
  });

  it('moves the lightbox with the arrow keys and Home/End', () => {
    mountJustified(4);
    initGalleries(document, labels);
    click(photos()[0]!);
    press('ArrowRight');
    expect(liveText()).toBe('Photo 2 of 4');
    press('End');
    expect(liveText()).toBe('Photo 4 of 4');
    press('ArrowLeft');
    expect(liveText()).toBe('Photo 3 of 4');
    press('Home');
    expect(liveText()).toBe('Photo 1 of 4');
  });

  it('clamps at both ends rather than wrapping, and says so on the controls', () => {
    mountJustified(2);
    initGalleries(document, labels);
    click(photos()[0]!);
    expect(lbButton('prev')?.disabled).toBe(true);
    press('ArrowLeft');
    expect(liveText()).toBe('Photo 1 of 2'); // no wrap to the last photo
    press('ArrowRight');
    expect(lbButton('next')?.disabled).toBe(true);
    press('ArrowRight');
    expect(liveText()).toBe('Photo 2 of 2');
  });

  it('keeps keyboard navigation inside the dialog at either endpoint', () => {
    mountJustified(2);
    initGalleries(document, labels);
    click(photos()[0]!);
    lbButton('next')!.focus();
    press('ArrowRight');
    expect(document.activeElement).toBe(lbButton('prev'));
    press('ArrowLeft');
    expect(document.activeElement).toBe(lbButton('next'));
  });

  it('hides both arrows for a one-photo gallery', () => {
    mountJustified(1);
    initGalleries(document, labels);
    click(photos()[0]!);
    expect(lbButton('prev')?.hidden).toBe(true);
    expect(lbButton('next')?.hidden).toBe(true);
  });

  it('names the dialog and its controls from the passed-in strings', () => {
    mountJustified(2);
    initGalleries(document, labels);
    click(photos()[0]!);
    expect(dialog()?.getAttribute('aria-label')).toBe('Photo viewer');
    expect(lbButton('close')?.getAttribute('aria-label')).toBe('Close');
    expect(lbButton('prev')?.getAttribute('aria-label')).toBe('Previous photo');
    expect(lbButton('next')?.getAttribute('aria-label')).toBe('Next photo');
    expect(dialog()?.querySelector('.jgal__lb-live')?.getAttribute('aria-live')).toBe('polite');
  });

  it('puts focus inside the dialog on open', () => {
    mountJustified(2);
    initGalleries(document, labels);
    click(photos()[0]!);
    expect(document.activeElement).toBe(lbButton('close'));
  });

  it.each(['.jgal__lb-fig', '.jgal__lb-frame', '.jgal__lb-picture'])(
    'closes when the empty backdrop belongs to %s',
    (selector) => {
      mountJustified(2);
      initGalleries(document, labels);
      click(photos()[0]!);
      // Real empty-space hits land on these containers, not the dialog root.
      click(dialog()!.querySelector(selector)!);
      expect(dialog()?.open).toBe(false);
    },
  );

  it.each(['.jgal__lb-thumb', '.jgal__lb-img', '.jgal__lb-cap', '.jgal__lb-exif'])(
    'keeps the lightbox open when clicking %s',
    (selector) => {
      mountJustified(2);
      // The thumbnail exists only for an already-decoded grid candidate.
      Object.defineProperties(photos()[0]!.querySelector('img')!, {
        currentSrc: { value: 'https://img.test/p0-640.webp' },
        complete: { value: true },
        naturalWidth: { value: 640 },
      });
      initGalleries(document, labels);
      click(photos()[0]!);
      click(dialog()!.querySelector(selector)!);
      expect(dialog()?.open).toBe(true);
      expect(liveText()).toBe('Photo 1 of 2');
    },
  );

  it('keeps navigation controls interactive without treating them as backdrop', () => {
    mountJustified(2);
    initGalleries(document, labels);
    click(photos()[0]!);
    const glyph = document.createElement('span');
    glyph.textContent = '›';
    lbButton('next')!.replaceChildren(glyph);
    click(glyph);
    expect(dialog()?.open).toBe(true);
    expect(liveText()).toBe('Photo 2 of 2');
    click(lbButton('prev')!);
    expect(dialog()?.open).toBe(true);
    expect(liveText()).toBe('Photo 1 of 2');
  });

  it('closes on the close button', () => {
    mountJustified(2);
    initGalleries(document, labels);
    click(photos()[0]!);
    click(lbButton('close')!);
    expect(dialog()?.open).toBe(false);
  });

  it('opens the right photo when the same one appears twice in a gallery', () => {
    // Matching on href would always reopen the first copy.
    document.body.innerHTML = `
      <div class="jgal jgal--breakout not-prose"><div class="jgal__row">
        ${item(0)}${item(1)}${item(0)}
      </div></div>`;
    initGalleries(document, labels);
    click(photos()[2]!);
    expect(liveText()).toBe('Photo 3 of 3');
  });

  it('reuses one dialog across several galleries on the same page', () => {
    document.body.innerHTML = `
      <div class="jgal jgal--breakout"><div class="jgal__row">${item(0)}</div></div>
      <div class="jgal jgal--column"><div class="jgal__row">${item(1)}${item(2)}</div></div>`;
    initGalleries(document, labels);
    click(photos()[0]!);
    click(document.querySelector('.jgal__lb-close')!);
    click(photos()[2]!);
    expect(document.querySelectorAll('dialog.jgal__lb')).toHaveLength(1);
    expect(liveText()).toBe('Photo 2 of 2'); // scoped to the second gallery
  });
});

describe('initGalleries — slider controls', () => {
  it('names the track and reveals the buttons only once JS has wired them', () => {
    const gallery = mountSlider(5);
    const prev = gallery.querySelector<HTMLButtonElement>('[data-jgal-nav="prev"]')!;
    const next = gallery.querySelector<HTMLButtonElement>('[data-jgal-nav="next"]')!;
    expect(prev.hidden).toBe(true); // as shipped: an inert button would be a lie

    initGalleries(document, labels);

    const track = gallery.querySelector('.jgal__track')!;
    expect(track.getAttribute('role')).toBe('group');
    expect(track.getAttribute('aria-label')).toBe('Photo gallery, scrolls horizontally');
    expect(track.getAttribute('tabindex')).toBe('0'); // keyboard-scrollable without JS
    expect(prev.hidden).toBe(false);
    expect(next.hidden).toBe(false);
    expect(prev.getAttribute('aria-label')).toBe('Previous photo');
  });

  it('disables "previous" at the start of the track', () => {
    const gallery = mountSlider(5);
    initGalleries(document, labels);
    expect(gallery.querySelector<HTMLButtonElement>('[data-jgal-nav="prev"]')!.disabled).toBe(true);
  });

  it('never writes to the layout — no inline sizing on the gallery or its items', () => {
    // The build-time layout is the layout; a single width/height write here
    // brings CLS back. The only inline style allowed is the --r the renderer
    // emitted.
    const gallery = mountSlider(4);
    const before = [...gallery.querySelectorAll<HTMLElement>('*')].map((el) => el.getAttribute('style'));
    initGalleries(document, labels);
    const after = [...gallery.querySelectorAll<HTMLElement>('*')].map((el) => el.getAttribute('style'));
    expect(after).toEqual(before);
  });

  it('still opens the lightbox from a slider tile', () => {
    mountSlider(3);
    initGalleries(document, labels);
    click(photos()[2]!);
    expect(dialog()?.open).toBe(true);
    expect(liveText()).toBe('Photo 3 of 3');
  });
});
