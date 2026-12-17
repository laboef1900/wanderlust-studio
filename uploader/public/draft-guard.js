// @ai-note Multi-account recovery is private to the immutable authenticated owner.
// Logout keeps drafts; even an administrator cannot recover unknown-owner legacy text.
// Local recovery is best-effort, owner-scoped and never an executable write queue.
// Unknown-owner legacy records are deliberately neither read nor removed.
window.DraftGuard = (function () {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  function safeNextPath(raw) {
    return typeof raw === 'string' && raw.startsWith('/admin/') && !raw.includes('//') && !raw.includes('\\') ? raw : '/admin/';
  }
  function createDraftGuard(opts) {
    let owner = null;
    let resource = opts.resource;
    let context = crypto.randomUUID();
    let generation = 0;
    let dirty = false;
    let redirecting = false;
    let timer = null;
    let own = null;
    let adopted = null;
    const prefix = () => owner ? 'swl:draft:u:' + owner + ':' + resource + ':' : null;
    function cancelTimer() { if (timer !== null) clearTimeout(timer); timer = null; }
    function removeExact(record) {
      if (!record || localStorage.getItem(record.key) !== record.raw) return false;
      localStorage.removeItem(record.key);
      return true;
    }
    function stash(force, temporary) {
      if (!owner || !resource) return false;
      try {
        const token = generation;
        const payload = opts.collect(), recovery = opts.recovery?.() || null;
        // Only a settled, ordinary lifecycle backup may disappear on a revert.
        // Never retire an adopted copy, a pending attempt or another context.
        let redundant = false;
        if (!force && !adopted && (!own || own.replaceable)) {
          try { redundant = opts.isRedundant?.(payload, recovery) === true; } catch (_) { /* back up instead */ }
        }
        if (redundant && token === generation) {
          let retired = !own;
          try { if (own) retired = removeExact(own); } catch (_) { /* write the destination instead */ }
          if (retired) {
            own = null; dirty = false; cancelTimer(); opts.onChange?.(false);
            return true;
          }
        }
        const recordId = crypto.randomUUID();
        const key = prefix() + context + ':record:' + recordId;
        const raw = JSON.stringify({ version: 1, ownerUserId: owner, resource, context, recordId, generation,
          savedAt: new Date().toISOString(), payload, recovery });
        localStorage.setItem(key, raw); // Destination first; a quota failure never destroys recovery.
        const previous = own;
        own = { key, raw, generation, replaceable: !force, temporary };
        // A pristine send may refresh its own temporary copy on owner loss,
        // never replace an unrelated protected record in this context.
        if (!temporary || previous?.temporary === temporary) removeExact(previous);
        return true;
      } catch (_) { return false; }
    }
    // Explicit calls preserve evidence even when the editor equals its baseline.
    function stashNow(temporary) { return stash(true, dirty || adopted ? undefined : temporary); }
    // A refusal is not a clean baseline. Only the same pristine operation's
    // latest exact stash may be retired; its marker is never persisted.
    function retireTemporary(temporary) {
      if (!temporary || dirty || adopted || own?.temporary !== temporary || own.generation !== generation) return;
      try { if (removeExact(own)) own = null; } catch (_) { /* retain evidence on storage failure */ }
    }
    function initialize(userId) {
      if (!uuid.test(userId) || (owner && owner !== userId)) return false;
      owner = userId;
      return true;
    }
    function markDirty() {
      dirty = true; redirecting = false; generation += 1; cancelTimer();
      timer = setTimeout(() => { timer = null; stash(false); }, opts.debounceMs || 5000);
      opts.onChange?.(dirty);
    }
    function markClean(token, retainEvidence = false) {
      if (token !== undefined && token !== generation) return;
      dirty = false; cancelTimer();
      if (!retainEvidence) {
        try { removeExact(own); removeExact(adopted); } catch (_) { /* best effort */ }
        own = null; adopted = null;
      }
      opts.onChange?.(dirty);
    }
    function parse(key, raw) {
      if (!owner || !key.startsWith(prefix()) || !raw) return null;
      const s = JSON.parse(raw);
      if (s?.version !== 1 || s.ownerUserId !== owner || s.resource !== resource
        || !uuid.test(s.context) || !uuid.test(s.recordId) || !Number.isSafeInteger(s.generation) || s.generation < 0
        || key !== prefix() + s.context + ':record:' + s.recordId
        || typeof s.savedAt !== 'string' || !Number.isFinite(Date.parse(s.savedAt))
        || !s.payload || typeof s.payload !== 'object'
        || (s.recovery && s.recovery.expectedOwnerId !== owner)) return null;
      const knownEnvelope = Object.keys(s).every(k => ['version', 'ownerUserId', 'resource', 'context',
        'recordId', 'generation', 'savedAt', 'payload', 'recovery'].includes(k));
      return { ...s, key, raw, knownEnvelope };
    }
    function tryRestore(skip) {
      if (!owner) return null;
      try {
        let best = null;
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (!key?.startsWith(prefix())) continue;
          try {
            const s = parse(key, localStorage.getItem(key));
            if (!s || best && Date.parse(s.savedAt) <= Date.parse(best.savedAt)) continue;
            let excluded = false;
            try { excluded = skip?.(s) === true; } catch (_) { /* uncertainty must still be offered */ }
            if (!excluded) best = s;
          } catch (_) { /* corrupt records stay quarantined */ }
        }
        return best;
      } catch (_) { return null; }
    }
    function adopt(stash) {
      if (!owner) return false;
      try {
        const s = parse(stash.key, localStorage.getItem(stash.key));
        if (!s || s.raw !== stash.raw) return false;
        adopted = { key: s.key, raw: s.raw, generation: s.generation };
        generation = s.generation;
        dirty = true;
        return true;
      } catch (_) { return false; }
    }
    // Post-editor decisions never disarm the current form. A replaced record
    // is not the one the author saw, even if its key still exists.
    function decideRestore(stash, choice, openingGeneration) {
      if (!owner || generation !== openingGeneration) return false;
      try {
        const current = parse(stash.key, localStorage.getItem(stash.key));
        if (!current || current.raw !== stash.raw) return false;
        if (choice === 'restore') return adopt(current);
        if (choice === 'discard') return removeExact(current);
        if (choice === 'keep') {
          sessionStorage.setItem(current.key + ':dismissed', current.recordId);
          return true;
        }
      } catch (_) { /* leave the copy available on the next load */ }
      return false;
    }
    function dismissRestore(stash) {
      if (!owner) return;
      dirty = false; cancelTimer();
      try { if (stash) sessionStorage.setItem(stash.key + ':dismissed', stash.recordId); } catch (_) { /* best effort */ }
      opts.onChange?.(dirty);
    }
    function wasDismissed(stash) {
      if (!owner) return false;
      try { return !!stash && sessionStorage.getItem(stash.key + ':dismissed') === stash.recordId; }
      catch (_) { return false; }
    }
    function setResource(next) {
      if (next === resource) return;
      const previous = own;
      resource = next; own = null;
      if (stashNow()) { try { removeExact(previous); } catch (_) { /* best effort */ } }
      else own = previous;
    }
    function freshContext() {
      if (!stashNow()) {
        const error = new Error('draft_recovery_unavailable');
        error.code = 'draft_recovery_unavailable';
        throw error;
      }
      context = crypto.randomUUID(); own = null; adopted = null;
      generation = 0; dirty = false; cancelTimer();
    }
    function redirectToLogin() {
      if (dirty) stashNow();
      // Navigation consent is not a successful save: consumers still need
      // to distinguish the unsaved form from persisted content.
      redirecting = true; cancelTimer();
      location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search);
    }
    function discard() {
      dirty = false; redirecting = true; cancelTimer();
      try { removeExact(own); removeExact(adopted); } catch (_) { /* best effort */ }
      own = null; adopted = null;
      opts.onChange?.(dirty);
    }
    function askLeave(hasSave) {
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        return Promise.resolve('cancel');
      }
      let dlg = document.getElementById('draftLeaveDialog');
      if (!dlg) {
        dlg = document.createElement('dialog');
        if (!dlg || typeof dlg.showModal !== 'function') return Promise.resolve('cancel');
        dlg.id = 'draftLeaveDialog';
        dlg.className = 'admin-modal';
        dlg.setAttribute('aria-labelledby', 'draftLeaveTitle');
        dlg.setAttribute('aria-describedby', 'draftLeaveBody');
        dlg.innerHTML =
          '<form method="dialog" id="draftLeaveForm">' +
            '<h2 id="draftLeaveTitle" class="card-heading"></h2>' +
            '<p id="draftLeaveBody" class="help admin-modal__body"></p>' +
            '<div class="admin-modal__foot">' +
              '<button type="submit" value="cancel" class="btn-secondary" id="draftLeaveCancel"></button>' +
              '<button type="submit" value="discard" class="btn-remove" id="draftLeaveDiscard"></button>' +
              '<button type="submit" value="save" id="draftLeaveSave"></button>' +
            '</div>' +
          '</form>';
        document.body.appendChild(dlg);
      }
      if (typeof dlg.showModal !== 'function') return Promise.resolve('cancel');
      const de = document.documentElement?.lang === 'de';
      dlg.querySelector('#draftLeaveTitle').textContent = de ? 'Ungespeicherte Änderungen' : 'Unsaved changes';
      dlg.querySelector('#draftLeaveBody').textContent = de
        ? 'Es gibt ungespeicherte Änderungen. Möchtest du sie vor dem Verlassen speichern oder verwerfen?'
        : 'You have unsaved changes. Save them before leaving, or discard them?';
      dlg.querySelector('#draftLeaveCancel').textContent = de ? 'Abbrechen' : 'Cancel';
      dlg.querySelector('#draftLeaveDiscard').textContent = de ? 'Nicht speichern' : 'Don’t save';
      const saveBtn = dlg.querySelector('#draftLeaveSave');
      saveBtn.textContent = de ? 'Entwurf speichern' : 'Save draft';
      saveBtn.hidden = !hasSave;
      const opener = document.activeElement;
      return new Promise((resolve) => {
        let settled = false;
        const finish = (choice) => {
          if (settled) return;
          settled = true;
          dlg.removeEventListener('close', onClose);
          dlg.removeEventListener('cancel', onCancel);
          if (opener && typeof opener.focus === 'function') opener.focus();
          resolve(choice);
        };
        const onClose = () => finish(dlg.returnValue || 'cancel');
        const onCancel = (ev) => { ev.preventDefault(); dlg.returnValue = 'cancel'; dlg.close(); };
        dlg.addEventListener('close', onClose);
        dlg.addEventListener('cancel', onCancel);
        dlg.returnValue = 'cancel';
        dlg.showModal();
        dlg.querySelector('#draftLeaveCancel').focus();
      });
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('click', (event) => {
        if (!dirty || redirecting || event.defaultPrevented) return;
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const link = event.target?.closest?.('a[href]');
        if (!link || link.hasAttribute('download')) return;
        const target = link.getAttribute('target');
        if (target && target !== '_self') return;
        const rawHref = link.getAttribute('href') || '';
        if (!rawHref || rawHref.startsWith('#')) return;
        if (link.protocol !== 'http:' && link.protocol !== 'https:') return;
        const probe = document.createElement('dialog');
        if (!probe || typeof probe.showModal !== 'function') return;
        event.preventDefault();
        const dest = link.href;
        const hasSave = typeof opts.onSave === 'function';
        void askLeave(hasSave).then(async (choice) => {
          if (choice === 'discard') {
            discard();
            location.href = dest;
          } else if (choice === 'save' && hasSave) {
            try {
              const ok = await opts.onSave();
              if (ok !== false && !dirty) {
                redirecting = true;
                location.href = dest;
              }
            } catch (_) { /* keep user on page to see save error */ }
          }
        });
      });
    }
    window.addEventListener('beforeunload', (e) => {
      if (!dirty || redirecting) return;
      stash(false);
      if (dirty) { e.preventDefault(); e.returnValue = ''; }
    });
    window.addEventListener('pagehide', () => { if (dirty) stash(false); });
    // A phone can discard a backgrounded tab without ever firing pagehide; being
    // hidden is the last moment that reliably runs. Same stash, same key (#138)
    // and generation (#22) as the debounce: it only takes it early (#302).
    window.addEventListener('visibilitychange', () => {
      if (dirty && typeof document !== 'undefined' && document.visibilityState === 'hidden') stash(false);
    });
    return { initialize, ownerId: () => owner, markDirty, markClean, snapshot: () => generation,
      restoreGeneration: (value) => { generation = value; dirty = true; },
      isDirty: () => dirty, stashNow, retireTemporary, tryRestore, adopt, decideRestore, dismissRestore, wasDismissed,
      setResource, freshContext, redirectToLogin, discard };
  }
  return { safeNextPath, createDraftGuard };
})();
