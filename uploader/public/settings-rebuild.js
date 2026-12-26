// One shared Rebuild control in the Settings rail (hidden on Site & backups, where
// Publishing owns the full #rebuild card). Rebuilds from saved settings only and
// never touches unsaved form edits on any tab.
window.SettingsRebuild = (function () {
  'use strict';

  function init(publication) {
    const $ = (id) => document.getElementById(id);
    const locale = document.documentElement.lang === 'de' ? 'de' : 'en';
    const copy = EditorCopy[locale];
    const rail = $('settingsRebuildRail');
    const button = $('settingsRebuild');
    const hint = $('settingsRebuildHint');
    const out = $('settingsRebuildStatus');
    let busy = false;
    let needed = false;

    button.textContent = copy.identityRebuild;

    function paintHint() {
      rail.classList.toggle('is-needed', needed);
      hint.textContent = needed ? copy.settingsRebuildNeeded : copy.settingsRebuildHint;
    }
    paintHint();

    function markNeeded() {
      needed = true;
      paintHint();
    }

    function clearNeeded() {
      needed = false;
      paintHint();
    }

    function syncTab(name) {
      rail.hidden = name === 'site';
    }

    button.addEventListener('click', async () => {
      if (busy) return;
      const ok = await AdminConfirm.ask({
        title: copy.identityRebuild,
        body: copy.settingsRebuildConfirm,
        confirmLabel: copy.identityRebuild,
        tone: 'publish',
      });
      if (!ok) return;
      const restore = AdminFocus.hold(button);
      busy = true;
      button.disabled = true;
      out.textContent = copy.identityRebuilding;
      publication.beginAction();
      try {
        const response = await fetch('/rebuild', { method: 'POST' });
        if (response.status === 401) { location.href = '/login'; return; }
        const result = await response.json().catch(() => ({}));
        if (response.ok && typeof result.ok === 'boolean') {
          BuildReporting.renderOutcome(out, 'rebuild', result);
          if (result.ok) clearNeeded();
        } else {
          out.textContent = BuildReporting.text('unknown');
        }
      } catch {
        out.textContent = BuildReporting.text('unknown');
      } finally {
        busy = false;
        button.disabled = false;
        publication.endAction();
        restore(out);
      }
    });

    return { markNeeded, clearNeeded, syncTab };
  }

  return { init };
})();
