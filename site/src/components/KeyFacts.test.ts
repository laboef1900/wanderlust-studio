import { describe, expect, it } from 'vitest';
import { Window } from 'happy-dom';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import KeyFacts from './KeyFacts.astro';

describe('KeyFacts.astro', () => {
  it('renders key facts inside a labeled bordered card with mono keys and bold values', async () => {
    const container = await AstroContainer.create();
    const html = await container.renderToString(KeyFacts, {
      props: {
        facts: { Fläche: "283'561 km²", Hauptstadt: "Quito (2'850 m)" },
        country: 'Ecuador',
        locale: 'de',
      },
    });
    const window = new Window();
    try {
      const doc = new window.DOMParser().parseFromString(html, 'text/html');
      const section = doc.querySelector('section');
      expect(section?.getAttribute('aria-label')).toBe('Fakten über Ecuador');
      expect(doc.querySelector('details')).toBeNull();
      const dts = [...doc.querySelectorAll('dl dt')].map((el) => el.textContent);
      const dds = [...doc.querySelectorAll('dl dd')].map((el) => el.textContent);
      expect(dts).toEqual(['Fläche', 'Hauptstadt']);
      expect(dds).toEqual(["283'561 km²", "Quito (2'850 m)"]);
    } finally {
      await window.happyDOM.close();
    }
  });

  it('omits markup when facts is empty', async () => {
    const container = await AstroContainer.create();
    const html = await container.renderToString(KeyFacts, {
      props: { facts: {}, country: 'Ecuador', locale: 'en' },
    });
    expect(html.trim()).toBe('');
  });
});
