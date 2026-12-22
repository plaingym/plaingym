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
 *
 * It hides a member photo that fails to load (`img[data-avatar-photo]`, drawn over the member's initials by
 * `leaderboard.page.ts`), one that failed before the script ran included, so the initials show. The page's policy
 * allows no inline handlers.
 *
 * It makes a board fit a wall screen (at least 1024 px wide and in landscape), where nobody scrolls; a phone or an
 * upright tablet scrolls as usual:
 *
 * * on a screen shorter than a 1080p TV it marks the page `data-short-screen`, under which the boards draw tighter;
 * * when the rows of a board (`[data-page-rows]`) still don't fit, it shows them a page at a time, as many rows as
 *   fit, turning the page every 10 seconds (not while paused) and saying which page shows (`[data-page-note]`). A
 *   row on another page is marked `data-paged-out`, which takes it off the screen but leaves it to screen readers.
 *   A page too tall even with one row is left whole, to run past the bottom.
 *
 * It also moves the Race board, where the region holds one (`[data-race]`, drawn by `leaderboard.race.ts`):
 *
 * * on load and every 5 minutes while the page is visible and not paused, replays the week: each bar grows day by day
 *   from Monday to its check-ins today, with the day being drawn marked; a read during a replay carries it on in the
 *   new board;
 * * when a read changes the order, slides each row that changed places from where it was. Rows are matched by
 *   `data-move-key`, and rows with the same key by their check-ins through the week;
 * * moves nothing while the device asks for reduced motion (`prefers-reduced-motion`).
 */
