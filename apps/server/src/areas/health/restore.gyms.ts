// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { asc, desc, eq, getTableColumns, getTableName } from 'drizzle-orm';
import { databaseCode, gymRestores, gyms, isConnectionError, type Transaction } from '@plaingym/db';
import * as schema from '@plaingym/db/schema';
// Restore infrastructure: its one connection replaces the process's pools, so every other `app` session is another process.
// eslint-disable-next-line no-restricted-imports
import { closeDatabase, openConnection, scopedDatabase, type Connection } from '@plaingym/db/client';
import { AppError, type Clock } from '@plaingym/shared';
import { withJobTransaction } from '../../infra/jobs/index.js';
import { PostgresJobs } from '../../infra/jobs/postgres.js';
import { readRestoreCheck, readSavedStripeMode, restoreCheckCoversStripe } from '../settings/go-live.restore.js';
import { countAppSessions, drainAppSessions, recordGymRestore } from './backups.database.js';
import { restoreCheckHeld } from './restore.billing-lease.js';
import { queueRestoreCheck, recordRestoreCheckRequest, restoreChecksUnfinished, restoreCheckUnstarted } from './restore.js';

/**
 * Columns the migrations keep and the schema leaves out, since the previous release still selects them. A test compares
 * this list with a migrated database, so it names every one.
 */
const undeclaredColumns = ['attendances.kind', 'class_sessions.kind', 'class_templates.kind', 'gyms.open_mat_counts_as_class'];
/**
 * How the database's tables and columns differ from this release's: `older` misses one, `newer` has one this release
 * doesn't know. The app role can't read the migrations' own journal, so a migration that adds neither isn't seen.
 */
export async function schemaDifference({ sql }: Pick<Connection, 'sql'>): Promise<'older' | 'newer' | null> {
  const rows = await sql<{ name: string }[]>`select c.relname || '.' || a.attname as name
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped`;
  const present = new Set(rows.map(row => row.name));
  // eslint-disable-next-line database/system-tables -- Reads every table's name and column names from its definition, never its rows.
  const declared = Object.values(schema).flatMap(table =>
    Object.values(getTableColumns(table)).map(column => `${getTableName(table)}.${column.name}`));
  if (declared.some(name => !present.has(name))) return 'older';
  const known = new Set([...declared, ...undeclaredColumns]);
  return rows.some(row => !known.has(row.name)) ? 'newer' : null;
}

/**
 * The ID of a gym's `gym_restores` record for a run with `moment`, written when the gym already had `before` records: a
 * UUIDv7 of the moment whose other bits derive from all three. The record so says which moment its run was given, and
 * one gym can have several for the same moment.
 *
 * Holding one doesn't prove that the gym was covered since the database was last restored: a backup taken after a run
 * holds that run's records, and restoring it brings them back.
 */
