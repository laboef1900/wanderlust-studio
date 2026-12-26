export function privacyDefaults(settings: {
  analyticsEnabled?: boolean;
  commentsEnabled?: boolean;
  commentCheckEnabled?: boolean;
  commentCheckProviderId?: string | null;
  aiProviders?: { id: string; name: string }[];
  statisticsRetentionDays?: number;
  spamRetentionDays?: number;
}): {
  statistics: boolean; comments: boolean; comments_ai_check: boolean;
  ai_provider?: string; statistics_retention_days?: number; spam_retention_days?: number;
};
export function renderPrivacy(template: string, blocks: Record<string, boolean>, values: Record<string, string | number | undefined>): {
  title: string;
  bodyMarkdown: string;
  paragraphs: { tag: string; text: string }[];
};
