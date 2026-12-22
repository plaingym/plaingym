// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import type { TimerState } from '@plaingym/shared/contracts';
import { timerScreenPage, timerSummary } from './screen.page.js';
import messages from '../../../../../locales/en/timers/screen.json' with { type: 'json' };

const t = createTranslator({ 'timers/screen': messages });
const state = (name: string, run: Partial<TimerState['run']> = {}): TimerState => ({ name, rounds: 4, roundSeconds: 120, restSeconds: 30,
  prepSeconds: 10, warningSeconds: 10, run: { status: 'idle', startedAt: null, elapsedMs: 0, revision: 1, ...run }, serverTime: '2026-12-02T18:00:00.000Z' });

describe('the timer screen page', () => {
  it('escapes the timer and gym names, in the text and in the state the script reads', () => {
    const html = timerScreenPage({ gymName: '<b>Gym</b>', state: state('</script><script>alert(1)</script>'), statePath: '/timer/k/state', t });
    expect(html).not.toContain('<script>alert(1)');
    expect(html).not.toContain('<b>Gym</b>');
    expect(html).toContain('&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html.match(/<script/g)).toHaveLength(1);
  });
  it('shows a paused run as paused, with the time left where it stopped', () => {
    const html = timerScreenPage({ gymName: 'Gym', state: state('Rounds', { status: 'paused', elapsedMs: 40_000 }), statePath: '/timer/k/state', t });
    expect(html).toMatch(/<main [^>]*data-paused=""/);
    expect(html).not.toMatch(/<main [^>]*data-warning/);
    expect(html).toContain('Round 1 of 4');
    expect(html).toContain('>1:30<');
    expect(html).not.toMatch(/data-timer-paused=""[^>]*hidden/);
  });
  it('gives a disabled run button the muted fill and readable text, not a faded button', () => {
    const html = timerScreenPage({ gymName: 'Gym', state: state('Rounds'), statePath: '/timer/k/state', runPath: '/display/k/timer', t });
    const classes = [...html.matchAll(/<button type="button" data-action="[^"]*"[^>]* class="([^"]*)"/g)].map((match) => match[1]!.split(' '));
    expect(classes.length).toBeGreaterThan(1);
    for (const names of classes) {
      expect(names).toEqual(expect.arrayContaining(['disabled:bg-muted', 'disabled:text-muted-foreground']));
      expect(names).not.toContain('disabled:opacity-50');
    }
  });
  it('describes a timer in one line, with the rest only where there is one', () => {
    expect(timerSummary({ rounds: 5, roundSeconds: 300, restSeconds: 60 }, t)).toBe('5 × 5:00, rest 1:00');
    expect(timerSummary({ rounds: 8, roundSeconds: 20, restSeconds: 0 }, t)).toBe('8 × 0:20');
    expect(timerSummary({ rounds: 1, roundSeconds: 600, restSeconds: 60 }, t)).toBe('1 × 10:00');
  });
});
