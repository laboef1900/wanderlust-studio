import { z } from 'astro/zod';
import { isSeoTitle } from './seo-title';

/**
 * A published story's optional `<title>` override. Absence means "use the
 * default"; a present value must already be in the stored canonical form
 * (trimmed, single-line, at most 120 code points), so corrupt snapshot data
 * fails the build instead of silently reaching the document title.
 */
export const storySeoTitleSchema = z.string().refine(isSeoTitle, 'invalid seoTitle').optional();
