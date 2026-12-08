// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import type { forGym } from '@plaingym/db';

it('throws until startup has handed over the steps, then passes on the gym and the scope', async () => {
  // The test setup hands them over, but not to a fresh copy of the module.
  vi.resetModules();
  const { configureAuditCatchup, ensureCaughtUp, runAuditCatchup } = await import('./ensure-caught-up.js');
  await expect(ensureCaughtUp('gym')).rejects.toThrow('The audit catch-up has no steps yet');
  await expect(runAuditCatchup('gym')).rejects.toThrow('The audit catch-up has no steps yet');

  const engine = { run: vi.fn(async () => undefined), ensureCaughtUp: vi.fn(async () => ['failed']) }, made = vi.fn(() => engine);
  const scope = vi.fn() as unknown as typeof forGym;
  configureAuditCatchup(made);
  expect(await ensureCaughtUp('gym', scope)).toEqual(['failed']);
  await runAuditCatchup('other');
  expect(made.mock.calls).toEqual([[scope], []]);
  expect(engine.ensureCaughtUp).toHaveBeenCalledExactlyOnceWith('gym');
  expect(engine.run).toHaveBeenCalledExactlyOnceWith('other');
});
