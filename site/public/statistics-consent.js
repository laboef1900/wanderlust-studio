// Only the enabled, eligible server script activates these controls. Never send a
// view from a cached page without rechecking the current origin-wide decision.
window.journalStatisticsConsent = send => {
  const panel = document.querySelector('#statistics-consent');
  const settings = document.querySelector('[data-statistics-settings]');
  if (!panel || !settings) return;
  const opener = settings.querySelector('button');
  const choices = panel.querySelectorAll('[data-choice]');
  const error = panel.querySelector('[data-storage-error]');
  const key = 'journal.statistics.v1';
  let counted = false;
  let dismissed = false;
  let editing = false;

  function decision() {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const saved = JSON.parse(raw);
      if (['allow', 'decline'].includes(saved?.choice) && Number.isSafeInteger(saved.expires) && saved.expires > Date.now()) return saved.choice;
      localStorage.removeItem(key);
    } catch { return 'unavailable'; }
    return null;
  }

  function refresh() {
    const choice = decision();
    const blocked = navigator.globalPrivacyControl || [navigator.doNotTrack, window.doNotTrack].some(v => v === '1' || v === 'yes');
    settings.hidden = blocked || choice === 'unavailable';
    panel.hidden = settings.hidden || (!editing && (dismissed || choice !== null));
    opener.setAttribute('aria-expanded', String(!panel.hidden));
    for (const button of choices) button.setAttribute('aria-pressed', String(button.dataset.choice === choice));
    if (!blocked && choice === 'allow' && !counted && !document.hidden && !document.prerendering) {
      counted = true;
      send();
    }
  }

  function close() {
    const restoreFocus = editing;
    editing = false;
    dismissed = true;
    refresh();
    if (restoreFocus) opener.focus();
  }
  opener.addEventListener('click', () => {
    editing = true;
    refresh();
    panel.focus({ preventScroll: true });
  });
  panel.querySelector('[data-dismiss]').addEventListener('click', close);
  panel.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
  for (const button of choices) button.addEventListener('click', () => {
    const expiry = new Date();
    const day = expiry.getUTCDate();
    expiry.setUTCMonth(expiry.getUTCMonth() + 7, 0);
    expiry.setUTCDate(Math.min(day, expiry.getUTCDate()));
    try {
      localStorage.setItem(key, JSON.stringify({ choice: button.dataset.choice, expires: expiry.getTime() }));
    } catch {
      // A full store must not preserve an earlier opt-in when withdrawing.
      try { localStorage.removeItem(key); } catch { /* Storage blocked. */ }
      error.hidden = false;
      return;
    }
    error.hidden = true;
    close();
  });
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) refresh();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) { counted = false; refresh(); }
  });
  document.addEventListener('visibilitychange', refresh);
  refresh();
};
