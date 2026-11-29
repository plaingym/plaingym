// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Assembly test reads the queued job in real PostgreSQL.
import { emailOutbox, jobs, uuidv7 } from '@plaingym/db';
import { clock } from './clock.js';
import { useDemoRuntime } from './runtime.fixture.test-helper.js';

const app = useDemoRuntime({ sandbox: true }), { database, factory } = app;

type Widget = { id: string; count?: number; items?: { label: string; href: string }[] };

it('asks for cover on a class through the runtime: the tile lists it and the queued job emails the staff', async () => {
  const sandbox = app.sandbox, cookie = await app.login('owner'), headers = app.headers(sandbox, cookie);
  const tile = async () => {
    const response = await app.runtime.app.request(sandbox.origin + '/api/dashboard', { headers });
    expect(response.status, await response.clone().text()).toBe(200);
    return ((await response.json()).data.widgets as Widget[]).find(widget => widget.id === 'schedule.cover-requests');
  };
  const before = (await tile())?.count ?? 0;
  const coach = await factory('staffProfiles', sandbox.gymId, { displayName: 'Cover Runtime Coach' });
  const startsAt = new Date(clock.now().getTime() + 3_600_000);
  const session = await factory('classSessions', sandbox.gymId, { name: 'Cover Runtime Class', coachId: coach.id,
    startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000) });
  // A session's response needs at least one program.
  const program = await factory('programs', sandbox.gymId);
  await factory('classSessionPrograms', sandbox.gymId, { sessionId: session.id, programId: program.id });

  const asked = await app.post(`/api/schedule/sessions/${session.id}/cover-request`, { note: 'Away that day' },
    sandbox.origin, { cookie });
  expect(asked.status, `the runtime configures the cover notice: ${await asked.clone().text()}`).toBe(200);

  const listed = await tile();
  expect(listed, 'the runtime passes the cover requests provider to configureDashboard').toBeDefined();
  expect(listed!.count).toBe(before + 1);
  expect(listed!.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ href: `/admin/schedule#session-${session.id}` })]));

  const queued = await database.forGym(sandbox.gymId, tx => tx.select().from(jobs).where(eq(jobs.name, 'schedule.cover.notice')));
  expect(queued).toHaveLength(1);
  const handler = app.handlers.get('schedule.cover.notice');
  expect(handler, 'schedule.cover.notice').toBeDefined();
  await handler!((queued[0]!.payload as { value: unknown }).value,
    { gymId: sandbox.gymId, timezone: 'UTC', clock, jobId: uuidv7(), attempt: 1 });
  const messages = await database.forGym(sandbox.gymId, tx => tx.select().from(emailOutbox));
  expect(messages.filter(message => message.text.includes(`/admin/schedule?session=${session.id}`))).toEqual([
    expect.objectContaining({ subject: expect.stringContaining('Cover Runtime Class'),
      text: expect.stringContaining('Away that day') }),
  ]);
}, 90_000);
