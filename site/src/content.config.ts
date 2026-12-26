import { defineCollection } from 'astro:content';
import { z } from 'astro/zod';
import { postgresTripsLoader } from './lib/postgres-loader';
import { postgresPagesLoader } from './lib/pages-loader';
import { regions } from './lib/paths';
import { publicTrackSchema } from './lib/public-track';
import { publicStopRouteSchema } from './lib/public-stop-route';
import { postgresJourneysLoader } from './lib/journeys-loader';
import { pageDataSchema } from './lib/page-content';
import { storySeoTitleSchema } from './lib/story-seo-title';
import { postgresNavigationLoader, navigationSchema } from './lib/navigation-loader';

const storyImage = z.object({
  src: z.url(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  alt: z.string().min(1),
  format: z.literal('jpeg').optional(),
  focus: z.object({ x: z.number().min(0).max(100), y: z.number().min(0).max(100) }).optional(),
});

const trips = defineCollection({
  loader: postgresTripsLoader(),
  schema: () =>
    z.object({
      title: z.string(),
      date: z.coerce.date(),
      // The authored day as text (#710), set by the loader; optional so entries without it
      // (the MDX stubs, older fixtures) stay valid. `feedDate` falls back to `date`.
      dateText: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      country: z.string(),
      countryCode: z.string().length(2),
      region: z.enum(regions),
      translationKey: z.string(),
      // Optional published `<title>` override for the story document only; unset
      // keeps the default title + site-name suffix. Never an H1, og:title or feed input.
      seoTitle: storySeoTitleSchema,
      excerpt: z.string(),
      heroImage: storyImage,
      titleImage: storyImage.optional(),
      coordinates: z.object({ lat: z.number(), lng: z.number() }),
      // #513: `via` rows shape the stop route but are never rendered; `profile`
      // is authoring metadata (leg i → i+1) the site does not use.
      stops: z.array(z.object({
        name: z.string(), lat: z.number(), lng: z.number(),
        via: z.boolean().optional(), profile: z.enum(['car', 'bike', 'foot', 'straight']).optional(),
      })).optional(),
      route: z.string().optional(),
      track: publicTrackSchema.optional(),
      // Stored geometry only (no build-time routing); a published `track` wins in tripGeometry.
      stopRoute: publicStopRouteSchema.optional(),
      keyFacts: z.record(z.string(), z.string()).optional(),
      // Optional, never defaulted: absent/undefined = not featured, so every
      // entry written before this field stays valid without a migration of
      // the content shape. It marks "use as the homepage cover"; uniqueness is
      // NOT enforced, because a unique flag would need a cross-post mutation
      // on every save. HomePage.astro takes the FIRST flagged entry of the
      // locale's newest-first set and falls back to the newest entry overall,
      // so zero flags and several flags both render something sensible.
      featured: z.boolean().optional(),
    }),
});

const pages = defineCollection({
  loader: postgresPagesLoader(),
  // The loader derives `description` from the rendered body (#273 SEO) beside #289's page identity.
  schema: () => pageDataSchema.and(z.object({ description: z.string() })),
});

const journeys = defineCollection({
  loader: postgresJourneysLoader(),
  schema: () => z.object({
    journeyId: z.uuid(),
    title: z.string().min(1).max(200),
    intro: z.string().max(2000).refine((value) => value.trim().length > 0),
    heroImage: storyImage.strict(),
    members: z.array(z.string().min(1)).max(50).refine((keys) => new Set(keys).size === keys.length),
  }).strict(),
});

const navigation = defineCollection({ loader: postgresNavigationLoader(), schema: () => navigationSchema });

export const collections = { trips, pages, journeys, navigation };
