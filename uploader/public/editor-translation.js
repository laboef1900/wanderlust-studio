/* Explicit, browser-direct translation of one unsaved locale. The server owns
 * source planning/validation; this controller never accepts model-authored fields. */
window.EditorTranslation = (function () {
  'use strict';
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const bodyFields = ({ title, excerpt, bodyMarkdown, images }) => ({ title, excerpt, bodyMarkdown, images });
  const affected = draft => ({ ...bodyFields(draft), details: draft.details });
  const textDetails = ({ country, hero, titleAlt, facts }) => ({ country, heroAlt: hero.Alt, titleAlt, facts });
  const validRows = rows => {
    const seen = new Set();
    return Array.isArray(rows) && rows.every(row => {
      if (!Array.isArray(row) || row.length !== 2 || !row.every(v => typeof v === 'string' && v.trim() && !/[\r\n]/.test(v))) return false;
      const key = row[0].trim().normalize('NFKC').toLowerCase();
      if (seen.has(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) return false;
      seen.add(key);
      return true;
    });
  };
  function complete({ hero, titleImage, titleAlt, facts }) {
    const dimension = v => /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v));
    const focus = v => /^(?:100|[1-9]?\d)$/.test(v);
    return validRows(facts) && (titleImage || !titleAlt) && (hero.Src
      ? dimension(hero.Width) && dimension(hero.Height) && ['', 'jpeg'].includes(hero.Format) && focus(hero.FocusX) && focus(hero.FocusY)
      : !hero.Alt && !hero.Width && !hero.Height && !hero.Format && Number(hero.FocusX || 50) === 50 && Number(hero.FocusY || 50) === 50);
  }
  const describe = (config) => {
    if (!config || typeof config.providerId !== 'string' || !config.providerId ||
        typeof config.providerName !== 'string' || !config.providerName ||
        !['lm-studio', 'openrouter', 'deepseek', 'anthropic', 'openai', 'custom'].includes(config.providerKind) || typeof config.model !== 'string' || !config.model.trim() ||
        !Number.isInteger(config.timeoutMs) || config.timeoutMs < 1000 || typeof config.baseUrl !== 'string' ||
        !window.LLM.isTranslationPrompt(config.prompt)) return null;
    let url;
    try { url = new URL(config.baseUrl); } catch (_) { return null; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return { providerId: config.providerId, providerName: config.providerName, providerKind: config.providerKind,
      baseUrl: config.baseUrl, model: config.model, timeoutMs: config.timeoutMs, prompt: config.prompt };
  };

  function create(options) {
    const $ = (id) => document.getElementById(id);
    const copy = options.copy;
    const dialog = $('articleTranslationDialog');
    const trigger = $('translateArticle');
    const run = $('translationRun');
    const runLabel = $('translationRunLabel');
    const runSpinner = $('translationRunSpinner');
    const content = $('translationContent');
    const apply = $('translationApply');
    const undo = $('translationUndo');
    const close = $('translationClose');
    const status = $('translationStatus');
    const result = $('translationResult');
    const consent = $('translationReplace');
    const draftNote = $('translationDraftNote');
    // The description the markup gives the dialog; the private-draft note joins it while shown.
    const DESCRIBED_BY = dialog.getAttribute('aria-describedby');
    let epoch = 0;
    let active = null;
    let undoRecord = null;
    let applying = false;
    let queuedCloseEvents = 0;
    const text = (key, values = {}) => copy[key].replace(/\{(\w+)\}/g, (match, name) => values[name] ?? match);
    const localeName = (locale) => copy[locale === 'de' ? 'translationGerman' : 'translationEnglish'];

    for (const [id, key] of Object.entries({ translationUndo: 'translationUndo',
      translationClose: 'translationDiscard', translationData: 'translationData', translationLibrary: 'translationLibrary',
      translationTitleLabel: 'translationTitle', translationExcerptLabel: 'translationExcerpt',
      translationBodyLabel: 'translationBody', translationImagesLabel: 'translationImages', translationDetailsLabel: 'translationDetails',
      translationSettings: 'translationSettings' })) $(id).textContent = copy[key];
    // The visible word leads the accessible name (WCAG 2.5.3); the icon is decoration.
    const triggerLabel = document.createElement('span');
    triggerLabel.className = 'btn-icon__label';
    triggerLabel.textContent = copy.translationAction;
    const triggerIcon = window.AdminIcons.ai();
    const triggerSpinner = document.createElement('span');
    triggerSpinner.className = 'review-spinner';
    triggerSpinner.setAttribute('aria-hidden', 'true');
    trigger.replaceChildren(triggerIcon, triggerLabel);
    trigger.setAttribute('aria-label', copy.translationActionName);

    // Publication is chosen at Publish, so an omitted language is still a
    // translation source or target; applying never saves or publishes.
    function eligible(snapshot) {
      return !snapshot.blocked && snapshot.locales.length === 2 && snapshot.locales.includes(snapshot.sourceLocale) &&
        snapshot.locales.includes(snapshot.targetLocale);
    }
    function current(request) {
      if (active !== request || request.epoch !== epoch || !dialog.open || request.controller.signal.aborted) return false;
      const snapshot = options.capture();
      if (!eligible(snapshot) || !same(request.snapshot, snapshot)) { invalidate(); return false; }
      return true;
    }
    function release() {
      epoch++;
      active?.controller.abort();
      active = null;
    }
    function say(message, state) {
      dialog.dataset.state = state;
      status.textContent = message;
      const busy = ['checking', 'translating', 'validating'].includes(state);
      content.setAttribute('aria-busy', String(busy));
      if (runSpinner.hidden === busy) {
        runSpinner.hidden = !busy;
        trigger.replaceChildren(busy ? triggerSpinner : triggerIcon, triggerLabel);
        trigger.setAttribute('aria-label', busy ? copy.translationBusyName : copy.translationActionName);
      }
      run.disabled = busy || state === 'preparing' || state === 'unavailable';
    }
    function clearResult() {
      result.hidden = true;
      for (const id of ['translationTitle', 'translationExcerpt', 'translationBody', 'translationImages']) $(id).value = '';
      $('translationDetails').replaceChildren();
      consent.checked = false;
      $('translationReplaceRow').hidden = true;
      apply.hidden = true;
      apply.disabled = true;
    }
    function undoContext(snapshot) {
      return { identity: snapshot.identity, formVersion: snapshot.formVersion, base: snapshot.base,
        locales: snapshot.locales, omitted: snapshot.omitted, blocked: snapshot.blocked, recovery: snapshot.recovery };
    }
    function refresh() {
      const snapshot = undoRecord ? options.capture() : options.availability();
      trigger.hidden = snapshot.locales.length !== 2;
      trigger.disabled = snapshot.blocked;
      if (undoRecord && (!same(undoRecord.context, undoContext(snapshot)) ||
          !same(affected(snapshot.draft[undoRecord.locale]), undoRecord.after))) undoRecord = null;
      undo.hidden = !undoRecord;
    }
    function invalidate() {
      if (applying) return;
      const hadRequest = !!active;
      release();
      clearResult();
      run.hidden = false;
      runLabel.textContent = copy.translationPrepare;
      if (dialog.open && hadRequest) say(copy.translationStale, 'stale');
      refresh();
    }
    function changed(galleryChange = false) {
      if (applying) return;
      // Only the known gallery-alt source transaction may advance a snapshot
      // during flushing. Ordinary typing, programmatic changes and context changes abort.
      if (active?.flushing && galleryChange) active.snapshot = options.capture();
      else invalidate();
    }
    function closeDialog() {
      const cancelled = !runSpinner.hidden;
      release();
      say('', 'idle');
      clearResult();
      $('translationDestination').textContent = '';
      draftNote.hidden = true;
      draftNote.textContent = '';
      dialog.setAttribute('aria-describedby', DESCRIBED_BY);
      if (dialog.open) { queuedCloseEvents++; dialog.close(); }
      const target = trigger.hidden || trigger.disabled ? $('tabbtn-' + options.capture().sourceLocale) : trigger;
      target.focus({ preventScroll: true });
      if (cancelled) options.notice(copy.translationCancelled);
    }
    function disclose(request, prepared) {
      request.prepared = prepared;
      $('translationDestination').textContent = text('translationDestination', {
        provider: prepared.providerName, kind: prepared.providerKind,
        endpoint: prepared.baseUrl, model: prepared.model, timeout: String(prepared.timeoutMs / 1000),
      });
      runLabel.textContent = text('translationStart', { target: localeName(request.snapshot.targetLocale) });
    }
    // `requested` is true only once a provider request was actually issued; a message that says nothing
    // was sent is shown only while it is false and the stage is before `inference`.
    const INPUT_CLASS = ['translation_invalid_input', 'translation_links_invalid', 'translation_input_limit',
      'translation_details_invalid', 'translation_unsupported_source'];
    function errorMessage(error, stage, requested) {
      if (error.name === 'TimeoutError') return copy.translationTimedOut;
      if (error.name === 'AbortError') return copy.translationCancelled;
      const unsent = !requested && ['flush', 'links', 'prepare', 'config'].includes(stage);
      if (stage === 'flush') return copy.translationSourceFailed;
      if (stage === 'links') return copy.translationLinksFailed;
      if (stage === 'validate' && INPUT_CLASS.includes(error.code)) return copy.translationResultUnchecked;
      if (unsent && stage === 'prepare') {
        if (error.code === 'translation_links_invalid') return copy.translationLinksInvalid;
        if (error.code === 'translation_invalid_input') return copy.translationSourceInvalid;
        if (error.code === 'translation_details_invalid') return copy.translationDetailsInvalid;
        if (error.code === 'translation_input_limit') return copy.translationLimit;
        if (error.code === 'translation_unsupported_source') return copy.translationUnsupported;
        return copy.translationSourceFailed;
      }
      if (error.code === 'translation_structure_mismatch' || error.code === 'translation_invalid_output' ||
          /^(Invalid article translation response|Article translation response (was incomplete|was truncated|exceeded limit))$/.test(error.message)) return copy.translationIncomplete;
      if (/^Article translation HTTP (401|403)$/.test(error.message)) return copy.translationAuthentication;
      if (error.code === 'translation_missing_key') return copy.translationMissingKey;
      if (stage === 'config') return copy.translationConfigFailed;
      return copy.translationFailed;
    }
    async function json(url, request, body) {
      const response = await fetch(url, { cache: 'no-store', signal: request.controller.signal,
        ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
      if (!current(request)) return null;
      if (response.status === 401) { invalidate(); options.on401(); return null; }
      const value = await response.json();
      if (!current(request)) { if (value && typeof value === 'object') value.apiKey = null; return null; }
      if (!response.ok) {
        const error = new Error('Article translation source request failed');
        error.code = typeof value?.code === 'string' ? value.code : value?.error;
        throw error;
      }
      return value;
    }
    async function begin(approved) {
      release();
      clearResult();
      run.hidden = false;
      $('translationDestination').textContent = '';
      $('translationWarnings').textContent = '';
      const snapshot = options.capture();
      $('translationHeading').textContent = text('translationDirection', { source: localeName(snapshot.sourceLocale), target: localeName(snapshot.targetLocale) });
      const privateDraft = snapshot.omitted[snapshot.targetLocale] === true;
      draftNote.hidden = !privateDraft;
      draftNote.textContent = privateDraft ? text('translationPrivateDraft', { target: localeName(snapshot.targetLocale) }) : '';
      // The consequence is part of what the dialog says, not only what it shows.
      dialog.setAttribute('aria-describedby', privateDraft ? DESCRIBED_BY + ' translationDraftNote' : DESCRIBED_BY);
      if (!dialog.open) dialog.showModal();
      run.disabled = true;
      if (!eligible(snapshot)) { say(copy.translationUnavailable, 'unavailable'); return; }
      if (![snapshot.sourceLocale, snapshot.targetLocale].every(loc => complete(snapshot.draft[loc].details))) {
        runLabel.textContent = copy.translationPrepare;
        say(copy.translationDetailsInvalid, 'error');
        return;
      }
      const request = { epoch, snapshot, controller: new AbortController(), prepared: null, output: null, flushing: true };
      active = request;
      let config = null;
      let apiKey = null;
      let requested = false;
      let stage = 'flush';
      if (!approved) runLabel.textContent = copy.translationPrepare;
      say(copy.translationPreparing, approved ? 'checking' : 'preparing');
      if (approved) close.focus({ preventScroll: true });
      try {
        const flushed = await options.flush();
        if (!current(request)) return;
        request.flushing = false;
        if (!flushed) throw new Error('Article translation gallery flush failed');
        stage = 'links';
        const links = options.linkMap ? await options.linkMap(request.snapshot.sourceLocale) : undefined;
        if (!current(request)) return;
        stage = 'prepare';
        const source = request.snapshot.draft[request.snapshot.sourceLocale];
        const target = request.snapshot.draft[request.snapshot.targetLocale];
        const input = { sourceLocale: request.snapshot.sourceLocale, targetLocale: request.snapshot.targetLocale,
          source: { ...bodyFields(source), details: textDetails(source.details) }, ...(links ? { links } : {}) };
        const plan = await json('/translation/prepare', request, input);
        if (!current(request)) return;
        if (!plan || !Array.isArray(plan.slots) || !Array.isArray(plan.warnings)) throw new Error('Article translation source request failed');
        $('translationWarnings').textContent = plan.warnings.includes('opaque-source-retained') ? copy.translationRetained : '';
        if (plan.warnings.includes('headings-retained-for-fragments')) $('translationWarnings').textContent += ' ' + copy.translationHeadings;
        if (plan.warnings.includes('internal-links-retained')) $('translationWarnings').textContent += ' ' + copy.translationLinksRetained;
        stage = 'config';
        config = await json('/ai-config?purpose=translation', request);
        if (!current(request)) return;
        const prepared = describe(config);
        if (!prepared) throw new Error('Article translation configuration unavailable');
        if (['openrouter', 'deepseek', 'anthropic', 'openai'].includes(prepared.providerKind) && (typeof config.apiKey !== 'string' || !config.apiKey.trim())) {
          const error = new Error('Article translation credential unavailable');
          error.code = 'translation_missing_key';
          throw error;
        }
        disclose(request, prepared);
        if (!approved || !same(approved, prepared)) { say(approved ? copy.translationConfigChanged : copy.translationReady, 'ready'); return; }
        apiKey = config.apiKey;
        config.apiKey = null;
        stage = 'inference';
        say(text('translationRunning', { target: localeName(input.targetLocale) }), 'translating');
        const output = plan.slots.length ? await window.LLM.translateArticle({ baseUrl: prepared.baseUrl, model: prepared.model,
          timeoutMs: prepared.timeoutMs, apiKey, sourceLocale: input.sourceLocale, targetLocale: input.targetLocale,
          prompt: prepared.prompt, slots: plan.slots, signal: request.controller.signal,
          onRequest: () => { requested = true; } }) : { translations: [] };
        if (!current(request)) return;
        apiKey = null;
        stage = 'validate';
        say(copy.translationValidating, 'validating');
        const patch = await json('/translation/validate', request, { ...input, output });
        if (!current(request)) return;
        // Server validation is authoritative; still reject an accidental contract
        // drift rather than letting extra response keys reach the form.
        if (!patch || Object.keys(patch).sort().join(',') !== 'bodyMarkdown,details,excerpt,images,title' ||
            !['title', 'excerpt', 'bodyMarkdown'].every((key) => typeof patch[key] === 'string') ||
            !patch.images || typeof patch.images !== 'object' || Array.isArray(patch.images) ||
            !patch.details || Object.keys(patch.details).sort().join(',') !== 'country,facts,heroAlt,titleAlt' ||
            !['country', 'heroAlt', 'titleAlt'].every(k => typeof patch.details[k] === 'string' && !/[\r\n]/.test(patch.details[k])) ||
            !validRows(patch.details.facts) || patch.details.facts.length !== source.details.facts.length ||
            (!source.details.hero.Src && patch.details.heroAlt) || (!source.details.titleImage && patch.details.titleAlt)) throw new Error('Invalid article translation response');
        const details = { ...source.details, hero: { ...source.details.hero, Alt: patch.details.heroAlt },
          titleAlt: patch.details.titleAlt, country: patch.details.country, facts: patch.details.facts };
        request.output = { ...bodyFields(patch), details };
        request.replace = !!(target.title || target.excerpt || target.bodyMarkdown || Object.keys(target.images).length ||
          target.details.country || target.details.facts.length || target.details.hero.Src || target.details.titleImage);
        $('translationTitle').value = patch.title;
        $('translationExcerpt').value = patch.excerpt;
        $('translationBody').value = patch.bodyMarkdown;
        $('translationImages').value = JSON.stringify(patch.images, null, 2);
        $('translationImages').rows = Object.keys(patch.images).length ? 6 : 1;
        const absent = existing => existing ? copy.translationClear : copy.translationNone;
        const row = label => {
          const term = document.createElement('dt'), description = document.createElement('dd');
          term.textContent = label;
          $('translationDetails').appendChild(term);
          $('translationDetails').appendChild(description);
          return description;
        };
        const reviewText = (element, value, fallback) => {
          const present = value.trim() !== '';
          element.textContent = present ? value : fallback;
          if (present) element.setAttribute('lang', input.targetLocale);
        };
        const imageReview = (label, image, existing, existingAlt) => {
          const description = row(label);
          if (!image) { description.textContent = absent(existing); return; }
          description.textContent = text('translationImageReview', {
            src: image.src, width: String(image.width), height: String(image.height), format: image.format || 'AVIF / WebP',
            x: String(image.focus?.x ?? 50), y: String(image.focus?.y ?? 50),
          }) + '\n' + copy.mediaViewerAltLabel + ': ';
          const alt = document.createElement('span');
          reviewText(alt, image.alt, absent(existingAlt.trim()));
          description.appendChild(alt);
        };
        const hero = details.hero;
        imageReview(copy.translationHeroReview, hero.Src && { src: hero.Src, width: hero.Width, height: hero.Height,
          format: hero.Format, focus: { x: hero.FocusX, y: hero.FocusY }, alt: hero.Alt }, target.details.hero.Src, target.details.hero.Alt);
        imageReview(copy.translationTitleImageReview, details.titleImage && { ...details.titleImage, alt: details.titleAlt }, target.details.titleImage, target.details.titleAlt);
        reviewText(row(copy.translationCountryReview), details.country, absent(target.details.country.trim()));
        const factsReview = row(copy.translationFactsReview);
        if (!details.facts.length) factsReview.textContent = absent(target.details.facts.length);
        else {
          const list = document.createElement('ol');
          for (const [key, value] of details.facts) {
            const item = document.createElement('li'), fields = document.createElement('dl');
            for (const [label, content] of [[copy.translationFactLabel, key], [copy.translationFactValue, value]]) {
              const term = document.createElement('dt'), description = document.createElement('dd');
              term.textContent = label;
              description.textContent = content;
              description.setAttribute('lang', input.targetLocale);
              fields.appendChild(term);
              fields.appendChild(description);
            }
            item.appendChild(fields);
            list.appendChild(item);
          }
          factsReview.appendChild(list);
        }
        for (const id of ['translationTitle', 'translationExcerpt', 'translationBody', 'translationImages']) $(id).lang = input.targetLocale;
        result.hidden = false;
        $('translationReplaceRow').hidden = !request.replace;
        $('translationReplaceLabel').textContent = text('translationReplace', { target: localeName(input.targetLocale) });
        apply.textContent = text('translationApply', { target: localeName(input.targetLocale) });
        apply.hidden = false;
        apply.disabled = request.replace;
        run.hidden = true;
        say(copy.translationReview, 'review');
        $('translationTitle').focus({ preventScroll: true });
      } catch (error) {
        if (!current(request)) return;
        say(errorMessage(error, stage, requested), 'error');
        runLabel.textContent = copy.translationPrepare;
        request.prepared = null;
        run.focus({ preventScroll: true });
      } finally {
        if (config && typeof config === 'object') config.apiKey = null;
        apiKey = null;
        config = null;
      }
    }
    function finishCommit(locale, patch) {
      applying = true;
      let before;
      try { before = options.commit(locale, patch); }
      finally { applying = false; }
      release();
      let backedUp = false;
      try { backedUp = options.didCommit(locale); }
      catch (_) { /* The atomic in-memory patch already succeeded; recovery is separate. */ }
      refresh();
      return { before, backedUp };
    }
    function applyResult() {
      const request = active;
      if (!request || !current(request) || !request.output || (request.replace && !consent.checked)) return;
      const locale = request.snapshot.targetLocale;
      // No await between consent recheck and the atomic field transaction.
      const patch = { ...request.output, images: { ...request.snapshot.draft[locale].images, ...request.output.images } };
      try {
        const { before, backedUp } = finishCommit(locale, patch);
        const snapshot = options.capture();
        undoRecord = { locale, before, after: affected(snapshot.draft[locale]), context: undoContext(snapshot) };
        closeDialog();
        refresh();
        options.notice(backedUp ? copy.translationApplied : copy.translationBackupFailed);
      } catch (_) {
        say(copy.translationApplyFailed, 'error');
        apply.focus({ preventScroll: true });
      }
    }
    function undoTranslation() {
      refresh();
      if (!undoRecord) return;
      const record = undoRecord;
      try {
        const { backedUp } = finishCommit(record.locale, record.before);
        undoRecord = null;
        refresh();
        options.notice(backedUp ? copy.translationUndone : copy.translationBackupFailed);
      } catch (_) { options.notice(copy.translationApplyFailed); }
    }
    trigger.addEventListener('click', () => { run.hidden = false; void begin(null); });
    run.addEventListener('click', () => { if (!run.disabled) { run.hidden = false; void begin(active?.prepared || null); } });
    consent.addEventListener('change', () => { if (active && current(active)) apply.disabled = active.replace && !consent.checked; });
    apply.addEventListener('click', applyResult);
    undo.addEventListener('click', undoTranslation);
    close.addEventListener('click', closeDialog);
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); closeDialog(); });
    dialog.addEventListener('close', () => {
      if (queuedCloseEvents) { queuedCloseEvents--; return; }
      if (!dialog.open) closeDialog();
    });
    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); closeDialog(); return; }
      if (event.key !== 'Tab') return;
      const controls = Array.from(dialog.querySelectorAll('button, a[href], input, textarea, [tabindex]'))
        .filter((node) => !node.disabled && node.tabIndex >= 0 && !node.closest('[hidden]'));
      const first = controls[0], last = controls[controls.length - 1];
      if (!controls.includes(document.activeElement) || (event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    });
    return { invalidate, changed, refresh };
  }
  return { create };
})();
