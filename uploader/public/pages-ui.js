(function (root) {
  'use strict';
  function text(key, values = {}) { return root.EditorCopy.en['pages' + key].replace(/\{(\w+)\}/g, (match, name) => values[name] ?? match); }
  function localize(container) { for (const el of container.querySelectorAll('[data-pages-copy]')) el.textContent = text(el.dataset.pagesCopy); }
  function kind(key) { const label = { about: 'About', contact: 'Contact', privacy: 'Privacy', legal: 'Legal' }[key]; return label ? text(label) : key; }
  function paths(pair, language) { return language.locales.map((locale) => root.SiteLanguage.publicPath(language, locale, pair.key === 'about' ? 'about' : 'story', pair[locale].slug)).filter(Boolean); }
  async function request(path, options, onUnauthed) {
    const response = await fetch('/pages' + path, options);
    if (response.status === 401) {
      onUnauthed?.();
      throw Object.assign(new Error(text('Failed')), { status: 401 });
    }
    const body = await response.json();
    if (!response.ok) { const error = new Error(body.error || text('Failed')); error.status = response.status; error.body = body; throw error; }
    return body;
  }
  function timestamp(value) {
    // Only the 24-character ISO form has the server's four-digit year.
    return typeof value === 'string' && value.length === 24 && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  }
  async function remove(key, current, onUnauthed, { ask = root.AdminConfirm.ask, dispatch = send => send() } = {}) {
    const path = '/' + encodeURIComponent(key);
    const info = await request(path + '/deletion', { cache: 'no-store' }, onUnauthed);
    if (info?.key !== key || !timestamp(info.updatedAt) || !timestamp(info.navigationUpdatedAt) || !timestamp(info.languageUpdatedAt)) {
      throw new Error(text('DeleteUnavailable'));
    }
    if (!current()) throw new Error(text('Changed'));
    const { updatedAt, navigationUpdatedAt, languageUpdatedAt } = info;
    const scope = text('DeleteScope', { kind: kind(key), de: info.titles.de, en: info.titles.en,
      paths: info.paths.join(' · ') || text('None'), revisions: info.revisions,
      navigation: info.navigation.map((item) => item.slot + ': ' + (item.label?.en || item.label?.de || kind(key))).join(', ') || text('None'), references: info.bodyReferences });
    if (!await ask({ title: text('Delete'), body: scope, confirmLabel: text('Delete'), danger: true })) return null;
    if (!current()) throw new Error(text('Changed'));
    try {
      return await dispatch(() => request(path, { method: 'DELETE', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ updatedAt, navigationUpdatedAt, languageUpdatedAt }) }, onUnauthed));
    } catch (error) {
      if (error.status === 409 && error.body.code === 'conflict') throw new Error(text('DeleteChanged'));
      throw error;
    }
  }
  root.PagesUI = { text, localize, kind, paths, request, remove };
})(window);
