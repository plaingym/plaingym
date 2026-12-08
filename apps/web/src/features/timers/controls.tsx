// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useRef, useState } from 'react';
import { roundTimerResponseSchema, type RoundTimer, type TimerRunAction } from '@plaingym/shared/contracts';
import { timerElapsedMs, timerPhaseAt, type TimerRunState } from '@plaingym/shared/timer-phase';
import { api, reasonsIn } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { parseResponse } from '../../lib/response.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { cn } from '../../lib/utils.js';
import { formatClock } from './clock.js';

const text = (key: string, values?: Record<string, string>) => t('timers/settings:' + key, values);
const showcaseReason = 'demo_showcase_read_only';

/** The run a local countdown holds after `action` at `now`, for a demo that refuses to write one. */
function localRun(timer: RoundTimer, run: TimerRunState, action: TimerRunAction, now: number): TimerRunState {
  switch (action) {
    case 'start': return { status: 'running', startedAt: now, elapsedMs: 0 };
    case 'pause': return { status: 'paused', startedAt: null, elapsedMs: timerElapsedMs(timer, run, now) };
    case 'resume': return { status: 'running', startedAt: now, elapsedMs: run.elapsedMs };
    case 'reset': return { status: 'idle', startedAt: null, elapsedMs: 0 };
  }
}

export interface TimerControlsProps {
  readonly timer: RoundTimer;
  /** Milliseconds to add to this browser's clock to get the server's, from the quickest of the recent reads (`sampleClock`). */
  readonly clockOffset: number;
  /** The timer as the server answered a run action. */
  readonly onChanged: (timer: RoundTimer) => void;
  /**
   * The run moved on elsewhere: read the timers again. Tells whether they were, as a read can be refused or have to wait,
   * and tells again once a later read works.
   */
  readonly onStale: (tell: (reloaded: boolean) => void) => void;
}

/**
 * One timer's live control panel: the phase and seconds left from `timerPhaseAt` over the shared run (refreshed by the
 * parent's reads), and Start, Pause, Resume and Reset as large buttons. Where the server refuses writes as read-only
 * (the shared demo), the countdown runs in this browser only and says so.
 */
export function TimerControls({ timer, clockOffset, onChanged, onStale }: TimerControlsProps) {
  const [now, setNow] = useState(() => Date.now());
  const [local, setLocal] = useState<TimerRunState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'runConflict' | 'conflictNotReloaded' | 'runNotReady' | 'runError' | null>(null);
  /** Counts the presses, so a read asked for by an earlier one says nothing about a later one. */
  const latest = useRef(0);
  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(interval);
  }, []);
  const run: TimerRunState = local ?? timer.run;
  const phase = timerPhaseAt(timer, run, now + (local ? 0 : clockOffset));
  const finished = phase.phase === 'finished';
  async function act(action: TimerRunAction) {
    const turn = ++latest.current;
    setError(null);
    if (local) { setLocal(localRun(timer, local, action, Date.now())); return; }
    setBusy(true);
    try {
      const result = await api.POST('/api/timers/{id}/run', { params: { path: { id: timer.id } }, body: { action, runRevision: timer.run.revision } });
      if (result.response.ok) { onChanged(parseResponse(roundTimerResponseSchema, result.data).data); return; }
      if (result.response.status === 403 && reasonsIn(result.error).includes(showcaseReason)) {
        setLocal(localRun(timer, timer.run, action, Date.now()));
        return;
      }
      if (result.response.status === 409) {
        // `run_state` is the server not yet counting the run as this screen does, such as a Start just before the end.
        const notReady = reasonsIn(result.error).includes('run_state');
        if (notReady) setError('runNotReady');
        // The message of a conflict waits for the read, which it tells of; the buttons don't, and a later press drops it.
        onStale((reloaded) => { if (!notReady && turn === latest.current) setError(reloaded ? 'runConflict' : 'conflictNotReloaded'); });
        return;
      }
      throw new Error();
    } catch { setError('runError'); }
    finally { setBusy(false); }
  }
  // A finished run starts again from the top, also one that was paused at its end.
  const mainAction = finished || run.status === 'idle' ? 'start' : run.status === 'running' ? 'pause' : 'resume';
  const label = phase.phase === 'round' ? text('phaseRound', { round: String(phase.round), rounds: String(timer.rounds) })
    : phase.phase === 'rest' ? text('phaseRest', { round: String(phase.round) }) : text('phase_' + phase.phase);
  return <div className="space-y-3 rounded-lg border p-3">
    <div className={cn('rounded-md px-3 py-4 text-center', phase.warning ? 'bg-warning/20' : 'bg-muted')}>
      <p className="text-lg font-semibold">{label}{phase.paused && <span className="text-muted-foreground"> · {text('phase_paused')}</span>}</p>
      <p className="text-6xl font-bold tabular-nums" aria-label={text('secondsLeftLabel', { time: formatClock(phase.secondsLeft) })}>{formatClock(phase.secondsLeft)}</p>
      {phase.warning && <p className="text-sm font-medium">{text('warning')}</p>}
    </div>
    <div className="grid grid-cols-2 gap-2">
      <Button className="min-h-14 text-lg" disabled={busy} onClick={() => void act(mainAction)}>{text(mainAction)}</Button>
      <Button className="min-h-14 text-lg" variant="outline" disabled={busy || run.status === 'idle'} onClick={() => void act('reset')}>{text('reset')}</Button>
    </div>
    {local && <Alert>{text('localNote')}</Alert>}
    {error && <Alert variant="error">{text(error)}</Alert>}
  </div>;
}
