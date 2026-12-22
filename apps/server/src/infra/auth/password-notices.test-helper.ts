// SPDX-License-Identifier: AGPL-3.0-only
// Password notices as the runtime sends them, queued in and run from the real jobs table, with one test inbox per gym.
import { and, eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Tests read the queued notices to prove when one is queued and what it holds.
import { jobs } from '@plaingym/db';
import type { useTestDatabase } from '@plaingym/db/testing/database';
import { TestClock } from '../../core/clock.js';
import { createContextTranslator } from '../../core/language.js';
import { FakeEmail } from '../email/index.js';
import { PostgresJobs } from '../jobs/postgres.js';
import { createPasswordNoticeJobs, createPasswordNoticeQueue, createPasswordNotices, passwordNoticeJob, type PasswordNoticeQueue } from './password-notices.js';

interface NoticeGym { readonly origin: string; readonly name: string; readonly passwordLogin?: boolean; readonly email?: boolean }

export function createNoticeRunner(database: ReturnType<typeof useTestDatabase>, start = '2026-12-01T12:00:00Z') {
  const clock = new TestClock(start), gyms = new Map<string, NoticeGym & { inbox: FakeEmail }>();
  const startWorker = () => {
    const queue = new PostgresJobs({ database, clock });
    const notices = createPasswordNotices({
      async mail(gymId) {
        const gym = gyms.get(gymId)!;
        return { origin: gym.origin, email: gym.inbox, gymName: gym.name, t: createContextTranslator() };
      },
      smtpConfigured: async gymId => gyms.get(gymId)!.email ?? true, passwordLogin: async gymId => gyms.get(gymId)!.passwordLogin ?? true,
      database: () => database.system.db, scope: database.forGym,
    });
    for (const job of createPasswordNoticeJobs(notices)) queue.handle(job.id, job.handler, job.lane ? { lane: job.lane } : {});
    return queue;
  };
  let queue = startWorker();
  const notices: PasswordNoticeQueue = (transaction, notice) => createPasswordNoticeQueue(queue)(transaction, notice);
  return {
    clock, notices,
    /** The gym's inbox: every notice sent through its mail. */
    gym(gymId: string, gym: NoticeGym): FakeEmail {
      const inbox = new FakeEmail();
      gyms.set(gymId, { ...gym, inbox });
      return inbox;
    },
    queued: (gymId: string) => database.forGym(gymId, tx => tx.select().from(jobs).where(and(eq(jobs.gymId, gymId), eq(jobs.name, passwordNoticeJob)))),
    /** Queues a payload as given, such as one an earlier release wrote. */
    enqueue: (gymId: string, payload: unknown) => queue.enqueue(passwordNoticeJob, payload, { gymId, timezone: 'UTC', maxAttempts: 12 }),
    /** Runs every due job. */
    async deliver(): Promise<void> { while (await queue.runNext()); },
    /** A new process: nothing the old one held in memory is left. */
    restart(): void { queue = startWorker(); },
  };
}