export function gymRestoreRecordId(gymId: string, moment: Date, before: number): string {
  const at = moment.getTime();
  const bytes = createHash('sha256').update(JSON.stringify([gymId, 'gym_restores', at, before])).digest().subarray(0, 16);
  bytes.writeUIntBE(at, 0, 6);
  bytes.writeUInt8(0x70 | (bytes.readUInt8(6) & 0x0f), 6);
  bytes.writeUInt8(0x80 | (bytes.readUInt8(8) & 0x3f), 8);
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type GymRestore = Pick<typeof gymRestores.$inferSelect, 'id' | 'restoreAuditId' | 'completedAt'>;
/** A gym's restores, the newest first, in the order the billing restore check takes the latest by. */
const readRestores = (tx: Transaction): Promise<GymRestore[]> => tx.select({ id: gymRestores.id, restoreAuditId: gymRestores.restoreAuditId,
  completedAt: gymRestores.completedAt }).from(gymRestores).orderBy(desc(gymRestores.completedAt), desc(gymRestores.id));
/**
 * The gym's records written by runs with `moment`. The app's `restores` catch-up can add an old restore's missing record
 * later, so a record's position now needn't be the count it was written with: any count below the records' number may be.
 */
function recordsFor(gymId: string, restores: readonly GymRestore[], moment: Date): GymRestore[] {
  const ids = new Set(restores.map((_restore, before) => gymRestoreRecordId(gymId, moment, before)));
  return restores.filter(restore => ids.has(restore.id));
}
/** The gym's newest restore, when it is of a run with `moment`: only then is the gym covered for it, and that moment's check the one that counts. */
function coveredBy(gymId: string, restores: readonly GymRestore[], moment: Date): GymRestore | undefined {
  const [newest] = restores;
  return newest && recordsFor(gymId, restores, moment).includes(newest) ? newest : undefined;
}
/**
 * When a run with `moment` first covered a gym, counting only runs since any gym's last restore to another moment: a
 * gym created after that was never part of it. Infinity when no run has.
 */
function firstCovered(found: readonly { gymId: string; restores: readonly GymRestore[] }[], moment: Date): number {
  let other = -Infinity;
  const covered: number[] = [];
  for (const { gymId, restores } of found) {
    const own = new Set(recordsFor(gymId, restores, moment));
    for (const restore of restores) {
      const at = restore.completedAt.getTime();
      if (own.has(restore)) covered.push(at); else other = Math.max(other, at);
    }
  }
  return covered.reduce((first, at) => at > other && at < first ? at : first, Infinity);
}

type Switches = Pick<typeof gyms.$inferSelect, 'billingEnabled' | 'memberEmailsEnabled' | 'memberSmsEnabled'>;
type GymStatus = 'active' | 'suspended' | 'deleting';
/**
 * A gym an earlier run with the same moment covered (`already_done`), so its switches are its staff's, or one created
 * after that run first covered a gym, at `coveredAt` (`created_since`). `waiting`: its switches are off and its check
 * from that moment hasn't been taken up, so nothing is missed whenever the database was restored. Without it the database
 * can't say whether it was restored again since, and the gym may charge members for payments it has forgotten.
 */
export type LeftGym = { result: 'already_done' | 'created_since'; coveredAt: string; waiting: boolean };
/** `to_turn_off`: the gym's newest restore isn't of a run with this moment. */
export type RestoredGym = Switches & { gymId: string; slug: string } & ({ result: 'to_turn_off' } | LeftGym);
/**
 * A gym's latest restore check, by go-live's own reading of it. `not_covered`: the install's latest restore was
 * recorded for other gyms but not this one, though it existed then or an earlier restore reached it. `not_restored`: no
 * restore reached the gym.
 */
export type GymCheck = 'waiting' | 'clear' | 'needs_attention' | 'no_stripe_key' | 'not_covered' | 'not_restored';
export type GymCheckStatus = Switches & { gymId: string; slug: string; status: GymStatus; restoredTo: string | null; check: GymCheck };
export type RestoreOutcome = { gymId: string; slug: string } & ({ result: 'turned_off' | 'deleted' } | LeftGym | { result: 'failed'; reason: string });

export interface RestoredGymsOptions {
  /** The app role's own URL: row-level security holds each transaction to its gym. */
  readonly databaseUrl: string;
  readonly clock: Clock;
  /** Replaces the count of other `app` sessions, for tests whose database has a pool of its own. */
  readonly sessions?: () => Promise<number>;
  readonly drainMilliseconds?: number;
}
const switches = { billingEnabled: gyms.billingEnabled, memberEmailsEnabled: gyms.memberEmailsEnabled, memberSmsEnabled: gyms.memberSmsEnabled };

/**
 * A multi-gym database restored outside the app: `run` gives every gym what the app's own restore gives its gym, and
 * `status` reads how far each has come. Runs `use` on the process's only connection, then closes it.
 */
export async function withRestoredGyms<T>(options: RestoredGymsOptions, use: (restored: ReturnType<typeof createRestoredGyms>) => Promise<T>): Promise<T> {
  await closeDatabase();
  const connection = openConnection(options.databaseUrl, 1);
  try { return await use(createRestoredGyms(connection, options)); } finally { await connection.close(); }
}
function createRestoredGyms(connection: Connection, options: RestoredGymsOptions) {
  const { clock } = options, scope = scopedDatabase(connection.db), queue = new PostgresJobs({ database: scope, clock });
  const sessions = options.sessions ?? (() => countAppSessions(connection.sql));
  const list = () => scope.forSystem(tx => tx.select({ gymId: gyms.id, slug: gyms.slug, status: gyms.status, createdAt: gyms.createdAt, ...switches })
    .from(gyms).orderBy(asc(gyms.id)));

  async function assertThisSchema(): Promise<void> {
    const difference = await schemaDifference(connection);
    if (difference === 'older') throw new AppError('conflict', "The database's schema is older than this release's: run this release's migrate step first, then this command again");
    if (difference === 'newer') throw new AppError('conflict', "The database's schema is newer than this release's: run this command with the release that migrated it");
  }
  /** Also waits for the sessions of processes just stopped. */
  async function assertAppStopped(message: (count: number) => string, drainMilliseconds: number): Promise<void> {
    const count = await drainAppSessions(sessions, drainMilliseconds);
    if (count > 0) throw new AppError('conflict', message(count));
  }
  async function plan(moment: Date): Promise<RestoredGym[]> {
    const found = [];
    for (const gym of await list()) found.push({ ...gym, restores: await scope.forGym(gym.gymId, readRestores) });
    const first = firstCovered(found, moment), planned: RestoredGym[] = [];
    for (const { gymId, slug, billingEnabled, memberEmailsEnabled, memberSmsEnabled, createdAt, restores } of found) {
      const gym = { gymId, slug, billingEnabled, memberEmailsEnabled, memberSmsEnabled }, done = coveredBy(gymId, restores, moment);
      if (done) {
        const off = !billingEnabled && !memberEmailsEnabled && !memberSmsEnabled;
        planned.push({ ...gym, result: 'already_done', coveredAt: done.completedAt.toISOString(),
          waiting: off && await restoreCheckUnstarted(queue, { gymId, restoreId: done.restoreAuditId }) });
      // A gym another moment's run covered has only that moment's check, whenever it was created.
      } else if (!restores.length && createdAt.getTime() > first)
        planned.push({ ...gym, result: 'created_since', coveredAt: new Date(first).toISOString(), waiting: false });
      else planned.push({ ...gym, result: 'to_turn_off' });
    }
    return planned;
  }
  /** One gym, in one transaction: an interrupted run leaves it as it was or finished, so a repeat needs no other state. */
  async function cover(gymId: string, moment: Date): Promise<{ result: 'turned_off' | 'deleted' } | LeftGym> {
    return withJobTransaction(scope.forGym, gymId, async transaction => {
      const { tx } = transaction, snapshotAt = moment.toISOString();
      const [gym] = await tx.select({ timezone: gyms.timezone }).from(gyms).where(eq(gyms.id, gymId)).for('update');
      if (!gym) return { result: 'deleted' };
      // Read again under the gym's lock: another run may have covered it since the plan. Only a repeat reads its check.
      const restores = await readRestores(tx), done = coveredBy(gymId, restores, moment);
      if (done) return { result: 'already_done', coveredAt: done.completedAt.toISOString(), waiting: false };
      // Always the gym's newest restore, also when an earlier run's clock was ahead: any other's check ends without running.
      const at = new Date(Math.max(clock.now().getTime(), ...restores.slice(0, 1).map(newest => newest.completedAt.getTime() + 1)));
      const restoreId = await recordGymRestore(tx, gymId, { now: () => at }, { ownBackups: false, recordId: gymRestoreRecordId(gymId, moment, restores.length) });
      await recordRestoreCheckRequest(tx, gymId, restoreId, snapshotAt, clock);
      await queueRestoreCheck(queue, { gymId, restoreId, snapshotAt, timezone: gym.timezone }, transaction);
      return { result: 'turned_off' };
    });
  }
  async function ready(): Promise<void> {
    await assertThisSchema();
    await assertAppStopped(count => `${count} other app database sessions are open: stop every app process, then run this command again`,
      options.drainMilliseconds ?? 10_000);
  }

  return {
    /** What `run` would do, by the same refusals. Changes nothing. */
    async preview(moment: Date): Promise<RestoredGym[]> { await ready(); return plan(moment); },
    /**
     * Covers every gym, whatever its status, and hands each outcome to `report`; one gym's failure doesn't stop the
     * others. Throws when an app process connected meanwhile: it may have charged a gym before its turn.
     */
    async run(moment: Date, report: (outcome: RestoreOutcome) => void): Promise<void> {
      await ready();
      for (const gym of await plan(moment)) {
        const { gymId, slug } = gym;
        if (gym.result !== 'to_turn_off') { report({ gymId, slug, result: gym.result, coveredAt: gym.coveredAt, waiting: gym.waiting }); continue; }
        try { report({ gymId, slug, ...await cover(gymId, moment) }); }
        catch (error) {
          report({ gymId, slug, result: 'failed', reason: databaseCode(error) ?? (error instanceof Error ? error.name : 'unknown') });
          // Every other gym would fail the same way, each after its own wait.
          if (isConnectionError(error)) throw error;
        }
      }
      await assertAppStopped(count => `${count} other app database sessions opened while this command ran, so a gym may have charged or messaged members before its turn: stop every app process, then run this command again`, 0);
    },
    async status(): Promise<GymCheckStatus[]> {
      await assertThisSchema();
      const found = [];
      for (const { createdAt, ...gym } of await list()) {
        const probe = async () => ({ queued: await restoreChecksUnfinished(queue, gym.gymId), held: await restoreCheckHeld(connection.sql, gym.gymId) });
        // Looked for before the report is read, so a check that finishes in between isn't missed by both.
        const before = await probe();
        const readGym = () => scope.forGym(gym.gymId, async tx => {
          const { restore, request, report } = await readRestoreCheck(tx);
          const restores = await readRestores(tx), record = restores.find(row => row.restoreAuditId === restore?.id);
          const [stored] = await tx.select({ stripeConfig: gyms.stripeConfig }).from(gyms).where(eq(gyms.id, gym.gymId));
          const stripe = Boolean(stored?.stripeConfig);
          const settled = report?.unresolved === 0 && restoreCheckCoversStripe(report, stripe, await readSavedStripeMode(tx));
          const check: GymCheck = !restore ? 'not_restored' : !report ? 'waiting' : !settled ? 'needs_attention' : stripe ? 'clear' : 'no_stripe_key';
          return { ...gym, status: gym.status as GymStatus, check, restores, restoredAt: record?.completedAt,
            restoredTo: (request?.after as { snapshotAt?: string } | undefined)?.snapshotAt ?? null, restoreId: restore?.id };
        });
        let read = await readGym();
        // Without a report, one follows only from a check of this restore. A rerun may also have started since the first look.
        const live = ({ queued, held }: typeof before) => held || queued.some(id => id === undefined || id === read.restoreId);
        if (read.check === 'waiting' && !live(before) && !live(await probe())) {
          // A rerun may also have finished between the two looks, so only a report still missing means the check stopped.
          read = await readGym();
          if (read.check === 'waiting') read = { ...read, check: 'needs_attention' };
        }
        found.push({ createdAt, ...read });
      }
      const latest = found.flatMap(gym => gym.restoredAt ? [{ at: gym.restoredAt.getTime(), to: gym.restoredTo }] : [])
        .reduce<{ at: number; to: string | null } | undefined>((newest, restore) => newest && newest.at >= restore.at ? newest : restore, undefined);
      // The latest restore's own time covers one this command didn't make, whose record doesn't say its moment.
      const first = latest ? Math.min(latest.at, latest.to ? firstCovered(found, new Date(latest.to)) : Infinity) : -Infinity;
      return found.map(({ createdAt, restores, restoredAt: _restoredAt, restoreId: _restoreId, ...gym }) =>
        latest && gym.restoredTo !== latest.to && (restores.length > 0 || createdAt.getTime() <= first) ? { ...gym, check: 'not_covered' } : gym);
    },
  };
}
