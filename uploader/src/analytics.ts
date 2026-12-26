export type StatisticsRange = '7d' | '30d' | '12m';
export type Source = 'search' | 'social' | 'direct' | 'other';
export type Device = 'desktop' | 'mobile' | 'tablet' | 'other';

/** No request objects, addresses or user-agent strings cross the storage boundary. */
export interface PageView {
  path: string;
  translationKey: string | null;
  locale: 'de' | 'en' | null;
  referrer: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  source: Source;
  country: string;
  device: Device;
  browser: string;
  os: string;
}

interface Totals { views: number; visitors: number }
export interface Statistics {
  current: Totals;
  previous: Totals;
  daily: (Totals & { day: string })[];
  stories: {
    translationKey: string;
    views: number;
    languages: { locale: 'de' | 'en'; path: string; views: number }[];
  }[];
  sources: { name: Source; views: number }[];
  countries: { name: string; views: number }[];
  devices: { name: Device; views: number }[];
  broken: { path: string; count: number; lastSeen: string }[];
}

export interface AnalyticsStore {
  view(event: PageView, visitor: (salt: Buffer) => Buffer): Promise<void>;
  missing(path: string): Promise<void>;
  maintain(): Promise<void>;
  report(range: StatisticsRange): Promise<Statistics>;
}
