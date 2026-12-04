// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import { createGymsCommand, type GymsSubcommand } from './gyms.js';
import { commands, runCli } from './index.js';

const provision = vi.fn(async () => ({ gymId: 'gym', userId: 'owner', delivery: 'email' as const }));
const createUsage = 'gyms create <slug> <hostname> <owner-email> <name> <timezone> <currency>';

it('hands each gyms subcommand the arguments after its name, and prints every usage line for an unknown one', async () => {
  const suspend: GymsSubcommand = { name: 'suspend', usage: ['gyms suspend <gym-id>'], run: vi.fn(async () => 0) };
  const hostnames: GymsSubcommand = { name: 'hostnames', usage: ['gyms hostnames add <gym-id> <hostname>', 'gyms hostnames remove <gym-id> <hostname>'],
    run: vi.fn(async () => 3) };
  const command = createGymsCommand(provision, [suspend, hostnames]), stdout = vi.fn(), stderr = vi.fn();
  expect(await command.run(['suspend', 'gym-a'], { stdout, stderr })).toBe(0);
  expect(suspend.run).toHaveBeenCalledExactlyOnceWith(['gym-a'], { stdout, stderr });
  expect(await command.run(['hostnames', 'add', 'gym-a', 'a.example.test'], { stdout, stderr })).toBe(3);
  expect(hostnames.run).toHaveBeenCalledExactlyOnceWith(['add', 'gym-a', 'a.example.test'], { stdout, stderr });
  for (const args of [[], ['resume'], ['CREATE']]) {
    stderr.mockClear();
    expect(await command.run(args, { stdout, stderr })).toBe(2);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(['Usage: ' + createUsage, '       gyms suspend <gym-id>',
      '       gyms hostnames add <gym-id> <hostname>', '       gyms hostnames remove <gym-id> <hostname>'].join('\n'));
  }
  expect(provision).not.toHaveBeenCalled();
});

it('keeps gyms create as it was', async () => {
  const command = createGymsCommand(provision, []), stdout = vi.fn(), stderr = vi.fn();
  expect(await command.run(['create', 'gym', 'gym.example.test'], { stdout, stderr })).toBe(2);
  expect(stderr).toHaveBeenCalledExactlyOnceWith('Usage: ' + createUsage);
  expect(await command.run(['create', 'gym', 'gym.example.test', 'owner@example.test', 'Gym', 'UTC', 'USD'], { stdout, stderr })).toBe(0);
  expect(provision).toHaveBeenCalledExactlyOnceWith({ slug: 'gym', hostname: 'gym.example.test', ownerEmail: 'owner@example.test',
    name: 'Gym', timezone: 'UTC', currency: 'USD' });
  expect(stdout).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ gymId: 'gym', userId: 'owner', delivery: 'email' }));
});

it('refuses two subcommands with one name, and runs as the gyms command of gym-app', async () => {
  const twice: GymsSubcommand = { name: 'create', usage: ['gyms create'], run: async () => 0 };
  expect(() => createGymsCommand(provision, [twice])).toThrow('Duplicate gyms subcommand');
  expect(commands.all().filter((entry) => entry.id === 'gyms')).toHaveLength(1);
  const stderr = vi.fn();
  expect(await runCli(['gyms', 'unknown'], { stdout: vi.fn(), stderr })).toBe(2);
  expect(stderr.mock.calls[0]![0]).toContain('Usage: ' + createUsage);
});
