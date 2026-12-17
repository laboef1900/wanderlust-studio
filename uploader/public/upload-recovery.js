/* Shared inline file transport. Files and receipt identities live only in this page. */
(function (root) {
  'use strict';
  const active = new Set();
  root.addEventListener('beforeunload', (event) => {
    if (!active.size) return;
    event.preventDefault();
    event.returnValue = '';
  });

  function run(options) {
    const { file, fields, ownerId, recovery, status, button, onUnauthed, keyboard } = options;
    const copy = options.copy || root.EditorCopy[document.documentElement.lang === 'de' ? 'de' : 'en'];
    if (!ownerId || !recovery.canAdopt(ownerId)) {
      status.textContent = copy.uploadOwnerChanged;
      return Promise.resolve(null);
    }
    button.disabled = true;
    const controls = document.createElement('div');
    controls.className = 'form-actions';
    const check = document.createElement('button');
    check.type = 'button'; check.className = 'btn-secondary'; check.hidden = true;
    const note = document.createElement('p');
    note.className = 'muted'; note.textContent = copy.uploadLimit;
    status.after(controls, note);
    controls.append(check);
    let finish;
    let ended = false;
    let checkingOwner = false;
    const promise = new Promise((resolve) => { finish = resolve; });
    const client = root.MediaApi.makeClient({ onUnauthed });
    const attempt = root.MediaApi.createUploadAttempt(client, file, fields, ownerId, {
      ownerEpoch: recovery.ownerEpoch,
      canAdopt: (id) => recovery.canAdopt(id),
      onPause: () => recovery.observeOwner(null),
      onChange: paint,
    });
    active.add(attempt);
    function end(result) {
      if (ended) return;
      ended = true;
      active.delete(attempt);
      controls.remove(); note.remove(); button.disabled = false;
      finish(result);
    }
    function paint(item) {
      // A receipt probe and the enclosing send can both publish the same
      // outcome. Hiding an already focused retry even briefly blurs it.
      check.hidden = item.state !== 'unknown' && item.state !== 'retryable';
      check.disabled = checkingOwner || item.state === 'checking' || item.state === 'uploading';
      if (item.state === 'done') { end(item.result); return; }
      if (item.state === 'gone') { status.textContent = copy.uploadGone; end(null); return; }
      if (item.state === 'rejected') {
        // The server refused the file itself; sending it again can never succeed.
        status.textContent = item.error === 'too_large'
          ? copy.uploadRejectedTooLarge.replace('{max}', root.MediaApi.formatBytes(root.MediaApi.MAX_UPLOAD_BYTES))
          : copy.uploadRejectedUnreadable;
        end(null); return;
      }
      if (item.state === 'failed' || item.state === 'needs-auth') {
        status.textContent = item.state === 'needs-auth' ? copy.uploadNeedsAuth : root.MediaApi.queueState(item);
        end(null); return;
      }
      status.textContent = item.state === 'uploading' ? copy.uploadSending
        : item.state === 'checking' ? copy.uploadChecking
        : item.state === 'retryable' ? copy.uploadRetryable : copy.uploadUnknown;
      if (item.originalRetained) status.textContent += ' ' + copy.uploadRetained;
      if (item.reason === 'recovery_required' || item.reason === 'queue_full') status.textContent += ' ' + copy.uploadRecoveryRequired;
      if (!check.hidden) {
        check.textContent = item.state === 'retryable' ? copy.uploadRetry : copy.uploadCheckAgain;
        if (!checkingOwner) keyboard?.handoff(check);
      }
    }
    check.addEventListener('click', async () => {
      if (checkingOwner) return;
      keyboard?.claim(check);
      checkingOwner = true; check.disabled = true;
      const epoch = recovery.ownerEpoch();
      try {
        const me = await client.me();
        if (!recovery.resumeOwner(me.userId, epoch)) { status.textContent = copy.uploadOwnerChanged; return; }
        if (attempt.snapshot().state === 'retryable') await attempt.send();
        else await attempt.check();
      } catch (error) {
        if (error.status === 401 || error.code === 'owner_changed') recovery.observeOwner(null);
        status.textContent = copy.uploadUnknown;
      } finally {
        checkingOwner = false; check.disabled = false;
        // A finished transfer continues into placement with this claim.
        if (!ended) keyboard?.handoff(check);
      }
    });
    void attempt.send();
    return promise;
  }
  root.UploadRecovery = { run };
})(window);
