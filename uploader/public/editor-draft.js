// Draft with AI (#579 + photo-folder extension):
//  - Mode 1 ('new'): turns trip events (+ optional photo folder) into a first
//    draft of one EMPTY story language. Without a folder, behaves identically
//    to #579 text-only drafting.
//  - Mode 2 ('insert-photos'): inserts single photos and galleries from a
//    selected Media folder into an EXISTING non-empty story while verifying on
//    the server that the existing text stays byte-for-byte identical.
//
// Browser-direct AI calls use GET /ai-config?purpose=drafting (text/layout) and
// GET /ai-config?purpose=caption (vision batch analysis). API keys live ONLY in
// generate()'s locals for one request and are cleared immediately in finally.
window.EditorDraft = (function () {
  'use strict';

  const LOCALES = ['de', 'en'];
  const PROVIDERS = ['lm-studio', 'openrouter', 'deepseek', 'anthropic', 'openai', 'custom'];
  const KEYED_PROVIDERS = ['openrouter', 'deepseek', 'anthropic', 'openai'];
  const CONFIG_PATH = '/ai-config?purpose=drafting';
  const CAPTION_CONFIG_PATH = '/ai-config?purpose=caption';
  const DATE = /^\d{4}-\d{2}-\d{2}$/;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const limits = () => window.LLM.DRAFT_LIMITS;

  /**
   * One event per line, trimmed; empty lines are ignored. Over-limit input is
   * reported, never truncated. `problem`: null | 'empty' | 'tooMany' |
   * { tooLong: <1-based event number> } (the cap counts UTF-16 units after trim).
   */
  function parseEvents(text) {
    const events = String(text ?? '').split(/\r\n|\r|\n/).map((line) => line.trim()).filter(Boolean);
    const max = limits();
    if (!events.length) return { events, problem: 'empty' };
    if (events.length > max.events) return { events, problem: 'tooMany' };
    const long = events.findIndex((event) => event.length > max.eventLength);
    return { events, problem: long === -1 ? null : { tooLong: long + 1 } };
  }

  // gpx-geometry.js's great-circle distance (R = 6371.0088 km), in metres.
  function distanceMetres(a, b) {
    const rad = Math.PI / 180;
    const sinLat = Math.sin((b.lat - a.lat) * rad / 2);
    const sinLng = Math.sin((b.lng - a.lng) * rad / 2);
    const h = sinLat * sinLat + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * sinLng * sinLng;
    return 2 * 6371008.8 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
  }

  /**
   * The coarse route: first and last stop name and the whole-km straight-line
   * distance between consecutive stops, or null with fewer than two complete
   * stops. The coordinates stay here; the result never carries them.
   */
  function routeSummary(stops) {
    const complete = (Array.isArray(stops) ? stops : []).filter((stop) => stop && typeof stop.name === 'string' &&
      stop.name.trim() && Number.isFinite(stop.lat) && Number.isFinite(stop.lng));
    if (complete.length < 2) return null;
    let metres = 0;
    for (let i = 1; i < complete.length; i++) metres += distanceMetres(complete[i - 1], complete[i]);
    return { start: complete[0].name.trim(), end: complete[complete.length - 1].name.trim(), straightLineKm: Math.round(metres / 1000) };
  }

  /**
   * The transport `context` from the dialog's derived candidates: checked and
   * sendable items only, strings and the three route fields copied out, so
   * nothing else a candidate holds can reach the provider.
   */
  function buildContext(items) {
    const context = {};
    const photoCaptions = [];
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || item.checked !== true || item.sendable === false) continue;
      const value = item.value;
      if (['date', 'country', 'region', 'heroCaption'].includes(item.key) && typeof value === 'string') context[item.key] = value;
      else if (item.key === 'photoCaption' && typeof value === 'string') photoCaptions.push(value);
      else if (item.key === 'route' && value && typeof value.start === 'string' && typeof value.end === 'string' &&
        Number.isInteger(value.straightLineKm)) context.route = { start: value.start, end: value.end, straightLineKm: value.straightLineKm };
    }
    if (photoCaptions.length) context.photoCaptions = photoCaptions;
    return context;
  }

  // The disclosed destination: the drafting slot's exact shape, minus the key.
  function describe(config) {
    if (!config || typeof config !== 'object' || typeof config.providerId !== 'string' || !config.providerId ||
        typeof config.providerName !== 'string' || !config.providerName || !PROVIDERS.includes(config.providerKind) ||
        typeof config.model !== 'string' || !config.model.trim() || !Number.isInteger(config.timeoutMs) || config.timeoutMs < 1000 ||
        typeof config.baseUrl !== 'string' || !window.LLM.isDraftingPrompt(config.prompt)) return null;
    let url;
    try { url = new URL(config.baseUrl); } catch (_) { return null; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return { providerId: config.providerId, providerName: config.providerName, providerKind: config.providerKind,
      baseUrl: config.baseUrl, model: config.model, timeoutMs: config.timeoutMs, prompt: config.prompt };
  }

  function describeVision(config) {
    if (!config || typeof config !== 'object' || !PROVIDERS.includes(config.captionProvider) ||
        typeof config.lmModel !== 'string' || !config.lmModel.trim() ||
        typeof config.captionBaseUrl !== 'string') return null;
    let url;
    try { url = new URL(config.captionBaseUrl); } catch (_) { return null; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return {
      providerKind: config.captionProvider,
      providerName: config.captionProvider,
      baseUrl: config.captionBaseUrl,
      model: config.lmModel,
      timeoutMs: Number.isInteger(config.captionTimeoutMs) && config.captionTimeoutMs >= 1000 ? config.captionTimeoutMs : 60000,
      maxTokens: Number.isInteger(config.captionMaxTokens) && config.captionMaxTokens >= 256 ? config.captionMaxTokens : 4096,
      maxEdge: Number.isInteger(config.captionMaxEdge) && config.captionMaxEdge >= 256 ? Math.min(640, config.captionMaxEdge) : 640,
    };
  }

  function failure(code) {
    const error = new Error('Story draft configuration unavailable');
    error.code = code;
    return error;
  }

  function create(options) {
    const $ = (id) => document.getElementById(id);
    const copy = options.copy;
    const dialog = $('storyDraftDialog');
    const events = $('draftEvents');
    const eventsSection = $('draftEventsSection');
    const contextSection = $('draftContextSection');
    const folderSection = $('draftFolderSection');
    const folderSelect = $('draftFolderSelect');
    const folderRecursive = $('draftFolderRecursive');
    const folderStatus = $('draftFolderStatus');
    const folderBody = $('draftFolderBody');
    const folderSummary = $('draftFolderSummary');
    const folderThumbs = $('draftFolderThumbs');
    const selectAllBtn = $('draftFolderSelectAll');
    const selectNoneBtn = $('draftFolderSelectNone');
    const headerSection = $('draftHeaderSection');
    const headerNote = $('draftHeaderNote');
    const headerChoices = $('draftHeaderChoices');
    const confirmBox = $('draftPhotoConfirm');
    const confirmCheck = $('draftConfirmCheck');
    const confirmCheckRow = $('draftConfirmCheckRow');
    const status = $('draftStatus');
    const spinner = $('draftSpinner');
    const generateButton = $('draftGenerate');
    const retryButton = $('draftRetryBatches');
    const againButton = $('draftAgain');
    const cancelButton = $('draftCancel');
    const applyButton = $('draftApply');
    const discardButton = $('draftDiscard');
    const pickButton = $('draftPickPhotos');
    const result = $('draftResult');
    const warningsBox = $('draftWarningsBox');
    const warningsList = $('draftWarningsList');
    const previewWrap = $('draftPreviewWrap');
    const previewHost = $('draftPreviewHost');
    const unusedDetails = $('draftUnusedDetails');
    const unusedSummary = $('draftUnusedSummary');
    const unusedContent = $('draftUnusedContent');
    const triggers = Object.fromEntries(LOCALES.map((locale) => [locale, $(locale + 'DraftAction')]));
    const starts = Object.fromEntries(LOCALES.map((locale) => [locale, $(locale + 'DraftStart')]));
    const addPhotoTriggers = Object.fromEntries(LOCALES.map((locale) => [locale, $(locale + 'AddPhotosAction')]));
    const addPhotoStarts = Object.fromEntries(LOCALES.map((locale) => [locale, $(locale + 'AddPhotosStart')]));

    let epoch = 0;          // request generation: any release() orphans a pending request
    let opening = null;     // { token, locale, mode, prepared, visionPrepared, available, candidates, photoItems, picked, folder, folderItems, ... }
    let openings = 0;       // async candidates carry the opening token they were asked for
    let active = null;      // the in-flight request
    let shown = null;       // the reviewed result { snapshot, mode, output }
    let photos = [];        // picked photo captions kept with the events
    let identity = null;
    let applying = false;
    let queuedCloseEvents = 0;

    const text = (key, values = {}) => (copy[key] || key).replace(/\{(\w+)\}/g, (match, name) => (Object.hasOwn(values, name) ? String(values[name]) : match));
    const localeName = (locale) => copy[locale === 'de' ? 'translationGerman' : 'translationEnglish'];
    const isEmpty = (snapshot) => !snapshot.title.trim() && !snapshot.excerpt.trim() && !snapshot.body.trim();
    const hasBody = (snapshot) => snapshot.body.trim() !== '';
    const eligible = (snapshot, locale, mode = 'new') =>
      snapshot.locale === locale && snapshot.locales.includes(locale) && !snapshot.blocked &&
      (mode === 'insert-photos' ? hasBody(snapshot) : isEmpty(snapshot));
    const hasPhotoSupport = () => Boolean(window.PhotoDraftClient && folderSelect);

    const staticCopy = {
      draftClose: 'draftClose', draftEventsLabel: 'draftEventsLabel',
      draftEventsHelp: 'draftEventsHelp', draftContextLegend: 'draftContextLegend', draftPickPhotos: 'draftPickPhotos',
      draftPrivacy: 'draftPrivacy', draftResultTitleLabel: 'draftResultTitle', draftResultExcerptLabel: 'draftResultExcerpt',
      draftResultBodyLabel: 'draftResultBody', draftResultNote: 'draftResultNote', draftGenerate: 'draftGenerate',
      draftAgain: 'draftGenerateAgain', draftCancel: 'draftCancel', draftApply: 'draftApply', draftSettings: 'draftSettingsLink',
      draftAskAdmin: 'draftAskAdmin', draftFolderLabel: 'draftFolderLabel', draftFolderRecursiveLabel: 'draftFolderRecursive',
      draftFolderSelectAll: 'draftFolderSelectAll', draftFolderSelectNone: 'draftFolderSelectNone',
      draftHeaderLegend: 'draftHeaderLegend', draftConfirmHeading: 'draftConfirmHeading',
      draftRetryBatches: 'draftRetryBatches', draftPreviewHeading: 'draftPreviewHeading',
      draftWarningsHeading: 'draftWarningsHeading', draftDiscard: 'draftDiscard',
    };
    for (const [id, key] of Object.entries(staticCopy)) {
      const node = $(id);
      if (node && copy[key]) node.textContent = copy[key];
    }

    for (const locale of LOCALES) {
      const label = document.createElement('span');
      label.className = 'btn-icon__label';
      label.textContent = copy.draftAction;
      triggers[locale].replaceChildren(window.AdminIcons.ai(), label);
      triggers[locale].setAttribute('aria-label', text('draftActionName', { code: locale.toUpperCase() }));
      $(locale + 'DraftHelp').textContent = copy.draftStartHelp;

      if (addPhotoTriggers[locale]) {
        const photoLabel = document.createElement('span');
        photoLabel.className = 'btn-icon__label';
        photoLabel.textContent = copy.draftAddPhotosAction || 'Add photos with AI';
        addPhotoTriggers[locale].replaceChildren(window.AdminIcons.ai(), photoLabel);
        addPhotoTriggers[locale].setAttribute('aria-label', text('draftAddPhotosActionName', { code: locale.toUpperCase() }));
        const helpEl = $(locale + 'AddPhotosHelp');
        if (helpEl) helpEl.textContent = copy.draftAddPhotosHelp || '';
      }
    }

    function element(tag, className, value) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (value !== undefined) node.textContent = value;
      return node;
    }

    function fill(node, template, values, mono = []) {
      let last = 0;
      for (const match of template.matchAll(/\{(\w+)\}/g)) {
        if (match.index > last) node.append(template.slice(last, match.index));
        const value = String(values[match[1]] ?? match[0]);
        node.append(mono.includes(match[1]) ? element('span', 'story-draft__mono', value) : value);
        last = match.index + match[0].length;
      }
      if (last < template.length) node.append(template.slice(last));
      return node;
    }

    function say(message, state, settings = false, reveal = state !== 'opening' && state !== 'ready') {
      dialog.dataset.state = state;
      status.textContent = message;
      if (message && reveal && dialog.open) status.scrollIntoView({ block: 'nearest' });
      $('draftSettingsRow').hidden = !settings;
      const admin = !!(options.isAdmin && options.isAdmin());
      $('draftSettings').hidden = !admin;
      $('draftAskAdmin').hidden = admin;
    }

    function setBusy(busy) {
      dialog.setAttribute('aria-busy', String(busy));
      spinner.hidden = !busy;
      events.disabled = busy;
      pickButton.disabled = busy;
      if (folderSelect) folderSelect.disabled = busy;
      if (folderRecursive) folderRecursive.disabled = busy;
      if (selectAllBtn) selectAllBtn.disabled = busy;
      if (selectNoneBtn) selectNoneBtn.disabled = busy;
      if (confirmCheck) confirmCheck.disabled = busy;
      for (const list of ['draftContextItems', 'draftPhotoItems']) {
        for (const box of $(list).querySelectorAll('input')) box.disabled = busy;
      }
      if (folderThumbs) {
        for (const box of folderThumbs.querySelectorAll('input')) box.disabled = busy;
      }
      if (headerChoices) {
        for (const radio of headerChoices.querySelectorAll('input')) radio.disabled = busy;
      }
      if (busy) {
        cancelButton.hidden = false;
        cancelButton.focus({ preventScroll: true });
        generateButton.hidden = true;
        if (retryButton) retryButton.hidden = true;
        againButton.hidden = true;
        applyButton.hidden = true;
        if (discardButton) discardButton.hidden = true;
      } else {
        const hadFocus = document.activeElement === cancelButton;
        cancelButton.hidden = true;
        if (hadFocus) focusGenerate();
      }
    }

    function selectedFolderPhotos(op) {
      if (!op || !op.folder || !op.storyPhotos.length) return [];
      return op.storyPhotos.filter((p) => op.selectedKeys.has(p.key));
    }

    function hasActiveFolder(op) {
      return Boolean(op && op.folder !== '');
    }

    const hasOwn = (obj, key) => obj != null && Object.prototype.hasOwnProperty.call(obj, key);
    const maxPhotosLimit = () => (window.PhotoDraftClient && window.PhotoDraftClient.MAX_PHOTOS) || 500;

    function pruneFailedBatches(op) {
      if (!op || !Array.isArray(op.failedBatches) || op.failedBatches.length === 0) return;
      op.failedBatches = op.failedBatches
        .map((batch) => ({ ...batch, photos: batch.photos.filter((p) => op.selectedKeys.has(p.key)) }))
        .filter((batch) => batch.photos.length > 0);
    }

    function showControls() {
      const reviewing = !!shown;
      const chosenCount = opening ? selectedFolderPhotos(opening).length : 0;
      const uncachedCount = opening && hasActiveFolder(opening)
        ? selectedFolderPhotos(opening).filter((p) => !hasOwn(opening.analyses, p.key)).length
        : 0;
      const folderBlocked = Boolean(
        opening && hasActiveFolder(opening) && (
          opening.folderLoading ||
          chosenCount === 0 ||
          chosenCount > maxPhotosLimit() ||
          opening.visionUnsupported ||
          (uncachedCount > 0 && (!opening.visionPrepared || Boolean(opening.visionConfigError)))
        ),
      );
      const mode2NeedsFolder = Boolean(opening && opening.mode === 'insert-photos' && !hasActiveFolder(opening));
      if (opening) pruneFailedBatches(opening);
      const hasRetry = Boolean(
        opening && opening.available && !folderBlocked && !mode2NeedsFolder &&
        opening.failedBatches && opening.failedBatches.length > 0 && !reviewing,
      );
      generateButton.hidden = reviewing || !opening || !opening.available;
      generateButton.disabled = !opening || !opening.prepared || folderBlocked || mode2NeedsFolder;
      if (retryButton) {
        retryButton.hidden = !hasRetry;
        retryButton.disabled = !hasRetry;
      }
      againButton.hidden = !reviewing;
      againButton.disabled = false;
      applyButton.hidden = !reviewing;
      applyButton.disabled = !reviewing;
      if (discardButton) {
        discardButton.hidden = !reviewing;
        discardButton.disabled = !reviewing;
      }
    }

    function focusGenerate() {
      showControls();
      const fallback = opening && opening.mode === 'insert-photos' && folderSelect ? folderSelect : events;
      (generateButton.hidden || generateButton.disabled ? fallback : generateButton).focus({ preventScroll: true });
    }

    function release() {
      epoch++;
      active?.controller.abort();
      active = null;
      setBusy(false);
    }

    function clearResult() {
      shown = null;
      result.hidden = true;
      for (const id of ['draftResultTitle', 'draftResultExcerpt', 'draftResultBody']) $(id).value = '';
      if (warningsBox) warningsBox.hidden = true;
      if (warningsList) warningsList.replaceChildren();
      if (previewWrap) previewWrap.hidden = true;
      if (previewHost) previewHost.replaceChildren();
      if (unusedDetails) { unusedDetails.hidden = true; unusedDetails.open = false; }
      if (unusedContent) unusedContent.replaceChildren();
    }

    function countEvents() {
      const { events: list } = parseEvents(events.value);
      const max = limits();
      $('draftEventsCount').textContent = text(list.length === 1 ? 'draftEventsCountOne' : 'draftEventsCount',
        { count: list.length, max: max.events, length: max.eventLength });
    }

    function forgetIdentity(snapshot) {
      if (identity !== null && snapshot.identity !== identity) {
        events.value = '';
        photos = [];
        window.AdminField.valid(events);
        countEvents();
      }
      identity = snapshot.identity;
    }

    // ---- per-opening consent: candidates re-derived from the form, all unchecked ----
    function candidate(key, value, template, values, cap, mono) {
      const tooLong = cap.find(([length, max]) => length > max);
      return { key, value, template, values, mono, sendable: !tooLong, max: tooLong ? tooLong[1] : 0, checked: false };
    }
    function derive(locale) {
      const max = limits();
      const details = options.details(locale) || {};
      const list = [];
      const date = details.date;
      if (date && typeof date.value === 'string' && DATE.test(date.value) && typeof date.label === 'string' && date.label) {
        list.push(candidate('date', date.value, 'draftContextDate', { value: date.label }, [], ['value']));
      }
      const country = typeof details.country === 'string' ? details.country.trim() : '';
      if (country) list.push(candidate('country', country, 'draftContextCountry', { value: country }, [[country.length, max.country]]));
      const region = typeof details.region === 'string' ? details.region.trim() : '';
      if (region) list.push(candidate('region', region, 'draftContextRegion', { value: region }, [[region.length, max.region]]));
      const route = details.route;
      if (route && typeof route.start === 'string' && typeof route.end === 'string' && Number.isInteger(route.straightLineKm) &&
          route.straightLineKm >= 0 && route.straightLineKm <= max.routeKm) {
        const value = { start: route.start, end: route.end, straightLineKm: route.straightLineKm };
        list.push(candidate('route', value, 'draftContextRoute', { start: value.start, end: value.end, km: value.straightLineKm },
          [[value.start.length, max.place], [value.end.length, max.place]], ['km']));
      }
      return list;
    }
    function photoCandidates(locale) {
      const max = limits();
      return photos.map((photo) => {
        const caption = (photo.caption[locale] || '').trim();
        const item = caption
          ? candidate('photoCaption', caption, 'draftContextPhoto', { title: photo.title, value: caption }, [[caption.length, max.caption]])
          : { key: 'photoCaption', value: null, template: 'draftContextPhotoEmpty', values: { title: photo.title, code: locale.toUpperCase() }, sendable: false, max: 0, checked: false };
        item.checked = item.sendable && opening.picked.has(photo.src);
        return item;
      });
    }
    function lookupHero(op) {
      const token = op.token;
      Promise.resolve().then(() => options.heroCaption(op.locale)).then((caption) => {
        if (op !== opening || token !== op.token || token !== openings || typeof caption !== 'string' || !caption.trim()) return;
        const value = caption.trim();
        const hero = candidate('heroCaption', value, 'draftContextHero', { value }, [[value.length, limits().caption]]);
        op.candidates = op.candidates.filter((item) => item.key !== 'heroCaption');
        const at = op.candidates.findIndex((item) => item.key === 'route');
        op.candidates.splice(at === -1 ? op.candidates.length : at, 0, hero);
        renderCandidates();
      }, () => {});
    }
    function rederive() {
      if (!opening) return;
      opening.token = ++openings;
      opening.picked = new Set();
      opening.candidates = derive(opening.locale);
      opening.photoItems = photoCandidates(opening.locale);
      renderCandidates();
      lookupHero(opening);
    }
    function row(item, index, group) {
      if (!item.sendable) {
        const line = element('p', 'story-draft__item story-draft__item--muted');
        fill(line, copy[item.template], item.values, item.mono);
        if (item.max) line.appendChild(element('span', 'story-draft__reason', text('draftContextTooLong', { max: item.max })));
        return line;
      }
      const label = element('label', 'check-field story-draft__item');
      const box = element('input');
      box.type = 'checkbox';
      box.id = 'draftContext-' + group + '-' + (group === 'detail' ? item.key : index);
      box.checked = item.checked;
      box.disabled = !!active;
      box.addEventListener('change', () => { item.checked = box.checked; });
      label.setAttribute('for', box.id);
      label.append(box, fill(element('span'), copy[item.template], item.values, item.mono));
      return label;
    }
    function renderCandidates() {
      const items = opening ? opening.candidates : [];
      const photoItems = opening ? opening.photoItems : [];
      const focused = document.activeElement;
      const lists = [$('draftContextItems'), $('draftPhotoItems')];
      const refocus = focused && focused.id && lists.some((list) => list.contains(focused)) ? focused.id : '';
      lists[0].replaceChildren(...items.map((item, index) => row(item, index, 'detail')));
      lists[1].replaceChildren(...photoItems.map((item, index) => row(item, index, 'photo')));
      $('draftContextEmpty').textContent = items.length || photoItems.length ? '' : copy.draftContextEmpty;
      if (refocus && dialog.open) {
        const again = $(refocus);
        (again && !again.disabled ? again : pickButton).focus({ preventScroll: true });
      }
    }
    function copyPhoto(item) {
      const prior = photos.find((photo) => photo.src === item.src);
      if (!item.caption || typeof item.caption !== 'object') return prior || null;
      const library = window.GalleryLibrary;
      const title = library.describe(item, 'de').title || item.src.split('/').pop() || item.src;
      return {
        src: item.src,
        width: Number.isFinite(item.width) ? item.width : 0,
        height: Number.isFinite(item.height) ? item.height : 0,
        title,
        caption: { de: library.describe(item, 'de').caption, en: library.describe(item, 'en').caption },
      };
    }
    function pickPhotos() {
      if (!opening || active) return;
      const op = opening;
      const token = op.token;
      options.pickPhotos({
        preselect: photos.map((photo) => ({ src: photo.src, width: photo.width, height: photo.height })),
        onPick: (items) => {
          if (op !== opening || token !== openings || !dialog.open) {
            if (dialog.open && opening) say(copy.draftStale, 'stale');
            return;
          }
          if (!Array.isArray(items)) return;
          if (items.length > limits().photos) { say(text('draftPhotosTooMany', { max: limits().photos }), 'error'); return; }
          photos = items.filter((item) => item && typeof item.src === 'string' && item.src).map(copyPhoto).filter(Boolean);
          op.picked = new Set(photos.map((photo) => photo.src));
          op.photoItems = photoCandidates(op.locale);
          renderCandidates();
          pickButton.focus({ preventScroll: true });
        },
      });
    }

    // ---- Photo folder selection, pagination, thumbnail grid & pre-flight confirmation ----
    function modelCacheKey(visionPrepared) {
      if (!visionPrepared) return '';
      return visionPrepared.providerKind + ':' + visionPrepared.model;
    }

    async function loadFolderList(op) {
      if (!hasPhotoSupport()) return;
      try {
        const res = await fetch('/media/folders', { cache: 'no-store', signal: op.folderListController?.signal });
        if (op !== opening || !dialog.open) return;
        if (res.status === 401) { closeDialog(); options.on401(); return; }
        if (!res.ok) return;
        const folders = await res.json();
        if (op !== opening || !Array.isArray(folders)) return;
        const currentVal = op.folder || '';
        folderSelect.replaceChildren();
        const noneOpt = document.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = copy.draftFolderNone || 'No folder (text only)';
        folderSelect.appendChild(noneOpt);
        for (const folder of folders) {
          if (typeof folder !== 'string' || !folder) continue;
          const opt = document.createElement('option');
          opt.value = folder;
          opt.textContent = folder;
          folderSelect.appendChild(opt);
        }
        folderSelect.value = folders.includes(currentVal) ? currentVal : '';
      } catch (_) { /* Optional in text-only / minimal test environments. */ }
    }

    function updateConfirmPanel(op) {
      if (!confirmBox) return;
      const chosen = selectedFolderPhotos(op);
      if (!hasActiveFolder(op) || chosen.length === 0 || op.folderLoading) {
        confirmBox.hidden = true;
        showControls();
        return;
      }
      const maxPhotos = maxPhotosLimit();
      const cachedCount = chosen.filter((p) => hasOwn(op.analyses, p.key)).length;
      const uncachedCount = chosen.length - cachedCount;
      $('draftConfirmPhotos').textContent = text('draftConfirmPhotos', {
        total: chosen.length, uncached: uncachedCount, cached: cachedCount,
      });
      const v = op.visionPrepared;
      const d = op.prepared;
      $('draftConfirmVision').textContent = v
        ? text('draftConfirmVision', { provider: v.providerName, kind: v.providerKind, model: v.model })
        : '';
      $('draftConfirmDraft').textContent = d
        ? text('draftConfirmDraft', { provider: d.providerName, kind: d.providerKind, model: d.model })
        : '';
      op.visionUnsupported = Boolean(uncachedCount > 0 && v && window.LLM.isKnownTextOnlyModel(v.model));

      if (chosen.length > maxPhotos) {
        $('draftConfirmCost').textContent = text('draftFolderTooMany', { max: maxPhotos, count: chosen.length });
        confirmCheckRow.hidden = true;
        confirmCheck.checked = false;
        say(text('draftFolderTooMany', { max: maxPhotos, count: chosen.length }), 'error');
      } else if (uncachedCount > 0 && (op.visionConfigError || !v)) {
        const [message, settings] = errorMessage(op.visionConfigError || failure('draft_config'));
        $('draftConfirmCost').textContent = message;
        confirmCheckRow.hidden = true;
        confirmCheck.checked = false;
        say(message, 'config', settings);
      } else if (op.visionUnsupported) {
        $('draftConfirmCost').textContent = text('draftVisionUnsupported', { model: v.model });
        confirmCheckRow.hidden = true;
        confirmCheck.checked = false;
        say(text('draftVisionUnsupported', { model: v.model }), 'config', true);
      } else {
        const est = v && d && window.LLM.estimatePhotoDraftCost
          ? window.LLM.estimatePhotoDraftCost({
            uncachedPhotos: uncachedCount,
            totalPhotos: chosen.length,
            visionProviderKind: v.providerKind,
            visionModel: v.model,
            draftProviderKind: d.providerKind,
            draftModel: d.model,
            draftInputChars: op.mode === 'insert-photos' ? options.snapshot().body.length : events.value.length,
            dynamicPricing: op.dynamicPricing,
          })
          : { calculable: false };
        if (est.calculable && est.isLocal) {
          $('draftConfirmCost').textContent = copy.draftConfirmCostLocal || '';
        } else if (est.calculable && typeof est.totalUsd === 'number') {
          $('draftConfirmCost').textContent = text('draftConfirmCostUsd', { usd: est.totalUsd < 0.01 ? est.totalUsd.toFixed(4) : est.totalUsd.toFixed(2) });
        } else {
          $('draftConfirmCost').textContent = copy.draftConfirmCostUnknown || '';
        }
        confirmCheckRow.hidden = false;
        $('draftConfirmCheckLabel').textContent = uncachedCount > 0
          ? text('draftConfirmCheck', { count: uncachedCount })
          : (copy.draftConfirmCheckCached || '');
      }
      confirmBox.hidden = false;
      showControls();
    }

    function folderSummaryText(op) {
      const total = op.storyPhotos.length;
      const selected = selectedFolderPhotos(op).length;
      const parts = [text('draftFolderSummary', { selected, total })];
      if (op.skippedNotReady > 0) parts.push(text('draftFolderSkipped', { count: op.skippedNotReady }));
      if (op.skippedAlreadyInStory > 0) parts.push(text('draftFolderAlreadyInStory', { count: op.skippedAlreadyInStory }));
      return parts.join(' · ');
    }

    function renderFolderGrid(op) {
      if (!folderBody || !folderThumbs) return;
      const total = op.storyPhotos.length;
      folderBody.hidden = total === 0 && op.headerPhotos.length === 0;
      folderSummary.textContent = folderSummaryText(op);
      folderThumbs.replaceChildren();
      for (const photo of op.storyPhotos) {
        const checked = op.selectedKeys.has(photo.key);
        const card = element('label', 'story-draft__thumb' + (checked ? '' : ' story-draft__thumb--deselected'));
        const img = document.createElement('img');
        if (photo.thumbSrc) img.src = photo.thumbSrc;
        img.alt = photo.title || photo.key;
        img.loading = 'lazy';
        const meta = element('span', 'story-draft__thumb-meta');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = checked;
        box.disabled = !!active;
        box.addEventListener('change', () => {
          if (box.checked) op.selectedKeys.add(photo.key);
          else op.selectedKeys.delete(photo.key);
          pruneFailedBatches(op);
          card.className = 'story-draft__thumb' + (box.checked ? '' : ' story-draft__thumb--deselected');
          folderSummary.textContent = folderSummaryText(op);
          confirmCheck.checked = false;
          updateConfirmPanel(op);
        });
        meta.append(box, element('span', 'story-draft__thumb-id', photo.photoId));
        card.append(img, meta);
        folderThumbs.appendChild(card);
      }

      // Header candidates (header-* excluded from story, offered as optional title image)
      if (headerSection && headerChoices) {
        headerChoices.replaceChildren();
        if (op.headerPhotos.length === 0) {
          headerSection.hidden = true;
        } else {
          headerSection.hidden = false;
          const alreadySet = Boolean(options.snapshot().hasTitleImage);
          headerNote.hidden = !alreadySet;
          headerNote.textContent = alreadySet ? (copy.draftHeaderAlreadySet || '') : '';
          const noneLabel = element('label', 'story-draft__header-opt');
          const noneRadio = document.createElement('input');
          noneRadio.type = 'radio';
          noneRadio.name = 'draftHeaderPick';
          noneRadio.value = '';
          noneRadio.checked = !op.selectedHeaderKey || alreadySet;
          noneRadio.disabled = alreadySet || !!active;
          noneRadio.addEventListener('change', () => { if (noneRadio.checked) op.selectedHeaderKey = ''; });
          noneLabel.append(noneRadio, element('span', '', copy.draftHeaderNone || 'None'));
          headerChoices.appendChild(noneLabel);
          for (const hPhoto of op.headerPhotos) {
            const optLabel = element('label', 'story-draft__header-opt');
            const radio = document.createElement('input');
            radio.type = 'radio';
            radio.name = 'draftHeaderPick';
            radio.value = hPhoto.key;
            radio.checked = !alreadySet && op.selectedHeaderKey === hPhoto.key;
            radio.disabled = alreadySet || !!active;
            radio.addEventListener('change', () => { if (radio.checked) op.selectedHeaderKey = hPhoto.key; });
            optLabel.append(radio);
            if (hPhoto.thumbSrc) {
              const img = document.createElement('img');
              img.src = hPhoto.thumbSrc;
              img.alt = hPhoto.title || hPhoto.key;
              optLabel.append(img);
            }
            optLabel.append(element('span', '', hPhoto.title || hPhoto.key.split('/').pop()));
            headerChoices.appendChild(optLabel);
          }
        }
      }
      updateConfirmPanel(op);
    }

    async function lookupAnalysisCache(keys, modelKey, promptVersion, signal) {
      if (!keys.length || !modelKey) return {};
      const res = await fetch('/media/photo-analysis/lookup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        signal,
        body: JSON.stringify({ modelKey, promptVersion, keys }),
      });
      if (res.status === 401) { closeDialog(); options.on401(); return {}; }
      if (!res.ok) return {};
      const body = await res.json();
      return body && typeof body.entries === 'object' ? body.entries : {};
    }

    async function storeAnalysisCache(entries, modelKey, promptVersion, signal) {
      if (!entries.length || !modelKey) return;
      const res = await fetch('/media/photo-analysis/store', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        signal,
        body: JSON.stringify({ modelKey, promptVersion, entries }),
      });
      if (res.status === 401) { closeDialog(); options.on401(); }
    }

    async function maybeLoadOpenRouterPricing(op, signal) {
      const orUrl = op.visionPrepared?.providerKind === 'openrouter' ? op.visionPrepared.baseUrl
        : op.prepared?.providerKind === 'openrouter' ? op.prepared.baseUrl : null;
      if (orUrl && !op.dynamicPricing && typeof window.LLM.fetchOpenRouterPricing === 'function') {
        op.dynamicPricing = await window.LLM.fetchOpenRouterPricing(orUrl, signal);
      }
    }

    async function loadSelectedFolder(op) {
      if (!hasPhotoSupport()) return;
      op.folderLoadController?.abort();
      op.storyPhotos = [];
      op.headerPhotos = [];
      op.selectedKeys = new Set();
      op.selectedHeaderKey = '';
      op.skippedNotReady = 0;
      op.skippedAlreadyInStory = 0;
      op.failedBatches = [];
      op.allowPeopleKeys = new Set();
      op.analyses = Object.create(null);
      op.visionConfigError = null;
      op.visionUnsupported = false;
      confirmCheck.checked = false;
      clearResult();

      const folder = folderSelect.value;
      op.folder = folder;
      if (!folder) {
        op.folderLoading = false;
        folderStatus.textContent = '';
        folderBody.hidden = true;
        confirmBox.hidden = true;
        showControls();
        return;
      }

      const controller = new AbortController();
      op.folderLoadController = controller;
      op.folderLoading = true;
      folderBody.hidden = true;
      confirmBox.hidden = true;
      folderStatus.textContent = copy.draftFolderLoading || '';
      showControls();

      try {
        const recursive = folderRecursive && folderRecursive.checked ? '1' : '0';
        const { items } = await window.PhotoDraftClient.collectFolderPhotos(async (page, pageSize) => {
          const url = '/media?folder=' + encodeURIComponent(folder) +
            '&recursive=' + recursive + '&sort=title&order=asc&page=' + page + '&pageSize=' + pageSize;
          const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
          if (res.status === 401) { closeDialog(); options.on401(); throw new Error('unauthorized'); }
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        }, controller.signal);
        if (op !== opening || controller.signal.aborted) return;

        // In Mode 2, exclude photos already present in existingBody before assigning P001..PNNN IDs
        let filteredItems = items;
        if (op.mode === 'insert-photos' && typeof window.PhotoDraftClient.extractExistingBodyImageUrls === 'function') {
          const existingUrls = window.PhotoDraftClient.extractExistingBodyImageUrls(options.snapshot().body);
          if (existingUrls.size > 0) {
            filteredItems = items.filter((item) => {
              if (item && item.status === 'ready' && typeof item.src === 'string' && existingUrls.has(item.src)) {
                op.skippedAlreadyInStory += 1;
                return false;
              }
              return true;
            });
          }
        }

        const partitioned = window.PhotoDraftClient.partitionFolderPhotos(filteredItems);
        op.storyPhotos = partitioned.storyPhotos;
        op.headerPhotos = partitioned.headerPhotos;
        op.skippedNotReady = partitioned.skippedNotReady;
        op.selectedKeys = new Set(op.storyPhotos.map((p) => p.key));
        // Opt-in in Mode 2; pre-selected only in Mode 1 when story has no titleImage yet
        op.selectedHeaderKey = op.mode === 'new' && !options.snapshot().hasTitleImage && op.headerPhotos.length
          ? op.headerPhotos[0].key : '';
        op.folderLoading = false;

        if (op.storyPhotos.length === 0) {
          folderStatus.textContent = op.headerPhotos.length > 0
            ? (copy.draftFolderHeadersOnly || copy.draftFolderEmpty || '')
            : (copy.draftFolderEmpty || '');
          renderFolderGrid(op);
          showControls();
          return;
        }
        folderStatus.textContent = '';

        // Load vision config explicitly (never swallow failures — consent requires disclosing the provider)
        try {
          const loadedVision = await readVisionConfig(controller.signal, () => op === opening && dialog.open);
          if (op !== opening || controller.signal.aborted) return;
          if (loadedVision && loadedVision.unauthorized) { closeDialog(); options.on401(); return; }
          if (loadedVision) {
            loadedVision.apiKey = null;
            op.visionPrepared = loadedVision.prepared;
            op.visionConfigError = null;
          }
        } catch (err) {
          if (op !== opening || controller.signal.aborted) return;
          op.visionPrepared = null;
          op.visionConfigError = err;
        }
        if (op !== opening || controller.signal.aborted) return;

        const mKey = modelCacheKey(op.visionPrepared);
        if (mKey) {
          const keys = op.storyPhotos.map((p) => p.key);
          for (const slice of window.PhotoDraftClient.chunk(keys, 500)) {
            const hits = await lookupAnalysisCache(slice, mKey, window.PhotoDraftClient.PROMPT_VERSION, controller.signal);
            if (op !== opening || controller.signal.aborted) return;
            for (const [k, v] of Object.entries(hits)) op.analyses[k] = v;
          }
        }
        await maybeLoadOpenRouterPricing(op, controller.signal);
        if (op !== opening || controller.signal.aborted) return;
        renderFolderGrid(op);
        showControls();
      } catch (error) {
        if (op !== opening || controller.signal.aborted) return;
        op.folderLoading = false;
        folderStatus.textContent = copy.draftFolderLoadFailed || '';
        showControls();
      }
    }

    // ---- configuration: read for disclosure (key dropped at once) and again at Generate ----
    async function readConfig(signal, isCurrent) {
      let config = null;
      try {
        const loaded = await window.LLM.readAiConfig(CONFIG_PATH, signal);
        config = loaded.config;
        if (!isCurrent()) return null;
        if (loaded.status === 401) return { unauthorized: true };
        if (!config || typeof config !== 'object') throw failure('draft_config');
        let apiKey = config.apiKey;
        config.apiKey = null;
        const prepared = describe(config);
        if (!prepared) throw failure('draft_config');
        if (prepared.providerKind === 'lm-studio' || typeof apiKey !== 'string' || !apiKey.trim()) apiKey = null;
        if (KEYED_PROVIDERS.includes(prepared.providerKind) && !apiKey) throw failure('draft_missing_key');
        return { prepared, apiKey };
      } catch (error) {
        if (error && (error.code === 'draft_config' || error.code === 'draft_missing_key')) throw error;
        throw failure('draft_config');
      } finally {
        if (config && typeof config === 'object') config.apiKey = null;
        config = null;
      }
    }

    async function readVisionConfig(signal, isCurrent) {
      let config = null;
      try {
        const loaded = await window.LLM.readAiConfig(CAPTION_CONFIG_PATH, signal);
        config = loaded.config;
        if (!isCurrent()) return null;
        if (loaded.status === 401) return { unauthorized: true };
        if (!config || typeof config !== 'object') throw failure('draft_config');
        let apiKey = config.captionApiKey;
        config.captionApiKey = null;
        const prepared = describeVision(config);
        if (!prepared) throw failure('draft_config');
        if (prepared.providerKind === 'lm-studio' || typeof apiKey !== 'string' || !apiKey.trim()) apiKey = null;
        if (KEYED_PROVIDERS.includes(prepared.providerKind) && !apiKey) throw failure('draft_missing_key');
        return { prepared, apiKey };
      } catch (error) {
        if (error && (error.code === 'draft_config' || error.code === 'draft_missing_key')) throw error;
        throw failure('draft_config');
      } finally {
        if (config && typeof config === 'object') config.captionApiKey = null;
        config = null;
      }
    }

    function disclose(prepared) {
      opening.prepared = prepared;
      $('draftDestination').textContent = text('draftDestination', {
        provider: prepared.providerName, kind: prepared.providerKind, endpoint: prepared.baseUrl,
        model: prepared.model, timeout: prepared.timeoutMs / 1000,
      });
    }

    function errorMessage(error) {
      const message = error && typeof error.message === 'string' ? error.message : '';
      if (error && error.code === 'vision_unsupported') return [text('draftVisionUnsupported', { model: opening?.visionPrepared?.model || '' }), true];
      if (error && error.code === 'mode2_text_modified') return [copy.draftMode2Mismatch || copy.draftInvalidOutput, false];
      if (error && [
        'unknown_photo_id', 'duplicate_photo_id', 'forbidden_markdown_syntax', 'invalid_model_output',
        'invalid_segment_index', 'invalid_photo_catalog', 'photo_not_found', 'photo_not_ready',
        'header_photo_forbidden', 'invalid_request',
      ].includes(error.code)) {
        return [copy.draftCompileFailed || copy.draftInvalidOutput, false];
      }
      if (error && error.code === 'draft_missing_key') return [copy.draftMissingKey, true];
      if (error && error.code === 'draft_config') return [copy.draftConfigFailed, true];
      if (error && error.name === 'TimeoutError') return [copy.draftTimedOut, false];
      if (error && error.name === 'AbortError') return [copy.draftCancelled, false];
      if (/^(?:Story draft|Photo analysis) HTTP (401|403)$/.test(message)) return [copy.draftAuthentication, true];
      if (message === 'Invalid story draft response' || /^Story draft response (was incomplete|was truncated|exceeded limit)$/.test(message)) {
        return [copy.draftInvalidOutput, false];
      }
      if (/^Invalid story draft (request|endpoint|timeout)$/.test(message)) return [copy.draftConfigFailed, true];
      return [copy.draftProviderFailed, false];
    }

    async function loadDisclosure(op) {
      const controller = new AbortController();
      op.configController = controller;
      say(copy.draftLoadingSettings, 'opening');
      try {
        const loaded = await readConfig(controller.signal, () => op === opening && dialog.open);
        if (!loaded || op !== opening) return;
        if (loaded.unauthorized) { closeDialog(); options.on401(); return; }
        loaded.apiKey = null;
        disclose(loaded.prepared);
        if (hasActiveFolder(op)) {
          await maybeLoadOpenRouterPricing(op, controller.signal);
          if (op !== opening || !dialog.open) return;
        }
        if (!shown && !active && op.available) {
          say(copy.draftReady, 'ready');
          updateConfirmPanel(op);
          showControls();
        }
      } catch (error) {
        if (op !== opening || !dialog.open || controller.signal.aborted) return;
        const [message, settings] = errorMessage(error);
        say(message, 'config', settings);
        showControls();
      }
    }

    // ---- open / close ----
    function open(locale, mode = 'new') {
      if (dialog.open) return;
      const snapshot = options.snapshot();
      forgetIdentity(snapshot);
      release();
      clearResult();
      opening = {
        token: 0, locale, mode, prepared: null, visionPrepared: null, visionConfigError: null, available: false,
        candidates: [], photoItems: [], picked: new Set(),
        configController: null, folderListController: new AbortController(), folderLoadController: null,
        folder: '', folderLoading: false, storyPhotos: [], headerPhotos: [], skippedNotReady: 0, skippedAlreadyInStory: 0,
        selectedKeys: new Set(), selectedHeaderKey: '', analyses: Object.create(null), failedBatches: [],
        allowPeopleKeys: new Set(), visionUnsupported: false, dynamicPricing: null,
      };

      const isInsert = mode === 'insert-photos';
      $('draftHeading').textContent = text(isInsert ? 'draftAddPhotosHeading' : 'draftHeading', { language: localeName(locale) });
      $('draftDestination').textContent = '';
      if (eventsSection) eventsSection.hidden = isInsert;
      if (contextSection) contextSection.hidden = isInsert;
      if (folderSection) {
        folderSection.hidden = !hasPhotoSupport();
        const legend = $('draftFolderLegend');
        if (legend) legend.textContent = copy[isInsert ? 'draftFolderLegendRequired' : 'draftFolderLegend'] || '';
      }
      if (folderSelect) folderSelect.value = '';
      if (folderBody) folderBody.hidden = true;
      if (folderStatus) folderStatus.textContent = '';
      if (confirmBox) confirmBox.hidden = true;
      if (confirmCheck) confirmCheck.checked = false;
      for (const id of ['draftConfirmPhotos', 'draftConfirmVision', 'draftConfirmDraft', 'draftConfirmCost']) {
        const node = $(id);
        if (node) node.textContent = '';
      }
      $('draftResultNote').textContent = copy[isInsert ? 'draftMode2Note' : 'draftResultNote'] || copy.draftResultNote;
      for (const field of ['draftResultTitle', 'draftResultExcerpt', 'draftResultBody']) $(field).setAttribute('lang', locale);
      window.AdminField.valid(events);
      countEvents();
      rederive();
      dialog.showModal();
      (isInsert && folderSelect ? folderSelect : events).focus({ preventScroll: true });

      if (!eligible(snapshot, locale, mode)) {
        say(isEmpty(snapshot) ? copy.draftUnavailable : copy.draftNotEmpty, 'unavailable');
        showControls();
        return;
      }
      opening.available = true;
      showControls();
      void loadDisclosure(opening);
      void loadFolderList(opening);
    }

    function closeDialog() {
      const locale = opening ? opening.locale : null;
      const mode = opening ? opening.mode : 'new';
      release();
      clearResult();
      if (opening) {
        opening.configController?.abort();
        opening.folderListController?.abort();
        opening.folderLoadController?.abort();
      }
      opening = null;
      openings++;
      renderCandidates();
      $('draftDestination').textContent = '';
      window.AdminField.valid(events);
      if (dialog.open) { queuedCloseEvents++; dialog.close(); }
      return { locale, mode };
    }

    function dismiss() {
      const { locale, mode } = closeDialog();
      refresh();
      const trigger = locale && (mode === 'insert-photos' ? addPhotoTriggers[locale] : triggers[locale]);
      const target = trigger && !trigger.closest('[hidden]') && !trigger.disabled ? trigger : locale ? $(locale + 'Title') : null;
      target?.focus({ preventScroll: true });
    }

    // ---- render compiled review (preview iframe, warnings, categorized unused photos) ----
    function renderUnusedSection(op, unused) {
      if (!unusedDetails || !unusedContent) return;
      const totalUnused = (unused.prominentPeople?.length || 0) + (unused.nearDuplicates?.length || 0) + (unused.unmatched?.length || 0);
      if (totalUnused === 0) {
        unusedDetails.hidden = true;
        return;
      }
      unusedSummary.textContent = text('draftUnusedHeading', { count: totalUnused });
      unusedContent.replaceChildren();
      const groups = [
        ['prominentPeople', text('draftUnusedPeople', { count: unused.prominentPeople.length }), true],
        ['nearDuplicates', text('draftUnusedDuplicates', { count: unused.nearDuplicates.length }), false],
        ['unmatched', text('draftUnusedUnmatched', { count: unused.unmatched.length }), false],
      ];
      for (const [key, title, allowToggle] of groups) {
        const list = unused[key] || [];
        if (!list.length) continue;
        const wrap = element('div', 'story-draft__unused-group');
        wrap.appendChild(element('h4', '', title));
        const grid = element('div', 'story-draft__unused-grid');
        for (const item of list) {
          const card = element('div', 'story-draft__unused-card');
          if (item.thumbSrc) {
            const img = document.createElement('img');
            img.src = item.thumbSrc;
            img.alt = item.key;
            img.loading = 'lazy';
            card.appendChild(img);
          }
          const info = element('div', 'story-draft__unused-info');
          info.appendChild(element('div', 'story-draft__mono', item.id));
          info.appendChild(element('div', '', item.detail || item.key.split('/').pop()));
          if (allowToggle) {
            const lbl = element('label', 'check-field');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = op.allowPeopleKeys.has(item.key);
            box.addEventListener('change', () => {
              if (box.checked) op.allowPeopleKeys.add(item.key);
              else op.allowPeopleKeys.delete(item.key);
            });
            lbl.append(box, element('span', '', copy.draftIncludePerson || 'Allow'));
            info.appendChild(lbl);
          }
          card.appendChild(info);
          grid.appendChild(card);
        }
        wrap.appendChild(grid);
        unusedContent.appendChild(wrap);
      }
      unusedDetails.hidden = false;
    }

    function showCompiledReview(op, snapshot, compiled) {
      shown = {
        snapshot,
        mode: op.mode,
        output: {
          mode: op.mode,
          title: compiled.title ?? snapshot.title,
          excerpt: compiled.excerpt ?? snapshot.excerpt,
          bodyMarkdown: compiled.bodyMarkdown,
          images: compiled.images,
          warnings: compiled.warnings,
          unused: compiled.unused,
          previewHtml: compiled.previewHtml,
        },
      };
      const isInsert = op.mode === 'insert-photos';
      for (const id of ['draftResultTitleLabel', 'draftResultTitle', 'draftResultExcerptLabel', 'draftResultExcerpt']) {
        const node = $(id);
        if (node) node.hidden = isInsert;
      }
      $('draftResultTitle').value = shown.output.title;
      $('draftResultExcerpt').value = shown.output.excerpt;
      $('draftResultBody').value = shown.output.bodyMarkdown;
      if (warningsBox && warningsList) {
        warningsList.replaceChildren();
        if (compiled.warnings && compiled.warnings.length > 0) {
          for (const w of compiled.warnings) warningsList.appendChild(element('li', '', w));
          warningsBox.hidden = false;
        } else {
          warningsBox.hidden = true;
        }
      }
      if (previewWrap && previewHost && compiled.previewHtml) {
        const frame = document.createElement('iframe');
        frame.id = 'draftPreviewFrame';
        frame.className = 'story-draft__preview-frame';
        frame.setAttribute('sandbox', '');
        frame.setAttribute('title', copy.draftPreviewHeading || 'Rendered preview');
        frame.setAttribute('srcdoc', compiled.previewHtml);
        previewHost.replaceChildren(frame);
        previewWrap.hidden = false;
      }
      renderUnusedSection(op, compiled.unused);
      result.hidden = false;
      say(copy.draftReview, 'review');
      showControls();
      (previewWrap && !previewWrap.hidden ? applyButton : $('draftResultTitle')).focus();
    }

    // ---- generate / retry / cancel / discard / apply ----
    function current(request) {
      if (active !== request || request.epoch !== epoch || !dialog.open || request.controller.signal.aborted) return false;
      if (!same(request.snapshot, options.snapshot())) { stale(); return false; }
      return true;
    }
    function stale() {
      const had = !!active || !!shown;
      release();
      clearResult();
      if (dialog.open && opening && had) say(copy.draftStale, 'stale');
      if (dialog.open) focusGenerate();
    }

    async function runPhotoWorkflow(op, request, parsedEvents, context, retryOnly) {
      const chosen = selectedFolderPhotos(op);
      const snapshot = request.snapshot;
      let draftApiKey = null;
      let visionApiKey = null;

      try {
        pruneFailedBatches(op);
        const targetPhotos = retryOnly && op.failedBatches.length
          ? op.failedBatches.flatMap((b) => b.photos)
          : chosen;
        const needsVision = targetPhotos.some((p) => !hasOwn(op.analyses, p.key));
        let visionPrepared = op.visionPrepared;

        if (needsVision) {
          const loadedVision = await readVisionConfig(request.controller.signal, () => current(request));
          if (!loadedVision || !current(request)) return;
          if (loadedVision.unauthorized) { closeDialog(); options.on401(); return; }
          visionApiKey = loadedVision.apiKey;
          loadedVision.apiKey = null;
          // Enforce vision provider consent: if vision provider/model changed since disclosure, stop and require re-confirmation.
          if (!op.visionPrepared || !same(loadedVision.prepared, op.visionPrepared)) {
            visionApiKey = null;
            release();
            op.visionPrepared = loadedVision.prepared;
            op.visionConfigError = null;
            confirmCheck.checked = false;
            updateConfirmPanel(op);
            say(copy.draftConfigChanged, 'ready', false, true);
            focusGenerate();
            return;
          }
          visionPrepared = loadedVision.prepared;

          if (window.LLM.isKnownTextOnlyModel(visionPrepared.model)) {
            const err = new Error('The configured model does not support image analysis (vision).');
            err.code = 'vision_unsupported';
            throw err;
          }

          const modelKey = modelCacheKey(visionPrepared);
          const imageOrigin = window.EditorGalleryImageOrigin || location.origin;
          const pageOrigin = location.origin;
          const batchResult = await window.PhotoDraftClient.runVisionBatches({
            photos: targetPhotos,
            modelKey,
            promptVersion: window.PhotoDraftClient.PROMPT_VERSION,
            existingAnalyses: op.analyses,
            lookupCache: lookupAnalysisCache,
            storeCache: storeAnalysisCache,
            folderName: op.folder,
            notesHint: op.mode === 'new' ? parsedEvents.events.join('\n') : snapshot.title,
            signal: request.controller.signal,
            prepareImage: async (photo, maxEdge, sig) => {
              const url = photo.thumbSrc;
              if (!url) throw new Error('Photo has no ready thumbnail');
              const parsed = new URL(url, pageOrigin);
              if (parsed.origin !== imageOrigin && parsed.origin !== pageOrigin) throw new Error('Foreign image origin');
              return window.AltSuggest.prepHosted(parsed.href, Math.min(maxEdge, visionPrepared.maxEdge), sig);
            },
            analyzeBatch: ({ photos: batchPhotos, folderName, notesHint, signal }) =>
              window.LLM.analyzePhotoBatch({
                baseUrl: visionPrepared.baseUrl,
                model: visionPrepared.model,
                apiKey: visionApiKey,
                timeoutMs: visionPrepared.timeoutMs,
                maxTokens: visionPrepared.maxTokens,
                photos: batchPhotos,
                folderName,
                notesHint,
                signal,
              }),
            onProgress: (prog) => {
              if (!current(request)) return;
              if (prog.totalBatches > 0) {
                say(text('draftAnalyzing', {
                  done: prog.completedBatches, total: prog.totalBatches, cached: prog.cachedCount,
                }), 'generating', false, false);
              }
            },
          });
          visionApiKey = null;
          if (!current(request)) return;
          for (const [k, v] of Object.entries(batchResult.analyses)) op.analyses[k] = v;

          if (batchResult.visionUnsupported) {
            op.visionUnsupported = true;
            op.failedBatches = [];
            const err = new Error('Vision unsupported');
            err.code = 'vision_unsupported';
            throw err;
          }
          if (batchResult.cancelled) {
            release();
            say(copy.draftCancelled, 'cancelled');
            focusGenerate();
            return;
          }
          if (batchResult.failedBatches.length > 0) {
            op.failedBatches = batchResult.failedBatches;
            release();
            say(text('draftBatchPartial', {
              failed: batchResult.failedBatches.length,
              total: batchResult.totalBatches,
              done: batchResult.completedBatches,
            }), 'error');
            showControls();
            retryButton?.focus({ preventScroll: true });
            return;
          }
          op.failedBatches = [];
        }

        // Map key-based people overrides to the current catalog's P001..PNNN IDs
        const allowPeopleIds = chosen.filter((p) => op.allowPeopleKeys.has(p.key)).map((p) => p.photoId);
        const catalogPrep = window.PhotoDraftClient.prepareDraftCatalog(chosen, op.analyses, allowPeopleIds);
        if (catalogPrep.eligible.length === 0) {
          release();
          renderUnusedSection(op, {
            prominentPeople: catalogPrep.excludedPeople.map(({ photo, analysis }) => ({
              id: photo.photoId, key: photo.key, src: photo.src, thumbSrc: photo.thumbSrc,
              reason: 'prominent_people', detail: analysis?.description,
            })),
            nearDuplicates: catalogPrep.excludedDuplicates.map(({ photo, keptId }) => ({
              id: photo.photoId, key: photo.key, src: photo.src, thumbSrc: photo.thumbSrc,
              reason: 'near_duplicate', detail: keptId,
            })),
            unmatched: [],
          });
          result.hidden = false;
          if (unusedDetails) unusedDetails.open = true;
          say(copy.draftNoEligiblePhotos || copy.draftFolderEmpty, 'error');
          focusGenerate();
          return;
        }
        const promptPhotos = catalogPrep.eligible;

        // Fetch drafting key ONLY right before Step 3 so it is never held across vision batches
        say(copy.draftGenerating, 'generating', false, false);
        const loadedDraft = await readConfig(request.controller.signal, () => current(request));
        if (!loadedDraft || !current(request)) return;
        if (loadedDraft.unauthorized) { closeDialog(); options.on401(); return; }
        draftApiKey = loadedDraft.apiKey;
        loadedDraft.apiKey = null;
        if (!same(loadedDraft.prepared, op.prepared)) {
          draftApiKey = null;
          release();
          disclose(loadedDraft.prepared);
          confirmCheck.checked = false;
          updateConfirmPanel(op);
          say(copy.draftConfigChanged, 'ready', false, true);
          focusGenerate();
          return;
        }

        let modelOutput;
        if (op.mode === 'new') {
          modelOutput = await window.LLM.draftArticleWithPhotos({
            baseUrl: op.prepared.baseUrl,
            model: op.prepared.model,
            apiKey: draftApiKey,
            timeoutMs: op.prepared.timeoutMs,
            locale: op.locale,
            prompt: op.prepared.prompt,
            events: parsedEvents.events,
            context,
            folderName: op.folder,
            photos: promptPhotos,
            signal: request.controller.signal,
          });
        } else {
          const segRes = await fetch('/posts/draft/segments', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            cache: 'no-store',
            signal: request.controller.signal,
            body: JSON.stringify({ bodyMarkdown: snapshot.body }),
          });
          if (!current(request)) return;
          if (segRes.status === 401) { closeDialog(); options.on401(); return; }
          if (!segRes.ok) throw new Error('Invalid story draft request');
          const segBody = await segRes.json();
          modelOutput = await window.LLM.placePhotosInArticle({
            baseUrl: op.prepared.baseUrl,
            model: op.prepared.model,
            apiKey: draftApiKey,
            timeoutMs: op.prepared.timeoutMs,
            locale: op.locale,
            prompt: op.prepared.prompt,
            segments: segBody.segments,
            folderName: op.folder,
            photos: promptPhotos,
            signal: request.controller.signal,
          });
        }
        draftApiKey = null;
        if (!current(request)) return;

        // Step 4: Server-side compilation, ID validation, Mode-2 verification & rendered preview
        say(copy.draftCompiling || copy.draftGenerating, 'generating', false, false);
        const compilePayload = {
          mode: op.mode,
          locale: op.locale,
          ...(op.mode === 'insert-photos' ? {
            existingBody: snapshot.body,
            existingTitle: snapshot.title,
            existingExcerpt: snapshot.excerpt,
          } : {}),
          existingImages: options.existingImages ? options.existingImages() : undefined,
          previewMeta: options.previewMeta ? options.previewMeta(op.locale) : undefined,
          photos: chosen.map((p) => ({
            id: p.photoId,
            key: p.key,
            analysis: hasOwn(op.analyses, p.key) ? op.analyses[p.key] : undefined,
          })),
          allowPeopleIds,
          modelOutput,
        };
        const compileRes = await fetch('/posts/draft/compile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          signal: request.controller.signal,
          body: JSON.stringify(compilePayload),
        });
        if (!current(request)) return;
        if (compileRes.status === 401) { closeDialog(); options.on401(); return; }
        let compiled = null;
        try { compiled = await compileRes.json(); } catch (_) { compiled = null; }
        if (!compileRes.ok || !compiled || typeof compiled !== 'object') {
          const err = new Error(compiled?.error || 'Invalid story draft response');
          err.code = compiled?.code || 'invalid_model_output';
          throw err;
        }
        active = null;
        setBusy(false);
        showCompiledReview(op, snapshot, compiled);
      } finally {
        draftApiKey = null;
        visionApiKey = null;
      }
    }

    async function generate(retryOnly = false) {
      if (!opening || !opening.prepared || active) return;
      generateButton.disabled = true;
      againButton.disabled = true;
      if (retryButton) retryButton.disabled = true;
      const op = opening;
      const usingFolder = hasActiveFolder(op);

      let parsed = { events: [], problem: null };
      if (op.mode === 'new') {
        parsed = parseEvents(events.value);
        if (parsed.problem) {
          const max = limits();
          const message = parsed.problem === 'empty' ? copy.draftEventsRequired
            : parsed.problem === 'tooMany' ? text('draftEventsTooMany', { max: max.events, count: parsed.events.length })
              : text('draftEventTooLong', { line: parsed.problem.tooLong, count: parsed.events[parsed.problem.tooLong - 1].length, max: max.eventLength });
          if (shown) say(copy.draftReview, 'review');
          else say('', 'ready');
          window.AdminField.invalid(events, message);
          showControls();
          return;
        }
        window.AdminField.valid(events);
      }

      if (op.mode === 'insert-photos' && (!usingFolder || selectedFolderPhotos(op).length === 0)) {
        say(copy.draftFolderRequired || copy.draftUnavailable, 'error');
        showControls();
        return;
      }

      if (usingFolder && selectedFolderPhotos(op).length > maxPhotosLimit()) {
        say(text('draftFolderTooMany', { max: maxPhotosLimit(), count: selectedFolderPhotos(op).length }), 'error');
        showControls();
        return;
      }

      if (usingFolder && !retryOnly && confirmCheck && !confirmCheck.checked) {
        say(copy.draftConfirmRequired || copy.draftReady, 'error');
        confirmCheck.focus({ preventScroll: true });
        showControls();
        return;
      }

      const snapshot = options.snapshot();
      if (!eligible(snapshot, op.locale, op.mode)) {
        clearResult();
        say(isEmpty(snapshot) ? copy.draftUnavailable : copy.draftNotEmpty, 'unavailable');
        op.available = false;
        focusGenerate();
        return;
      }

      const context = buildContext([...op.candidates, ...op.photoItems]);
      release();
      clearResult();
      const request = { epoch, snapshot, controller: new AbortController() };
      active = request;
      setBusy(true);
      say(copy.draftGenerating, 'generating');

      if (usingFolder) {
        try {
          await runPhotoWorkflow(op, request, parsed, context, retryOnly);
        } catch (error) {
          if (!current(request)) return;
          release();
          const [message, settings] = errorMessage(error);
          say(message, 'error', settings);
          focusGenerate();
        }
        return;
      }

      // Text-only #579 path (unchanged when no photo folder is selected)
      let apiKey = null;
      try {
        const loaded = await readConfig(request.controller.signal, () => current(request));
        if (!loaded || !current(request)) return;
        if (loaded.unauthorized) { closeDialog(); options.on401(); return; }
        apiKey = loaded.apiKey;
        loaded.apiKey = null;
        if (!same(loaded.prepared, op.prepared)) {
          apiKey = null;
          release();
          disclose(loaded.prepared);
          say(copy.draftConfigChanged, 'ready', false, true);
          focusGenerate();
          return;
        }
        const output = await window.LLM.draftArticle({
          baseUrl: op.prepared.baseUrl, model: op.prepared.model, apiKey, timeoutMs: op.prepared.timeoutMs,
          locale: op.locale, prompt: op.prepared.prompt, events: parsed.events, context, signal: request.controller.signal,
        });
        apiKey = null;
        if (!current(request)) return;
        if (!output || typeof output.title !== 'string' || typeof output.excerpt !== 'string' || typeof output.bodyMarkdown !== 'string') {
          throw new Error('Invalid story draft response');
        }
        active = null;
        setBusy(false);
        shown = { snapshot: request.snapshot, mode: 'new', output: { title: output.title, excerpt: output.excerpt, bodyMarkdown: output.bodyMarkdown } };
        $('draftResultTitle').value = shown.output.title;
        $('draftResultExcerpt').value = shown.output.excerpt;
        $('draftResultBody').value = shown.output.bodyMarkdown;
        result.hidden = false;
        say(copy.draftReview, 'review');
        showControls();
        $('draftResultTitle').focus();
      } catch (error) {
        if (!current(request)) return;
        release();
        const [message, settings] = errorMessage(error);
        say(message, 'error', settings);
        focusGenerate();
      } finally {
        apiKey = null;
      }
    }

    function cancel() {
      if (!active) return;
      release();
      say(copy.draftCancelled, 'cancelled');
      focusGenerate();
    }

    function discard() {
      if (!shown || active) return;
      clearResult();
      say(copy.draftReady, 'ready');
      focusGenerate();
    }

    function apply() {
      const reviewed = shown;
      if (!reviewed || !opening || !dialog.open || active) return;
      const locale = opening.locale;
      const mode = opening.mode;
      const snapshot = options.snapshot();
      if (!same(reviewed.snapshot, snapshot) || !eligible(snapshot, locale, mode)) {
        clearResult();
        say(copy.draftStale, 'stale');
        focusGenerate();
        return;
      }

      // Optional header-* title image: applied ONLY if the story has no titleImage yet
      let titleImage;
      if (opening.selectedHeaderKey && !snapshot.hasTitleImage) {
        const hPhoto = opening.headerPhotos.find((p) => p.key === opening.selectedHeaderKey);
        if (hPhoto) {
          titleImage = {
            src: hPhoto.src,
            width: hPhoto.width,
            height: hPhoto.height,
            alt: (hPhoto.alt && hPhoto.alt[locale]) || '',
            ...(hPhoto.format === 'jpeg' ? { format: 'jpeg' } : {}),
          };
        }
      }

      const patch = {
        ...reviewed.output,
        ...(titleImage ? { titleImage } : {}),
      };

      let outcome;
      applying = true;
      try { outcome = options.commit(locale, patch); }
      catch (_) {
        say(copy.draftApplyFailed, 'error');
        applyButton.focus({ preventScroll: true });
        return;
      } finally { applying = false; }

      if (mode === 'new') {
        events.value = '';
        photos = [];
        countEvents();
      }
      closeDialog();
      let backedUp = false;
      try { backedUp = options.didCommit(locale) === true; }
      catch (_) {}
      refresh();
      $(locale + 'Title').focus({ preventScroll: true });
      const appliedKey = mode === 'insert-photos' ? 'draftMode2Applied' : 'draftApplied';
      const notice = backedUp ? text(appliedKey, { language: localeName(locale) }) : copy.draftBackupFailed;
      options.notice(outcome && outcome.chooseSlug ? notice + ' ' + copy.draftAppliedChooseSlug : notice);
    }

    /** Entry rows: Mode 1 for empty active locale; Mode 2 for non-empty active locale. */
    function refresh() {
      const snapshot = options.snapshot();
      forgetIdentity(snapshot);
      for (const locale of LOCALES) {
        const activeEnabled = snapshot.locale === locale && snapshot.locales.includes(locale);
        starts[locale].hidden = !(activeEnabled && isEmpty(snapshot));
        triggers[locale].disabled = snapshot.blocked;
        if (addPhotoStarts[locale] && addPhotoTriggers[locale]) {
          addPhotoStarts[locale].hidden = !(activeEnabled && hasBody(snapshot));
          addPhotoTriggers[locale].disabled = snapshot.blocked;
        }
      }
    }

    function changed() {
      if (applying) return;
      const snapshot = options.snapshot();
      forgetIdentity(snapshot);
      if (!dialog.open || !opening) { refresh(); return; }
      if (snapshot.locale !== opening.locale) { dismiss(); return; }
      const had = !!active || !!shown;
      const wasAvailable = opening.available;
      release();
      clearResult();
      opening.failedBatches = [];
      rederive();
      opening.available = eligible(snapshot, opening.locale, opening.mode);
      if (!opening.available) {
        opening.folderLoadController?.abort();
        opening.folderListController?.abort();
        opening.configController?.abort();
        opening.configController = null;
        say(isEmpty(snapshot) ? copy.draftUnavailable : copy.draftNotEmpty, 'unavailable');
      } else if (had) say(copy.draftStale, 'stale');
      else if (!wasAvailable && opening.prepared) say(copy.draftReady, 'ready');
      else if (!wasAvailable && !opening.configController) void loadDisclosure(opening);
      showControls();
      const focused = document.activeElement;
      if (!focused || !dialog.contains(focused) || focused.disabled || focused.closest('[hidden]')) focusGenerate();
      refresh();
    }

    for (const locale of LOCALES) {
      triggers[locale].addEventListener('click', () => open(locale, 'new'));
      if (addPhotoTriggers[locale]) {
        addPhotoTriggers[locale].addEventListener('click', () => open(locale, 'insert-photos'));
      }
    }
    events.addEventListener('input', () => {
      countEvents();
      if (events.hasAttribute('aria-invalid')) window.AdminField.valid(events);
    });
    if (folderSelect) folderSelect.addEventListener('change', () => { if (opening) void loadSelectedFolder(opening); });
    if (folderRecursive) folderRecursive.addEventListener('change', () => { if (opening && opening.folder) void loadSelectedFolder(opening); });
    if (selectAllBtn) selectAllBtn.addEventListener('click', () => {
      if (!opening || active) return;
      opening.selectedKeys = new Set(opening.storyPhotos.map((p) => p.key));
      pruneFailedBatches(opening);
      confirmCheck.checked = false;
      renderFolderGrid(opening);
    });
    if (selectNoneBtn) selectNoneBtn.addEventListener('click', () => {
      if (!opening || active) return;
      opening.selectedKeys.clear();
      opening.failedBatches = [];
      confirmCheck.checked = false;
      renderFolderGrid(opening);
    });
    generateButton.addEventListener('click', () => { void generate(false); });
    if (retryButton) retryButton.addEventListener('click', () => { void generate(true); });
    againButton.addEventListener('click', () => { void generate(false); });
    cancelButton.addEventListener('click', cancel);
    applyButton.addEventListener('click', apply);
    if (discardButton) discardButton.addEventListener('click', discard);
    pickButton.addEventListener('click', pickPhotos);
    $('draftClose').addEventListener('click', dismiss);
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); dismiss(); });
    dialog.addEventListener('close', () => {
      if (queuedCloseEvents) { queuedCloseEvents--; return; }
      if (!dialog.open) dismiss();
    });
    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); dismiss(); return; }
      if (event.key !== 'Tab') return;
      const controls = Array.from(dialog.querySelectorAll('button, a[href], input, select, textarea, [tabindex]'))
        .filter((node) => !node.disabled && node.tabIndex >= 0 && !node.closest('[hidden]'));
      const first = controls[0], last = controls[controls.length - 1];
      if (!controls.includes(document.activeElement) || (event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    });
    countEvents();
    return { refresh, changed };
  }

  return { create, parseEvents, routeSummary, buildContext };
})();
