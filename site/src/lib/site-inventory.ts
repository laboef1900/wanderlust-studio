import type { Locale } from '../i18n/ui.js';
import type { Journey } from './journeys.js';
import { DEFAULT_NAVIGATION, validateNavigation } from './navigation.js';
import type { PublicPage } from './page-content.js';
import { pageAlternates, publicRoutes, type PublicRoute } from './public-routes.js';
import { prepareNavigation, type PreparedNavigation } from './resolve-navigation.js';
import type { SiteLanguage } from './site-language.js';
import type { Trip } from './trips.js';

/** One content snapshot as the dispatcher reads it; `navigation` is the raw `navigation/site` entry data, if any. */
export interface SiteSnapshot { trips: Trip[]; pages: PublicPage[]; journeys: Journey[]; navigation: unknown }
/** Shared by every page of one snapshot; `Base.astro` derives only the page-specific current flag from it. */
export interface PageLayout { navigation: Record<Locale, PreparedNavigation> }
export interface SiteInventory { routes: PublicRoute[]; layout: PageLayout }
export interface DispatchProps { route: PublicRoute; layout: PageLayout; alternates?: Record<Locale, string> }

/**
 * The validated route inventory and navigation lookup for exactly one snapshot. Never memoize the
 * result: it lives as long as the props Astro carries, so a new build or dev reload gets a new one.
 */
export function buildSiteInventory({ trips, pages, journeys, navigation }: SiteSnapshot, language: SiteLanguage,
  warn: (message: string) => void = console.warn): SiteInventory {
  const routes = publicRoutes(trips, language, { pages, journeys }, warn);
  const config = validateNavigation(navigation ?? DEFAULT_NAVIGATION);
  return { routes, layout: { navigation: {
    de: prepareNavigation(config, routes, language, 'de', warn),
    en: prepareNavigation(config, routes, language, 'en', warn),
  } } };
}

/** Per-route props for the dispatcher: the route, the shared layout data and a basic page's alternates. */
export function dispatchProps({ routes, layout }: SiteInventory): DispatchProps[] {
  return routes.map((route) => route.kind === 'page'
    ? { route, layout, alternates: pageAlternates(routes, route.page.data.key) }
    : { route, layout });
}
