import { privacyDefaults, renderPrivacy } from './privacy-template.js';

// Page-local only: never persist controller or contract details in Settings.
// The form itself holds shared fields while switching editor tabs.
const translations = new Map();
const localized = ['hosting_country', 'ai_countries', 'ai_transfer_safeguard', 'supervisory_authority'];
let previous;

export async function loadPrivacyExample(locale, signal) {
  const read = async (path, format) => {
    const res = await fetch(path, { signal, cache: 'no-store' });
    if (!res.ok) throw Object.assign(new Error('Privacy example unavailable'), { status: res.status });
    return res[format]();
  };
  const [template, settings, identity] = await Promise.all([
    read(`/admin/privacy-template.${locale}.md`, 'text'), read('/settings', 'json'), read('/settings/identity', 'json'),
  ]);
  return { template, defaults: privacyDefaults(settings), siteName: identity.identity.siteName, providerId: settings.commentCheckProviderId };
}

export function openPrivacyExample(locale, { template, defaults, siteName, providerId }) {
  const dialog = document.getElementById('privacyExample');
  const form = dialog.querySelector('form');
  const fields = form.elements;
  const edit = document.getElementById('privacyFields');
  const preview = document.getElementById('privacyPreview');
  const heading = document.getElementById('privacyTitle');
  const back = document.getElementById('privacyBack');
  const next = document.getElementById('privacyNext');
  const insert = document.getElementById('privacyInsert');
  const code = locale.toUpperCase();
  let result;

  // Retain deliberate overrides for the other language. A settings change
  // resets the affected switches; a different provider needs its own terms.
  if (!previous || previous.providerId !== providerId || previous.ai_provider !== defaults.ai_provider) {
    for (const name of ['ai_contracting_party', 'ai_retention_days']) fields[name].value = '';
    for (const values of translations.values()) {
      delete values.ai_countries;
      delete values.ai_transfer_safeguard;
    }
  }
  for (const name of ['statistics', 'comments', 'comments_ai_check']) {
    if (previous?.[name] !== defaults[name]) fields[name].checked = defaults[name];
  }
  previous = { ...defaults, providerId };
  const answers = translations.get(locale);
  for (const name of localized) fields[name].value = answers?.[name] ?? '';
  function blocks() {
    const hosting = fields.hosting.value;
    return {
      self_hosted: hosting === 'self_hosted', external_hosting: hosting === 'external_hosting',
      statistics: fields.statistics.checked, comments: fields.comments.checked,
      comments_ai_check: fields.comments.checked && fields.comments_ai_check.checked,
      server_logs: fields.server_logs.checked, photos_of_people: fields.photos_of_people.checked, gdpr: fields.gdpr.checked,
    };
  }
  function syncFields() {
    const selected = blocks();
    fields.comments_ai_check.disabled = !selected.comments;
    if (!selected.comments) fields.comments_ai_check.checked = false;
    for (const group of form.querySelectorAll('[data-privacy-block]')) {
      group.hidden = group.disabled = !selected[group.dataset.privacyBlock];
    }
  }
  function showPreview(show) {
    edit.hidden = next.hidden = show;
    preview.hidden = back.hidden = insert.hidden = !show;
    heading.textContent = PagesUI.text(show ? 'PrivacyPreview' : 'PrivacyTitle', { code });
    dialog.scrollTop = 0;
    if (dialog.open) heading.focus();
  }
  syncFields();
  showPreview(false);
  form.onchange = syncFields;
  back.onclick = () => showPreview(false);
  document.getElementById('privacyCancel').onclick = () => dialog.close('cancel');
  form.onsubmit = event => {
    event.preventDefault();
    if (edit.hidden) { dialog.close('insert'); return; }
    const values = {
      ...Object.fromEntries(new FormData(form)), ...defaults, site_name: siteName,
      last_updated: new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'de-CH', { dateStyle: 'long' }).format(new Date()),
    };
    result = renderPrivacy(template, blocks(), values);
    preview.lang = locale;
    preview.replaceChildren();
    for (const { tag, text } of [{ tag: 'h2', text: result.title }, ...result.paragraphs]) {
      const node = document.createElement(tag);
      node.textContent = text;
      preview.append(node);
    }
    showPreview(true);
  };
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => {
    dialog.onclose = () => {
      translations.set(locale, Object.fromEntries(localized.map(name => [name, fields[name].value])));
      dialog.onclose = form.onsubmit = form.onchange = back.onclick = null;
      preview.replaceChildren();
      resolve(dialog.returnValue === 'insert' ? result : null);
    };
  });
}
