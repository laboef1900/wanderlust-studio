export function enhanceFeed(feed: HTMLElement) {
  const controls = feed.querySelector<HTMLElement>('[data-feed-controls]');
  if (!controls || typeof IntersectionObserver === 'undefined') return;
  const button = controls.querySelector('button')!;
  const status = controls.querySelector<HTMLElement>('[role=status]')!;
  const batches = feed.querySelectorAll<HTMLElement>('[data-batch]');
  const saved = history.state?.storyBatches;
  let visible = Number.isInteger(saved) && saved > 0 ? Math.min(saved, batches.length) : 1;
  if (visible === batches.length) return;
  let added = 0;
  for (let i = 1; i < visible; i++) added += batches[i]!.querySelectorAll('a').length;

  function reveal(manual: boolean) {
    if (visible === batches.length) return;
    const batch = batches[visible++]!;
    batch.hidden = false;
    const links = batch.querySelectorAll('a');
    added += links.length;
    status.textContent = status.dataset.message!.replace('{count}', String(added));
    if (manual) links[0]?.focus();
    observer.unobserve(button);
    if (visible === batches.length) {
      button.hidden = true;
      observer.disconnect();
    } else {
      observer.observe(button);
    }
    history.replaceState({ ...history.state, storyBatches: visible }, '');
  }

  const observer = new IntersectionObserver(entries => {
    // Don't push the control or footer out from under a keyboard reader.
    const focused = document.activeElement;
    if (!entries.some(entry => entry.isIntersecting) || focused === button ||
        (focused && button.compareDocumentPosition(focused) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
    reveal(false);
  }, { rootMargin: '160px 0px' });
  button.addEventListener('click', () => reveal(true));
  observer.observe(button);
  controls.hidden = false;
  for (let index = visible; index < batches.length; index++) batches[index]!.hidden = true;
}
