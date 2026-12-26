/** The stored form is trimmed, non-empty, single-line plain text or SQL NULL. */
export function isSeoTitle(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value === value.trim()
    && !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value) && Array.from(value).length <= 120;
}
