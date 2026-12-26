// Shared admin-auth helpers. Pages call ensureAuthed() on load; on 401 anywhere,
// redirect to /login (carrying a ?next= return URL back to the current page).
// The session cookie is sent automatically (same-origin).
window.Auth = (function () {
  function identityName() {
    const locale = document.documentElement?.lang === 'de' ? 'de' : 'en';
    return window.SiteIdentity?.siteName || EditorCopy[locale].siteTitleFallback;
  }
  function identityDescriptor() {
    const locale = document.documentElement?.lang === 'de' ? 'de' : 'en';
    return window.SiteIdentity?.studioDescriptor?.[locale] || identityName();
  }
  function setPageTitle(page) {
    document.title = page + ' · ' + identityName();
  }
  setPageTitle(document.title || '');

  async function status() {
    const r = await fetch('/auth/status');
    return r.json();
  }
  async function ensureAuthed(opts) {
    const want = opts || {};
    const response = await fetch('/auth/me', { cache: 'no-store' });
    if (response.status === 401) {
      location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search);
      return null;
    }
    if (!response.ok) throw new Error('auth_context_unavailable');
    const s = await response.json();
    if (s?.authenticated !== true || typeof s.userId !== 'string' || !s.userId
      || typeof s.username !== 'string' || typeof s.isAdmin !== 'boolean' || s.needsSetup !== false) {
      throw new Error('auth_context_unavailable');
    }
    if (want.admin && !s.isAdmin) { location.href = '/admin/'; return null; }
    return s;
  }
  async function logout() {
    await fetch('/logout', { method: 'POST' });
    location.href = '/login';
  }

  const ICON = {
    desk: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>',
    posts: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    journeys: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><line x1="8" y1="2" x2="8" y2="18"/><line x1="16" y1="6" x2="16" y2="22"/></svg>',
    media: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
    about: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
    comments: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    statistics: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
    import: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82 1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
    users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    menu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>',
  };

  // Single source of truth for the admin main menu. `admin` is the role gate
  // for pages only an admin may open.
  const NAV = [
    { group: 'Journal', label: 'Desk', href: '/admin/', icon: ICON.desk },
    { group: 'Journal', label: 'Posts', href: '/admin/posts.html', icon: ICON.posts },
    { group: 'Journal', get label() { return EditorCopy.en.journeyTitle; }, href: '/admin/journeys.html', icon: ICON.journeys },
    { group: 'Journal', label: 'Media', href: '/admin/media.html', icon: ICON.media },
    { group: 'Journal', get label() { return EditorCopy.en.pagesTitle; }, href: '/admin/pages.html', admin: true, icon: ICON.about },
    { group: 'Journal', label: 'Comments', href: '/admin/comments.html', admin: true, icon: ICON.comments },
    { group: 'Journal', get label() { return EditorCopy.en.statisticsTitle; }, href: '/admin/statistics.html', admin: true, icon: ICON.statistics },
    { group: 'Site', label: 'Import', href: '/admin/import.html', admin: true, icon: ICON.import },
    { group: 'Site', label: 'Settings', href: '/admin/settings.html', admin: true, icon: ICON.settings },
    { group: 'Site', label: 'Users', href: '/admin/users.html', admin: true, icon: ICON.users },
  ];

  const drawerMedia = window.matchMedia('(max-width: 900px)');

  // A closed menu's items are not focusable; its <summary> trigger always is.
  function drawerFocusables(sidebar) {
    return Array.from(sidebar.querySelectorAll(
      'a[href], button:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
    )).filter((el) => {
      const menu = el.closest('details');
      return !menu || menu.open || el.tagName === 'SUMMARY';
    });
  }

  // The blocking appearance asset supplies Studio chrome copy from ui.ts.
  // Its listener mounts either the initial login control or the async shell.
  function mountAppearance(parent) {
    const labels = window.studioAppearanceLabels;
    if (!labels || !parent) return;
    const label = document.createElement('label');
    label.className = 'appearance-control';
    label.hidden = true;
    label.dataset.appearanceControl = '';
    label.textContent = labels.label;
    const select = document.createElement('select');
    select.dataset.appearanceSelect = '';
    for (const mode of ['system', 'light', 'dark']) {
      select.add(new Option(labels[mode], mode));
    }
    label.append(select);
    parent.prepend(label);
    label.dispatchEvent(new Event('appearance:mount', { bubbles: true }));
  }

  if (window.studioAppearanceLabels && document.body.classList.contains('login-page')) {
    mountAppearance(document.querySelector('.login-appearance'));
  }
  function currentNavHref() {
    const p = location.pathname;
    if (p === '/admin' || p === '/admin/index.html') return '/admin/';
    if (p === '/admin/editor.html') return '/admin/posts.html';
    if (p === '/admin/about.html') return '/admin/pages.html';
    if (p === '/admin/journey-editor.html') return '/admin/journeys.html';
    return p;
  }

  function navMarkup(s, here) {
    const visible = NAV.filter((item) => !item.admin || s.isAdmin);
    let html = '';
    let lastGroup = '';
    for (const item of visible) {
      if (item.group !== lastGroup) {
        lastGroup = item.group;
        html += '<p class="cms-nav-heading">' + item.group + '</p>';
      }
      const current = item.href === here ? ' aria-current="page"' : '';
      html += '<a href="' + item.href + '" class="cms-nav-item"' + current + '>' +
        item.icon + '<span>' + item.label + '</span></a>';
    }
    return html;
  }

  // While the mobile drawer is open, everything except the drawer (the
  // masthead holding the menu trigger, and the workspace) is inert.
  function setBackgroundInert(shell, inert) {
    const masthead = shell.querySelector('.cms-masthead');
    const workspace = shell.querySelector('.cms-workspace');
    if (masthead) masthead.inert = inert;
    if (workspace) workspace.inert = inert;
  }

  function closeNav(shell, restoreFocus) {
    const sidebar = shell.querySelector('#cmsSidebar');
    const btn = shell.querySelector('#cmsMenuBtn');
    const scrim = shell.querySelector('#cmsNavScrim');
    const wasOpen = sidebar.classList.contains('is-open');
    sidebar.classList.remove('is-open');
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute('aria-label', 'Open menu');
    }
    if (scrim) scrim.hidden = true;
    // Release the masthead BEFORE focusing its menu button: an inert element
    // cannot take focus.
    setBackgroundInert(shell, false);
    if (restoreFocus && wasOpen && drawerMedia.matches && btn) btn.focus();
  }

  function openNav(shell) {
    const sidebar = shell.querySelector('#cmsSidebar');
    const btn = shell.querySelector('#cmsMenuBtn');
    const scrim = shell.querySelector('#cmsNavScrim');
    sidebar.classList.add('is-open');
    if (btn) {
      btn.setAttribute('aria-expanded', 'true');
      btn.setAttribute('aria-label', 'Close menu');
    }
    if (scrim) scrim.hidden = false;
    setBackgroundInert(shell, true);
    // The drawer is visible the moment .is-open applies (admin.css delays
    // visibility only while it slides shut), so this focus lands synchronously.
    drawerFocusables(sidebar)[0]?.focus();
  }

  function renderHeader(s) {
    if (document.querySelector('.cms-app-shell')) return;

    const body = document.body;
    const main = document.querySelector('main');
    if (!main) return;

    const meta = document.querySelector('.cms-page-meta') || document.querySelector('.masthead');
    const heading = meta && meta.querySelector('h1');
    const lede = meta && meta.querySelector('.lede');
    const actions = document.querySelector('.cms-page-actions');
    if (!main.id) main.id = 'cms-main';
    if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');

    const here = currentNavHref();
    const shell = document.createElement('div');
    shell.className = 'cms-app-shell';
    shell.innerHTML =
      '<a class="skip-link" href="#' + main.id + '">Skip to content</a>' +
      '<header class="cms-masthead">' +
        '<button type="button" class="cms-menu-btn" id="cmsMenuBtn" aria-expanded="false" aria-controls="cmsSidebar" aria-label="Open menu">' +
          ICON.menu +
        '</button>' +
        '<a class="cms-brand" href="/admin/">' +
          '<span class="cms-brand-mark" aria-hidden="true"></span>' +
          '<span class="cms-brand-title"></span>' +
        '</a>' +
        '<div class="cms-masthead-right">' +
          '<span class="cms-brand-sub"></span>' +
          '<a href="/" target="_blank" rel="noopener" class="cms-btn-ghost">View site</a>' +
        '</div>' +
      '</header>' +
      '<div class="cms-nav-scrim" id="cmsNavScrim" hidden></div>' +
      '<aside class="cms-sidebar" id="cmsSidebar">' +
        '<button type="button" class="cms-nav-close" id="cmsNavClose" aria-label="Close menu">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>' +
        '</button>' +
        '<nav class="cms-nav-group" aria-label="Admin">' +
          navMarkup(s, here) +
        '</nav>' +
        '<div class="cms-sidebar-footer">' +
          '<details class="cms-account-menu" id="cmsAccountMenu">' +
            '<summary class="cms-account-menu__trigger">' +
              '<span class="cms-avatar" aria-hidden="true"></span>' +
              '<span class="cms-user-info">' +
                '<span class="cms-user-name"></span>' +
                '<span class="cms-user-role"></span>' +
              '</span>' +
            '</summary>' +
            '<div class="cms-account-menu__panel">' +
              '<a href="/admin/license.html" class="cms-account-link">' +
                ICON.posts +
                '<span class="cms-account-link__label"></span>' +
              '</a>' +
              '<button type="button" id="cmsLogoutBtn" class="cms-logout-btn">' +
                '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>' +
                '<span>Log out</span>' +
              '</button>' +
            '</div>' +
          '</details>' +
        '</div>' +
      '</aside>' +
      '<div class="cms-workspace">' +
        '<div class="cms-topbar">' +
          '<div class="cms-title-block"></div>' +
          '<div class="cms-topbar-right"></div>' +
        '</div>' +
        '<div class="cms-content"></div>' +
      '</div>';
    const copy = EditorCopy.en;
    shell.querySelector('.cms-brand-mark').textContent = copy.studioName.charAt(0);
    shell.querySelector('.cms-brand-title').textContent = copy.studioName;
    shell.querySelector('.cms-masthead-right > .cms-brand-sub').textContent = identityDescriptor();
    shell.querySelector('.cms-account-link__label').textContent = copy.softwareNotices;
    // User-controlled strings are set as text
    // and as an attribute value AFTER the parse so it can never be markup (#131).
    const accountTrigger = shell.querySelector('.cms-account-menu__trigger');
    accountTrigger.setAttribute('aria-label', 'Account menu for ' + s.username);
    shell.querySelector('.cms-avatar').textContent = (s.username[0] || '?').toUpperCase();
    shell.querySelector('.cms-user-name').textContent = s.username;
    shell.querySelector('.cms-user-role').textContent = s.isAdmin ? 'Admin' : 'Author';

    const titleBlock = shell.querySelector('.cms-title-block');
    if (heading) {
      heading.className = 'cms-page-title';
      titleBlock.appendChild(heading);
    } else {
      const t = document.createElement('h1');
      t.className = 'cms-page-title';
      t.textContent = copy.studioName;
      titleBlock.appendChild(t);
    }
    if (lede) {
      lede.className = 'cms-page-lede';
      titleBlock.appendChild(lede);
    }
    // Page-level commands (e.g. New post) ride in the title row. Moved before
    // the meta header is dropped, since a page may declare them inside it.
    if (actions) shell.querySelector('.cms-topbar-right').appendChild(actions);
    if (meta) meta.remove();

    const contentArea = shell.querySelector('.cms-content');
    if (s.isAdmin && here === '/admin/' && !window.SiteIdentity?.canonicalOrigin) {
      const domainCopy = EditorCopy[document.documentElement?.lang === 'de' ? 'de' : 'en'];
      const notice = document.createElement('p');
      notice.id = 'deskDomainNotice';
      notice.className = 'muted';
      notice.setAttribute('role', 'status');
      notice.textContent = domainCopy.identityDomainUnset + ' ';
      const link = document.createElement('a');
      link.setAttribute('href', '/admin/settings.html#identity');
      link.textContent = domainCopy.identityDomainConfigure;
      notice.appendChild(link);
      contentArea.appendChild(notice);
    }
    contentArea.appendChild(main);
    body.appendChild(shell);
    mountAppearance(shell.querySelector('.cms-account-menu__panel'));

    document.getElementById('cmsLogoutBtn').addEventListener('click', (e) => {
      e.preventDefault();
      logout();
    });
    // The account menu closes like every admin menu: on Escape (focus back to
    // its trigger, and the drawer stays open) or on a click outside it.
    const accountMenu = document.getElementById('cmsAccountMenu');
    accountMenu.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !accountMenu.open) return;
      e.preventDefault();
      accountMenu.open = false;
      accountTrigger.focus();
    });
    document.addEventListener('click', (e) => {
      if (accountMenu.open && !accountMenu.contains(e.target)) accountMenu.open = false;
    });

    const menuBtn = document.getElementById('cmsMenuBtn');
    const scrim = document.getElementById('cmsNavScrim');
    const closeBtn = document.getElementById('cmsNavClose');
    closeBtn.addEventListener('click', () => closeNav(shell, true));
    menuBtn.addEventListener('click', () => {
      if (shell.querySelector('#cmsSidebar').classList.contains('is-open')) closeNav(shell);
      else openNav(shell);
    });
    scrim.addEventListener('click', () => closeNav(shell, true));
    document.addEventListener('keydown', (e) => {
      const sidebar = shell.querySelector('#cmsSidebar');
      if (!drawerMedia.matches || !sidebar.classList.contains('is-open')) return;
      if (e.key === 'Escape') {
        // An open menu inside the drawer already took this Escape.
        if (e.defaultPrevented) return;
        e.preventDefault();
        closeNav(shell, true);
        return;
      }
      if (e.key !== 'Tab') return;
      const focusable = drawerFocusables(sidebar);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (!focusable.includes(active)) {
        // Focus is outside the drawer (e.g. the skip link, which sits outside
        // both inert regions): pull it back to the matching end.
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    });
    drawerMedia.addEventListener('change', (e) => {
      if (!e.matches) closeNav(shell, false);
    });
  }

  return { status, ensureAuthed, logout, renderHeader, setPageTitle, identityDescriptor };
})();
