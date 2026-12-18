const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * `YYYY-MM-DD` naming a date that exists in the proleptic Gregorian calendar,
 * year 0001–9999. Pure arithmetic: no `Date.parse` leniency (which rolls
 * `2025-02-29` into March) and no normalization.
 */
export function isCalendarDate(value: string): boolean {
  const m = CALENDAR_DATE_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day <= days;
}
