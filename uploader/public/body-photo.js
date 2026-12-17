// Upload acceptance belongs to the file. Permission to insert it belongs to
// the manuscript and selection that started the action, including receipt reads.
window.BodyPhoto = (function () {
  function samePosition(a, b) { return a.line === b.line && a.ch === b.ch; }

  // A second action (e.g. Save) can take focus and then lose it to <body>
  // while disabled. Only the most recent action may reclaim the keyboard.
  function placementFocus() {
    let restore;
    function release() {
      document.removeEventListener('focusin', release, true);
      restore = null;
    }
    function claim(action) {
      restore = AdminFocus.hold(action);
      document.addEventListener('focusin', release, true);
    }
    function handoff(target) {
      const held = restore;
      release();
      held?.(target);
    }
    function returnToWriting(action) {
      return !!restore && (document.activeElement === action || document.activeElement === document.body);
    }
    return { claim, handoff, returnToWriting, release };
  }

  async function upload({ cm, fileInput, altInput, button, status, prefix, recovery, copy, onUnauthed, insert, focus }) {
    let file = fileInput.files[0];
    if (!file) { status.textContent = copy.uploadPickFile; return false; }
    const filename = file.name;
    const ownerId = recovery.ownerId();
    const alt = altInput.value;
    const keyboard = placementFocus();
    let photo;

    async function place(initial) {
      const ranges = cm.listSelections();
      let changed = false;
      const invalidate = () => { changed = true; };
      cm.on('change', invalidate);
      cm.on('swapDoc', invalidate);
      try {
        if (initial) {
          const name = filename.replace(/\.[^.]+$/, '').replace(/[^a-z0-9-]/gi, '-').toLowerCase();
          const result = await UploadRecovery.run({ file, fields: { key: prefix + name, alt }, ownerId,
            recovery, status, button, copy, onUnauthed, keyboard });
          if (!result || !recovery.canAdopt(ownerId)) return false;
          photo = result;
          // The transport is finished, but the author may still need to place
          // this photo. Don't consume a different file or newer description.
          button.disabled = true;
          if (fileInput.files[0] === file) {
            fileInput.value = '';
            if (altInput.value === alt) altInput.value = '';
          }
          file = null;
          status.textContent = '';
        }
        // A manual receipt check can itself follow a validated sign-in. Fence
        // any further wait (Story's gallery analysis) from this point on.
        const epoch = recovery.ownerEpoch();
        function current() {
          if (changed || !recovery.canAdopt(ownerId) || recovery.ownerEpoch() !== epoch) return false;
          const now = cm.listSelections();
          return ranges.length === 1 && now.length === 1 && samePosition(ranges[0].anchor, now[0].anchor)
            && samePosition(ranges[0].head, now[0].head);
        }
        return current() && await insert(photo, alt, current);
      } finally {
        cm.off('change', invalidate);
        cm.off('swapDoc', invalidate);
      }
    }

    keyboard.claim(button);
    try {
      if (await place(true)) return keyboard.returnToWriting(button);
      if (!photo) { keyboard.handoff(button); return false; }
      // Other tools can replace the shared status. Keep this one decision
      // beside it and never turn an insertion retry into another upload.
      const offer = document.createElement('div');
      offer.className = 'manuscript-tools__status manuscript-photo__actions';
      const message = document.createElement('span');
      message.setAttribute('role', 'status');
      const apply = document.createElement('button');
      const dismiss = document.createElement('button');
      apply.type = dismiss.type = 'button';
      apply.className = dismiss.className = 'btn-secondary';
      apply.textContent = copy.uploadInsert;
      dismiss.textContent = copy.uploadDismiss;
      offer.append(message, apply, dismiss);
      status.after(offer);
      const instruction = copy.uploadChoosePosition.replace('{file}', () => filename);
      message.textContent = instruction;
      keyboard.handoff(apply);
      try {
        return await new Promise((resolve, reject) => {
          dismiss.addEventListener('click', () => { focus(); resolve(false); });
          apply.addEventListener('click', async () => {
            if (!recovery.canAdopt(ownerId)) { message.textContent = copy.uploadOwnerChanged; return; }
            const ranges = cm.listSelections();
            if (ranges.length !== 1 || !samePosition(ranges[0].anchor, ranges[0].head)) {
              message.textContent = copy.uploadCaretRequired;
              focus();
              return;
            }
            keyboard.claim(apply);
            apply.disabled = dismiss.disabled = true;
            try {
              if (await place(false)) { resolve(keyboard.returnToWriting(apply)); return; }
              message.textContent = instruction;
              apply.disabled = dismiss.disabled = false;
              keyboard.handoff(apply);
            } catch (error) { reject(error); }
          });
        });
      } finally { offer.remove(); }
    } finally {
      keyboard.release();
      button.disabled = false;
    }
  }
  return { upload };
})();
