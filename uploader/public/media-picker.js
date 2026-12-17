// "Choose from library" — a modal photo picker for the editor's hero fields
// (single-select) and its gallery blocks (multi-select, #75).
//
// Built on a native <dialog>: focus trap, Esc, `inert` background, ::backdrop
// and focus restoration all come for free, which is the same reasoning behind
// the blog's lightbox.
//
// Same rules as media-browser.js: textContent only, `innerHTML` solely for
// `= ''`, one state object and one render(). The reorder icons are built with
// createElementNS from constant path data, never from markup strings.
window.MediaPicker = (function () {
  var api = window.MediaApi;
  var SVG_NS = 'http://www.w3.org/2000/svg';
  // The admin's stroke icons (24×24, 2px round strokes — see .editor-icon-remove).
  var ICON_UP = ['m18 15-6-6-6 6'];
  var ICON_DOWN = ['m6 9 6 6 6-6'];
  var ICON_REMOVE = ['M18 6 6 18', 'm6 6 12 12'];

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  /** A decorative stroke icon; the button's aria-label carries the name. */
  function icon(paths) {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    paths.forEach(function (d) {
      var path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    });
    return svg;
  }

  /**
   * A human name for a row. Falls back through the URL because a photo carried
   * in from a post's gallery is a placeholder with no `key` and no `title` until
   * its library row is adopted.
   */
  function labelOf(item) {
    if (item.title) return item.title;
    var path = item.key || item.src || '';
    return String(path).split('/').pop() || String(path);
  }

  /**
   * open({ onPick, onUnauthed, multiple, preselect, resolve, layouts, layout })
   *
   * Resolves through onPick with the chosen media item — the full row, so the
   * caller gets src/width/height/alt without a second request. With
   * `multiple: true` it resolves with an ORDERED ARRAY instead.
   *
   * `preselect` is an array of ITEM OBJECTS the caller already has, not URLs —
   * `{src, width, height}` reconstructed from the caller's own data is enough.
   * The whole selection therefore exists before the first library request, which
   * is what stops a photo the library never pages into view from being dropped
   * on confirm. See the @ai-warning in picker-selection.js.
   *
   * `resolve(srcs)` (optional) looks up the preselected photos' CURRENT library
   * rows directly and answers `{ rows, failed }`; the rows are adopted like a
   * page's. Confirming waits for it, because a gallery written from a seed
   * placeholder keeps the post's older text where the library has a row
   * (docs/superpowers/specs/2026-10-19-gallery-library-metadata-design.md).
   * Photos it cannot resolve stay placeholders and keep the post's metadata.
   *
   * With `multiple: true`, `onPick` may also receive an EMPTY array — the author
   * cleared the selection, which for a gallery means "remove this block".
   *
   * `layouts` is an optional list of `{value, label}` shown as a select in the
   * strip head, seeded from `layout`. The chosen value comes back as the second
   * argument to `onPick` (`{layout}`); it is `null` when no list was passed.
   * The picker treats the values as opaque — deciding what a mode means, and
   * writing it into the fence, is the caller's job.
   * `captions: {locale, visible, overrides, fallback}` enables gallery-local
   * caption editing. Only explicit edits enter `overrides`; unchanged fields
   * inherit Media. Buffered values return as `{captions: {visible, overrides}}`
   * on confirm, never through a Media write.
   */
  function open(opts) {
    var o = opts || {};
    var multiple = !!o.multiple;
    var client = api.makeClient({ onUnauthed: o.onUnauthed || function () {
      location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search);
    } });
    var copy = window.EditorCopy[document.documentElement?.lang === 'de' ? 'de' : 'en'];
    var state = { items: [], total: 0, q: '', folder: '', page: 1, pageSize: 40, loading: false, failed: false, closed: false,
      resolving: false, resolveFailed: 0 };
    var compact = window.matchMedia('(max-width: 640px)');
    var picked = window.PickerSelection.create({ preselect: o.preselect });
    var captionOptions = multiple && o.captions;
    var captionOverrides = Object.assign(Object.create(null), captionOptions ? captionOptions.overrides : {});

    function inheritedCaption(item) {
      if (item.caption && typeof item.caption === 'object') {
        return typeof item.caption[captionOptions.locale] === 'string' ? item.caption[captionOptions.locale] : '';
      }
      var fallback = captionOptions.fallback && captionOptions.fallback[item.src];
      return typeof fallback === 'string' ? fallback : '';
    }

    var dialog = document.createElement('dialog');
    dialog.className = 'admin-modal media-picker';

    // Fixed head and foot, one scrolling body between them: Cancel and the
    // primary action never leave the screen, whatever the strip and grid hold.
    var head = el('div', 'admin-modal__head');
    var heading = el('h2', null, multiple ? 'Choose photos' : 'Choose a photo');
    heading.id = 'mediaPickerTitle';
    head.appendChild(heading);
    dialog.setAttribute('aria-labelledby', heading.id);
    var count = el('span', 'muted');
    head.appendChild(count);
    count.setAttribute('role', 'status');
    count.setAttribute('aria-atomic', 'true');
    dialog.appendChild(head);
    var body = el('div', 'media-picker__body');
    dialog.appendChild(body);

    var browse = el('div', 'media-picker__browse');
    body.appendChild(browse);
    var folderPanel = el('details', 'media-picker__folders');
    folderPanel.open = !compact.matches;
    var folderSummary = el('summary', null, copy.pickerFolders);
    var folderCurrent = el('span', 'media-picker__current', copy.pickerAllPhotos);
    folderCurrent.id = 'mediaPickerFolder';
    folderSummary.appendChild(folderCurrent);
    folderPanel.appendChild(folderSummary);
    var folderNav = el('nav');
    folderNav.setAttribute('aria-label', copy.pickerFolders);
    var folderList = el('ul', 'folder-tree');
    folderNav.appendChild(folderList);
    var folderStatus = el('p', 'muted', copy.pickerFoldersLoading);
    folderStatus.setAttribute('role', 'status');
    folderNav.appendChild(folderStatus);
    folderNav.appendChild(el('p', 'muted', copy.pickerSubfoldersHelp));
    folderPanel.appendChild(folderNav);
    browse.appendChild(folderPanel);
    var results = el('div', 'media-picker__results');
    browse.appendChild(results);

    function addFolder(path, label, depth) {
      var row = el('li');
      var button = el('button', 'folder-btn', label);
      button.type = 'button';
      button.dataset.folder = path;
      button.title = path || copy.pickerAllPhotos;
      button.style.paddingLeft = (0.4 + depth * 0.8) + 'rem';
      button.addEventListener('click', function () {
        if (state.folder !== path) {
          state.folder = path;
          state.q = search.value;
          state.page = 1;
          load();
        }
        if (compact.matches) {
          folderPanel.open = false;
          folderSummary.focus();
        }
      });
      row.appendChild(button);
      folderList.appendChild(row);
    }

    function renderFolderSelection() {
      folderCurrent.textContent = state.folder || copy.pickerAllPhotos;
      folderList.querySelectorAll('.folder-btn').forEach(function (button) {
        var current = button.dataset.folder === state.folder;
        button.classList.toggle('is-current', current);
        button.setAttribute('aria-current', current ? 'true' : 'false');
      });
    }

    addFolder('', copy.pickerAllPhotos, 0);
    async function loadFolders() {
      try {
        var folders = await client.folders();
        if (state.closed) return;
        api.folderTree(folders).forEach(function (folder) {
          addFolder(folder.path, folder.name, folder.depth + 1);
        });
        folderStatus.hidden = true;
        // Keep existing buttons in place: a late folder response must not
        // steal focus from the root button or an already-loaded photo.
        renderFolderSelection();
      } catch (_) {
        if (!state.closed) folderStatus.textContent = copy.pickerFoldersFailed;
      }
    }

    // A visible label, like the Media page's search field.
    var searchField = el('label', 'filter-field media-picker__search');
    searchField.appendChild(el('span', null, 'Search'));
    var search = document.createElement('input');
    search.type = 'search';
    search.placeholder = 'Key, title, alt or caption';
    search.setAttribute('autocomplete', 'off');
    search.setAttribute('aria-describedby', folderCurrent.id);
    searchField.appendChild(search);
    results.appendChild(searchField);

    // Paging sits with the results it pages, not among the dialog's actions.
    var pagerRow = el('div', 'media-picker__pager');
    var prev = el('button', 'btn-secondary', 'Previous');
    var pager = el('span', 'muted');
    var next = el('button', 'btn-secondary', 'Next');
    [prev, next].forEach(function (b) { b.type = 'button'; });
    pagerRow.append(prev, pager, next);
    results.appendChild(pagerRow);

    var grid = el('div', 'media-grid');
    grid.setAttribute('role', 'listbox');
    grid.setAttribute('aria-label', 'Library photos');
    if (multiple) grid.setAttribute('aria-multiselectable', 'true');
    results.appendChild(grid);

    // The ordering strip. Gallery order is the fence's line order, so the
    // author needs to see and change it — and reordering must be operable
    // without a pointer (WCAG 2.2 AA), which is why these are buttons and not
    // drag handles.
    var strip = null;
    var stripList = null;
    var stripCount = null;
    var layoutSelect = null;
    var captionsVisible = null;
    if (multiple) {
      strip = el('div', 'picker-strip');
      var stripHead = el('div', 'picker-strip__head');
      stripHead.appendChild(el('h3', null, 'Selected — this is the order they appear in'));
      // The list scrolls, so the count has to be stated: an author who cannot
      // see the whole strip still needs to know how many photos they are about
      // to write, and how many of those the current view is not showing.
      //
      // It doubles as the strip's live region (the same visible-count pattern as
      // media.html and posts.html). Reordering otherwise has NO announced
      // outcome — pressing ↑ moves a row the author cannot see and re-labels
      // nothing, so a screen-reader user hears "Move X earlier, button" and is
      // told nothing about what happened (WCAG 2.2 AA, SC 4.1.3).
      stripCount = el('span', 'muted');
      stripCount.setAttribute('aria-live', 'polite');
      stripCount.setAttribute('aria-atomic', 'true');
      stripHead.appendChild(stripCount);

      // Layout mode (#66). Lives here rather than in the editor page because
      // the mode belongs to the gallery, and this dialog is where a gallery is
      // composed — picking photos and choosing how they sit are one decision.
      // Only the VALUE crosses back to the caller; the picker has no idea what
      // the modes mean, and writes no directive itself.
      if (o.layouts && o.layouts.length) {
        var layoutWrap = el('span', 'picker-strip__layout');
        var layoutId = 'picker-layout-' + Math.random().toString(36).slice(2, 8);
        var layoutLabel = el('label', null, 'Layout');
        layoutLabel.setAttribute('for', layoutId);
        layoutSelect = document.createElement('select');
        layoutSelect.id = layoutId;
        o.layouts.forEach(function (mode) {
          var opt = document.createElement('option');
          opt.value = mode.value;
          opt.textContent = mode.label;
          layoutSelect.appendChild(opt);
        });
        layoutSelect.value = o.layout || o.layouts[0].value;
        layoutWrap.appendChild(layoutLabel);
        layoutWrap.appendChild(layoutSelect);
        stripHead.appendChild(layoutWrap);
      }
      if (captionOptions) {
        strip.classList.add('picker-strip--captions');
        var visibilityLabel = el('label', 'check-field picker-strip__visibility');
        captionsVisible = document.createElement('input');
        captionsVisible.type = 'checkbox';
        captionsVisible.checked = captionOptions.visible !== false;
        visibilityLabel.appendChild(captionsVisible);
        visibilityLabel.appendChild(el('span', null, copy.pickerShowCaptions));
        stripHead.appendChild(visibilityLabel);
      }

      strip.appendChild(stripHead);
      if (captionOptions) strip.appendChild(el('p', 'muted picker-strip__help', copy.pickerCaptionsHelp));
      stripList = el('ol', 'picker-strip__list');
      stripList.setAttribute('aria-label', 'Selected photos, in gallery order');
      strip.appendChild(stripList);
      body.appendChild(strip);
    }

    /**
     * Focus a button in the strip row at `index`, preferring `act`.
     *
     * @ai-note The fallbacks are the point, not defensive padding. Moving a photo
     * to the first or last position — the two most common reorders — leaves the
     * button the author just pressed disabled at its new position, and `.focus()`
     * on a disabled button is a no-op that drops focus to <body>, i.e. out of the
     * author's place in the dialog.
     */
    function focusInRow(index, act) {
      var rows = stripList.querySelectorAll('.picker-strip__item');
      var row = rows[index] || rows[rows.length - 1];
      if (!row) { choose.focus(); return; }
      var order = [act, act === 'up' ? 'down' : 'up', 'remove'];
      for (var i = 0; i < order.length; i++) {
        var btn = row.querySelector('[data-act="' + order[i] + '"]');
        if (btn && !btn.disabled) { btn.focus(); return; }
      }
      choose.focus();
    }

    /** One-shot message for the strip's live region, consumed by renderStrip. */
    var announce = '';

    function move(from, to) {
      var label = labelOf(picked.items()[from] || {});
      if (!picked.move(from, to)) return;
      announce = 'Moved ' + label + ' to position ' + (to + 1) + ' of ' + picked.size() + '.';
      render();
      focusInRow(to, from > to ? 'up' : 'down');
    }

    function renderStrip() {
      if (!multiple) return;
      // A late library/page response must not discard the focused caption or caret.
      var active = document.activeElement;
      var focusCaption = active && active.className === 'picker-strip__caption-input'
        ? { src: active.dataset.src, start: active.selectionStart, end: active.selectionEnd } : null;
      stripList.innerHTML = '';
      var total = picked.size();
      var offscreen = picked.unresolved();
      var summary = total === 0
        ? ''
        : window.AdminFormat.count(total, 'photo')
          + (offscreen ? ' — ' + offscreen + ' not in this view, still in the gallery' : '');
      var media = state.resolving ? copy.pickerMediaChecking
        : state.resolveFailed ? copy.pickerMediaFailed.replace('{count}', String(state.resolveFailed)) : '';
      // The action, then the standing count — so the announcement says what
      // changed and the text left on screen still says where things stand.
      stripCount.textContent = [announce, summary, media].filter(Boolean).join(' ');
      announce = '';
      if (!total) {
        stripList.appendChild(el('li', 'muted', o.emptyHint || 'Nothing selected yet — click photos above.'));
        return;
      }
      picked.items().forEach(function (item, i) {
        var li = el('li', 'picker-strip__item');
        var label = labelOf(item);
        if (item.thumbSrc) {
          var img = document.createElement('img');
          img.src = item.thumbSrc;
          img.alt = '';
          img.loading = 'lazy';
          li.appendChild(img);
        } else {
          li.appendChild(el('span', 'thumb-placeholder'));
        }
        li.appendChild(el('span', 'picker-strip__pos', String(i + 1)));
        li.appendChild(el('span', 'picker-strip__name', label));
        // A photo carried in from the post whose library row has not been seen
        // yet. It is fully selected and will be written back — it just has no
        // thumbnail. Say so rather than letting it look like a broken entry.
        if (!picked.isResolved(i)) {
          li.appendChild(el('span', 'picker-strip__pending', 'in gallery'));
        }

        var up = el('button', 'btn-secondary');
        up.type = 'button';
        up.dataset.act = 'up';
        up.disabled = i === 0;
        up.setAttribute('aria-label', 'Move ' + label + ' earlier');
        up.appendChild(icon(ICON_UP));
        up.addEventListener('click', function () { move(i, i - 1); });

        var down = el('button', 'btn-secondary');
        down.type = 'button';
        down.dataset.act = 'down';
        down.disabled = i === picked.size() - 1;
        down.setAttribute('aria-label', 'Move ' + label + ' later');
        down.appendChild(icon(ICON_DOWN));
        down.addEventListener('click', function () { move(i, i + 1); });

        var drop = el('button', 'btn-remove');
        drop.type = 'button';
        drop.dataset.act = 'remove';
        drop.setAttribute('aria-label', 'Remove ' + label + ' from the gallery');
        drop.appendChild(icon(ICON_REMOVE));
        drop.addEventListener('click', function () {
          picked.remove(i);
          announce = 'Removed ' + label + '.';
          render();
          // The row is gone; land on whatever took its place rather than <body>.
          if (picked.size()) focusInRow(i, 'remove');
          else choose.focus();
        });

        [up, down, drop].forEach(function (b) { li.appendChild(b); });
        if (captionOptions) {
          var captionField = el('div', 'picker-strip__caption');
          var captionLabel = el('label');
          captionLabel.appendChild(el('span', null, copy.pickerCaption.replace('{locale}', captionOptions.locale.toUpperCase())));
          var captionInput = document.createElement('textarea');
          captionInput.className = 'picker-strip__caption-input';
          captionInput.dataset.src = item.src;
          captionInput.lang = captionOptions.locale;
          captionInput.rows = 2;
          captionInput.maxLength = 1000;
          var overridden = typeof captionOverrides[item.src] === 'string';
          captionInput.value = overridden ? captionOverrides[item.src] : inheritedCaption(item);
          captionLabel.appendChild(captionInput);
          captionField.appendChild(captionLabel);
          var reset = el('button', 'btn-secondary', copy.pickerCaptionReset);
          reset.type = 'button';
          reset.dataset.act = 'caption-reset';
          reset.disabled = !overridden;
          captionInput.addEventListener('input', function () {
            captionOverrides[item.src] = captionInput.value;
            reset.disabled = false;
          });
          reset.addEventListener('click', function () {
            delete captionOverrides[item.src];
            captionInput.value = inheritedCaption(item);
            reset.disabled = true;
            captionInput.focus();
          });
          captionField.appendChild(reset);
          li.appendChild(captionField);
        }
        stripList.appendChild(li);
      });
      if (focusCaption) {
        var fields = stripList.querySelectorAll('.picker-strip__caption-input');
        for (var n = 0; n < fields.length; n++) {
          if (fields[n].dataset.src !== focusCaption.src) continue;
          fields[n].focus();
          if (typeof fields[n].setSelectionRange === 'function') {
            fields[n].setSelectionRange(focusCaption.start, focusCaption.end);
          }
          break;
        }
      }
    }

    // Only the decision lives in the fixed footer.
    var foot = el('div', 'admin-modal__foot');
    var cancel = el('button', 'btn-secondary', 'Cancel');
    var choose = el('button', null, o.confirmLabel || (multiple ? 'Insert gallery' : 'Use this photo'));
    [cancel, choose].forEach(function (b) { b.type = 'button'; foot.appendChild(b); });
    dialog.appendChild(foot);
    document.body.appendChild(dialog);

    /** Move the roving tabindex to `index` and focus it. */
    function focusCell(index) {
      var cells = grid.querySelectorAll('.media-cell');
      if (!cells[index]) return;
      for (var i = 0; i < cells.length; i++) cells[i].tabIndex = i === index ? 0 : -1;
      cells[index].focus();
    }

    function render() {
      renderFolderSelection();
      grid.innerHTML = '';
      grid.setAttribute('aria-busy', state.loading ? 'true' : 'false');
      count.textContent = state.loading ? copy.pickerPhotosLoading : state.failed ? '' : window.AdminFormat.count(state.total, 'photo');
      // Like the Media page: the page count comes from the last listing and is
      // kept while the next page loads, so the label never flickers to nothing.
      pager.textContent = state.total
        ? 'Page ' + state.page + ' of ' + Math.max(1, Math.ceil(state.total / state.pageSize))
        : '';
      // Keep pager buttons focusable while busy AND at the first/last page.
      // Native disabled would drop keyboard focus; click guards enforce these states.
      prev.setAttribute('aria-disabled', state.loading || state.page <= 1 ? 'true' : 'false');
      next.setAttribute('aria-disabled', state.loading || state.page * state.pageSize >= state.total ? 'true' : 'false');
      // Multi-select may commit an empty selection: that removes the gallery.
      // Nothing commits while the gallery's own rows are still being looked up.
      choose.disabled = state.resolving || (!multiple && picked.size() === 0);
      if (!state.items.length) {
        grid.appendChild(el('p', 'muted media-picker__empty',
          state.loading ? copy.pickerPhotosLoading : state.failed ? copy.pickerPhotosFailed : copy.pickerPhotosEmpty));
      }
      state.items.forEach(function (item, index) {
        var at = picked.indexOf(item.src);
        var cell = el('div', 'media-cell' + (at >= 0 ? ' is-selected' : ''));
        cell.setAttribute('role', 'option');
        cell.setAttribute('aria-selected', at >= 0 ? 'true' : 'false');
        if (multiple && at >= 0) {
          // Show the position, so the grid and the strip agree at a glance.
          cell.appendChild(el('span', 'media-cell__order', String(at + 1)));
        }
        cell.tabIndex = index === 0 ? 0 : -1;
        var thumb = el('div', 'media-cell__thumb');
        if (item.thumbSrc) {
          var img = document.createElement('img');
          img.src = item.thumbSrc;
          img.alt = '';
          img.loading = 'lazy';
          thumb.appendChild(img);
        } else {
          thumb.appendChild(el('span', 'thumb-placeholder'));
        }
        cell.appendChild(thumb);
        var badge = api.statusLabel(item);
        if (badge) cell.appendChild(el('span', 'media-cell__badge', badge));
        cell.appendChild(el('span', 'media-cell__title', labelOf(item)));
        var usage = api.usageLine(item, copy);
        if (usage) cell.appendChild(el('span', 'media-cell__used', usage));
        var pick = function () {
          if (multiple) picked.toggle(item);
          else picked.set(item);
          render();
        };
        cell.addEventListener('click', pick);
        // Double-click-to-confirm only makes sense when one photo IS the answer.
        // In multi-select the author is still building a list, and a stray
        // double-click would close the dialog on whatever happened to be chosen
        // — which, for a gallery, is a write to the post.
        if (!multiple) cell.addEventListener('dblclick', function () { pick(); commit(); });
        // Roving tabindex needs arrow keys to rove: without them only the first
        // cell is reachable by Tab, which makes selecting several photos for a
        // gallery impossible without a pointer (WCAG 2.2 AA). Same shape as
        // media-browser.js's onGridKey, including its column arithmetic.
        cell.addEventListener('keydown', function (ev) {
          if (ev.key === ' ' || ev.key === 'Enter') {
            ev.preventDefault();
            pick();
            focusCell(index); // render() rebuilt the grid — the old node is gone
            return;
          }
          var cols = 1;
          if (grid.firstElementChild) {
            cols = Math.max(1, Math.round(grid.clientWidth / grid.firstElementChild.offsetWidth)) || 1;
          }
          var to = null;
          if (ev.key === 'ArrowRight') to = index + 1;
          else if (ev.key === 'ArrowLeft') to = index - 1;
          else if (ev.key === 'ArrowDown') to = index + cols;
          else if (ev.key === 'ArrowUp') to = index - cols;
          else if (ev.key === 'Home') to = 0;
          else if (ev.key === 'End') to = state.items.length - 1;
          if (to === null) return;
          ev.preventDefault();
          focusCell(Math.max(0, Math.min(state.items.length - 1, to)));
        });
        grid.appendChild(cell);
      });
      renderStrip();
    }

    // Same race as the library page: a slow response for an earlier query
    // must not overwrite the grid for the one the author typed next.
    var loads = api.makeSequence();
    async function load() {
      var ticket = loads.next();
      state.loading = true;
      state.failed = false;
      state.items = [];
      render();
      try {
        // Only `ready` photos are offered: one still encoding has no variants,
        // and picking it would put a URL that 404s into a post.
        var res = await client.list({
          folder: state.folder, recursive: true, q: state.q,
          status: 'ready', page: state.page, pageSize: state.pageSize,
        });
        if (state.closed || !loads.isCurrent(ticket)) return;
        state.loading = false;
        state.items = res.items;
        state.total = res.total;
        // The caller knows the URLs of the current gallery but not the rows, so
        // adopt whichever of them this page carries; the rest are picked up as
        // the author pages to them. See picker-selection.js for what adoption
        // may and may not reorder.
        picked.adopt(res.items);
        render();
      } catch (e) {
        if (state.closed || !loads.isCurrent(ticket)) return;
        state.loading = false;
        state.failed = true;
        // Nothing is known about this view now; the pager must not offer a page past it.
        state.total = 0;
        render();
      }
    }

    function close() {
      state.closed = true;
      loads.next();
      dialog.close();
      dialog.remove();
    }

    function commit() {
      var items = picked.items();
      // Single-select has nothing to say with an empty selection; multi-select
      // does — "no photos" is how an author removes a gallery.
      if (state.resolving || (!multiple && !items.length)) return;
      // Read the mode BEFORE close() removes the dialog from the document.
      var layout = layoutSelect ? layoutSelect.value : null;
      var options = { layout: layout };
      if (captionOptions) {
        var overrides = Object.create(null);
        items.forEach(function (item) {
          if (typeof captionOverrides[item.src] === 'string') overrides[item.src] = captionOverrides[item.src];
        });
        options.captions = { visible: captionsVisible.checked, overrides: overrides };
      }
      close();
      if (o.onPick) o.onPick(multiple ? items : items[0], options);
    }

    search.addEventListener('input', api.debounce(function () {
      if (state.closed || state.q === search.value) return;
      state.q = search.value;
      state.page = 1;
      load();
    }, 200));
    prev.addEventListener('click', function () {
      if (state.closed || state.loading || state.page <= 1) return;
      state.page -= 1;
      load();
    });
    next.addEventListener('click', function () {
      if (state.closed || state.loading || state.page * state.pageSize >= state.total) return;
      state.page += 1;
      load();
    });
    cancel.addEventListener('click', close);
    choose.addEventListener('click', commit);
    // Esc fires `cancel` on a native dialog — clean up the node too.
    dialog.addEventListener('cancel', function (event) { event.preventDefault(); close(); });

    dialog.showModal();
    loadFolders();
    resolveSeeded();
    load();

    /** Adopt the current library rows of the preselected photos, whatever page they sort on. */
    function resolveSeeded() {
      if (typeof o.resolve !== 'function') return;
      var srcs = picked.items().filter(function (_item, i) { return !picked.isResolved(i); })
        .map(function (item) { return item.src; });
      if (!srcs.length) return;
      state.resolving = true;
      render();
      Promise.resolve().then(function () { return o.resolve(srcs); }).then(function (result) {
        if (state.closed) return;
        picked.adopt(result && Array.isArray(result.rows) ? result.rows : []);
        state.resolveFailed = result && typeof result.failed === 'number' ? result.failed : 0;
      }, function () {
        if (state.closed) return;
        state.resolveFailed = srcs.length;
      }).then(function () {
        if (state.closed) return;
        state.resolving = false;
        render();
      });
    }
  }

  return { open: open };
})();
