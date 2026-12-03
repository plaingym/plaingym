// SPDX-License-Identifier: AGPL-3.0-only
/** The reason the demo showcase's read-only refusal carries (`demo/guard.ts`). */
export const showcaseReadOnlyReason = 'demo_showcase_read_only';

/** How often a visible screen reads the timer's state, in milliseconds. */
export const timerPollIntervalMs = 1000;
/** How often the screen redraws its countdown, in milliseconds. */
export const timerRenderIntervalMs = 200;
/** How often a screen under the display link checks that its link still opens it, in milliseconds. */
export const timerLinkCheckIntervalMs = 60_000;

/**
 * The phase arithmetic of `@plaingym/shared/timer-phase` as plain browser JavaScript: `timerTotalSeconds`,
 * `timerElapsedMs` and `timerPhaseAt` under the names `totalSeconds`, `elapsedAt` and `phaseAt`. The script can't
 * import the shared module, so it carries this copy; `screen.browser.test.ts` checks it gives the same phase as the
 * shared one over every kind of timer and moment.
 */
export const timerPhaseSource = String.raw`
  const totalSeconds = timer => timer.prepSeconds + timer.rounds * timer.roundSeconds + (timer.rounds - 1) * timer.restSeconds;
  const instantMs = value => typeof value === 'number' ? value : Date.parse(value);
  const elapsedAt = (timer, run, nowMs) => {
    if (run.status === 'idle') return 0;
    const since = run.status === 'running' && run.startedAt !== null ? Math.max(0, nowMs - instantMs(run.startedAt)) : 0;
    const elapsed = run.elapsedMs + (Number.isFinite(since) ? since : 0);
    return Math.min(Math.max(0, elapsed), totalSeconds(timer) * 1000);
  };
  const shownSeconds = ms => Math.ceil(ms / 1000);
  const phaseAt = (timer, run, nowMs) => {
    const total = totalSeconds(timer), paused = run.status === 'paused';
    if (run.status === 'idle') return { phase: 'idle', round: null, secondsLeft: total, warning: false, paused: false, elapsedMs: 0, totalSeconds: total };
    const elapsedMs = elapsedAt(timer, run, nowMs);
    const extra = { paused, elapsedMs, totalSeconds: total };
    let offset = elapsedMs;
    const prepMs = timer.prepSeconds * 1000, roundMs = timer.roundSeconds * 1000, restMs = timer.restSeconds * 1000;
    if (offset < prepMs) return Object.assign({ phase: 'get_ready', round: null, secondsLeft: shownSeconds(prepMs - offset), warning: false }, extra);
    offset -= prepMs;
    for (let round = 1; round <= timer.rounds; round++) {
      if (offset < roundMs) {
        const left = roundMs - offset;
        return Object.assign({ phase: 'round', round, secondsLeft: shownSeconds(left), warning: timer.warningSeconds > 0 && left <= timer.warningSeconds * 1000 }, extra);
      }
      offset -= roundMs;
      if (round === timer.rounds) break;
      if (offset < restMs) return Object.assign({ phase: 'rest', round, secondsLeft: shownSeconds(restMs - offset), warning: false }, extra);
      offset -= restMs;
    }
    return Object.assign({ phase: 'finished', round: null, secondsLeft: 0, warning: false }, extra);
  };
`;

/**
 * Plain browser JavaScript for every timer screen (`/timer/{key}` and the display link's timer page), served from
 * the app under the strict policy. No hydration: it finds the page's `[data-timer-screen]` and:
 *
 * * reads the state (`data-state-url`) each second while the page is visible, and corrects its clock by the
 *   server's time, keeping the offset of the quickest of the last reads, so a device clock that is off doesn't move
 *   the countdown;
 * * redraws the phase, the countdown and the next step five times a second;
 * * plays Web Audio beeps only after the first tap anywhere (three short at the warning, a long tone at each round's
 *   start and end, which is also the end of the get-ready countdown), never on a page that just opened or came back;
 * * holds a screen wake lock where the browser has one, and offers full screen where it can;
 * * on a screen with controls (`data-run-url`), shows Start, Pause, Resume or Reset as the run allows and posts the
 *   action with the run revision it saw, without cookies: the display link in the path is the only credential. A
 *   conflict reads the state again; the demo showcase's read-only refusal switches the screen to running the
 *   countdown in this browser only, with a note saying so;
 * * on a screen with controls, which reads the timer's own state rather than through the display link, reads its
 *   own page (the run path without `/run`) once a minute while visible, so a screen left on a replaced or removed
 *   link learns it on its next check: a 404 there, with the timer still there, says the page is no longer available
 *   and stops every read; a 429 waits as long as `Retry-After` says; a failure tries again at the next check.
 */
