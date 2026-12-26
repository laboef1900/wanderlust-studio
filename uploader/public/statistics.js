// Statistics presentation helpers: no DOM, no network. The Statistics page and
// the Desk tile both read GET /api/statistics through `parse`, so a malformed
// or partial report is "unavailable" in both places instead of a half-drawn
// figure, and a story's internal translation key never reaches the interface.
window.StatisticsView = (function () {
  'use strict';

  const RANGES = ['7d', '30d', '12m'];
  const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
  // One count and date format across the Studio (admin-ui.js).
  const LOCALE = 'en-GB';

  const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
  const isText = (value) => typeof value === 'string' && value !== '';
  function invalid() { throw new Error('invalid_statistics'); }
  function totals(value) {
    if (!value || !isCount(value.views) || !isCount(value.visitors)) invalid();
    return { views: value.views, visitors: value.visitors };
  }
  function rows(value, read) {
    if (!Array.isArray(value)) invalid();
    return value.map(read);
  }
  const byViews = (a, b) => b.views - a.views;
  const byDay = (a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0);

  function named(value) {
    return rows(value, (item) => {
      if (!item || !isText(item.name) || !isCount(item.views)) invalid();
      return { name: item.name, views: item.views };
    }).sort(byViews);
  }

  function story(item) {
    if (!item || !isCount(item.views)) invalid();
    const languages = rows(item.languages, (language) => {
      if (!language || (language.locale !== 'de' && language.locale !== 'en')
        || !isText(language.path) || !isCount(language.views)) invalid();
      return { locale: language.locale, path: language.path, views: language.views };
    }).sort(byViews);
    return { views: item.views, languages };
  }

  /**
   * The validated report. Throws `invalid_statistics` for anything the server
   * contract does not allow. Rankings are ordered by views, days by date; the
   * language with the most views leads each story and names it.
   */
  function parse(raw) {
    if (!raw || typeof raw.enabled !== 'boolean') invalid();
    return {
      enabled: raw.enabled,
      current: totals(raw.current),
      previous: totals(raw.previous),
      daily: rows(raw.daily, (item) => {
        if (!item || !isText(item.day)) invalid();
        return { day: item.day, ...totals(item) };
      }).sort(byDay),
      // A story without a page has nothing to name it by.
      stories: rows(raw.stories, story).filter((item) => item.languages.length).sort(byViews),
      sources: named(raw.sources),
      countries: named(raw.countries),
      devices: named(raw.devices),
      broken: rows(raw.broken, (item) => {
        if (!item || !isText(item.path) || !isCount(item.count) || !isText(item.lastSeen)) invalid();
        return { path: item.path, count: item.count, lastSeen: item.lastSeen };
      }),
    };
  }

  const number = (value) => Number(value).toLocaleString(LOCALE);

  /** "+134 (+12%)", "−5 (−3%)", "+7" without a previous figure, or `none`. */
  function changeText(current, previous, none) {
    const difference = current - previous;
    if (difference === 0) return none;
    const sign = difference > 0 ? '+' : '\u2212';
    const text = sign + number(Math.abs(difference));
    if (previous === 0) return text;
    const percent = Math.abs(difference) / previous * 100;
    return text + ' (' + (percent < 1 ? '<1%' : sign + Math.round(percent) + '%') + ')';
  }

  /** `percent` sizes a bar; `text` is the figure beside it. */
  function share(views, total) {
    const percent = total > 0 ? views / total * 100 : 0;
    return { percent, text: percent > 0 && percent < 1 ? '<1%' : Math.round(percent) + '%' };
  }

  /** An even ceiling at or above `max`, so the half-way gridline is a whole number. */
  function niceMax(max) {
    if (max < 10) return Math.max(2, 2 * Math.ceil(max / 2));
    const step = 10 ** Math.floor(Math.log10(max)) / 5;
    return Math.ceil(max / step) * step;
  }

  const DAY_AXIS = { day: 'numeric', month: 'short', timeZone: 'UTC' };

  /** "21 Dec" for an axis tick. */
  function axisLabel(day) {
    return ISO_DAY.test(day) ? new Date(day + 'T00:00:00Z').toLocaleDateString(LOCALE, DAY_AXIS) : day;
  }
  /** "21 Dec 2026". */
  function dayName(day) { return AdminFormat.date(day) || day; }
  /** Every n-th tick carries a label so neighbours never touch; a scrolled year has room for more. */
  function labelStride(count) {
    return count <= 8 ? 1 : count <= 16 ? 2 : count <= 60 ? Math.ceil(count / 6) : Math.ceil(count / 12);
  }

  const regionNames = new Map();
  /** A country's name in `locale` from its ISO alpha-2 code; the code itself when unknown to Intl. */
  function countryName(code, locale, unknown) {
    if (code === 'unknown') return unknown;
    const upper = String(code).toUpperCase();
    try {
      if (!regionNames.has(locale)) regionNames.set(locale, new Intl.DisplayNames([locale], { type: 'region' }));
      return regionNames.get(locale).of(upper) || upper;
    } catch { return upper; }
  }

  /** A path as a reader sees it: "/reisen/zürich/", not "/reisen/z%C3%BCrich/". */
  function readablePath(path) {
    try { return decodeURI(path); } catch { return path; }
  }
  function storyLabel(item) { return readablePath(item.languages[0].path); }

  /** A bare day reads as a date; a timestamp as date and time. */
  function seen(value) {
    return (ISO_DAY.test(value) ? AdminFormat.date(value) : AdminFormat.dateTime(value)) || value;
  }

  return {
    RANGES, parse, number, changeText, share, niceMax, axisLabel, dayName,
    labelStride, countryName, readablePath, storyLabel, seen,
  };
})();
