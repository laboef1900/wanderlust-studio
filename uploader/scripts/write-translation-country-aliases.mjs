import { writeFile } from 'node:fs/promises';

// The translation worker needs only exceptional spellings, never centre coordinates.
// Match entire trusted aliases, not the fuzzy punctuation folding used for lookups.
export async function writeTranslationCountryAliases(rows) {
  const names = new Set();
  const displays = ['de', 'en'].flatMap(locale => ['short', 'long'].map(style => new Intl.DisplayNames([locale], { type: 'region', style })));
  for (const [iso, , , ...aliases] of rows) {
    for (const name of [...aliases, ...displays.map(display => display.of(iso))]) {
      if (name && /[^\p{L}\p{M}\p{Zs}-]/u.test(name)) names.add(name.toLowerCase());
    }
  }
  const file = new URL('../../site/src/lib/translation-country-aliases.json', import.meta.url);
  await writeFile(file, JSON.stringify([...names].sort(), null, 2) + '\n');
}