export const displayRefreshBrowserScript = String.raw`// SPDX-License-Identifier: AGPL-3.0-only
(() => {
  const root = document.querySelector('[data-display-refresh]');
  if (!root) return;
  // A photo that can't be read leaves the initials drawn under it. A load error doesn't bubble, so it is caught on the
  // way down; a photo may also have failed before this script ran.
  const photos = 'img[data-avatar-photo]';
  root.addEventListener('error', event => { if (event.target.matches?.(photos)) event.target.hidden = true; }, true);
  for (const photo of root.querySelectorAll(photos)) if (photo.complete && !photo.naturalWidth) photo.hidden = true;
  const toggle = root.querySelector('[data-refresh-toggle]'), note = root.querySelector('[data-refresh-note]');
  const region = () => root.querySelector('[data-refresh-region]');
  const message = key => root.querySelector('[data-message="' + key + '"]')?.textContent || '';
  const url = root.dataset.refreshUrl;
  const seconds = Number(root.dataset.refreshSeconds);
  const interval = (Number.isFinite(seconds) && seconds >= 1 ? seconds : 60) * 1000;
  if (!url) return;

  let timer = null, due = 0, reading = false, paused = false, stopped = false;

  // A board on a wall screen: the pages of rows as [from, to), and the one shown.
  const pageEvery = 10000;
  let pages = [], pageAt = 0, turns = null;
  const wall = () => Boolean(window.matchMedia?.('(min-width: 1024px) and (orientation: landscape)').matches);
  const fits = () => document.documentElement.scrollHeight <= document.documentElement.clientHeight;
  const rows = () => [...region()?.querySelectorAll('[data-page-rows] > li') ?? []];
  const pageNote = () => root.querySelector('[data-page-note]');
  const showRows = (all, from, to) => all.forEach((row, index) => row.toggleAttribute('data-paged-out', index < from || index >= to));
  const showPage = () => {
    showRows(rows(), ...pages[pageAt]);
    const note = pageNote();
    if (note) note.textContent = (pageAt + 1) + ' / ' + pages.length;
  };
  // Lays the rows out again: after a read, a resize or the fonts arriving. The page shown stays where it can.
  const paginate = () => {
    if (stopped) return;
    const all = rows(), note = pageNote();
    showRows(all, 0, all.length);
    all[0]?.parentElement.removeAttribute('data-paged');
    all[0]?.parentElement.removeAttribute('data-stacked');
    if (note) note.hidden = true;
    root.toggleAttribute('data-short-screen', wall() && window.innerHeight < 1000);
    pages = [];
    let paging = wall() && all.length > 1 && !fits();
    if (paging) {
      // The paged layout with one row: if even that doesn't fit, something else is too tall and pages wouldn't help.
      all[0].parentElement.setAttribute('data-paged', '');
      if (note) { note.hidden = false; note.textContent = '1 / 1'; }
      showRows(all, 0, 1);
      paging = fits();
      if (!paging) {
        showRows(all, 0, all.length);
        all[0].parentElement.removeAttribute('data-paged');
        if (note) note.hidden = true;
      }
    }
    if (paging) {
      for (let from = 0; from < all.length;) {
        let to = from + 1;
        showRows(all, from, to);
        while (to < all.length) {
          showRows(all, from, to + 1);
          if (!fits()) break;
          to++;
        }
        pages.push([from, to]);
        from = to;
      }
      pageAt = Math.min(pageAt, pages.length - 1);
      showPage();
      // Every row on one page is no paging: the tighter layout already made room.
      if (note && pages.length < 2) note.hidden = true;
      // Every row fits only in row order: two columns that each stack on their own row heights read down instead.
      // Only a list of paged columns (data-stackable) has a stacked layout to try.
      if (pages.length < 2 && all[0].parentElement.hasAttribute('data-stackable')) {
        const list = all[0].parentElement;
        list.removeAttribute('data-paged');
        list.setAttribute('data-stacked', '');
        showRows(all, 0, all.length);
        if (!fits()) { list.removeAttribute('data-stacked'); list.setAttribute('data-paged', ''); }
      }
    }
    if (pages.length < 2) { clearInterval(turns); turns = null; return; }
    turns ??= setInterval(() => {
      if (paused || stopped || document.hidden || pages.length < 2) return;
      pageAt = (pageAt + 1) % pages.length;
      showPage();
    }, pageEvery);
  };

  // The Race board's motion. A replay started at 'replaying' (0 while none runs) draws one day every 'dayMs'.
  const dayMs = 700, replayEvery = 300000, slideMs = 900;
  let replaying = 0, frame = 0, replays = null;
  const still = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  const totals = row => (row.dataset.raceTotals || '').split(',').map(Number);
  const share = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 2 });
  // Draws the race as it stands in the replay, as the server drew it once the replay is over; true while it goes on.
  const draw = () => {
    const race = region()?.querySelector('[data-race]');
    if (!race) return false;
    const elapsed = still() ? Infinity : Date.now() - replaying;
    const days = Number(race.dataset.raceDays), most = Number(race.dataset.raceMost);
    const day = Math.min(Math.floor(elapsed / dayMs), days - 1);
    const part = Math.min(elapsed / dayMs - day, 1), eased = part * part * (3 - 2 * part);
    for (const row of race.querySelectorAll('[data-race-totals]')) {
      const sums = totals(row), from = day ? sums[day - 1] : 0, count = from + (sums[day] - from) * eased;
      row.querySelector('[data-race-bar]').setAttribute('width', share.format(count / most));
    }
    for (const label of race.querySelectorAll('[data-race-day]')) label.toggleAttribute('data-race-current', Number(label.dataset.raceDay) === day);
    return elapsed < days * dayMs;
  };
  const tick = () => {
    if (draw()) frame = requestAnimationFrame(tick); else replaying = 0;
  };
  const replay = () => {
    if (stopped || paused || document.hidden || still() || !region()?.querySelector('[data-race]')) return;
    cancelAnimationFrame(frame);
    replaying = Date.now(); tick();
  };
  // Each row that can move, with its place in the order and how far down its list it sits.
  const spots = scope => [...scope.querySelectorAll('[data-move-key]')].map((row, index) => ({ row, index, key: row.dataset.moveKey,
    totals: totals(row), out: row.hasAttribute('data-paged-out'),
    top: row.getBoundingClientRect().top - row.parentElement.getBoundingClientRect().top }));
  // How unlike two rows' weeks are, to tell apart members the board shows alike.
  const apart = (a, b) => a.totals.reduce((sum, count, day) => sum + Math.abs(count - (b.totals[day] ?? count)), 0);
  const slide = (before, after) => {
    for (const now of after) {
      let was = null;
      for (const old of before) if (!old.taken && old.key === now.key && (!was || apart(old, now) < apart(was, now))) was = old;
      if (!was) continue;
      was.taken = true;
      const by = was.top - now.top;
      if (was.index === now.index || !by || !now.row.animate || was.out || now.out) continue;
      // A row moving up passes over the ones moving down.
      const zIndex = by > 0 ? 1 : 0;
      now.row.animate([{ transform: 'translateY(' + by + 'px)', zIndex }, { transform: 'translateY(0)', zIndex }],
        { duration: slideMs, easing: 'ease-in-out' });
    }
  };
  const swap = (current, next) => {
    const before = still() ? [] : spots(current);
    current.replaceWith(next);
    paginate();
    // A replay under way carries on in the new board.
    if (replaying) draw();
    if (before.length) slide(before, spots(next));
  };

  const schedule = delay => {
    clearTimeout(timer); timer = null;
    due = Date.now() + delay;
    if (!stopped && !paused && !document.hidden) timer = setTimeout(read, delay);
  };
  const stop = () => {
    stopped = true; clearTimeout(timer); timer = null;
    clearInterval(replays); cancelAnimationFrame(frame); replaying = 0;
    clearInterval(turns);
    region()?.remove();
    if (pageNote()) pageNote().hidden = true;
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
      if (next && current && !stopped && !paused) swap(current, document.importNode(next, true));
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
  paginate();
  window.addEventListener('resize', paginate);
  document.fonts?.ready.then(paginate);
  schedule(interval);
  replays = setInterval(replay, replayEvery);
  replay();
})();
`;
