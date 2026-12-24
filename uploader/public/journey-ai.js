// Journey AI helpers:
// 1. Generate title & plain-text intro from the journey's member stories in travel order,
//    browser-direct to the Story drafting provider (`GET /ai-config?purpose=drafting`).
// 2. Translate title, intro (and hero alt, copying hero locally) between DE and EN,
//    browser-direct to the Article translation provider (`GET /ai-config?purpose=translation`).
// @ai-warning Provider API keys live only in request-local variables for one request:
// never on controller state, request objects, the DOM or browser storage.
// @ai-warning Coordinates, image URLs, EXIF and raw Media rows never leave the browser.
window.JourneyAI = (function () {
  'use strict';

  const PROVIDERS = ['lm-studio', 'openrouter', 'deepseek', 'anthropic', 'openai', 'custom'];
  const KEYED_PROVIDERS = ['openrouter', 'deepseek', 'anthropic', 'openai'];
  const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
  const LONE_SURROGATE = /\p{Cs}/u;
  const DATE = /^\d{4}-\d{2}-\d{2}$/;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  function cleanOneLine(value, max) {
    if (typeof value !== 'string') return '';
    let text = value.replace(/\s+/gu, ' ').replace(/\p{C}/gu, '').trim();
    if (text.length > max) {
      const cut = text.slice(0, max);
      const space = cut.lastIndexOf(' ');
      text = (space > max * 0.6 ? cut.slice(0, space) : cut).trim();
    }
    return /[\uD800-\uDBFF]$/.test(text) ? text.slice(0, -1) : text;
  }

  /**
   * Plain-text summary from story Markdown: strips fenced blocks (including
   * galleries), images, link URLs, raw URLs, HTML tags and Markdown syntax so
   * no image URLs or markup leave the browser.
   */
  function summarizeMarkdown(markdown, maxLength) {
    if (typeof markdown !== 'string' || !markdown.trim() || maxLength < 1) return '';
    const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
    const kept = [];
    let fence = null;
    for (const raw of lines) {
      const trimmed = raw.trimStart();
      if (fence) {
        if (trimmed.startsWith(fence) && trimmed.slice(fence.length).trim() === '') fence = null;
        continue;
      }
      const open = /^(?:`{3,}|~{3,})/.exec(trimmed);
      if (open) { fence = open[0]; continue; }
      // Drop reference-style link definitions ("[id]: https://...").
      if (/^\[[^\]\n]+\]:\s/.test(trimmed)) continue;
      kept.push(raw.replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, ''));
    }
    const stripped = kept.join(' ')
      .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, ' ')
      .replace(/!\[[^\]\n]*\]\[[^\]\n]*\]/g, ' ')
      .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, '$1')
      .replace(/\[([^\]\n]+)\]\[[^\]\n]*\]/g, '$1')
      .replace(/<[^>]*>/g, ' ')
      .replace(/(?:https?:\/\/|www\.|mailto:|xmpp:)\S+/gi, ' ')
      .replace(/[*_`~]+/g, '');
    return cleanOneLine(stripped, maxLength);
  }

  function validDate(value) {
    if (typeof value !== 'string' || !DATE.test(value)) return false;
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  }

  /**
   * Builds the allow-listed ordered story payload for `LLM.draftJourney()`.
   * Coordinates, image URLs and non-text fields are never copied.
   */
  function buildStoryPayload(pairs, locale, fallbackTitles) {
    const limits = window.LLM.JOURNEY_DRAFT_LIMITS;
    const other = locale === 'de' ? 'en' : 'de';
    const count = Math.max(1, pairs.length);
    const summaryCap = Math.min(600, Math.max(120, Math.floor(20000 / count)));
    const items = pairs.map((pair, index) => {
      const primary = pair?.[locale];
      const secondary = pair?.[other];
      const key = pair?.translationKey || '';
      const rawTitle = (primary?.title || '').trim() || (secondary?.title || '').trim() ||
        (fallbackTitles && fallbackTitles.get(key)) || key || ('Story ' + (index + 1));
      const item = { order: index + 1, title: cleanOneLine(rawTitle, limits.storyTitle) || ('Story ' + (index + 1)) };
      const date = pair?.shared?.date;
      if (validDate(date)) item.date = date;
      const country = cleanOneLine((primary?.country || '').trim() || (secondary?.country || '').trim(), limits.country);
      if (country) item.country = country;
      const rawRegion = typeof pair?.shared?.region === 'string' ? pair.shared.region.trim() : '';
      const region = cleanOneLine((window.AdminFormat && rawRegion ? window.AdminFormat.region(rawRegion) : rawRegion), limits.region);
      if (region) item.region = region;
      if (Array.isArray(pair?.shared?.stops)) {
        const stops = pair.shared.stops
          .map((stop) => cleanOneLine(stop && typeof stop.name === 'string' ? stop.name : '', limits.stop))
          .filter(Boolean)
          .slice(0, limits.stops);
        if (stops.length) item.stops = stops;
      }
      const excerpt = cleanOneLine((primary?.excerpt || '').trim() || (secondary?.excerpt || '').trim(), limits.storyExcerpt);
      if (excerpt) item.excerpt = excerpt;
      const markdown = (primary?.bodyMarkdown || '').trim() || (secondary?.bodyMarkdown || '').trim();
      const summary = summarizeMarkdown(markdown, summaryCap);
      if (summary && summary !== excerpt) item.summary = summary;
      return item;
    });
    // Guarantee total serialized size stays within the transport ceiling even for 50 dense stories.
    const serializedLength = () => JSON.stringify({ locale, stories: items }).length;
    if (serializedLength() > limits.totalInput) {
      for (const item of items) delete item.summary;
    }
    if (serializedLength() > limits.totalInput) {
      const cap = Math.max(60, Math.floor(12000 / count));
      for (const item of items) {
        if (item.excerpt) item.excerpt = cleanOneLine(item.excerpt, cap);
      }
    }
    if (serializedLength() > limits.totalInput) {
      for (const item of items) { delete item.excerpt; delete item.stops; }
    }
    return items;
  }

  function hasInvalidControl(text) {
    return CONTROL.test(text) || LONE_SURROGATE.test(text);
  }

  /** Extracts allow-listed translation slots from a Journey locale draft. */
  function extractTranslationSlots(source) {
    const slots = [];
    const title = typeof source?.title === 'string' ? source.title : '';
    const intro = typeof source?.intro === 'string' ? source.intro : '';
    const heroAlt = source?.heroImage?.src && typeof source.heroImage.alt === 'string' ? source.heroImage.alt : '';
    if (title.length > 200 || intro.length > 2000 || heroAlt.length > 1000 ||
        hasInvalidControl(title) || hasInvalidControl(intro) || hasInvalidControl(heroAlt)) {
      return { error: 'invalid_source', slots: [] };
    }
    if (title.trim()) slots.push({ id: 'title', text: title });
    if (intro.trim()) slots.push({ id: 'intro', text: intro });
    if (heroAlt.trim()) slots.push({ id: 'heroAlt', text: heroAlt });
    return { error: null, slots };
  }

  /** Validates model slot output against Journey schema caps without silent truncation. */
  function parseTranslatedFields(output, source, expectedSlots) {
    if (!output || !Array.isArray(output.translations)) throw new Error('Invalid article translation response');
    const byId = new Map();
    for (const slot of output.translations) byId.set(slot.id, slot.text);
    for (const slot of expectedSlots) {
      if (!byId.has(slot.id)) throw new Error('Invalid article translation response');
    }
    let title = '';
    if (byId.has('title')) {
      title = byId.get('title').replace(/\s+/gu, ' ').replace(/\p{C}/gu, '').trim();
      if (!title || title.length > 200) throw new Error('Invalid article translation response');
    }
    let intro = '';
    if (byId.has('intro')) {
      intro = byId.get('intro').replace(/\r\n?/g, '\n').trim();
      if (!intro || intro.length > 2000 || hasInvalidControl(intro)) throw new Error('Invalid article translation response');
    }
    let heroImage;
    if (source?.heroImage?.src) {
      let alt = '';
      if (byId.has('heroAlt')) {
        alt = byId.get('heroAlt').replace(/\s+/gu, ' ').replace(/\p{C}/gu, '').trim();
        if (!alt || alt.length > 1000) throw new Error('Invalid article translation response');
      }
      heroImage = { ...structuredClone(source.heroImage), alt };
    }
    return { title, intro, ...(heroImage !== undefined ? { heroImage } : {}) };
  }

  function describeConfig(config, promptCheck) {
    if (!config || typeof config !== 'object' || typeof config.providerId !== 'string' || !config.providerId ||
        typeof config.providerName !== 'string' || !config.providerName || !PROVIDERS.includes(config.providerKind) ||
        typeof config.model !== 'string' || !config.model.trim() || !Number.isInteger(config.timeoutMs) || config.timeoutMs < 1000 ||
        typeof config.baseUrl !== 'string' || !promptCheck(config.prompt)) return null;
    let url;
    try { url = new URL(config.baseUrl); } catch (_) { return null; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return {
      providerId: config.providerId, providerName: config.providerName, providerKind: config.providerKind,
      baseUrl: config.baseUrl, model: config.model, timeoutMs: config.timeoutMs, prompt: config.prompt,
    };
  }

  async function readPurposeConfig(purpose, promptCheck, signal, isCurrent) {
    let config = null;
    try {
      const loaded = await window.LLM.readAiConfig('/ai-config?purpose=' + purpose, signal);
      config = loaded.config;
      if (!isCurrent()) return null;
      if (loaded.status === 401) return { unauthorized: true };
      if (!config || typeof config !== 'object') {
        const error = new Error('AI configuration unavailable'); error.code = 'config'; throw error;
      }
      let apiKey = config.apiKey;
      config.apiKey = null;
      const prepared = describeConfig(config, promptCheck);
      if (!prepared) {
        const error = new Error('AI configuration unavailable'); error.code = 'config'; throw error;
      }
      if (prepared.providerKind === 'lm-studio' || typeof apiKey !== 'string' || !apiKey.trim()) apiKey = null;
      if (KEYED_PROVIDERS.includes(prepared.providerKind) && !apiKey) {
        const error = new Error('AI credential unavailable'); error.code = 'missing_key'; throw error;
      }
      return { prepared, apiKey };
    } catch (error) {
      if (error && (error.code === 'config' || error.code === 'missing_key')) throw error;
      const wrapped = new Error('AI configuration unavailable'); wrapped.code = 'config'; throw wrapped;
    } finally {
      if (config && typeof config === 'object') config.apiKey = null;
      config = null;
    }
  }

  function trapFocus(dialog, onEscape) {
    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); onEscape(); return; }
      if (event.key !== 'Tab') return;
      const focusable = Array.from(dialog.querySelectorAll('button, a[href], input, textarea, [tabindex]'))
        .filter((node) => !node.disabled && node.tabIndex >= 0 && !node.closest('[hidden]'));
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (!focusable.includes(document.activeElement) ||
          (event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    });
  }

  function create(options) {
    const $ = (id) => document.getElementById(id);
    const copy = options.copy;
    const text = (key, values = {}) => copy[key].replace(/\{(\w+)\}/g, (match, name) => (Object.hasOwn(values, name) ? String(values[name]) : match));
    const localeName = (locale) => copy[locale === 'de' ? 'translationGerman' : 'translationEnglish'];
    const destinationLine = (prepared) => text('translationDestination', {
      provider: prepared.providerName, kind: prepared.providerKind,
      endpoint: prepared.baseUrl, model: prepared.model, timeout: String(prepared.timeoutMs / 1000),
    });

    // =========================================================================
    // 1. Generate Journey Title & Intro from stories in travel order
    // =========================================================================
    const draftTrigger = $('journeyGenerate');
    const draftDialog = $('journeyDraftDialog');
    const draftClose = $('journeyDraftClose');
    const draftDestination = $('journeyDraftDestination');
    const draftStoriesList = $('journeyDraftStories');
    const draftStatus = $('journeyDraftStatus');
    const draftSpinner = $('journeyDraftSpinner');
    const draftSettingsRow = $('journeyDraftSettingsRow');
    const draftSettings = $('journeyDraftSettings');
    const draftAskAdmin = $('journeyDraftAskAdmin');
    const draftResult = $('journeyDraftResult');
    const draftResultTitle = $('journeyDraftResultTitle');
    const draftResultIntro = $('journeyDraftResultIntro');
    const draftReplaceRow = $('journeyDraftReplaceRow');
    const draftReplace = $('journeyDraftReplace');
    const draftReplaceLabel = $('journeyDraftReplaceLabel');
    const draftGenerateBtn = $('journeyDraftGenerate');
    const draftAgainBtn = $('journeyDraftAgain');
    const draftCancelBtn = $('journeyDraftCancel');
    const draftApplyBtn = $('journeyDraftApply');

    for (const [id, key] of Object.entries({
      journeyDraftClose: 'draftClose',
      journeyDraftStoriesHeading: 'journeyDraftStoriesHeading',
      journeyDraftPrivacy: 'journeyDraftPrivacy',
      journeyDraftResultTitleLabel: 'journeyDraftResultTitle',
      journeyDraftResultIntroLabel: 'journeyDraftResultIntro',
      journeyDraftGenerate: 'journeyDraftGenerate',
      journeyDraftAgain: 'draftGenerateAgain',
      journeyDraftCancel: 'draftCancel',
      journeyDraftSettings: 'draftSettingsLink',
      journeyDraftAskAdmin: 'draftAskAdmin',
    })) $(id).textContent = copy[key];

    const draftTriggerLabel = document.createElement('span');
    draftTriggerLabel.className = 'btn-icon__label';
    draftTriggerLabel.textContent = copy.journeyDraftAction;
    draftTrigger.replaceChildren(window.AdminIcons.ai(), draftTriggerLabel);
    draftTrigger.hidden = false;

    let draftEpoch = 0;
    let draftOpening = null;
    let draftActive = null;
    let draftShown = null;
    let draftApplying = false;
    let draftQueuedClose = 0;

    function draftSay(message, state, settings = false) {
      draftDialog.dataset.state = state;
      draftStatus.textContent = message;
      draftSettingsRow.hidden = !settings;
      const admin = !!(options.isAdmin && options.isAdmin());
      draftSettings.hidden = !admin;
      draftAskAdmin.hidden = admin;
    }

    function draftSetBusy(busy) {
      draftDialog.setAttribute('aria-busy', String(busy));
      draftSpinner.hidden = !busy;
      if (busy) {
        draftCancelBtn.hidden = false;
        draftCancelBtn.focus({ preventScroll: true });
        draftGenerateBtn.hidden = true;
        draftAgainBtn.hidden = true;
        draftApplyBtn.hidden = true;
      } else {
        const hadFocus = document.activeElement === draftCancelBtn;
        draftCancelBtn.hidden = true;
        if (hadFocus) draftShowControls(true);
      }
    }

    function draftShowControls(refocus = false) {
      const reviewing = !!draftShown;
      const ready = !!draftOpening && draftOpening.available && !!draftOpening.prepared && !!draftOpening.stories;
      draftGenerateBtn.hidden = reviewing || !draftOpening || !draftOpening.available;
      draftGenerateBtn.disabled = !ready;
      draftAgainBtn.hidden = !reviewing;
      draftAgainBtn.disabled = !ready;
      draftApplyBtn.hidden = !reviewing;
      draftApplyBtn.disabled = !reviewing || (draftShown.replace && !draftReplace.checked);
      if (refocus && draftDialog.open) {
        const target = !draftApplyBtn.hidden && !draftApplyBtn.disabled ? draftApplyBtn
          : !draftGenerateBtn.hidden && !draftGenerateBtn.disabled ? draftGenerateBtn : draftClose;
        target.focus({ preventScroll: true });
      }
    }

    function draftRelease() {
      draftEpoch++;
      draftActive?.controller.abort();
      draftActive = null;
      draftSetBusy(false);
    }

    function draftClearResult() {
      draftShown = null;
      draftResult.hidden = true;
      draftResultTitle.value = '';
      draftResultIntro.value = '';
      draftReplace.checked = false;
      draftReplaceRow.hidden = true;
    }

    function draftErrorMessage(error) {
      const message = error && typeof error.message === 'string' ? error.message : '';
      if (error && error.code === 'missing_key') return [copy.draftMissingKey, true];
      if (error && error.code === 'config') return [copy.draftConfigFailed, true];
      if (error && error.code === 'stories_failed') return [copy.journeyDraftStoriesFailed, false];
      if (error && error.name === 'TimeoutError') return [copy.draftTimedOut, false];
      if (error && error.name === 'AbortError') return [copy.draftCancelled, false];
      if (/^Journey draft HTTP (401|403)$/.test(message)) return [copy.draftAuthentication, true];
      if (message === 'Invalid journey draft response' ||
          /^Journey draft response (was incomplete|was truncated|exceeded limit)$/.test(message)) {
        return [copy.journeyDraftInvalidOutput, false];
      }
      if (/^Invalid journey draft (request|endpoint|timeout)$/.test(message)) return [copy.draftConfigFailed, true];
      return [copy.draftProviderFailed, false];
    }

    async function loadMemberStories(keys, signal, isCurrent) {
      const results = await Promise.all(keys.map(async (key) => {
        const response = await fetch('/posts/' + encodeURIComponent(key), { cache: 'no-store', signal });
        if (!isCurrent()) return null;
        if (response.status === 401) return { unauthorized: true };
        if (!response.ok) {
          const error = new Error('Story fetch failed'); error.code = 'stories_failed'; throw error;
        }
        return response.json();
      }));
      if (!isCurrent()) return null;
      if (results.some((entry) => entry && entry.unauthorized)) return { unauthorized: true };
      return { pairs: results };
    }

    async function loadDraftPreparation(op) {
      const controller = new AbortController();
      op.prepController = controller;
      const isCurrent = () => op === draftOpening && draftDialog.open && !controller.signal.aborted;
      draftSay(copy.journeyDraftLoading, 'opening');
      try {
        const [configResult, storiesResult] = await Promise.all([
          readPurposeConfig('drafting', window.LLM.isDraftingPrompt, controller.signal, isCurrent),
          loadMemberStories(op.snapshot.members, controller.signal, isCurrent),
        ]);
        if (!isCurrent() || !configResult || !storiesResult) return;
        if (configResult.unauthorized || storiesResult.unauthorized) {
          closeDraftDialog();
          options.on401();
          return;
        }
        configResult.apiKey = null;
        op.prepared = configResult.prepared;
        op.stories = buildStoryPayload(storiesResult.pairs, op.locale, op.snapshot.storyTitles);
        draftDestination.textContent = destinationLine(op.prepared);
        if (!draftShown && !draftActive && op.available) {
          draftSay(copy.journeyDraftReady, 'ready');
          draftShowControls();
        }
      } catch (error) {
        if (!isCurrent()) return;
        const [message, settings] = draftErrorMessage(error);
        draftSay(message, 'error', settings);
        draftShowControls();
      }
    }

    function openDraftDialog() {
      if (draftDialog.open) return;
      const snapshot = options.snapshot();
      draftRelease();
      draftClearResult();
      const locale = snapshot.locale;
      draftOpening = { locale, snapshot, prepared: null, stories: null, available: false, prepController: null };
      $('journeyDraftHeading').textContent = text('journeyDraftHeading', { language: localeName(locale) });
      draftDestination.textContent = '';
      draftResultTitle.setAttribute('lang', locale);
      draftResultIntro.setAttribute('lang', locale);
      draftApplyBtn.textContent = text('journeyDraftApply', { language: localeName(locale) });
      draftStoriesList.replaceChildren();
      for (const key of snapshot.members) {
        const li = document.createElement('li');
        li.textContent = snapshot.storyTitles.get(key) || key;
        draftStoriesList.append(li);
      }
      $('journeyDraftStoriesSection').hidden = snapshot.members.length === 0;
      draftDialog.showModal();
      draftClose.focus({ preventScroll: true });
      if (snapshot.busy) {
        draftSay(copy.journeyDraftUnavailable, 'unavailable');
        draftShowControls();
        return;
      }
      if (!snapshot.members.length) {
        draftSay(copy.journeyDraftNeedsStories, 'unavailable');
        draftShowControls();
        return;
      }
      draftOpening.available = true;
      draftShowControls();
      void loadDraftPreparation(draftOpening);
    }

    function closeDraftDialog() {
      draftRelease();
      draftClearResult();
      if (draftOpening) draftOpening.prepController?.abort();
      draftOpening = null;
      draftDestination.textContent = '';
      draftStoriesList.replaceChildren();
      if (draftDialog.open) { draftQueuedClose++; draftDialog.close(); }
    }

    function dismissDraftDialog() {
      closeDraftDialog();
      refresh();
      if (!draftTrigger.disabled && !draftTrigger.hidden) draftTrigger.focus({ preventScroll: true });
    }

    function draftCurrent(request) {
      if (draftActive !== request || request.epoch !== draftEpoch || !draftDialog.open || request.controller.signal.aborted) return false;
      if (!same(request.snapshot.comparable, options.snapshot().comparable)) { draftStale(); return false; }
      return true;
    }

    function draftStale() {
      const had = !!draftActive || !!draftShown;
      draftRelease();
      draftClearResult();
      if (draftDialog.open && draftOpening && had) draftSay(copy.journeyDraftStale, 'stale');
      if (draftDialog.open) draftShowControls(true);
    }

    async function runDraft() {
      if (!draftOpening || !draftOpening.prepared || !draftOpening.stories || draftActive) return;
      draftGenerateBtn.disabled = true;
      draftAgainBtn.disabled = true;
      const op = draftOpening;
      const snapshot = options.snapshot();
      if (snapshot.busy || !snapshot.members.length || !same(snapshot.comparable, op.snapshot.comparable)) {
        draftStale();
        return;
      }
      draftRelease();
      draftClearResult();
      const request = { epoch: draftEpoch, snapshot, controller: new AbortController() };
      draftActive = request;
      draftSetBusy(true);
      draftSay(copy.journeyDraftGenerating, 'generating');
      let apiKey = null;
      try {
        const loaded = await readPurposeConfig('drafting', window.LLM.isDraftingPrompt, request.controller.signal, () => draftCurrent(request));
        if (!loaded || !draftCurrent(request)) return;
        if (loaded.unauthorized) { closeDraftDialog(); options.on401(); return; }
        apiKey = loaded.apiKey;
        loaded.apiKey = null;
        if (!same(loaded.prepared, op.prepared)) {
          apiKey = null;
          draftRelease();
          op.prepared = loaded.prepared;
          draftDestination.textContent = destinationLine(op.prepared);
          draftSay(copy.draftConfigChanged, 'ready');
          draftShowControls(true);
          return;
        }
        const output = await window.LLM.draftJourney({
          baseUrl: op.prepared.baseUrl, model: op.prepared.model, apiKey, timeoutMs: op.prepared.timeoutMs,
          locale: op.locale, prompt: op.prepared.prompt, stories: op.stories, signal: request.controller.signal,
        });
        apiKey = null;
        if (!draftCurrent(request)) return;
        draftActive = null;
        draftSetBusy(false);
        const existing = snapshot.draft[op.locale];
        const replace = !!(existing.title.trim() || existing.intro.trim());
        draftShown = { snapshot, output, replace };
        draftResultTitle.value = output.title;
        draftResultIntro.value = output.intro;
        draftReplace.checked = false;
        draftReplaceRow.hidden = !replace;
        draftReplaceLabel.textContent = text('journeyDraftReplace', { language: localeName(op.locale) });
        draftResult.hidden = false;
        draftSay(copy.journeyDraftReview, 'review');
        draftShowControls();
        draftResultTitle.focus();
      } catch (error) {
        if (!draftCurrent(request)) return;
        draftRelease();
        const [message, settings] = draftErrorMessage(error);
        draftSay(message, 'error', settings);
        draftShowControls(true);
      } finally {
        apiKey = null;
      }
    }

    function applyDraft() {
      const reviewed = draftShown;
      if (!reviewed || !draftOpening || !draftDialog.open || draftActive) return;
      if (reviewed.replace && !draftReplace.checked) return;
      const locale = draftOpening.locale;
      const snapshot = options.snapshot();
      if (snapshot.busy || !same(reviewed.snapshot.comparable, snapshot.comparable)) {
        draftClearResult();
        draftSay(copy.journeyDraftStale, 'stale');
        draftShowControls(true);
        return;
      }
      draftApplying = true;
      try { options.commitDraft(locale, { title: reviewed.output.title, intro: reviewed.output.intro }); }
      finally { draftApplying = false; }
      closeDraftDialog();
      refresh();
      options.notice(text('journeyDraftApplied', { language: localeName(locale) }));
      options.focusTitle(locale);
    }

    draftTrigger.addEventListener('click', openDraftDialog);
    draftGenerateBtn.addEventListener('click', () => { void runDraft(); });
    draftAgainBtn.addEventListener('click', () => { void runDraft(); });
    draftCancelBtn.addEventListener('click', () => {
      if (!draftActive) return;
      draftRelease();
      draftSay(copy.draftCancelled, 'cancelled');
      draftShowControls(true);
    });
    draftReplace.addEventListener('change', () => draftShowControls());
    draftApplyBtn.addEventListener('click', applyDraft);
    draftClose.addEventListener('click', dismissDraftDialog);
    draftDialog.addEventListener('cancel', (event) => { event.preventDefault(); dismissDraftDialog(); });
    draftDialog.addEventListener('close', () => {
      if (draftQueuedClose) { draftQueuedClose--; return; }
      if (!draftDialog.open) dismissDraftDialog();
    });
    trapFocus(draftDialog, dismissDraftDialog);

    // =========================================================================
    // 2. Translate Journey between DE and EN
    // =========================================================================
    const transTrigger = $('journeyTranslate');
    const transUndo = $('journeyTranslationUndo');
    const transDialog = $('journeyTranslationDialog');
    const transClose = $('journeyTranslationClose');
    const transContent = $('journeyTranslationContent');
    const transDestination = $('journeyTranslationDestination');
    const transDraftNote = $('journeyTranslationDraftNote');
    const transStatus = $('journeyTranslationStatus');
    const transResult = $('journeyTranslationResult');
    const transTitle = $('journeyTranslationTitle');
    const transIntro = $('journeyTranslationIntro');
    const transHeroSection = $('journeyTranslationHeroSection');
    const transHeroDetails = $('journeyTranslationHero');
    const transReplaceRow = $('journeyTranslationReplaceRow');
    const transReplace = $('journeyTranslationReplace');
    const transReplaceLabel = $('journeyTranslationReplaceLabel');
    const transRun = $('journeyTranslationRun');
    const transRunLabel = $('journeyTranslationRunLabel');
    const transRunSpinner = $('journeyTranslationRunSpinner');
    const transApply = $('journeyTranslationApply');
    const transDescribedBy = transDialog.getAttribute('aria-describedby') || '';

    for (const [id, key] of Object.entries({
      journeyTranslationUndo: 'translationUndo',
      journeyTranslationClose: 'translationDiscard',
      journeyTranslationData: 'journeyTranslateData',
      journeyTranslationLibrary: 'journeyTranslateLibrary',
      journeyTranslationSettings: 'translationSettings',
      journeyTranslationTitleLabel: 'translationTitle',
      journeyTranslationIntroLabel: 'journeyTranslateIntro',
      journeyTranslationHeroLabel: 'journeyTranslateHero',
    })) $(id).textContent = copy[key];

    const transTriggerLabel = document.createElement('span');
    transTriggerLabel.className = 'btn-icon__label';
    transTriggerLabel.textContent = copy.translationAction;
    const transTriggerIcon = window.AdminIcons.ai();
    const transTriggerSpinner = document.createElement('span');
    transTriggerSpinner.className = 'review-spinner';
    transTriggerSpinner.setAttribute('aria-hidden', 'true');
    transTrigger.replaceChildren(transTriggerIcon, transTriggerLabel);
    transTrigger.setAttribute('aria-label', copy.translationActionName);

    let transEpoch = 0;
    let transActive = null;
    let transUndoRecord = null;
    let transApplying = false;
    let transQueuedClose = 0;

    function transEligible(snapshot) {
      return !snapshot.busy && snapshot.locales.length === 2 && snapshot.locales.includes(snapshot.locale);
    }

    function transRelease() {
      transEpoch++;
      transActive?.controller.abort();
      transActive = null;
    }

    function transSay(message, state) {
      transDialog.dataset.state = state;
      transStatus.textContent = message;
      const busy = state === 'translating';
      transContent.setAttribute('aria-busy', String(busy));
      if (transRunSpinner.hidden === busy) {
        transRunSpinner.hidden = !busy;
        transTrigger.replaceChildren(busy ? transTriggerSpinner : transTriggerIcon, transTriggerLabel);
        transTrigger.setAttribute('aria-label', busy ? copy.translationBusyName : copy.translationActionName);
      }
      transRun.disabled = busy || state === 'preparing' || state === 'unavailable';
    }

    function transClearResult() {
      transResult.hidden = true;
      transTitle.value = '';
      transIntro.value = '';
      transHeroSection.hidden = true;
      transHeroDetails.textContent = '';
      transReplace.checked = false;
      transReplaceRow.hidden = true;
      transApply.hidden = true;
      transApply.disabled = true;
    }

    function transCurrent(request) {
      if (transActive !== request || request.epoch !== transEpoch || !transDialog.open || request.controller.signal.aborted) return false;
      const snapshot = options.snapshot();
      if (!transEligible(snapshot) || !same(request.snapshot.comparable, snapshot.comparable)) { transInvalidate(); return false; }
      return true;
    }

    function transInvalidate() {
      if (transApplying) return;
      const had = !!transActive;
      transRelease();
      transClearResult();
      transRun.hidden = false;
      transRunLabel.textContent = copy.translationPrepare;
      if (transDialog.open && had) transSay(copy.translationStale, 'stale');
      refresh();
    }

    function closeTransDialog() {
      const cancelled = !transRunSpinner.hidden;
      transRelease();
      transSay('', 'idle');
      transClearResult();
      transDestination.textContent = '';
      transDraftNote.hidden = true;
      transDraftNote.textContent = '';
      transDialog.setAttribute('aria-describedby', transDescribedBy);
      if (transDialog.open) { transQueuedClose++; transDialog.close(); }
      if (!transTrigger.hidden && !transTrigger.disabled) transTrigger.focus({ preventScroll: true });
      if (cancelled) options.notice(copy.translationCancelled);
    }

    function transErrorMessage(error) {
      const message = error && typeof error.message === 'string' ? error.message : '';
      if (error && error.name === 'TimeoutError') return copy.translationTimedOut;
      if (error && error.name === 'AbortError') return copy.translationCancelled;
      if (error && error.code === 'missing_key') return copy.translationMissingKey;
      if (error && error.code === 'config') return copy.translationConfigFailed;
      if (/^Article translation HTTP (401|403)$/.test(message)) return copy.translationAuthentication;
      if (/^(Invalid article translation response|Article translation response (was incomplete|was truncated|exceeded limit))$/.test(message)) {
        return copy.translationIncomplete;
      }
      return copy.translationFailed;
    }

    async function beginTranslation(approved) {
      transRelease();
      transClearResult();
      transRun.hidden = false;
      transDestination.textContent = '';
      const snapshot = options.snapshot();
      const sourceLocale = snapshot.locale;
      const targetLocale = sourceLocale === 'de' ? 'en' : 'de';
      $('journeyTranslationHeading').textContent = text('translationDirection', {
        source: localeName(sourceLocale), target: localeName(targetLocale),
      });
      const privateDraft = snapshot.draft[targetLocale]?.omitted === true;
      transDraftNote.hidden = !privateDraft;
      transDraftNote.textContent = privateDraft ? text('translationPrivateDraft', { target: localeName(targetLocale) }) : '';
      transDialog.setAttribute('aria-describedby', privateDraft ? (transDescribedBy + ' journeyTranslationDraftNote').trim() : transDescribedBy);
      if (!transDialog.open) transDialog.showModal();
      transRun.disabled = true;
      if (!transEligible(snapshot)) {
        transSay(copy.journeyTranslateUnavailable, 'unavailable');
        return;
      }
      const source = snapshot.draft[sourceLocale];
      const extracted = extractTranslationSlots(source);
      if (extracted.error) {
        transRunLabel.textContent = copy.translationPrepare;
        transSay(copy.journeyTranslateSourceInvalid, 'unavailable');
        return;
      }
      if (!extracted.slots.length) {
        transRunLabel.textContent = copy.translationPrepare;
        transSay(text('journeyTranslateNeedsSource', { source: localeName(sourceLocale) }), 'unavailable');
        return;
      }
      const request = {
        epoch: transEpoch, snapshot, sourceLocale, targetLocale, slots: extracted.slots,
        controller: new AbortController(), prepared: null, output: null, replace: false,
      };
      transActive = request;
      if (!approved) transRunLabel.textContent = copy.translationPrepare;
      transSay(copy.journeyTranslatePreparing, approved ? 'translating' : 'preparing');
      if (approved) transClose.focus({ preventScroll: true });
      let apiKey = null;
      try {
        const loaded = await readPurposeConfig('translation', window.LLM.isTranslationPrompt, request.controller.signal, () => transCurrent(request));
        if (!loaded || !transCurrent(request)) return;
        if (loaded.unauthorized) { closeTransDialog(); options.on401(); return; }
        apiKey = loaded.apiKey;
        loaded.apiKey = null;
        request.prepared = loaded.prepared;
        transDestination.textContent = destinationLine(loaded.prepared);
        transRunLabel.textContent = text('translationStart', { target: localeName(targetLocale) });
        if (!approved || !same(approved, loaded.prepared)) {
          apiKey = null;
          transSay(approved ? copy.translationConfigChanged : copy.translationReady, 'ready');
          return;
        }
        transSay(text('translationRunning', { target: localeName(targetLocale) }), 'translating');
        const rawOutput = await window.LLM.translateArticle({
          baseUrl: loaded.prepared.baseUrl, model: loaded.prepared.model, timeoutMs: loaded.prepared.timeoutMs,
          apiKey, sourceLocale, targetLocale, prompt: loaded.prepared.prompt,
          slots: request.slots, signal: request.controller.signal,
        });
        apiKey = null;
        if (!transCurrent(request)) return;
        const patch = parseTranslatedFields(rawOutput, source, request.slots);
        const target = snapshot.draft[targetLocale];
        const replace = !!(target.title.trim() || target.intro.trim() || (patch.heroImage && target.heroImage?.src));
        request.output = patch;
        request.replace = replace;
        transTitle.value = patch.title;
        transIntro.value = patch.intro;
        transTitle.lang = targetLocale;
        transIntro.lang = targetLocale;
        if (patch.heroImage) {
          transHeroDetails.textContent = text('translationImageReview', {
            src: patch.heroImage.src, width: String(patch.heroImage.width), height: String(patch.heroImage.height),
            format: patch.heroImage.format || 'AVIF / WebP',
            x: String(patch.heroImage.focus?.x ?? 50), y: String(patch.heroImage.focus?.y ?? 50),
          }) + (patch.heroImage.alt ? '\n' + copy.journeyAlt + ': ' + patch.heroImage.alt : '');
          transHeroSection.hidden = false;
        } else {
          transHeroSection.hidden = true;
        }
        transResult.hidden = false;
        transReplace.checked = false;
        transReplaceRow.hidden = !replace;
        transReplaceLabel.textContent = text('journeyTranslateReplace', { target: localeName(targetLocale) });
        transApply.textContent = text('translationApply', { target: localeName(targetLocale) });
        transApply.hidden = false;
        transApply.disabled = replace;
        transRun.hidden = true;
        transSay(copy.journeyTranslateReview, 'review');
        transTitle.focus({ preventScroll: true });
      } catch (error) {
        if (!transCurrent(request)) return;
        transSay(transErrorMessage(error), 'error');
        transRunLabel.textContent = copy.translationPrepare;
        request.prepared = null;
        transRun.focus({ preventScroll: true });
      } finally {
        apiKey = null;
      }
    }

    function applyTranslation() {
      const request = transActive;
      if (!request || !transCurrent(request) || !request.output || (request.replace && !transReplace.checked)) return;
      const targetLocale = request.targetLocale;
      transApplying = true;
      let before;
      try { before = options.commitTranslation(targetLocale, request.output); }
      finally { transApplying = false; }
      transRelease();
      const afterSnapshot = options.snapshot();
      transUndoRecord = {
        locale: targetLocale,
        before,
        after: structuredClone(afterSnapshot.draft[targetLocale]),
        id: afterSnapshot.id,
      };
      closeTransDialog();
      refresh();
      options.notice(text('journeyTranslateApplied', { target: localeName(targetLocale) }));
    }

    function undoTranslation() {
      refresh();
      if (!transUndoRecord) return;
      const record = transUndoRecord;
      transApplying = true;
      try { options.restoreTranslation(record.locale, record.before); }
      finally { transApplying = false; }
      transUndoRecord = null;
      refresh();
      options.notice(copy.journeyTranslateUndone);
    }

    transTrigger.addEventListener('click', () => { transRun.hidden = false; void beginTranslation(null); });
    transRun.addEventListener('click', () => { if (!transRun.disabled) { transRun.hidden = false; void beginTranslation(transActive?.prepared || null); } });
    transReplace.addEventListener('change', () => { if (transActive && transCurrent(transActive)) transApply.disabled = transActive.replace && !transReplace.checked; });
    transApply.addEventListener('click', applyTranslation);
    transUndo.addEventListener('click', undoTranslation);
    transClose.addEventListener('click', closeTransDialog);
    transDialog.addEventListener('cancel', (event) => { event.preventDefault(); closeTransDialog(); });
    transDialog.addEventListener('close', () => {
      if (transQueuedClose) { transQueuedClose--; return; }
      if (!transDialog.open) closeTransDialog();
    });
    trapFocus(transDialog, closeTransDialog);

    // =========================================================================
    // Shared refresh / invalidation hooks called by journey-editor.js
    // =========================================================================
    function refresh() {
      const snapshot = options.snapshot();
      const locale = snapshot.locale || 'de';
      draftTrigger.setAttribute('aria-label', text('journeyDraftActionName', { code: locale.toUpperCase() }));
      draftTrigger.disabled = snapshot.busy;
      transTrigger.hidden = snapshot.locales.length !== 2;
      transTrigger.disabled = snapshot.busy;
      if (transUndoRecord && (snapshot.busy || snapshot.id !== transUndoRecord.id ||
          !same(snapshot.draft[transUndoRecord.locale], transUndoRecord.after))) {
        transUndoRecord = null;
      }
      transUndo.hidden = !transUndoRecord;
    }

    function changed() {
      if (!draftApplying && draftDialog.open && draftOpening) {
        const snapshot = options.snapshot();
        if (snapshot.locale !== draftOpening.locale) dismissDraftDialog();
        else if (!same(draftOpening.snapshot.comparable, snapshot.comparable)) draftStale();
      }
      if (!transApplying) transInvalidate();
      else refresh();
    }

    refresh();
    return { refresh, changed };
  }

  return { create, summarizeMarkdown, buildStoryPayload, extractTranslationSlots, parseTranslatedFields };
})();
