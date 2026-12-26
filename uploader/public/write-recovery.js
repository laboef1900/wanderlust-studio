// Operational attempt evidence only: never an offline write queue or automatic replay.
window.WriteRecovery = (function () {
  'use strict';
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string');
  const point = value => object(value) && Number.isFinite(value.lat) && Number.isFinite(value.lng);
  const photo = value => object(value) && typeof value.src === 'string' && typeof value.alt === 'string'
    && Number.isFinite(value.width) && Number.isFinite(value.height)
    && (value.format === undefined || value.format === 'jpeg')
    && (value.focus === undefined || Number.isFinite(value.focus?.x) && Number.isFinite(value.focus?.y));
  function bilingualDraft(post, stored = false) {
    const absent = value => value === undefined || stored && value === null;
    const s = post?.shared;
    return object(s) && strings(s.categories) && strings(s.tags)
      && typeof s.featured === 'boolean' && typeof s.commentsEnabled === 'boolean'
      && ['date', 'region', 'countryCode'].every(k => s[k] === undefined || typeof s[k] === 'string')
      && (absent(s.route) || typeof s.route === 'string')
      && (s.coordinates === undefined || point(s.coordinates))
      && (absent(s.stops) || Array.isArray(s.stops) && s.stops.every(stop => point(stop) && typeof stop.name === 'string'))
      && ['de', 'en'].every(locale => {
        const row = post[locale];
        return row?.locale === locale && typeof row.omitted === 'boolean'
          && ['slug', 'title', 'excerpt', 'country', 'bodyMarkdown'].every(field => typeof row[field] === 'string')
          && (row.seoTitle === undefined || typeof row.seoTitle === 'string')
          && object(row.images) && Object.values(row.images).every(image => object(image)
            && Number.isInteger(image.width) && Number.isInteger(image.height)
            && ['alt', 'caption'].every(k => image[k] == null || typeof image[k] === 'string'))
          && (absent(row.keyFacts) || object(row.keyFacts) && Object.values(row.keyFacts).every(v => typeof v === 'string'))
          && (row.heroImage === undefined || photo(row.heroImage)) && (absent(row.titleImage) || photo(row.titleImage));
      });
  }
  // A full-pair PUT replaces both manuscripts. Even the omitted locale must
  // have its stored fields; publication enrichment and receipts are separate.
  function storedPost(post, key) {
    if (!bilingualDraft(post, true) || !key || post.translationKey !== key || !validDate(post.updatedAt)
      || !['draft', 'published'].includes(post.status)
      || !['de', 'en'].every(l => photo(post[l].heroImage)
        && (post[l].publishedAt === null || validDate(post[l].publishedAt)))) return false;
    const s = post.shared;
    return ['date', 'region', 'countryCode'].every(field => typeof s[field] === 'string')
      && point(s.coordinates) && !Object.hasOwn(post, 'galleryAlts') && !Object.hasOwn(post, 'unfinished');
  }
  function completePost(post, key) {
    return storedPost(post, key) && post.publication?.availability === 'available' && post.publication.status === post.status
      && (post.lastSaveId === null || uuid.test(post.lastSaveId));
  }
  // Compare every own JSON field and preserve array order. Only the root
  // concurrency echo may differ, after its provenance has been checked.
  function sameJSON(a, b, ignoreBase = false) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k)
      && (ignoreBase && k === 'updatedAt' || sameJSON(a[k], b[k])));
  }
  function pageVersion(value) {
    // ISO round trips also accept signed six-digit years. The server does not.
    return validDate(value) && value.length === 24 && new Date(value).toISOString() === value;
  }
  // A versioned receipt covers the submitted locales, not translations
  // enabled since then. Legacy receipts also need an exact field match.
  function pageCovered(sent, saved, editableLocales) {
    if (!['de', 'en'].every(locale => Object.hasOwn(sent, locale) === editableLocales.includes(locale))) return false;
    if (pageVersion(sent.languageUpdatedAt)) return true;
    return editableLocales.every(locale => {
      const row = sent[locale], stored = saved[locale];
      return object(row) && ['title', 'slug', 'bodyMarkdown'].every(field =>
        typeof row[field] === 'string' && stored[field] === row[field])
        && object(row.images) && sameJSON(row.images, stored.images);
    });
  }

  // Bound the read through body decoding, never a write or an author's decision.
  async function withReadDeadline(read) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try { return await read(controller.signal); }
    finally { clearTimeout(timer); }
  }

  function create(options) {
    const validVersion = options.kind === 'pages' ? pageVersion : validDate;
    let pristineSave = null;
    let verifiedScope = null;
    let owner = null;
    let paused = false;
    let ownerEpoch = 0;
    let pauseMessage = '';
    let resumingEpoch = null;
    let busy = false;
    let needsProbe = false;
    let unsafeRestore = false;
    let createKey = crypto.randomUUID();
    let attempts = [];
    let comparison = null;
    let status = '';
    const copy = options.copy;
    const box = document.createElement('section');
    box.className = 'write-recovery notice-warn';
    box.hidden = true;
    const message = document.createElement('p');
    message.setAttribute('role', 'status');
    const controls = document.createElement('div');
    controls.className = 'actions';
    const check = document.createElement('button');
    check.type = 'button'; check.className = 'btn-secondary'; check.textContent = copy.writeCheckAgain;
    const resume = document.createElement('button');
    resume.type = 'button'; resume.className = 'btn-secondary'; resume.textContent = copy.writeResume;
    const login = document.createElement('a');
    login.href = '/login?next=' + encodeURIComponent(location.pathname + location.search);
    login.target = '_blank'; login.rel = 'noopener'; login.textContent = copy.uploadSignIn;
    // The comparison: the three choices first, then the fields that differ in
    // words, and the raw JSON one disclosure further down for anyone who needs it.
    const compare = document.createElement('details');
    compare.className = 'help-details';
    const heading = document.createElement('summary'); heading.textContent = copy.writeCompare;
    const choices = document.createElement('div');
    choices.className = 'actions';
    const useStored = document.createElement('button');
    useStored.type = 'button'; useStored.className = 'btn-secondary'; useStored.textContent = copy.writeUseStored;
    const useMine = document.createElement('button');
    useMine.type = 'button'; useMine.className = 'btn-secondary'; useMine.textContent = copy.writeRebase;
    const keepEditing = document.createElement('button');
    keepEditing.type = 'button'; keepEditing.className = 'btn-secondary'; keepEditing.textContent = copy.writeKeepEditing;
    const latest = document.createElement('a');
    latest.target = '_blank'; latest.rel = 'noopener'; latest.textContent = copy.writeLatest;
    choices.append(useStored, useMine, keepEditing, latest);
    const attemptsNote = document.createElement('p');
    attemptsNote.hidden = true;
    const table = document.createElement('table');
    table.className = 'write-recovery__fields';
    table.hidden = true;
    const caption = document.createElement('caption'); caption.textContent = copy.writeCompareCaption;
    const head = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const text of [copy.writeCompareField, copy.writeCompareMine, copy.writeCompareStored]) {
      const cell = document.createElement('th');
      cell.setAttribute('scope', 'col'); cell.textContent = text;
      headRow.appendChild(cell);
    }
    head.appendChild(headRow);
    const rows = document.createElement('tbody');
    table.append(caption, head, rows);
    const same = document.createElement('p');
    same.hidden = true; same.textContent = copy.writeCompareSame;
    const technical = document.createElement('details');
    technical.className = 'help-details';
    const technicalHeading = document.createElement('summary'); technicalHeading.textContent = copy.writeTechnical;
    const localHeading = document.createElement('p'); localHeading.textContent = copy.writeLocal;
    const local = document.createElement('pre');
    const storedHeading = document.createElement('p'); storedHeading.textContent = copy.writeStored;
    const stored = document.createElement('pre');
    technical.append(technicalHeading, localHeading, local, storedHeading, stored);
    // Without a `describe` reading there is nothing to tabulate: choices, then the JSON.
    compare.append(heading, choices, attemptsNote, ...(typeof options.describe === 'function' ? [table, same] : []), technical);
    controls.append(check, login, resume);
    box.append(message, controls, compare);
    document.querySelector('main').prepend(box);
    const offline = document.createElement('p');
    offline.className = 'write-connectivity notice-warn';
    offline.setAttribute('role', 'status');
    offline.textContent = copy.writeOffline;
    document.querySelector('main').prepend(offline);
    function renderConnectivity() {
      offline.hidden = typeof navigator === 'undefined' || navigator.onLine !== false;
    }
    window.addEventListener('online', renderConnectivity);
    window.addEventListener('offline', renderConnectivity);
    renderConnectivity();
    // `describe(version)` is the host's reading of one version as labelled
    // fields; the same reading of both versions makes equal fields fall away.
    const LONG = 200;
    const WINDOW = 120;
    function fields(list) {
      const map = new Map();
      for (const row of Array.isArray(list) ? list : []) {
        if (row && typeof row.label === 'string') map.set(row.label, row.value === null || row.value === undefined ? '' : String(row.value));
      }
      return map;
    }
    function differences() {
      if (typeof options.describe !== 'function') return null;
      const mine = fields(options.describe(options.collect()));
      const theirs = fields(options.describe(comparison));
      const changed = [];
      for (const [label, value] of mine) {
        const other = theirs.get(label);
        if (other !== undefined && other !== value) changed.push({ label, mine: value, theirs: other });
      }
      return changed;
    }
    // A long value (a body) shows only its first differing line, cut to a
    // window around the first differing character, plus its length.
    function clip(line, at) {
      if (line.length <= WINDOW) return line;
      const start = Math.max(0, Math.min(at - 40, line.length - WINDOW));
      return (start ? '…' : '') + line.slice(start, start + WINDOW) + (start + WINDOW < line.length ? '…' : '');
    }
    function differingLine(value, other) {
      const lines = value.split('\n');
      const others = other.split('\n');
      let index = 0;
      while (index < lines.length && index < others.length && lines[index] === others[index]) index++;
      const line = lines[index] || '';
      const counterpart = others[index] || '';
      let at = 0;
      while (at < line.length && at < counterpart.length && line[at] === counterpart[at]) at++;
      return clip(line, at);
    }
    function shown(value, other) {
      if (value.length <= LONG && other.length <= LONG) return value;
      return differingLine(value, other) + ' (' + AdminFormat.count(value.length, 'character') + ')';
    }
    // A previous comparison can remain useful for reading while a newer
    // page check is unresolved, but it cannot authorize replacement.
    function comparisonReady() {
      return comparison && !paused && !busy && (options.kind !== 'pages' || !needsProbe);
    }
    function renderComparison() {
      useStored.disabled = options.kind === 'pages' && !comparisonReady();
      useMine.disabled = useStored.disabled || !hasLocalCopy();
      latest.href = options.kind === 'pages'
        ? '/admin/about.html?key=' + encodeURIComponent(resource()) + '#revisionsCard'
        : '/admin/editor.html?tk=' + encodeURIComponent(resource()) + '#revisionsCard';
      attemptsNote.hidden = !attempts.length;
      attemptsNote.textContent = !attempts.length ? ''
        : attempts.length === 1 ? copy.writeAttemptsOne : copy.writeAttemptsMany.replace('{count}', String(attempts.length));
      const changed = differences();
      table.hidden = !changed || !changed.length;
      same.hidden = !changed || changed.length > 0;
      rows.replaceChildren(...(changed || []).map((row) => {
        const tr = document.createElement('tr');
        const label = document.createElement('th');
        label.setAttribute('scope', 'row'); label.textContent = row.label;
        const mine = document.createElement('td'); mine.textContent = shown(row.mine, row.theirs);
        const theirs = document.createElement('td'); theirs.textContent = shown(row.theirs, row.mine);
        tr.append(label, mine, theirs);
        return tr;
      }));
      local.textContent = JSON.stringify({ current: options.collect(), attempts }, null, 2);
      stored.textContent = JSON.stringify(comparison, null, 2);
    }
    function render() {
      box.hidden = !status && !paused && !comparison;
      message.textContent = paused ? pauseMessage || copy.writeOwnerChanged : status;
      check.hidden = !owner || !resource(); check.disabled = busy || paused;
      login.hidden = !paused; resume.hidden = !paused; resume.disabled = busy || resumingEpoch === ownerEpoch;
      compare.hidden = !comparison;
      if (comparison) renderComparison();
      options.onAvailabilityChange?.();
    }
    function refreshComparison() { if (comparison) renderComparison(); }
    if (options.kind !== 'pages') document.querySelector('main').addEventListener('input', refreshComparison);
    // A comparison is not local work. A server-only snapshot must not
    // become a newer recovery candidate than another tab's genuine edits.
    function hasLocalCopy() {
      return options.kind !== 'pages' || options.guard.isDirty() || attempts.length > 0 || unsafeRestore;
    }
    function initialize(userId) {
      if (!uuid.test(userId) || owner && owner !== userId) return false;
      owner = userId;
      return options.guard.initialize(userId);
    }
    function observeOwner(userId, reason = '') {
      if (!owner || userId === owner) return;
      // Repeated losses matter: another logout while already paused invalidates
      // an in-flight Continue, even if its old /auth/me reply names the owner.
      ownerEpoch++;
      paused = true;
      pauseMessage = reason;
      verifiedScope = null;
      if (hasLocalCopy()) options.guard.stashNow(pristineSave);
      render();
    }
    function canAdopt(userId) { return !!owner && userId === owner && !paused; }
    function matchesOwner(userId, epoch) {
      if (!owner || epoch !== ownerEpoch) return false;
      if (userId !== owner) { observeOwner(userId); return false; }
      return true;
    }
    // An inline upload may verify its owner, but only the page's Continue
    // action can validate its language scope and resume page decisions.
    function resumeOwner(userId, epoch) {
      if (!matchesOwner(userId, epoch) || paused && options.kind === 'pages') return false;
      if (paused) { paused = false; render(); }
      return true;
    }
    function resource() { return options.resourceId() || createKey; }
    function exportState() {
      return { version: 1, expectedOwnerId: owner, kind: options.kind, resource: resource(), createKey,
        baseUpdatedAt: options.base(), attempts: structuredClone(attempts) };
    }
    function settled() {
      return !!owner && !busy && !unsafeRestore && !unresolved() && attempts.length === 0;
    }
    function pendingAttempt(attempt) {
      if (attempt.resource !== resource()) return false;
      if (options.kind !== 'pages') return true;
      if (attempt.baseUpdatedAt !== options.base()) return false;
      // A sibling may already have a newer version than our setup read.
      // Only an older token and an unmatched read at this base prove that
      // the attempt neither committed nor can still pass the language lock.
      const sent = attempt.sentPayload.languageUpdatedAt;
      return verifiedScope?.base !== attempt.baseUpdatedAt || !pageVersion(sent)
        || Date.parse(sent) >= verifiedScope.time;
    }
    // A different acknowledged page Save supersedes the old base, not the
    // evidence. An explicit Save may race an earlier attempt via the same CAS;
    // replacement and lifecycle decisions must wait for a safe version.
    function pageDecisionReady(saving) {
      return !!owner && !busy && !unsafeRestore && !unresolved() && (saving || !attempts.some(pendingAttempt));
    }
    // A lifecycle request also owns the page base. Serialize it with saves,
    // receipt checks and replacement decisions, without blocking typing.
    async function runPageAction(action) {
      if (!pageDecisionReady()) return;
      busy = true; render();
      try { await action(); } finally { busy = false; render(); }
    }
    function settledCopy(payload, state) {
      return settled() && options.kind === 'posts' && !!options.resourceId()
        && state?.version === 1 && state.expectedOwnerId === owner && state.kind === 'posts'
        && state.resource === options.resourceId() && uuid.test(state.createKey) && validDate(state.baseUpdatedAt)
        && Array.isArray(state.attempts) && state.attempts.length === 0
        && Object.keys(state).every(k => ['version', 'expectedOwnerId', 'kind', 'resource', 'createKey', 'baseUpdatedAt', 'attempts'].includes(k))
        && payload?.translationKey === state.resource && payload.updatedAt === state.baseUpdatedAt && bilingualDraft(payload);
    }
    // Check identity and attempts separately from the form base. Even a
    // damaged base can carry valid evidence needed for explicit comparison.
    function validEvidence(state) {
      if (!state || state.version !== 1 || state.expectedOwnerId !== owner || state.kind !== options.kind
        || typeof state.createKey !== 'string' || !uuid.test(state.createKey) || typeof state.resource !== 'string'
        || !Array.isArray(state.attempts) || state.resource !== (options.resourceId() || state.createKey)) return false;
      for (const attempt of state.attempts) {
        if (typeof attempt?.saveId !== 'string' || !uuid.test(attempt.saveId) || attempt.expectedOwnerId !== owner || attempt.resource !== state.resource
          || !Number.isSafeInteger(attempt.generation) || attempt.generation < 0
          || !attempt.sentPayload || typeof attempt.sentPayload !== 'object'
          || attempt.baseUpdatedAt !== null && !validVersion(attempt.baseUpdatedAt)) return false;
      }
      return true;
    }
    function restore(state) {
      // A corrupt/missing base must never inherit the initial server load's token.
      unsafeRestore = true;
      verifiedScope = null;
      options.restoreBase(undefined);
      if (!validEvidence(state)) return false;
      const safeBase = state.baseUpdatedAt === null || validVersion(state.baseUpdatedAt);
      if (!safeBase && options.kind !== 'pages') return false;
      createKey = state.createKey;
      attempts = structuredClone(state.attempts);
      if (!safeBase) return false;
      unsafeRestore = false;
      needsProbe = attempts.length > 0;
      // The caller restores the actual base, never the latest load's token.
      options.restoreBase(state.baseUpdatedAt);
      render();
      return true;
    }
    function content(body) { return options.kind === 'pages' && body.saved ? body.saved : body; }
    function validContent(body) {
      return body && typeof body === 'object' && body.de && body.en
        && (validVersion(body.updatedAt) || options.kind === 'pages' && body.updatedAt === null)
        && (options.kind !== 'posts' || body.translationKey === resource())
        && (options.kind !== 'pages' || body.key === resource());
    }
    function compareStored(saved) {
      // An incomplete acknowledgement can also open comparison without a probe.
      options.setSlugLocks?.(true);
      if (hasLocalCopy()) options.guard.stashNow();
      comparison = saved;
      needsProbe = false;
      status = copy.writeChanged;
      render();
    }
    async function adopt(body, attempt, acknowledged, checked = false) {
      if (!uuid.test(body?.ownerUserId)) return false;
      if (body.ownerUserId !== owner || attempt.expectedOwnerId !== owner) {
        observeOwner(body.ownerUserId); return false;
      }
      const saved = content(body);
      if (!validContent(saved)) return false;
      if (!canAdopt(body.ownerUserId)) {
        if (acknowledged) {
          attempt.acknowledgement = { ownerUserId: owner, saveId: attempt.saveId, saved: structuredClone(saved) };
          options.guard.stashNow();
        }
        return false;
      }
      if (options.kind === 'pages' && !pageCovered(attempt.sentPayload, saved, options.editableLocales())) {
        compareStored(acknowledged ? { ...saved, ownerUserId: owner, lastSaveId: attempt.saveId } : saved);
        return false;
      }
      await options.adopt(saved, attempt, acknowledged ? body : null);
      if (!canAdopt(body.ownerUserId)) return false;
      attempts = attempts.filter(item => item.saveId !== attempt.saveId);
      pristineSave = null;
      // A receipt covers only wire fields and only this attempt. Incomplete
      // form input stays dirty even when its generation equals the receipt's.
      if (!options.hasUnsavedFields?.()) {
        // Keep the previous record until stashNow has made remaining evidence
        // durable. Storage can fail even on an acknowledged save.
        options.guard.markClean(attempt.generation, attempts.length > 0);
      }
      comparison = null;
      needsProbe = false;
      status = options.showSavedNotice === false ? '' : options.guard.isDirty() ? copy.saveNewer : copy.writeSaved;
      if (options.kind === 'posts' && attempts.length) status = attempts.length === 1
        ? copy.writeAttemptsOne : copy.writeAttemptsMany.replace('{count}', String(attempts.length));
      if (options.guard.isDirty() || attempts.length) options.guard.stashNow();
      render();
      options.acknowledged?.(attempt.generation, checked);
      return true;
    }
    function retirePristine() {
      if (!pristineSave || options.guard.isDirty()) return;
      options.guard.retireTemporary(pristineSave);
      attempts.pop(); // The sole attempt: no prior evidence or edits at dispatch.
      pristineSave = null;
    }
    async function probe(checked = false, awaitingId = null, onRead) {
      if (!owner || paused) return false;
      const epoch = ownerEpoch;
      verifiedScope = null;
      needsProbe = true;
      // Even a matching draft base can have been published in another tab
      // while Restore was open. Keep the local URL visible until resolution.
      options.setSlugLocks?.(true);
      status = copy.writeChecking; render();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch('/' + options.kind + '/' + encodeURIComponent(resource()), { cache: 'no-store', signal: controller.signal });
        if (response.status === 401) { observeOwner(null); return false; }
        // A missing Story can be a pending creation. An absent page instead
        // has an authenticated 200 with a null version; a 404 proves nothing.
        if (response.status === 404 && options.kind === 'posts') {
          needsProbe = false; status = attempts.some(pendingAttempt) ? copy.writeNotVisible : ''; render(); return false;
        }
        if (!response.ok) throw new Error('unavailable');
        const body = await response.json();
        if (!uuid.test(body?.ownerUserId)) throw new Error('unsupported');
        if (!canAdopt(body.ownerUserId)) { observeOwner(body.ownerUserId); return false; }
        if (!validContent(body) || options.validateStored && !options.validateStored(body, resource())
          || !(body.lastSaveId === null || (options.kind === 'pages' ? uuid.test(body.lastSaveId) : typeof body.lastSaveId === 'string'))) throw new Error('unsupported');
        const matched = !unsafeRestore && attempts.find(attempt => attempt.saveId === body.lastSaveId && attempt.resource === resource());
        if (matched) {
          const adopted = await adopt(body, matched, false, checked);
          // An incomplete receipt can still provide a current stored comparison.
          if (adopted || comparison === body) onRead?.(body);
          return adopted && (awaitingId === null || matched.saveId === awaitingId);
        }
        // A current, authenticated absence retires the old revision controls
        // even when it cannot resolve a conflicting Save or retire its evidence.
        const absent = options.kind === 'pages' && body.updatedAt === null;
        if (absent && !paused && epoch === ownerEpoch) options.onPageAbsent?.();
        // A 409 may be the replay of our own commit. Only an unmatched,
        // strictly newer page proves supersession, even on a later Check again.
        if (pristineSave?.conflict && !options.guard.isDirty() && body.updatedAt !== options.base()) {
          if (body.updatedAt === null || options.base() !== null && body.updatedAt < options.base()) throw new Error('stale');
          retirePristine();
        }
        // Restoring a draft changes the form's base, not the publication
        // state and slug locks installed by the initial page read.
        if (unsafeRestore || body.updatedAt !== options.base()
          || options.installedVersion && body.updatedAt !== options.installedVersion()) compareStored(body);
        else {
          // A pre-creation draft may be back at its null base after deletion.
          // Keep the explicit choice, but never offer the old stored page.
          if (options.kind === 'pages' && comparison) comparison = body;
          const version = options.languageUpdatedAt?.();
          if (pageVersion(version)) verifiedScope = { base: body.updatedAt, time: Date.parse(version) };
          needsProbe = false;
          if (!comparison) options.setSlugLocks?.(false);
          status = attempts.some(pendingAttempt) ? copy.writeNotVisible : '';
          render();
        }
        if (!absent) onRead?.(body);
        return false;
      } catch (_) { status = copy.writeUnknown; render(); return false; }
      finally { clearTimeout(timer); }
    }
    async function save(payload, generation) {
      if (busy || !owner || paused || comparison || needsProbe) { render(); return false; }
      if (unsafeRestore || options.resourceId() && !validVersion(options.base()) && !(options.kind === 'pages' && options.base() === null)) {
        status = copy.writeUnsafeBase; render(); return false;
      }
      options.invalidateBaseline?.();
      busy = true;
      const sentPayload = structuredClone(payload);
      if (options.kind === 'posts') sentPayload.translationKey = resource();
      if (options.resourceId()) sentPayload.updatedAt = options.base();
      const baseUpdatedAt = options.base();
      const prior = attempts.find(attempt => attempt.resource === resource() && attempt.baseUpdatedAt === baseUpdatedAt
        && attempt.generation === generation && JSON.stringify(attempt.sentPayload) === JSON.stringify(sentPayload));
      const attempt = prior || { saveId: crypto.randomUUID(), expectedOwnerId: owner, resource: resource(), baseUpdatedAt,
        generation, sentPayload };
      // This in-memory token belongs to a single clean dispatch, never to
      // a retry, another attempt, or an adopted record.
      pristineSave = options.kind === 'pages' && !hasLocalCopy() ? { conflict: false } : null;
      if (!prior) attempts.push(attempt);
      options.guard.stashNow(pristineSave); render();
      try {
        let response, body;
        try {
          response = await fetch('/' + options.kind + (options.resourceId() ? '/' + encodeURIComponent(options.resourceId()) : ''), {
            method: options.resourceId() ? 'PUT' : 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...sentPayload, saveId: attempt.saveId, expectedOwnerId: owner }),
          });
          if (response.status !== 401) body = await response.json();
        } catch (_) { return await probe(false, attempt.saveId); }
        if (response.status === 409 && ['conflict', 'already_exists'].includes(body?.code)) {
          if (pristineSave) pristineSave.conflict = true;
          return await probe(false, attempt.saveId);
        }
        if (response.status >= 400 && response.status < 500) retirePristine();
        if (response.status === 401 || response.status === 403 && body?.code === 'owner_changed') {
          // Page authorization refused this dispatch, not an earlier unknown
          // write with the same ID. A pristine attempt may already be retired.
          if (options.kind === 'pages' && !prior && attempts.at(-1) === attempt) attempts.pop();
          if (response.status === 401) {
            ownerEpoch++; paused = true;
            // The redirect stashes dirty input only. A clean page can still
            // carry older evidence that must outlive the rejected request.
            if (options.kind === 'pages' && attempts.length && !options.guard.isDirty()) options.guard.stashNow();
            options.guard.redirectToLogin();
          } else observeOwner(null);
          return false;
        }
        if (response.ok) {
          if (body?.saveId === attempt.saveId && await adopt(body, attempt, true)) return true;
          if (comparison) return false; // A valid but incomplete legacy receipt already needs a choice.
          return await probe(false, attempt.saveId);
        }
        if (response.status >= 500) return await probe(false, attempt.saveId);
        // A refusal never resolves an earlier attempt with the same identity.
        if (!prior) attempts = attempts.filter(item => item !== attempt);
        if (options.kind === 'pages' && hasLocalCopy()) options.guard.stashNow();
        options.error(body, response.status); return false;
      } finally {
        if (!pristineSave?.conflict || options.guard.isDirty()) pristineSave = null;
        busy = false; render();
      }
    }
    // A failed page restart needs Check again, not an unresolved write.
    // Setting needsProbe here would bypass the next pristine draft offer.
    function reportPageRead(text) {
      status = text;
      render();
    }
    // Restoring, Check again and resuming the account share the same read
    // lock. An initial restore must not race a second probe from the panel.
    async function checkStored(checked = false, onRead) {
      if (busy || paused) return false;
      // A pristine page without an installed base needs its initial GET and
      // restore offer, not a conflict comparison against an empty manuscript.
      if (options.resumeInitial && pageDecisionReady() && options.resumeInitial(reportPageRead)) return false;
      busy = true;
      try { return await probe(checked, null, onRead); } finally { busy = false; render(); }
    }
    async function checkAgain() {
      // A failed Continue leaves Check again as the way to finish recovery.
      // Only this check's accepted read establishes presence, never a prior comparison.
      const epoch = ownerEpoch;
      let current;
      await checkStored(true, body => { current = body; });
      if (current && !paused && epoch === ownerEpoch) options.onResumed?.(current);
    }
    check.addEventListener('click', checkAgain);
    resume.addEventListener('click', async () => {
      const epoch = ownerEpoch;
      if (!paused || busy || resumingEpoch === epoch) return;
      resumingEpoch = epoch;
      render();
      try {
        const auth = await withReadDeadline(async signal => {
          const response = await fetch('/auth/me', { cache: 'no-store', signal });
          if (response.status === 401) { observeOwner(null); return; }
          if (epoch !== ownerEpoch || !paused || !response.ok) return;
          return response.json();
        });
        if (!auth || !paused || !matchesOwner(auth.userId, epoch)) return;
        if (options.validateResume) {
          const valid = await options.validateResume(epoch);
          if (!paused || epoch !== ownerEpoch) return;
          if (!valid) { pauseMessage = copy.pagesScopeChanged; return; }
        }
        pauseMessage = '';
        paused = false; render();
        await checkAgain();
      } catch (error) {
        if (paused && epoch === ownerEpoch && error?.name === 'AbortError') pauseMessage = copy.writeResumeTimeout;
      } finally {
        if (resumingEpoch === epoch) { resumingEpoch = null; render(); }
      }
    });
    keepEditing.addEventListener('click', () => {
      if (!comparison || paused || busy) return;
      compare.open = false;
      if (hasLocalCopy()) options.guard.stashNow();
    });
    function freshContext() {
      if (hasLocalCopy()) options.guard.freshContext();
      // Only after the old context is durable. Story generations restart at
      // zero: even a rekey or debounce inside the host must not export a
      // receipt candidate from the previous generation sequence.
      if (options.kind === 'posts') attempts = [];
    }
    function finishReplacement() {
      pristineSave = null;
      attempts = [];
      comparison = null;
      needsProbe = false;
      unsafeRestore = false;
    }
    useMine.addEventListener('click', async () => {
      if (!comparisonReady() || !hasLocalCopy()) return;
      busy = true;
      const saved = comparison;
      try {
        // Keep the complete pre-rebase text, base and attempt history recoverable.
        // Rebase is an explicit local choice, never an automatic merge or write.
        freshContext();
        await options.rebase(saved);
        if (!canAdopt(saved.ownerUserId)) return;
        finishReplacement();
        options.guard.markDirty();
        options.guard.stashNow();
        status = copy.writeRebased;
      } catch (error) {
        options.guard.markDirty();
        status = error?.code === 'draft_recovery_unavailable' ? copy.writeStorageUnavailable : copy.writeUnknown;
        options.guard.stashNow();
      } finally { busy = false; render(); }
    });
    useStored.addEventListener('click', async () => {
      if (!comparisonReady()) return;
      busy = true;
      const saved = comparison;
      try {
        freshContext();
        await options.useStored(saved);
        if (!canAdopt(saved.ownerUserId)) return;
        finishReplacement();
        status = '';
      } catch (error) {
        options.guard.markDirty();
        status = error?.code === 'draft_recovery_unavailable' ? copy.writeStorageUnavailable : copy.writeUnknown;
        options.guard.stashNow();
      } finally { busy = false; render(); }
    });
    window.addEventListener('focus', async () => {
      if (!owner) return;
      try {
        const response = await fetch('/auth/me', { cache: 'no-store' });
        if (response.status === 401) observeOwner(null);
        else if (response.ok) observeOwner((await response.json()).userId);
      } catch (_) { /* a failed context read is not logout */ }
    });
    /** True while this editor's stored version is unconfirmed: a save outcome is being
     * checked or unknown, a changed stored version awaits comparison, or the session
     * belongs to another account. Writes that carry the version token must wait. */
    function unresolved() { return paused || needsProbe || !!comparison; }
    return { initialize, ownerId: () => owner, ownerEpoch: () => ownerEpoch, canAdopt, observeOwner, resumeOwner,
      exportState, validEvidence, restore, save, probe: checkStored, unresolved, settled, settledCopy, pageDecisionReady, runPageAction, refreshComparison, createKey: () => createKey };
  }
  return { create, storedPost, completePost, sameJSON, pageVersion, withReadDeadline };
})();
