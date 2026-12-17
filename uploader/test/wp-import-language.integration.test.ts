import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { ensureSchema } from '../src/db.js';
import { pgLanguageStore, type LanguageConfig } from '../src/language.js';
import { pgPostStore, type PostLocale } from '../src/posts.js';
import { importWxr } from '../src/wp-import.js';

const url = process.env.TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;
const modes: LanguageConfig[] = [
  { primary: 'de', locales: ['de', 'en'] }, { primary: 'en', locales: ['en', 'de'] },
  { primary: 'de', locales: ['de'] }, { primary: 'en', locales: ['en'] },
];

maybe('WXR reserved slug grandfathering (PostgreSQL)', () => {
  it.each(modes)('reimports the exact existing identity without renaming its reserved slug in %j', async (language) => {
    const schema = `import_language_${randomUUID().replaceAll('-', '')}`;
    const owner = new pg.Pool({ connectionString: url });
    await owner.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    try {
      await ensureSchema(pool);
      await pgLanguageStore(pool).update(language);
      const posts = pgPostStore(pool);
      const locale = (locale: 'de' | 'en'): PostLocale => ({
        locale, slug: language.locales.includes(locale) ? `original-${locale}` : '',
        title: locale === language.primary ? 'Author title' : 'Translation', country: '', excerpt: '',
        heroImage: { src: '', width: 0, height: 0, alt: '' },
        bodyMarkdown: 'Author body', images: {}, omitted: !language.locales.includes(locale),
      });
      const saved = await posts.upsertDraft({ translationKey: '', status: 'draft',
        shared: { date: '2026-01-01', countryCode: 'DE', region: 'europe', coordinates: { lat: 1, lng: 2 } },
        de: locale('de'), en: locale('en'),
      });
      // Represent an unchanged pre-reservation row in this test's isolated schema.
      await pool.query('UPDATE posts SET slug=$1 WHERE translation_key=$2 AND locale=$3', ['posts', saved.translationKey, language.primary]);
      const xml = `<rss><channel>${language.locales.map((loc) => `<item>
        <title>Export title</title><wp:post_type>post</wp:post_type><wp:status>publish</wp:status>
        <wp:post_name>${loc === language.primary ? 'posts' : `original-${loc}`}</wp:post_name>
        <wp:post_date>2026-01-01 00:00:00</wp:post_date>
        <content:encoded><![CDATA[<p>Export body</p><img src="https://wp.example/photo.jpg" alt="Photo">]]></content:encoded>
        <category domain="language" nicename="${loc}">${loc}</category>
        <category domain="post_translations" nicename="existing">existing</category>
        </item>`).join('')}</channel></rss>`;
      for (const overwriteDrafts of [false, true]) {
        let fetches = 0;
        const summary = await importWxr(xml, { language, postStore: posts, storageDir: '/tmp', baseUrl: 'https://images.test',
          overwriteDrafts, log: () => {}, rehost: async () => {
            fetches++;
            return { src: 'https://images.test/photo', width: 640, height: 480 };
          },
        });
        expect(summary).toMatchObject({ imported: 0, updated: 1, rejected: 0, failed: 0 });
        expect(fetches).toBe(1);
        const current = (await posts.get(saved.translationKey))!;
        expect(current[language.primary].slug).toBe('posts');
        expect(current[language.primary].title).toBe(overwriteDrafts ? 'Export title' : 'Author title');
        expect(await posts.list()).toHaveLength(1);
      }
    } finally {
      await pool.end();
      await owner.query(`DROP SCHEMA ${schema} CASCADE`);
      await owner.end();
    }
  });
});

// #705: a default merge sends the stored point's numbers only. Each physical
// row's own point keys belong to that row, so the locked store keeps them for
// the unchanged point instead of taking the primary's as request values.
maybe('WXR default merge keeps each row\'s own point keys (PostgreSQL, #705)', () => {
  it('re-imports a bilingual draft without rewriting either row\'s zoom, label or row-only key', async () => {
    const schema = `import_points_${randomUUID().replaceAll('-', '')}`;
    const owner = new pg.Pool({ connectionString: url });
    await owner.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    try {
      await ensureSchema(pool);
      const language: LanguageConfig = { primary: 'de', locales: ['de', 'en'] };
      await pgLanguageStore(pool).update(language);
      const posts = pgPostStore(pool);
      const locale = (locale: 'de' | 'en'): PostLocale => ({
        locale, slug: `trip-${locale}`, title: `Author ${locale}`, country: '', excerpt: '',
        heroImage: { src: '', width: 0, height: 0, alt: '' }, bodyMarkdown: 'Author body', images: {}, omitted: false,
      });
      const saved = await posts.upsertDraft({ translationKey: '', status: 'draft',
        shared: { date: '2026-01-01', countryCode: 'RO', region: 'europe', coordinates: { lat: 44.4, lng: 26.1 }, confirmedDetails: ['date', 'countryCode', 'region', 'coordinates'] },
        de: locale('de'), en: locale('en'),
      });
      const rows = [{ lat: 44.4, lng: 26.1, zoom: 7, label: 'German' }, { lat: 44.4, lng: 26.1, zoom: 11, label: '', secondaryOnly: 42 }];
      for (const [i, row] of (['de', 'en'] as const).entries()) {
        await pool.query('UPDATE posts SET coordinates = $1::jsonb WHERE translation_key=$2 AND locale=$3', [JSON.stringify(rows[i]), saved.translationKey, row]);
      }
      const xml = `<rss><channel>${(['de', 'en'] as const).map((loc) => `<item>
        <title>Export ${loc}</title><wp:post_type>post</wp:post_type><wp:status>publish</wp:status>
        <wp:post_name>trip-${loc}</wp:post_name><wp:post_date>2026-01-01 00:00:00</wp:post_date>
        <content:encoded><![CDATA[<p>Export body</p>]]></content:encoded>
        <category domain="language" nicename="${loc}">${loc}</category>
        <category domain="post_translations" nicename="existing">existing</category>
        </item>`).join('')}</channel></rss>`;
      let fetches = 0;
      const summary = await importWxr(xml, { language, postStore: posts, storageDir: '/tmp', baseUrl: 'https://images.test', log: () => {},
        rehost: async () => { fetches++; return { src: 'https://images.test/photo', width: 640, height: 480 }; } });
      expect(summary).toMatchObject({ imported: 0, updated: 1, rejected: 0, failed: 0 });
      expect(fetches).toBe(0);
      const points = (await pool.query('SELECT coordinates FROM posts WHERE translation_key=$1 ORDER BY locale', [saved.translationKey])).rows.map((row) => row.coordinates);
      expect(points).toEqual(rows);
      expect((await posts.get(saved.translationKey))!.de.title).toBe('Author de');
    } finally {
      await pool.end();
      await owner.query(`DROP SCHEMA ${schema} CASCADE`);
      await owner.end();
    }
  });
});
