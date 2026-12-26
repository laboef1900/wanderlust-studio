// Render only versions received from an admin settings read or successful save.
// A late acknowledgement must not hide a newer reminder.
window.PrivacyReview = {
  show(version, copy) {
    const notice = document.getElementById('privacyReview');
    const link = document.createElement('a');
    link.href = '/admin/about.html?key=privacy';
    link.textContent = copy.pagesPrivacyReview;
    const done = document.createElement('button');
    done.type = 'button';
    done.className = 'btn-secondary btn-sm';
    done.textContent = copy.pagesPrivacyDone;
    const error = document.createElement('span');
    done.addEventListener('click', async () => {
      done.disabled = true;
      error.textContent = '';
      try {
        const response = await fetch('/settings', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ acknowledgePrivacyReview: version }),
        });
        if (!done.isConnected) return;
        if (response.ok) {
          notice.hidden = true;
          notice.replaceChildren();
        } else error.textContent = copy.pagesPrivacyRetry;
      } catch {
        error.textContent = copy.pagesPrivacyRetry;
      } finally { done.disabled = false; }
    });
    notice.replaceChildren(link, done, error);
    notice.hidden = false;
  },
};
