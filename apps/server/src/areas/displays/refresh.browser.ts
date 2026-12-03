// SPDX-License-Identifier: AGPL-3.0-only

/** The script of a display page that refreshes itself, served from the app so the page keeps its strict policy. */
export const displayRefreshScriptPath = '/public/displays/refresh.js';

/**
 * Plain browser JavaScript for a display page that keeps itself current (the leaderboard), with no build step and no
 * hydration. It finds the page's `[data-display-refresh]` and:
 *
 * * every `data-refresh-seconds` while the page is visible and not paused, reads the page again (`data-refresh-url`)
 *   without cookies and swaps its `[data-refresh-region]` for the new one, without reloading the document; a hidden
 *   page reads nothing, and reads when it comes back into view once its time is due;
 * * shows **Pause updates** / **Resume updates** (`[data-refresh-toggle]`): Pause stops the reads, Resume reads at
 *   once and goes on;
 * * on a 404 (the display link was replaced or removed, or the page turned off) removes the region, says the page is
 *   no longer available and reads no more, so a screen left on an old link never adds to its address's count of
 *   wrong links;
 * * on a 429 waits as long as `Retry-After` says before the next read;
 * * on a network error or any other failed answer keeps what it shows and tries again at the next interval.
 */
export const displayRefreshBrowserScript = String.raw`// SPDX-License-Identifier: AGPL-3.0-only
(() => {
  const root = document.querySelector('[data-display-refresh]');
  if (!root) return;
  const toggle = root.querySelector('[data-refresh-toggle]'), note = root.querySelector('[data-refresh-note]');
  const region = () => root.querySelector('[data-refresh-region]');
  const message = key => root.querySelector('[data-message="' + key + '"]')?.textContent || '';
  const url = root.dataset.refreshUrl;
  const seconds = Number(root.dataset.refreshSeconds);
  const interval = (Number.isFinite(seconds) && seconds >= 1 ? seconds : 60) * 1000;
  if (!url) return;

  let timer = null, due = 0, reading = false, paused = false, stopped = false;
  const schedule = delay => {
    clearTimeout(timer); timer = null;
    due = Date.now() + delay;
    if (!stopped && !paused && !document.hidden) timer = setTimeout(read, delay);
  };
  const stop = () => {
    stopped = true; clearTimeout(timer); timer = null;
    region()?.remove();
    if (toggle) toggle.hidden = true;
    if (note) { note.textContent = message('gone'); note.hidden = false; }
  };
  const read = async () => {
    if (stopped || paused || reading || document.hidden) return;
    reading = true;
    let wait = interval;
    try {
      const response = await fetch(url, { cache: 'no-store', credentials: 'omit', headers: { Accept: 'text/html' } });
      if (response.status === 404) { stop(); return; }
      if (response.status === 429) {
        const after = Number(response.headers.get('Retry-After'));
        if (Number.isFinite(after) && after > 0) wait = Math.ceil(after) * 1000;
        return;
      }
      if (!response.ok) return;
      const next = new DOMParser().parseFromString(await response.text(), 'text/html').querySelector('[data-refresh-region]');
      const current = region();
      // A read already under way when Pause was pressed leaves the board as the screen's reader sees it.
      if (next && current && !stopped && !paused) current.replaceWith(document.importNode(next, true));
    } catch {
      // Offline or refused: the screen keeps what it shows and tries again at the next interval.
    } finally {
      reading = false;
      if (!stopped) schedule(wait);
    }
  };

  const label = () => { if (toggle) toggle.textContent = message(paused ? 'resume' : 'pause'); };
  if (toggle) {
    label(); toggle.hidden = false;
    toggle.addEventListener('click', () => {
      if (stopped) return;
      paused = !paused; label();
      if (paused) { clearTimeout(timer); timer = null; } else read();
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { clearTimeout(timer); timer = null; return; }
    if (!stopped && !paused && !reading) schedule(Math.max(0, due - Date.now()));
  });
  schedule(interval);
})();
`;
