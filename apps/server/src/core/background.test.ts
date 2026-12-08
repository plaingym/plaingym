// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, expect, it } from 'vitest';
import { uuidv7, type forGym } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createStatusSubcommands } from '../cli/gyms-status.js';
import { FakeJobs } from '../infra/jobs/index.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { isInBackground } from './background.js';

const database = useTestDatabase(), factory = createFactories(database), gymId = uuidv7();
beforeAll(async () => { await factory('gyms', gymId); });

it.each([['PostgreSQL', () => new PostgresJobs({ database })], ['in-memory', () => new FakeJobs()]] as const)(
  'runs a gym\'s job in the background with the %s queue, and not its caller', async (_name, create) => {
    const jobs = create(), seen: boolean[] = [];
    jobs.handle('test.background', async () => { await Promise.resolve(); seen.push(isInBackground()); });
    await jobs.enqueue('test.background', {}, { gymId, timezone: 'UTC' });
    expect(await jobs.runNext()).toBe(true);
    expect([...seen, isInBackground()]).toEqual([true, false]);
  });

it('runs an install job in the background', async () => {
  const jobs = new PostgresJobs({ database }), seen: boolean[] = [];
  jobs.handleSystem('test.background.install', async () => { seen.push(isInBackground()); });
  await jobs.enqueueSystem('test.background.install', {}, { timezone: 'UTC' });
  expect(await jobs.runNext()).toBe(true);
  expect(seen).toEqual([true]);
});

it('runs the resume command in the background', async () => {
  const suspended = uuidv7(), seen = new Set<boolean>();
  await factory('gyms', suspended, { status: 'suspended' });
  const scope = ((id: string, fn: Parameters<typeof forGym>[1]) => { seen.add(isInBackground()); return database.forGym(id, fn); }) as typeof forGym;
  const resume = createStatusSubcommands({ mode: 'multi', scope }).find(command => command.name === 'resume')!;
  expect(await resume.run([suspended],{ stdout: () => undefined, stderr: () => undefined })).toBe(0);
  expect([...seen]).toEqual([true]);
});