export const timerScreenBrowserScript = String.raw`// SPDX-License-Identifier: AGPL-3.0-only
(() => {
  const root = document.querySelector('[data-timer-screen]');
  if (!root) return;
  const find = selector => root.querySelector(selector);
  const label = find('[data-timer-label]'), clock = find('[data-timer-clock]'), detail = find('[data-timer-detail]');
  const pausedBadge = find('[data-timer-paused]'), note = find('[data-timer-note]');
  const soundButton = find('[data-timer-sound]'), fullButton = find('[data-timer-fullscreen]');
  const buttons = Array.from(root.querySelectorAll('[data-action]'));
  const stateUrl = root.dataset.stateUrl, runUrl = root.dataset.runUrl;
  const message = (key, values) => {
    let text = root.querySelector('[data-message="' + key + '"]')?.textContent || '';
    for (const name of Object.keys(values || {})) text = text.split('{' + name + '}').join(String(values[name]));
    return text;
  };
  ${timerPhaseSource}
  const pad = value => String(value).padStart(2, '0');
  const clockText = seconds => {
    const whole = Math.max(0, Math.floor(seconds)), h = Math.floor(whole / 3600), m = Math.floor((whole % 3600) / 60), s = whole % 60;
    return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : m + ':' + pad(s);
  };

  let state = null, local = false, stopped = false;
  // The server's time minus this device's, from the read with the shortest round trip of the last ten.
  let samples = [], offset = 0;
  const now = () => Date.now() + offset;
  const sample = (serverTime, sentAt, receivedAt) => {
    const server = Date.parse(serverTime);
    if (!Number.isFinite(server)) return;
    samples = samples.concat([{ offset: server - (sentAt + receivedAt) / 2, trip: receivedAt - sentAt }]).slice(-10);
    offset = samples.reduce((best, next) => next.trip <= best.trip ? next : best).offset;
  };
  // A read that left before a newer run arrived (from this screen's own action) never takes the screen back.
  const adopt = next => { if (!state || next.run.revision >= state.run.revision) state = next; };

  let noteTimer = null, sticky = false;
  const say = (key, keep) => {
    if (sticky) return;
    clearTimeout(noteTimer);
    note.textContent = message(key); note.hidden = false; sticky = Boolean(keep);
    if (!keep) noteTimer = setTimeout(() => { note.hidden = true; }, 8000);
  };
  const unsay = key => { if (!sticky && note.textContent === message(key)) note.hidden = true; };

  // Sound: nothing is made, and nothing plays, until the first tap.
  const AudioContextType = window.AudioContext || window.webkitAudioContext;
  let audio = null;
  const enableSound = () => {
    if (!AudioContextType) return;
    try { audio = audio || new AudioContextType(); audio.resume?.()?.catch?.(() => {}); } catch { audio = null; }
    soundButton.hidden = true;
  };
  if (AudioContextType) soundButton.hidden = false;
  document.addEventListener('pointerdown', enableSound, { once: true });
  document.addEventListener('click', enableSound, { once: true });
  soundButton.addEventListener('click', enableSound);
  const tone = (at, seconds, frequency) => {
    const oscillator = audio.createOscillator(), gain = audio.createGain();
    oscillator.type = 'sine'; oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.6, at + 0.02);
    gain.gain.setValueAtTime(0.6, at + seconds - 0.05);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + seconds);
    oscillator.connect(gain); gain.connect(audio.destination);
    oscillator.start(at); oscillator.stop(at + seconds + 0.05);
  };
  const play = kind => {
    if (!audio || audio.state === 'closed') return;
    const at = audio.currentTime + 0.02;
    if (kind === 'long') tone(at, 0.9, 660);
    else for (let i = 0; i < 3; i++) tone(at + i * 0.3, 0.15, 880);
  };
  // Tones follow what this screen saw change a moment ago: a page that just opened, came back into view or was
  // paused stays quiet, and a hidden page, which reads nothing, plays nothing. A start seen a moment after it was
  // made (idle, then round 1 at once when there is no get-ready time) is round 1's start.
  let last = null;
  const sounds = (phase, at) => {
    if (document.hidden) { last = null; return; }
    const key = phase.phase + ':' + phase.round, running = state.run.status === 'running';
    const started = last && last.key === 'idle:null' && phase.phase === 'round' && phase.round === 1
      && phase.elapsedMs < state.prepSeconds * 1000 + 2000;
    if (last && running && (last.running || started) && at >= last.at && at - last.at < 2000) {
      if (key !== last.key && phase.phase !== 'idle' && phase.phase !== 'get_ready') play('long');
      else if (key === last.key && phase.warning && !last.warning) play('warning');
    }
    last = { key, warning: phase.warning, at, running };
  };

  // Wake lock, asked for again whenever the page comes back into view.
  let lock = null;
  const keepAwake = async () => {
    if (!navigator.wakeLock || lock || document.hidden) return;
    try {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener?.('release', () => { lock = null; });
    } catch { lock = null; }
  };

  // Full screen, where the browser offers it for a page.
  const page = document.documentElement;
  const enter = page.requestFullscreen || page.webkitRequestFullscreen;
  const leave = document.exitFullscreen || document.webkitExitFullscreen;
  const full = () => document.fullscreenElement || document.webkitFullscreenElement;
  if (enter && leave) {
    fullButton.hidden = false;
    const sync = () => { fullButton.textContent = message(full() ? 'exitFullScreen' : 'fullScreen'); };
    fullButton.addEventListener('click', () => {
      try { const result = full() ? leave.call(document) : enter.call(page); result?.catch?.(() => {}); } catch { /* refused */ }
    });
    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('webkitfullscreenchange', sync);
  }

  const setText = (element, text) => { if (element.textContent !== text) element.textContent = text; };
  const render = () => {
    if (!state) return;
    const at = now(), phase = phaseAt(state, state.run, at);
    root.dataset.phase = phase.phase;
    root.toggleAttribute('data-rest', phase.phase === 'rest');
    root.toggleAttribute('data-warning', phase.warning);
    root.toggleAttribute('data-paused', phase.paused);
    setText(label, phase.phase === 'round' ? message('round', { round: phase.round, rounds: state.rounds })
      : message(phase.phase === 'get_ready' ? 'getReady' : phase.phase));
    setText(clock, clockText(phase.phase === 'idle' ? state.roundSeconds : phase.secondsLeft));
    pausedBadge.hidden = !phase.paused;
    const summary = { rounds: state.rounds, round: clockText(state.roundSeconds), rest: clockText(state.restSeconds) };
    setText(detail, phase.phase === 'rest' ? message('restNext', { round: phase.round + 1, rounds: state.rounds })
      : message(state.restSeconds > 0 && state.rounds > 1 ? 'summaryRest' : 'summary', summary));
    sounds(phase, at);
    if (runUrl) {
      const status = state.run.status, finished = phase.phase === 'finished';
      const shown = { start: status === 'idle' || finished, pause: status === 'running' && !finished,
        resume: status === 'paused' && !finished, reset: status !== 'idle' };
      for (const button of buttons) button.hidden = !shown[button.dataset.action];
    }
  };

  // Reading the state: each second while visible, never while hidden, and never again once the timer is gone.
  let pollTimer = null, reading = false, failures = 0;
  const schedule = delay => {
    clearTimeout(pollTimer);
    if (!stopped && !local && !document.hidden) pollTimer = setTimeout(read, delay);
  };
  const read = async () => {
    if (stopped || reading) return;
    reading = true;
    let wait = ${timerPollIntervalMs};
    const sentAt = Date.now();
    try {
      const response = await fetch(stateUrl, { cache: 'no-store', credentials: 'omit', headers: { Accept: 'application/json' } });
      const receivedAt = Date.now();
      if (response.status === 404) { stopped = true; clearTimeout(linkTimer); sticky = false; say('gone', true); return; }
      if (response.status === 429) { wait = Math.max(1, Number(response.headers.get('Retry-After')) || 5) * 1000; return; }
      if (!response.ok) throw new Error('state');
      const body = await response.json();
      failures = 0; unsay('offline');
      sample(body.data.serverTime, sentAt, receivedAt);
      if (!local) adopt(body.data);
      render();
    } catch {
      failures += 1;
      if (failures >= 3) say('offline');
    } finally {
      reading = false;
      schedule(wait);
    }
  };
  // Not found under the display link is the timer, gone for every screen (the state read then says so), or else the
  // link: replaced or removed, so the screen stops reading at all.
  const linkGone = async () => {
    await read();
    if (!stopped) { stopped = true; clearTimeout(pollTimer); clearTimeout(linkTimer); sticky = false; say('linkGone', true); }
  };
  // Under the display link: the screen's own page, read once a minute while visible, which answers 404 once the link
  // no longer opens it.
  const pageUrl = runUrl ? runUrl.replace(/\/run$/, '') : null;
  let linkTimer = null, linkDue = 0, checking = false;
  const scheduleCheck = delay => {
    clearTimeout(linkTimer); linkTimer = null;
    linkDue = Date.now() + delay;
    if (pageUrl && !stopped && !local && !document.hidden) linkTimer = setTimeout(checkLink, delay);
  };
  const checkLink = async () => {
    if (stopped || local || checking || document.hidden) return;
    checking = true;
    let wait = ${timerLinkCheckIntervalMs}, gone = false;
    try {
      const response = await fetch(pageUrl, { cache: 'no-store', credentials: 'omit', headers: { Accept: 'text/html' } });
      if (response.status === 404) gone = true;
      else if (response.status === 429) {
        const after = Number(response.headers.get('Retry-After'));
        if (Number.isFinite(after) && after > 0) wait = Math.ceil(after) * 1000;
      }
      response.body?.cancel?.()?.catch?.(() => {});
    } catch {
      // Offline: the next check tries again.
    } finally {
      checking = false;
    }
    if (gone) await linkGone();
    if (!stopped) scheduleCheck(wait);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { clearTimeout(pollTimer); clearTimeout(linkTimer); return; }
    keepAwake(); schedule(0); scheduleCheck(Math.max(0, linkDue - Date.now()));
  });

  // Runs the countdown in this browser only, as the run would on the server.
  const runHere = action => {
    const at = now(), run = state.run, elapsed = elapsedAt(state, run, at);
    const finished = run.status !== 'idle' && elapsed >= totalSeconds(state) * 1000;
    let next = null;
    if (action === 'start' && (run.status === 'idle' || finished)) next = { status: 'running', startedAt: at, elapsedMs: 0 };
    else if (action === 'pause' && run.status === 'running') next = { status: 'paused', startedAt: null, elapsedMs: Math.max(run.elapsedMs, elapsed) };
    else if (action === 'resume' && run.status === 'paused') next = { status: 'running', startedAt: at, elapsedMs: run.elapsedMs };
    else if (action === 'reset') next = { status: 'idle', startedAt: null, elapsedMs: 0 };
    if (next) state = Object.assign({}, state, { run: Object.assign({ revision: run.revision }, next) });
  };
  let acting = false;
  const act = async action => {
    if (acting || !state || stopped) return;
    if (local) { runHere(action); render(); return; }
    acting = true;
    for (const button of buttons) button.disabled = true;
    try {
      const sentAt = Date.now();
      const response = await fetch(runUrl, { method: 'POST', cache: 'no-store', credentials: 'omit',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ action, runRevision: state.run.revision }) });
      const receivedAt = Date.now(), body = await response.json().catch(() => null);
      if (response.ok && body && body.data) { sample(body.data.serverTime, sentAt, receivedAt); adopt(body.data); unsay('conflict'); return; }
      const reasons = (body && body.error && body.error.details && body.error.details.reason) || [];
      if (response.status === 403 && reasons.includes(${JSON.stringify(showcaseReadOnlyReason)})) {
        local = true; clearTimeout(pollTimer); say('showcase', true); runHere(action); return;
      }
      // A stale revision means another screen acted; an action that doesn't apply to an unchanged run means only
      // that this screen's countdown ran ahead of the server's (a run just finishing): read again either way.
      if (response.status === 409) { if (!reasons.includes('run_state')) say('conflict'); acting = false; await read(); return; }
      if (response.status === 404) { acting = false; await linkGone(); return; }
      say('runFailed');
    } catch {
      say('runFailed');
    } finally {
      acting = false;
      for (const button of buttons) button.disabled = false;
      render();
    }
  };
  for (const button of buttons) button.addEventListener('click', () => { act(button.dataset.action); });

  try {
    const initial = JSON.parse(root.dataset.initial || 'null');
    if (initial) { const loaded = Date.now(); state = initial; samples = [{ offset: Date.parse(initial.serverTime) - loaded, trip: 60000 }]; offset = samples[0].offset; }
  } catch { state = null; }
  render();
  setInterval(render, ${timerRenderIntervalMs});
  keepAwake();
  read();
  scheduleCheck(${timerLinkCheckIntervalMs});
})();
`;
