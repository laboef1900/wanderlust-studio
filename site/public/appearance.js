// Classic blocking head script: restore the override before the first paint.
// System is the absence of an override; CSS follows live OS changes without JS.
(() => {
  const key = 'wanderlust.appearance';
  const root = document.documentElement;
  let unsaved = false;
  const choice = value => value === 'light' || value === 'dark' ? value : 'system';

  function apply(value) {
    if (value === 'system') root.removeAttribute('data-appearance');
    else root.dataset.appearance = value;
  }

  function restore() {
    try { apply(choice(localStorage.getItem(key))); }
    catch { /* Storage is optional; keep this document's current choice. */ }
  }
  restore();

  function mount(control) {
    const select = control.querySelector('select[data-appearance-select]');
    if (!select) return;
    select.value = root.dataset.appearance || 'system';
    control.hidden = false;
  }
  function sync() {
    document.querySelectorAll('[data-appearance-control]').forEach(mount);
  }
  document.addEventListener('DOMContentLoaded', sync, { once: true });
  document.addEventListener('appearance:mount', event => {
    if (event.target instanceof Element && event.target.matches('[data-appearance-control]')) mount(event.target);
  });
  document.addEventListener('change', event => {
    const select = event.target;
    if (!(select instanceof HTMLSelectElement) || !select.hasAttribute('data-appearance-select')) return;
    const value = choice(select.value);
    apply(value);
    sync();
    try {
      if (value === 'system') localStorage.removeItem(key);
      else localStorage.setItem(key, value);
      unsaved = false;
    } catch { unsaved = true; }
  });
  window.addEventListener('storage', event => {
    if (event.key !== null && event.key !== key) return;
    try { if (event.storageArea !== localStorage) return; }
    catch { return; }
    unsaved = false;
    restore(); // Read the latest choice, not a possibly superseded event value.
    sync();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted && !unsaved) { restore(); sync(); }
  });
})();
