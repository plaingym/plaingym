// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import type { forGym } from '@plaingym/db';
import { createSeedCommand } from './seed-cli.js';
import { flavour as bjj } from './seed/flavours/bjj.js';

const gymId = '0193a1b2-0000-7000-8000-000000000001';
/** A gym lookup that returns this row without a database. */
const lookup = (settings: unknown) => (async () => [{ timezone: 'UTC', settings }]) as unknown as typeof forGym;
const io = () => ({ stdout: vi.fn(), stderr: vi.fn() });

describe('pnpm seed --flavour', () => {
  it('refuses an unknown flavour with the list, before reading the gym', async () => {
    const seed = vi.fn(), scope = vi.fn(), out = io();
    expect(await createSeedCommand(scope as unknown as typeof forGym, seed).run([gymId, '--flavour', 'curling'], out)).toBe(2);
    expect(out.stderr).toHaveBeenCalledWith(expect.stringMatching(/^Unknown flavour "curling"\. Flavours: (?:[a-z-]+, )*bjj(?:, [a-z-]+)*$/));
    expect(scope).not.toHaveBeenCalled(); expect(seed).not.toHaveBeenCalled();
  });

  it.each([[[]], [['--flavour']], [[gymId, '--flavour']], [['--flavour', 'bjj']], [[gymId, gymId]], [['--other', gymId]]])(
    'prints the usage for %j', async (args) => {
      const seed = vi.fn(), out = io();
      expect(await createSeedCommand(lookup({}), seed).run(args, out)).toBe(2);
      expect(out.stderr).toHaveBeenCalledWith('Usage: seed <gym-uuid> [--flavour <id>] (default bjj)');
      expect(seed).not.toHaveBeenCalled();
    });

  it('seeds the named flavour, either side of the gym', async () => {
    for (const args of [[gymId, '--flavour', 'bjj'], ['--flavour', 'bjj', gymId]]) {
      const seed = vi.fn(async () => {}), out = io();
      expect(await createSeedCommand(lookup({}), seed).run(args, out)).toBe(0);
      expect(seed).toHaveBeenCalledWith({ gymId, timezone: 'UTC', enabledModules: new Set(), flavour: bjj });
      expect(out.stdout).toHaveBeenCalledWith('Seed complete');
    }
  });

  it('seeds a gym that names no flavour as the default, and a sandbox as its own', async () => {
    const demo = { sandbox: true, expiresAt: '2026-12-06T00:00:00.000Z', ready: true };
    for (const settings of [{}, { demo }, { demo: { ...demo, flavour: 'bjj' } }]) {
      const seed = vi.fn(async () => {});
      expect(await createSeedCommand(lookup(settings), seed).run([gymId], io())).toBe(0);
      expect(seed).toHaveBeenCalledWith(expect.objectContaining({ flavour: bjj }));
    }
    const seed = vi.fn(async () => {}), out = io();
    expect(await createSeedCommand(lookup({ demo: { ...demo, flavour: 'retired-flavour' } }), seed).run([gymId], out)).toBe(1);
    expect(out.stderr).toHaveBeenCalledWith(expect.stringMatching(/^Unable to seed gym: Unknown demo flavour "retired-flavour"\. Known flavours: (?:[a-z-]+, )*bjj(?:, [a-z-]+)*$/));
    expect(seed).not.toHaveBeenCalled();
  });
});
