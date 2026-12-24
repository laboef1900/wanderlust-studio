(function () {
  'use strict';
  const { text, el, request } = JourneysUI;
  const $ = id => document.getElementById(id);
  let id = new URLSearchParams(location.search).get('id');
  let saved = null, language, session, stories = [], draft, busy = false, activeLocale = null, tabs = null, storySelect = null, ai = null;
  const automatic = { de: false, en: false };
  const controls = {};
  const editedFields = new WeakSet();
  function slugify(title) {
    return title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 100);
  }
  const guard = DraftGuard.createDraftGuard({ resource: id ? 'journey:' + id : 'journey:new',
    collect: () => ({ ...collect(), baseUpdatedAt: saved?.updatedAt }), onChange: () => { if (guard.isDirty()) $('journeyStatus').textContent = text('Dirty'); } });
  function collect() {
    const value = structuredClone(draft);
    for (const locale of language.locales) {
      const c = controls[locale]; if (!c) continue;
      Object.assign(value[locale], { title: c.title.value, slug: c.slug.value });
      // Textareas normalize CRLF and text inputs strip line breaks. Reading
      // either untouched control back would silently rewrite the stored text.
      if (editedFields.has(c.intro)) value[locale].intro = c.intro.value;
      if (value[locale].heroImage) {
        if (editedFields.has(c.alt)) value[locale].heroImage.alt = c.alt.value;
        // Preserve absent focus exactly until the author changes a focus control.
        if (editedFields.has(c.x) || editedFields.has(c.y) || value[locale].heroImage.focus) value[locale].heroImage.focus = { x: Number(c.x.value), y: Number(c.y.value) };
      }
    }
    return value;
  }
  function workingCopy(row) {
    const working = locale => ({ title: locale.title, slug: locale.slug, intro: locale.intro, heroImage: locale.heroImage, omitted: locale.omitted });
    return { de: working(row.de), en: working(row.en), members: [...row.members] };
  }
  function showError(error) { $('journeyError').hidden = false; $('journeyError').textContent = error.outcomeUnknown ? BuildReporting.text('unknown') : error.message || text('Failed'); $('journeyError').focus(); }
  function dirty() { guard.markDirty(); }
  function field(parent, locale, name, copy, kind = 'input') {
    // A per-locale field names its locale by code, as in the story and page editors.
    const label = el('label', text(copy, { code: locale.toUpperCase() })); const input = el(kind); input.id = 'journey-' + locale + '-' + name; label.setAttribute('for', input.id); parent.append(label, input); return input;
  }
  function heroPreview(locale) {
    const hero = draft[locale].heroImage, c = controls[locale];
    c.preview.hidden = !hero; c.alt.disabled = c.x.disabled = c.y.disabled = c.remove.disabled = !hero;
    // Alt text and framing describe a photo; without one they are not shown as dead fields.
    c.heroFields.hidden = !hero; c.remove.hidden = !hero;
    if (!hero) { c.preview.removeAttribute('src'); return; }
    const width = [640, 1280, 1920, 2560].filter(width => width <= hero.width)[0] || hero.width;
    c.preview.src = hero.src + '-' + width + '.' + (hero.format || 'webp'); c.preview.alt = hero.alt;
    c.preview.style.objectPosition = c.x.value + '% ' + c.y.value + '%';
  }
  // One DE/EN segmented control above one panel at a time, like the story editor:
  // the two languages never sit side by side at different heights.
  function renderTabs() {
    const list = $('journeyTabs'); list.replaceChildren();
    if (!language.locales.includes(activeLocale)) activeLocale = language.locales[0];
    for (const locale of language.locales) {
      const tab = el('button', undefined, 'tab-btn' + (locale === activeLocale ? ' active' : ''));
      tab.type = 'button'; tab.id = 'journey-tab-' + locale; tab.dataset.tab = locale;
      tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', 'journey-panel-' + locale);
      tab.setAttribute('aria-selected', locale === activeLocale ? 'true' : 'false'); tab.tabIndex = locale === activeLocale ? 0 : -1;
      // The story editor's labels: each language in its own name.
      tab.append(document.createTextNode({ de: 'Deutsch', en: 'English' }[locale] + ' '), el('span', locale.toUpperCase(), 'lang-code'));
      list.append(tab);
    }
    list.hidden = language.locales.length === 1;
    tabs = Tabs.wire(list, { onChange(name) { activeLocale = name; ai?.changed(); } });
  }
  function showLocale(locale) { tabs.select(locale); activeLocale = locale; ai?.changed(); }
  // The chip inside each tab carries that locale's state (DESIGN.md, "Locale tabs"):
  // not requested for publication, no title yet, or available.
  function syncTabStates() {
    for (const locale of language.locales) {
      const c = controls[locale], tab = $('journey-tab-' + locale); if (!c || !tab) continue;
      const state = draft[locale].omitted ? 'omitted' : !c.title.value.trim() ? 'missing' : 'available';
      SiteLanguage.tabState(tab, state, state === 'available' ? ''
        : SiteLanguage.text(state === 'omitted' ? 'OmittedLabel' : 'TitleEmpty', { language: SiteLanguage.names[locale] }));
    }
  }
  function renderLocales() {
    $('journeyLocales').replaceChildren();
    renderTabs();
    for (const locale of language.locales) {
      const value = draft[locale]; const section = el('section', undefined, 'journey-locale');
      section.id = 'journey-panel-' + locale; section.setAttribute('role', 'tabpanel');
      section.setAttribute('aria-labelledby', 'journey-tab-' + locale); section.hidden = locale !== activeLocale;
      const words = el('div', undefined, 'journey-locale__text'), picture = el('div', undefined, 'journey-locale__hero');
      section.append(words, picture);
      const c = controls[locale] = {};
      c.title = field(words, locale, 'title', 'Name'); c.title.maxLength = 200; c.title.value = value.title;
      c.slug = field(words, locale, 'slug', 'Slug'); c.slug.maxLength = 100; c.slug.value = value.slug; c.slug.readOnly = !!saved?.[locale].publishedAt;
      words.append(el('p', text('Locked'), 'muted'));
      c.title.addEventListener('input', () => {
        AdminField.valid(c.title);
        if (automatic[locale] && !c.slug.readOnly) c.slug.value = slugify(c.title.value);
      });
      c.slug.addEventListener('input', () => { automatic[locale] = c.slug.value === ''; });
      c.intro = field(words, locale, 'intro', 'Intro', 'textarea'); c.intro.maxLength = 2000; c.intro.value = value.intro;
      picture.append(el('h3', text('Hero', { code: locale.toUpperCase() }), 'section-label')); c.preview = el('img', undefined, 'journey-hero'); picture.append(c.preview);
      const actions = el('div', undefined, 'form-actions'); const choose = el('button', text('Choose'), 'btn-secondary'); choose.type = 'button';
      c.choose = choose;
      c.remove = el('button', text('Remove'), 'btn-remove'); c.remove.type = 'button'; actions.append(choose, c.remove); picture.append(actions);
      c.heroFields = el('div', undefined, 'journey-hero-fields'); picture.append(c.heroFields);
      c.alt = field(c.heroFields, locale, 'alt', 'Alt'); c.alt.value = value.heroImage?.alt || '';
      const focus = el('div', undefined, 'journey-focus'); c.heroFields.append(focus);
      for (const axis of ['x', 'y']) { const box = el('div'); focus.append(box); c[axis] = field(box, locale, axis, axis === 'x' ? 'FocusX' : 'FocusY'); c[axis].type = 'number'; c[axis].min = '0'; c[axis].max = '100'; c[axis].step = 'any'; c[axis].value = value.heroImage?.focus?.[axis] ?? 50; c[axis].addEventListener('input', () => heroPreview(locale)); }
      choose.addEventListener('click', () => MediaPicker.open({ onUnauthed: () => guard.redirectToLogin(), onPick(item) {
        draft = collect(); draft[locale].heroImage = { src: item.src, width: item.width, height: item.height, alt: item.alt?.[locale] || '', ...(item.format ? { format: item.format } : {}) };
        for (const input of [c.alt, c.x, c.y]) editedFields.delete(input);
        c.alt.value = draft[locale].heroImage.alt; c.x.value = c.y.value = 50; heroPreview(locale); dirty(); ai?.changed();
      } }));
      c.remove.addEventListener('click', () => { draft = collect(); draft[locale].heroImage = null; heroPreview(locale); dirty(); ai?.changed(); choose.focus(); });
      $('journeyLocales').append(section); heroPreview(locale);
    }
    syncTabStates();
  }
  function showHeading() { $('journeyHeading').textContent = text(id ? 'Edit' : 'New'); Auth.setPageTitle(text(id ? 'Edit' : 'New')); }
  function storyTitle(key) { return stories.find(story => story.translationKey === key)?.title || key; }
  function renderMembers(focusKey, action) {
    $('journeyMembers').replaceChildren(); $('journeyMembersEmpty').hidden = draft.members.length > 0;
    draft.members.forEach((key, index) => {
      const story = stories.find(story => story.translationKey === key); const item = el('li');
      item.append(el('strong', storyTitle(key)), el('p', text(story?.status === 'published' ? 'Published' : 'Draft'), 'muted'));
      const actions = el('div', undefined, 'form-actions');
      for (const [name, delta] of [['Up', -1], ['Down', 1], ['Remove', 0]]) {
        const button = el('button', text(name), name === 'Remove' ? 'btn-remove' : 'btn-secondary'); button.type = 'button'; button.dataset.member = key; button.dataset.action = name;
        button.setAttribute('aria-label', text(name) + ': ' + storyTitle(key)); button.disabled = name === 'Up' && index === 0 || name === 'Down' && index === draft.members.length - 1;
        button.addEventListener('click', () => {
          if (!delta) { draft.members.splice(index, 1); renderMembers(draft.members[Math.min(index, draft.members.length - 1)], 'Remove'); if (!draft.members.length) (storySelect?.trigger || $('journeyStory')).focus(); }
          else {
            [draft.members[index], draft.members[index + delta]] = [draft.members[index + delta], draft.members[index]];
            renderMembers(key, name); $('journeyOrderAnnouncement').textContent = text('Moved', { title: storyTitle(key), position: index + delta + 1, count: draft.members.length });
          }
          dirty(); ai?.changed();
        }); actions.append(button);
      }
      item.append(actions); $('journeyMembers').append(item);
    });
    $('journeyStory').replaceChildren();
    for (const story of stories) if (!draft.members.includes(story.translationKey)) { const option = el('option', story.title + ' · ' + text(story.status === 'published' ? 'Published' : 'Draft')); option.value = story.translationKey; $('journeyStory').append(option); }
    storySelect?.sync();
    $('journeyAdd').disabled = !stories.some(story => !draft.members.includes(story.translationKey)) || draft.members.length >= 50;
    if (focusKey) {
      const buttons = [...$('journeyMembers').querySelectorAll('button')];
      (buttons.find(button => button.dataset.member === focusKey && button.dataset.action === action && !button.disabled) || buttons.find(button => button.dataset.member === focusKey && !button.disabled))?.focus();
    }
  }
  function syncActions() {
    $('journeyPublish').hidden = !session?.isAdmin; $('journeyDelete').hidden = !session?.isAdmin || !id;
    $('journeyUnpublish').hidden = !session?.isAdmin || saved?.status !== 'published';
    for (const locale of language.locales) { controls[locale].slug.readOnly = !!saved?.[locale].publishedAt; }
  }
  function requireVisibleLanguages() {
    // Unpublish can return a newer bilingual draft to a single-language tab.
    // A restored copy can disagree with that saved coverage in either direction.
    const hidden = ['de', 'en'].find(locale => !language.locales.includes(locale)
      && (draft[locale].omitted !== true || (saved && saved[locale].omitted !== true)));
    if (!hidden) return true;
    cancelPublishDialog();
    showError(new Error(text('HiddenLanguage', { code: hidden.toUpperCase() })));
    return false;
  }
  // No untitled journeys: the primary language's title is the journey's name everywhere.
  // Checked before the form is disabled for the request, so the field can take focus.
  function canSubmit() {
    if (busy || !draft || !requireVisibleLanguages()) return false;
    const primary = language.primary, field = controls[primary]?.title;
    if (!field) return true;
    if (canonicalTitle(field.value).trim()) { AdminField.valid(field); return true; }
    showLocale(primary);
    AdminField.invalid(field, text('TitleRequired', { language: SiteLanguage.names[primary] }));
    return false;
  }
  // Match validateJourneyDraft and the API's strict UTC token, not a JSON
  // serialization: Postgres may return the hero's keys in a different order.
  function canonicalTitle(title) { return title.replace(/\p{C}/gu, ''); }
  function validRevision(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === value;
  }
  function sameHero(actual, expected) {
    if (!expected) return actual === null;
    return actual && Object.keys(actual).length === Object.keys(expected).length
      && actual.src === expected.src && actual.width === expected.width && actual.height === expected.height
      && actual.alt === expected.alt && actual.format === expected.format
      && (expected.focus ? actual.focus && Object.keys(actual.focus).length === 2
        && actual.focus.x === expected.focus.x && actual.focus.y === expected.focus.y : actual.focus === undefined);
  }
  function matchesDraft(row, payload) {
    return Array.isArray(row.members) && row.members.length === payload.members.length
      && payload.members.every((key, index) => row.members[index] === key)
      && ['de', 'en'].every(locale => {
        const actual = row[locale], expected = payload[locale];
        return actual && actual.omitted === expected.omitted && actual.title === canonicalTitle(expected.title)
          && actual.slug === expected.slug && actual.intro === expected.intro && sameHero(actual.heroImage, expected.heroImage);
      });
  }
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function validIdentity(row) {
    return typeof row?.id === 'string' && uuid.test(row.id)
      && (!id || (uuid.test(id) && row.id.toLowerCase() === id.toLowerCase())) && validRevision(row.updatedAt);
  }
  async function write(path, method, body, stage) {
    try {
      return await request(path, { method, body: JSON.stringify(body) }, guard);
    } catch (error) {
      if (error.outcomeUnknown) throw new Error(text(stage + 'Unknown'));
      throw new Error(text(stage + 'Refused') + ' ' + error.message);
    }
  }
  function checkGeneration(generation) {
    if (guard.snapshot() !== generation) throw new Error(text('Edited'));
  }
  async function save(payload, generation) {
    if (id && !validIdentity(saved)) throw new Error(text('RecoveryBaseMissing'));
    const baseUpdatedAt = saved?.updatedAt;
    let confirmSlugChange = false;
    const changed = language.locales.filter(locale => saved?.[locale].slug && saved[locale].slug !== payload[locale].slug);
    if (changed.length) {
      const paths = changed.map(locale => location.origin + JourneysUI.path(language, locale, saved[locale].slug) + '\n' + location.origin + JourneysUI.path(language, locale, payload[locale].slug)).join('\n\n');
      // A changed URL is a loss (the old address stops working), so the confirmation is the destructive kind.
      confirmSlugChange = await AdminConfirm.ask({ title: text('Rename'), body: text('RenameScope', { paths }), confirmLabel: text('Save'), danger: true });
      if (!confirmSlugChange) return null;
      checkGeneration(generation);
    }
    const result = id
      ? await write('/' + id, 'PUT', { ...payload, baseUpdatedAt, confirmSlugChange }, 'Save')
      : await write('', 'POST', payload, 'Save');
    if (!validIdentity(result) || (id && result.updatedAt <= baseUpdatedAt) || !matchesDraft(result, payload)
      || result.status !== (saved?.status ?? 'draft')
      || ['de', 'en'].some(locale => result[locale].publishedAt !== (saved?.[locale].publishedAt ?? null))) {
      throw new Error(text('SaveUnknown'));
    }
    // An acknowledged create belongs to this form even if newer edits arrived.
    // Move recovery and advance its base, but never replace or clean those edits.
    saved = result;
    if (!id) {
      id = result.id;
      history.replaceState(null, '', '/admin/journey-editor.html?id=' + encodeURIComponent(id));
      guard.setResource('journey:' + id);
      showHeading();
    }
    syncActions();
    checkGeneration(generation);
    draft = workingCopy(saved);
    for (const locale of language.locales) {
      controls[locale].title.value = draft[locale].title;
      automatic[locale] = !draft[locale].slug;
    }
    guard.markClean(generation);
    $('journeyStatus').textContent = text('Saved');
    return saved;
  }
  const editorCopy = EditorCopy[document.documentElement?.lang === 'de' ? 'de' : 'en'];
  const publishDialog = $('publishDialog');
  const publishDialogStatus = $('publishDialogStatus');
  const publishDialogConfirm = $('publishDialogConfirm');
  $('publishDialogTitle').textContent = editorCopy.publishDialogTitle;
  $('publishDialogIntro').textContent = editorCopy.publishDialogIntro;
  publishDialog.querySelector('legend').textContent = editorCopy.publishDialogLanguages;
  $('publishDialogRebuild').textContent = editorCopy.publishDialogRebuild;
  $('publishDialogCancel').textContent = editorCopy.publishDialogCancel;
  publishDialogConfirm.textContent = editorCopy.publishDialogConfirm;
  let publishOpening = null;

  function syncPublishDialog(opening) {
    const payload = collect();
    const incomplete = [];
    for (const row of opening.rows) {
      const locale = row.locale, fields = controls[locale], value = payload[locale];
      if (row.forced && row.input) row.input.checked = true;
      value.omitted = !row.forced && !row.input.checked;
      const missing = [];
      if (!value.omitted) {
        const code = locale.toUpperCase();
        if (!canonicalTitle(value.title).trim()) missing.push([text('Name', { code }), fields.title]);
        if (!value.slug.trim()) missing.push([text('Slug', { code }), fields.slug]);
        if (!value.intro.trim()) missing.push([text('Intro', { code }), fields.intro]);
        if (!value.heroImage?.src) missing.push([text('Hero', { code }), fields.choose]);
        // The description control is only available after choosing a photo.
        if (!value.heroImage?.alt.trim()) missing.push([text('Alt'), value.heroImage && fields.alt]);
      }
      row.item.classList.toggle('is-excluded', value.omitted);
      row.item.classList.toggle('is-incomplete', missing.length > 0);
      row.fixes.replaceChildren();
      if (!missing.length) {
        row.state.textContent = value.omitted ? editorCopy.publishDialogPrivate : text('FieldsComplete');
        continue;
      }
      incomplete.push(row.name);
      row.state.textContent = editorCopy.publishDialogMissing.replace('{fields}', () => missing.map(([name]) => name).join(', '));
      for (const [name, target] of missing) {
        if (!target) continue;
        const fix = el('button', name, 'publish-lang__fix');
        fix.type = 'button';
        fix.setAttribute('aria-label', editorCopy.publishDialogFixName.replace('{field}', () => name).replace('{language}', () => row.name));
        fix.addEventListener('click', () => {
          if (publishOpening !== opening) return;
          cancelPublishDialog();
          showLocale(locale);
          target.focus();
          target.scrollIntoView({ block: 'center' });
        });
        row.fixes.append(fix);
      }
    }
    const missingStories = !payload.members.length;
    $('publishDialogStory').hidden = !missingStories;
    publishDialogStatus.textContent = [
      incomplete.length ? text('Incomplete', { languages: incomplete.join(', ') }) : '',
      missingStories ? text('NoMembers') : '',
    ].filter(Boolean).join(' ');
    publishDialogConfirm.disabled = missingStories || incomplete.length > 0;
    return publishDialogConfirm.disabled ? null : payload;
  }

  function cancelPublishDialog() {
    if (!publishOpening) return;
    publishOpening = null;
    if (publishDialog.open) publishDialog.close();
  }

  function openPublishDialog() {
    if (!session?.isAdmin || !canSubmit()) return;
    const opening = { rows: [] };
    const choice = language.locales.length > 1;
    opening.rows = language.locales.map((locale) => {
      const forced = locale === language.primary || !!saved?.[locale]?.publishedAt;
      const row = { locale, name: locale === 'de' ? editorCopy.languageGerman : editorCopy.languageEnglish,
        forced, input: null, fixes: el('div', undefined, 'journey-fixes'),
        item: document.createElement('li'), state: el('p', '', 'publish-lang__state') };
      row.item.className = 'publish-lang';
      row.state.id = 'publishDialogState-' + locale;
      if (choice) {
        const label = document.createElement('label');
        label.className = 'check-field publish-lang__choice';
        row.input = document.createElement('input');
        row.input.type = 'checkbox';
        row.input.checked = forced || !draft[locale].omitted;
        row.input.disabled = forced;
        const note = el('p', locale === language.primary
          ? editorCopy.publishDialogPrimary
          : forced ? text('CoverageLocked') : editorCopy.languageCoverageHelp, 'help publish-lang__note');
        note.id = 'publishDialogNote-' + locale;
        row.input.setAttribute('aria-describedby', note.id + ' ' + row.state.id);
        row.input.addEventListener('change', () => { if (publishOpening === opening) syncPublishDialog(opening); });
        label.append(row.input, row.name);
        row.item.append(label, note);
      } else {
        row.item.append(el('p', row.name, 'publish-lang__name'));
      }
      const slug = controls[locale]?.slug.value.trim();
      if (slug) row.item.append(el('p', location.origin + JourneysUI.path(language, locale, slug), 'publish-lang__url'));
      row.item.append(row.state, row.fixes);
      return row;
    });
    publishDialog.querySelector('.publish-languages__list').replaceChildren(...opening.rows.map((row) => row.item));
    syncPublishDialog(opening);
    const toggleable = opening.rows.some((row) => row.input && !row.forced);
    $('publishDialogIntro').hidden = !toggleable;
    publishDialog.setAttribute('aria-describedby', toggleable ? 'publishDialogIntro' : 'publishDialogRebuild');
    publishOpening = opening;
    publishDialog.showModal();
  }

  $('publishDialogCancel').addEventListener('click', () => cancelPublishDialog());
  publishDialog.addEventListener('cancel', (event) => { event.preventDefault(); cancelPublishDialog(); });
  publishDialog.addEventListener('close', () => { if (!publishDialog.open) cancelPublishDialog(); });
  $('publishDialogStory').addEventListener('click', () => {
    if (!publishOpening) return;
    cancelPublishDialog();
    const target = storySelect?.trigger || $('journeyStory');
    target.focus();
    target.scrollIntoView({ block: 'center' });
  });
  publishDialogConfirm.addEventListener('click', () => {
    const opening = publishOpening;
    if (!opening || !publishDialog.open || !session?.isAdmin || busy || !requireVisibleLanguages()) return;
    const payload = syncPublishDialog(opening);
    if (!payload) return;
    for (const row of opening.rows) {
      const omitted = payload[row.locale].omitted;
      if (draft[row.locale].omitted !== omitted) {
        draft[row.locale].omitted = omitted;
        dirty();
      }
    }
    syncTabStates();
    const generation = guard.snapshot();
    cancelPublishDialog();
    void operate(() => publishNow(payload, generation));
  });

  async function publishNow(payload, generation) {
    checkGeneration(generation);
    if (id && !validIdentity(saved)) throw new Error(text('RecoveryBaseMissing'));
    const needsSave = !id || guard.isDirty() || !matchesDraft(saved, payload);
    const acknowledged = needsSave ? await save(payload, generation) : saved;
    if (!acknowledged) return;
    checkGeneration(generation);
    const baseUpdatedAt = acknowledged.updatedAt, title = acknowledged[language.primary].title;
    const stage = needsSave ? 'SavedPublish' : 'Publish';
    const result = await write('/' + acknowledged.id + '/publish', 'POST', { baseUpdatedAt }, stage);
    if (!validIdentity(result?.saved) || result.saved.status !== 'published' || !matchesDraft(result.saved, payload)) {
      throw new Error(text(stage + 'Unknown'));
    }
    saved = result.saved;
    if (guard.snapshot() === generation) {
      draft = workingCopy(saved);
      for (const locale of ['de', 'en']) automatic[locale] = !draft[locale].slug;
      renderLocales(); renderMembers();
    } else {
      saved.updatedAt = baseUpdatedAt;
    }
    syncActions();
    BuildReporting.renderOutcome($('journeyStatus'), 'publish', result, { title });
  }

  async function lifecycle(action) {
    if (guard.isDirty()) throw new Error(text('SaveFirst'));
    const generation = guard.snapshot(), baseUpdatedAt = saved.updatedAt;
    const title = saved[language.primary].title || text('New');
    if (!await AdminConfirm.ask({ title: text(action), body: text(action + 'Scope', { title, count: saved.members.length }), confirmLabel: text(action), danger: true, tone: 'publish' })) return;
    const deleting = action === 'Delete';
    const result = await request('/' + id + (deleting ? '' : '/' + action.toLowerCase()), { method: deleting ? 'DELETE' : 'POST' }, guard);
    if (deleting) {
      id = null;
      AdminFlash.set(BuildReporting.describeOutcome('delete', result, { title }));
      location.href = '/admin/journeys.html';
      return;
    }
    saved = result.saved;
    if (guard.snapshot() === generation) {
      draft = workingCopy(saved);
      for (const locale of ['de', 'en']) automatic[locale] = !draft[locale].slug;
      renderLocales(); renderMembers();
    } else {
      saved.updatedAt = baseUpdatedAt;
    }
    syncActions();
    BuildReporting.renderOutcome($('journeyStatus'), action.toLowerCase(), result, { title });
  }
  async function operate(fn) {
    if (busy || !draft || (!id && saved)) return;
    const opener = document.activeElement;
    busy = true; $('journeyFields').disabled = true; $('journeyError').hidden = true; $('journeyStatus').textContent = text('Busy'); ai?.changed();
    try { await fn(); } catch (error) { $('journeyStatus').textContent = guard.isDirty() ? text('Dirty') : ''; showError(error); }
    finally {
      busy = false; $('journeyFields').disabled = !draft || (!id && !!saved);
      ai?.refresh();
      if ($('journeyError').hidden) {
        if ($('journeyStatus').textContent === text('Busy')) $('journeyStatus').textContent = !id && saved ? '' : !saved ? '' : text(guard.isDirty() ? 'Dirty' : saved.status === 'published' ? 'Published' : 'Draft');
        if ((!id && saved) || !opener || opener.disabled) $('journeyStatus').focus();
        else opener.focus();
      }
    }
  }
  function aiSnapshot() {
    const current = draft ? collect() : {
      de: { title: '', slug: '', intro: '', heroImage: null, omitted: false },
      en: { title: '', slug: '', intro: '', heroImage: null, omitted: true },
      members: [],
    };
    const locales = language ? [...language.locales] : [];
    const locale = activeLocale || locales[0] || 'de';
    const storyTitles = new Map(stories.map(story => [story.translationKey, story.title || story.translationKey]));
    return {
      id, locale, locales,
      busy: busy || !draft || $('journeyFields').disabled,
      members: [...current.members],
      draft: current, storyTitles,
      comparable: {
        id, updatedAt: saved?.updatedAt || null, locale, locales,
        members: current.members, de: current.de, en: current.en,
      },
    };
  }
  function applyAiPatch(locale, patch, restore) {
    const c = controls[locale];
    if (!c) return null;
    const before = { ...collect()[locale], automaticSlug: automatic[locale] };
    draft = collect();
    if (typeof patch.title === 'string') {
      draft[locale].title = patch.title;
      c.title.value = patch.title;
      AdminField.valid(c.title);
    }
    if (typeof patch.intro === 'string') {
      draft[locale].intro = patch.intro;
      c.intro.value = patch.intro;
      editedFields.delete(c.intro);
    }
    if (restore) {
      if (!c.slug.readOnly && typeof patch.slug === 'string') {
        draft[locale].slug = patch.slug;
        c.slug.value = patch.slug;
      }
      if (typeof patch.automaticSlug === 'boolean') automatic[locale] = patch.automaticSlug;
    } else if (typeof patch.title === 'string' && automatic[locale] && !c.slug.readOnly) {
      const nextSlug = slugify(patch.title);
      draft[locale].slug = nextSlug;
      c.slug.value = nextSlug;
    }
    if (Object.hasOwn(patch, 'heroImage')) {
      draft[locale].heroImage = patch.heroImage ? structuredClone(patch.heroImage) : null;
      for (const input of [c.alt, c.x, c.y]) editedFields.delete(input);
      c.alt.value = draft[locale].heroImage?.alt || '';
      c.x.value = draft[locale].heroImage?.focus?.x ?? 50;
      c.y.value = draft[locale].heroImage?.focus?.y ?? 50;
      heroPreview(locale);
    }
    dirty();
    syncTabStates();
    return before;
  }
  function onEdit(event) { editedFields.add(event.target); dirty(); syncTabStates(); ai?.changed(); }
  $('journeyForm').addEventListener('input', onEdit);
  $('journeyForm').addEventListener('change', onEdit);
  $('journeyForm').addEventListener('submit', event => { event.preventDefault(); if (!canSubmit()) return; void operate(() => save(collect(), guard.snapshot())); });
  $('journeyPublish').addEventListener('click', () => openPublishDialog());
  for (const action of ['Unpublish', 'Delete']) $('journey' + action).addEventListener('click', () => {
    if (session?.isAdmin && id) void operate(() => lifecycle(action));
  });
  $('journeyAdd').addEventListener('click', () => { const key = $('journeyStory').value; if (!key || draft.members.includes(key) || draft.members.length >= 50) return; draft.members.push(key); renderMembers(key, 'Remove'); dirty(); ai?.changed(); });
  (async () => {
    JourneysUI.localize(document); showHeading();
    storySelect = window.AdminSelect ? AdminSelect.enhance($('journeyStory'), { label: text('Select') }) : null;
    try {
      session = await Auth.ensureAuthed(); if (!session) return; guard.initialize(session.userId); Auth.renderHeader(session); language = await SiteLanguage.get();
      const response = await fetch('/posts', { cache: 'no-store' }); if (!response.ok) throw new Error(text('Failed')); stories = await response.json();
      if (id) saved = await request('/' + id, {}, guard);
      const empty = locale => ({ title: '', slug: '', intro: '', heroImage: null, omitted: !language.locales.includes(locale) });
      draft = saved ? workingCopy(saved) : { de: empty('de'), en: empty('en'), members: [] };
      for (const locale of ['de', 'en']) automatic[locale] = !draft[locale].slug;
      renderLocales(); renderMembers(); syncActions(); $('journeyFields').disabled = false;
      ai = window.JourneyAI && window.LLM ? window.JourneyAI.create({
        copy: editorCopy,
        snapshot: aiSnapshot,
        commitDraft: (locale, patch) => applyAiPatch(locale, patch, false),
        commitTranslation: (locale, patch) => applyAiPatch(locale, patch, false),
        restoreTranslation: (locale, before) => applyAiPatch(locale, before, true),
        focusTitle: (locale) => controls[locale]?.title?.focus({ preventScroll: true }),
        notice: (message) => { $('journeyError').hidden = true; $('journeyStatus').textContent = message; },
        on401: () => guard.redirectToLogin(),
        isAdmin: () => !!session?.isAdmin,
      }) : null;
      $('journeyStatus').textContent = saved ? text(saved.status === 'published' ? 'Published' : 'Draft') + (saved.hasUnpublishedChanges ? ' · ' + text('Changes') : '') : '';
      const stash = guard.tryRestore();
      if (stash && !guard.wasDismissed(stash)) {
        if (await AdminConfirm.ask({ title: text('Restore'), body: text('RestoreScope'), confirmLabel: text('Restore') })) {
          const p = stash.payload;
          if (p.de && p.en && Array.isArray(p.members)) {
            draft = { de: p.de, en: p.en, members: p.members };
            for (const locale of ['de', 'en']) automatic[locale] = !draft[locale].slug;
            if (saved) saved.updatedAt = p.baseUpdatedAt;
            guard.adopt(stash); renderLocales(); renderMembers(); syncActions(); dirty(); ai?.refresh();
          }
        } else guard.dismissRestore(stash);
      }
    } catch (error) { $('journeyStatus').textContent = ''; showError(error); }
  })();
})();
