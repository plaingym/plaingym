// SPDX-License-Identifier: AGPL-3.0-only
import { RestoreFailure } from './restore.failure.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { sql, type SQL } from 'drizzle-orm';
// Reviewed maintenance infrastructure: a dedicated connection holds the backup lock outside transactions.
// eslint-disable-next-line no-restricted-imports
import { openConnection, type Connection } from '@plaingym/db/client';
import { advisoryLockNamespace, advisoryLocks, encryptedFields, gymRestores, uuidv7, writeAudit } from '@plaingym/db';
import { migrateDatabase } from '@plaingym/db/migrate';
import type { Clock } from '@plaingym/shared';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { logRefusedV1, reencryptSecret, type SecretClass } from '../../core/secrets.js';

type Transaction = Parameters<Parameters<Connection['db']['transaction']>[0]>[0];
const restoreOverrides = { default_transaction_read_only: 'off', statement_timeout: '0', lock_timeout: '0',
  idle_in_transaction_session_timeout: '0', transaction_timeout: '0' };
type SecretField = { readonly table: string; readonly column: string; readonly secretClass: SecretClass; readonly pending?: boolean;
  /** Where the value is stored, for the logs, when `column` only names it in the query. */
  readonly storedIn?: string; readonly read: SQL; readonly write: (value: string) => SQL };
// Pending credentials use the same envelope context as the active S3 column when staff confirm them.
// They live in settings until then, so maintenance must also visit this JSON leaf.
const maintenanceFields: readonly SecretField[] = [...encryptedFields.map((field) => ({ ...field,
  read: sql`${sql.identifier(field.column)}`, write: (value: string) => sql`${sql.identifier(field.column)} = ${value}` })),
  { table: 'gyms', column: 'pending_s3_config', secretClass: 's3_config', pending: true,
    storedIn: 'settings.integrations.backup.s3Config', read: sql`settings #>> '{integrations,backup,s3Config}'`,
    write: (value: string) => sql`settings = jsonb_set(settings, '{integrations,backup,s3Config}', to_jsonb(${value}::text), false)` }];
type SecretRow = { id: string } & Record<string, string | null>;
/** Where a stored secret that neither key opens is: its class and its row's ID, never its value. */
export interface UnreadableSecret { readonly secretClass: SecretClass; readonly owner: string }
/**
 * A key rotation's check found stored secrets that open with neither key, so this run changed nothing. `rotated` counts
 * the values that already open as `v2` with the new key: only an earlier run's committed page can have written one, so
 * none means no run of this rotation changed anything.
 */
export class UnreadableSecretsError extends Error {
  constructor(readonly unreadable: readonly UnreadableSecret[], readonly rotated: number) {
    super('Stored secrets open with neither key'); this.name = 'UnreadableSecretsError';
  }
}
/**
 * Each table's registered secret columns; every value belongs to its row's `id`. `gyms` comes last, so a single-gym
 * install whose rotation is interrupted keeps its gym's settings under the old key until the final transaction.
 */
const secretTables = [...new Set(maintenanceFields.map((field) => field.table))]
  .sort((a, b) => Number(a === 'gyms') - Number(b === 'gyms'))
  .map((table) => ({ table, fields: maintenanceFields.filter((field) => field.table === table) }));
/** One keyset page of a table's rows that hold a registered secret (only `v1` ones with `legacyOnly`), in ID order. */
async function secretRows(tx: Transaction | Connection['db'], table: string, fields: readonly SecretField[], after: string | null,
  limit: number, options: { lock: boolean; legacyOnly: boolean }): Promise<SecretRow[]> {
  const columns = sql.join(fields.map((field) => sql`${field.read} as ${sql.identifier(field.column)}`), sql`, `);
  const holds = sql.join(fields.map((field) => options.legacyOnly ? sql`${field.read} like 'v1.%'`
    : sql`${field.read} is not null`), sql` or `);
  return [...await tx.execute<SecretRow>(sql`select id, ${columns} from ${sql.identifier(table)} where (${holds})
    ${after ? sql`and id > ${after}::uuid` : sql``} order by id limit ${limit} ${options.lock ? sql`for update` : sql``}`)];
}
/**
 * A row's values as `v2` under `to` (only those that change), those that open with neither key, and how many are
 * already `v2` under `to` (`done`). With `refuseV1`, a `v1` value is never opened: it stays as it is, is listed in
 * `refused` with where it is stored, and counts as unreadable, pending credentials included.
 */
function rewriteRow(row: SecretRow, fields: readonly SecretField[], from: Buffer, to: Buffer, refuseV1 = false) {
  const set = new Map<SecretField, string>(), unreadable: UnreadableSecret[] = [];
  const refused: (UnreadableSecret & { readonly column: string })[] = [];
  let done = 0;
  for (const field of fields) {
    const value = row[field.column];
    if (value == null) continue;
    const secret = { secretClass: field.secretClass, owner: row.id };
    if (refuseV1 && value.startsWith('v1.')) {
      refused.push({ ...secret, column: field.storedIn ?? field.column });
      unreadable.push(secret);
      continue;
    }
    try {
      const next = reencryptSecret(from, to, secret, value);
      if (next !== null) set.set(field, next);
      else done++;
    } catch {
      // Pending credentials that don't open stay as they are and aren't counted, so they never block a restore or a
      // rotation: confirming them answers that staff must generate a new backup key.
      if (!field.pending) unreadable.push(secret);
    }
  }
  return { set, unreadable, refused, done };
}
async function updateRow(tx: Transaction, table: string, id: string, set: ReadonlyMap<SecretField, string>): Promise<void> {
  if (!set.size) return;
  const assignments = sql.join([...set].map(([field, value]) => field.write(value)), sql`, `);
  await tx.execute(sql`update ${sql.identifier(table)} set ${assignments} where id = ${id}::uuid`);
}

/** Both rotation checks visit the same bounded pages, including pending credentials. */
async function walkSecrets(database: Connection['db'], visit: (row: SecretRow, fields: readonly SecretField[]) => void): Promise<void> {
  for (const { table, fields } of secretTables) {
    for (let after: string | null = null; ;) {
      const rows = await secretRows(database, table, fields, after, 500, { lock: false, legacyOnly: false });
      for (const row of rows) visit(row, fields);
      if (rows.length < 500) break;
      after = rows.at(-1)!.id;
    }
  }
}

/**
 * Turns a restored gym's billing, member emails and member texts off and records the restore, in the caller's
 * transaction; returns the restore's ID, its `restore.completed` audit row's. `ownBackups` is for an install that takes
 * its own backups: it also holds their pruning and drops the snapshot's manual backup request. The restore's
 * `gym_restores` record has the audit row's ID too, unless the caller names its own `recordId`; `restore_audit_id` is
 * what the billing restore check and the audit-based readers name a restore by.
 */
export async function recordGymRestore(tx: Transaction, gymId: string, clock: Clock,
  { ownBackups, recordId }: { ownBackups: boolean; recordId?: string }): Promise<string> {
  await tx.execute(sql`update gyms set billing_enabled = false, member_emails_enabled = false, member_sms_enabled = false,
    ${ownBackups ? sql`settings = (settings - 'manualBackup') || '{"backupPruningHeld":true}'::jsonb,` : sql``}
    revision = revision + 1, updated_at = ${clock.now().toISOString()} where id = ${gymId}::uuid`);
  const audit = await writeAudit(tx, { gymId, actorKind: 'system', action: 'restore.completed', targetType: 'gym', targetId: gymId,
    after: { billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false, ...(ownBackups ? { backupPruningHeld: true } : {}) },
    occurredAt: clock.now() });
  await tx.insert(gymRestores).values({ id: recordId ?? audit.id, gymId, restoreAuditId: audit.id, completedAt: audit.occurredAt });
  return audit.id;
}
/** Open sessions of the `app` role in this database, apart from the one that asks. */
export async function countAppSessions(query: Connection['sql']): Promise<number> {
  const [row] = await query<{ count: number }[]>`select count(*)::int as count from pg_stat_activity
    where datname = current_database() and usename = 'app' and pid <> pg_backend_pid()`;
  return row?.count ?? 0;
}
/** Waits up to `drainMilliseconds` for the `app` sessions of stopped processes to end, without ending any; returns how many are left. */
export async function drainAppSessions(count: () => Promise<number>, drainMilliseconds: number): Promise<number> {
  const deadline = Date.now() + drainMilliseconds;
  let sessions = await count();
  while (sessions > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    sessions = await count();
  }
  return sessions;
}

export interface ToolCommand { command: string; args: string[]; env: NodeJS.ProcessEnv }
export type ToolRunner = (tool: 'pg_dump' | 'pg_restore', options: { env: NodeJS.ProcessEnv }) => ToolCommand;
const nativeTools: ToolRunner = (tool, { env }) => ({ command: tool, args: [], env });
export class PostgresMaintenance {
  /** The database the URL names, for the tools and for `GRANT`/`REVOKE CONNECT`. */
  readonly databaseName: string;
  constructor(readonly url: string, readonly tools: ToolRunner = nativeTools) {
    const parsed = new URL(url);
    if (parsed.username !== 'maintenance') throw new RestoreFailure('MAINTENANCE_DATABASE_URL must name the maintenance database role');
    this.databaseName = decodeURIComponent(parsed.pathname.slice(1));
  }
  /** Runs `action` on `connection` when the caller already holds one open, otherwise on a new one it then closes. */
  async #on<T>(connection: Connection | undefined, action: (connection: Connection) => Promise<T>): Promise<T> {
    if (connection) return action(connection);
    const opened = openConnection(this.url, 1);
    try { return await action(opened); } finally { await opened.close(); }
  }
  async locked<T>(action: () => Promise<T>): Promise<T> {
    assertNoTransaction('backup.lock');
    const connection = openConnection(this.url, 1);
    try {
      await connection.sql`select pg_advisory_lock(${advisoryLockNamespace}::int, ${advisoryLocks.backups}::int)`;
      return await action();
    } finally { await connection.close(); }
  }
  /** Skips optional cleanup while a snapshot or another maintenance operation holds the backup lock. */
  async tryLocked<T>(action: () => Promise<T>): Promise<T | undefined> {
    assertNoTransaction('backup.tryLock');
    const connection = openConnection(this.url, 1);
    try {
      const [lock] = await connection.sql<{ acquired: boolean }[]>`select pg_try_advisory_lock(${advisoryLockNamespace}::int, ${advisoryLocks.backups}::int) as acquired`;
      if (lock?.acquired) return await action();
      return undefined;
    } finally { await connection.close(); }
  }
  async tool(tool: 'pg_dump' | 'pg_restore', args: string[], input?: string): Promise<ReadableStream<Uint8Array>> {
    const url = new URL(this.url);
    const env = { ...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432',
      PGDATABASE: this.databaseName, PGUSER: 'maintenance',
      PGPASSWORD: decodeURIComponent(url.password), PGCONNECT_TIMEOUT: '10',
      ...(tool === 'pg_restore' ? { PGOPTIONS: Object.entries(restoreOverrides).map(([name, value]) => `-c ${name}=${value}`).join(' ') } : {}),
      ...(url.searchParams.get('sslmode') ? { PGSSLMODE: url.searchParams.get('sslmode')! } : {}) };
    const command = this.tools(tool, { env });
    const child = spawn(command.command, [...command.args, ...args], {
      env: command.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    // Never forward stderr: libpq errors may contain connection details.
    child.stderr.resume();
    const exit = once(child, 'exit').then(([code]) => {
      if (code !== 0) throw new Error(tool + ' failed');
    });
    void exit.catch(() => undefined);
    const feeder = input ? pipeline(createReadStream(input), child.stdin) : Promise.resolve(child.stdin.end()).then(() => undefined);
    void feeder.catch(() => undefined);
    const iterator = child.stdout[Symbol.asyncIterator]();
    return new ReadableStream({
      async pull(controller) {
        try {
          const next = await iterator.next();
          if (!next.done) controller.enqueue(new Uint8Array(next.value));
          else { await feeder; await exit; controller.close(); }
        } catch { child.kill(); controller.error(new Error(tool + ' failed')); }
      },
      cancel() { child.kill(); },
    });
  }
  async dump(): Promise<ReadableStream<Uint8Array>> {
    assertNoTransaction('backup.pg_dump');
    return this.tool('pg_dump', ['--format=custom', '--compress=gzip:6', '--no-owner', '--schema=public', '--schema=drizzle']);
  }
  async restore(path: string): Promise<void> {
    assertNoTransaction('restore.pg_restore');
    // Startup parameters outrank stored defaults, so a refused snapshot's database or role
    // defaults (read-only, timeouts) can't block the reset that removes them.
    const resetUrl = new URL(this.url);
    for (const [name, value] of Object.entries(restoreOverrides)) resetUrl.searchParams.set(name, value);
    const connection = openConnection(resetUrl.toString(), 1);
    try {
      await connection.sql.begin(async (tx) => {
        // A refused snapshot can leave schemas and database defaults behind. Only
        // remove extra schemas owned by maintenance; other owners need recovery.
        const schemas = await tx<{ nspname: string }[]>`
          select nspname from pg_catalog.pg_namespace
          where nspowner = (select oid from pg_catalog.pg_roles where rolname = 'maintenance')
            and nspname not in ('public', 'drizzle', 'pg_catalog', 'information_schema')
            and nspname !~ '^pg_' order by nspname
        `;
        for (const schema of schemas) await tx`drop schema if exists ${tx(schema.nspname)} cascade`;
        await tx`drop schema if exists public cascade`;
        await tx`drop schema if exists drizzle cascade`;
        await tx`alter database ${tx(this.databaseName)} reset all`;
        await tx`alter role maintenance in database ${tx(this.databaseName)} reset all`;
        await tx`alter role maintenance reset all`;
      });
    } finally { await connection.close(); }
    const output = await this.tool('pg_restore', ['--dbname=' + this.databaseName,
      '--single-transaction', '--exit-on-error', '--no-owner'], path);
    for await (const chunk of output) { void chunk; }
  }
  async migrate(): Promise<void> { await migrateDatabase(this.url); }
  /** Read under the backup lock, including for CLI snapshots and upload sweeps. */
  async pruningHeld(): Promise<boolean> {
    const connection = openConnection(this.url, 1);
    try {
      // A snapshot can predate the app schema. Unknown restore state must stop deletion,
      // while still allowing a snapshot that can be migrated forward during restore.
      const [schema] = await connection.sql<{ current: boolean }[]>`select exists (
        select 1 from information_schema.columns
        where table_schema = 'public' and table_name = 'gyms' and column_name = 'settings'
      ) as current`;
      if (!schema?.current) return true;
      const rows = await connection.sql<{ held: boolean }[]>`select exists (
        select 1 from gyms where settings->'backupPruningHeld' = 'true'::jsonb
      ) as held`;
      return rows[0]!.held;
    } finally { await connection.close(); }
  }
  /** The install's gyms: a restore restores their object-store uploads, and a migrate without a mode counts them. */
  async gymIds(): Promise<string[]> {
    const connection = openConnection(this.url, 1);
    try { return (await connection.sql<{ id: string }[]>`select id from gyms order by id`).map((row) => row.id); }
    finally { await connection.close(); }
  }
  /**
   * Restore's re-key: every registered secret from the snapshot's key to this install's, as `v2` bound to its row, in
   * one short, atomic database transaction. Retrying recognizes already re-encrypted envelopes.
   */
  async rekey(oldKey: Buffer, newKey: Buffer, clock: Clock, afterField?: (field: string) => void): Promise<void> {
    const connection = openConnection(this.url, 1);
    try {
      await connection.db.transaction(async (tx) => {
        for (const field of maintenanceFields) {
          const table = sql.identifier(field.table), column = field.read;
          const rows = await tx.execute<{ id: string; value: string }>(sql`select id, ${column} as value from ${table} where ${column} is not null for update`);
          for (const row of rows) {
            let value: string | null;
            try { value = reencryptSecret(oldKey, newKey, { secretClass: field.secretClass, owner: row.id }, row.value); }
            catch (error) { if (field.pending) continue; throw error; }
            if (value !== null) await updateRow(tx, field.table, row.id, new Map([[field, value]]));
          }
          afterField?.(field.secretClass);
        }
        const gyms = await tx.execute<{ id: string }>(sql`select id from gyms`);
        for (const gym of gyms) await recordGymRestore(tx, gym.id, clock, { ownBackups: true });
      });
    } finally { await connection.close(); }
  }
  /**
   * Rewrites registered secrets as `v2` under `to`, a gym (its `gyms` row) or a page of other rows per short
   * transaction, and returns how many values changed. A value that already opens as `v2` with `to` is left alone;
   * any other must open with `from`. With `skipUnreadable`, values that don't are left unchanged and counted;
   * otherwise one rolls back its transaction and throws. Earlier transactions stay committed, so that error is not an
   * {@link UnreadableSecretsError}, which promises nothing changed: run the rotation again. With `refuseV1`, `v1`
   * values are left unopened with those, and each is logged once its transaction has committed. Such a rewrite changes
   * nothing, since only a `v1` value is ever rewritten under the same key, so it locks no rows.
   */
  async #rewriteSecrets(from: Buffer, to: Buffer, options: { legacyOnly: boolean; skipUnreadable: boolean; refuseV1?: boolean;
    afterCommit?: (table: string) => void | Promise<void> }) {
    const connection = openConnection(this.url, 1);
    try {
      let rewritten = 0, unreadable = 0;
      for (const { table, fields } of secretTables) {
        const size = table === 'gyms' ? 1 : 100;
        for (let after: string | null = null; ;) {
          const page = await connection.db.transaction(async (tx) => {
            const rows = await secretRows(tx, table, fields, after, size, { lock: !options.refuseV1, legacyOnly: options.legacyOnly });
            let changed = 0, skipped = 0;
            const refused: ReturnType<typeof rewriteRow>['refused'] = [];
            for (const row of rows) {
              const result = rewriteRow(row, fields, from, to, options.refuseV1);
              if (result.unreadable.length && !options.skipUnreadable) throw new Error('A stored secret changed during the key rotation');
              skipped += result.unreadable.length;
              refused.push(...result.refused);
              await updateRow(tx, table, row.id, result.set);
              changed += result.set.size;
            }
            return { last: rows.at(-1)?.id ?? null, count: rows.length, changed, skipped, refused };
          });
          rewritten += page.changed; unreadable += page.skipped;
          for (const { column, ...secret } of page.refused) logRefusedV1(secret, column);
          if (page.count) await options.afterCommit?.(table);
          if (page.count < size) break;
          after = page.last;
        }
      }
      return { rewritten, unreadable };
    } finally { await connection.close(); }
  }
  /**
   * The step after migrations: rewrites each remaining `v1` value as `v2` under the same key, binding it to the row it
   * is in now. Values the key doesn't open stay as they are and are counted. Without `acceptV1` (a multi-gym install,
   * or several gyms and no mode named), no `v1` value is opened: each stays as it is, is counted with those and is
   * logged as `secrets.v1_refused`, so one moved into another gym's row is never bound to it. Does nothing once all are
   * `v2`.
   */
  async upgradeSecrets(key: Buffer, { acceptV1 }: { acceptV1: boolean }): Promise<{ rewritten: number; unreadable: number }> {
    assertNoTransaction('secrets.upgrade');
    return this.#rewriteSecrets(key, key, { legacyOnly: true, skipUnreadable: true, refuseV1: !acceptV1 });
  }
  /**
   * Replaces the app key: re-encrypts every registered secret from `from` to `to` as `v2`. Run it with the app stopped.
   * It holds the backup lock, so no snapshot captures a half-rotated install, and first checks that every stored value
   * opens with one of the keys: if any doesn't (a wrong `from`), it throws {@link UnreadableSecretsError} and changes
   * nothing. It then commits a gym or a page of other rows at a time, and is safe to run again after a crash: a value
   * that opens as `v2` with `to` is done.
   * Revokes CONNECT from app and PUBLIC and refuses ({@link KeyRotationFenceError}) if `app` can still connect, through
   * a grant from another role or a role it is a member of. It then waits up to `drainMilliseconds` (30 seconds) for
   * existing app sessions to drain without terminating them. The fence remains on success and failure, including a
   * preflight refusal on a resumed rotation. The host (`deploy/rotate-key.sh`) restores app's CONNECT with
   * `maintenance.mjs restore-connect` ({@link restoreAppConnect}) only after switching .env, or abandoning an attempt
   * known to have committed no pages across every run. PUBLIC stays revoked.
   */
  async rotateKey(from: Buffer, to: Buffer, afterCommit?: (table: string) => void | Promise<void>,
    drainMilliseconds = 30_000): Promise<{ rewritten: number }> {
    assertNoTransaction('secrets.rotate');
    if (from.length !== 32 || to.length !== 32 || from.equals(to)) throw new Error('Key rotation needs two different keys');
    let rewriting = false;
    return this.locked(async () => {
      const connection = openConnection(this.url, 1);
      try {
        await connection.db.execute(sql`revoke connect on database ${sql.identifier(this.databaseName)} from app, public`);
        // REVOKE only warns when it removes nothing, so check what app is left with.
        const [fence] = await connection.sql<{ granted: boolean }[]>`select has_database_privilege('app', current_database(), 'CONNECT') as granted`;
        if (fence?.granted !== false) throw new KeyRotationFenceError();
        // The host already stopped the app. Allow shutdown connections time to drain; never kill one.
        const sessions = await drainAppSessions(() => this.appSessions(connection), drainMilliseconds);
        if (sessions > 0) throw new KeyRotationSessionsError(sessions);
        const unreadable: UnreadableSecret[] = [];
        let rotated = 0;
        await walkSecrets(connection.db, (row, fields) => {
          const result = rewriteRow(row, fields, from, to);
          unreadable.push(...result.unreadable); rotated += result.done;
        });
        if (unreadable.length) throw new UnreadableSecretsError(unreadable, rotated);
        // A lost COMMIT acknowledgement is uncertain too: only preflight failures guarantee no pages committed.
        rewriting = true;
        const { rewritten } = await this.#rewriteSecrets(from, to, { legacyOnly: false, skipUnreadable: false,
          ...(afterCommit ? { afterCommit } : {}) });
        await walkSecrets(connection.db, (row, fields) => {
          const { set, unreadable: remaining } = rewriteRow(row, fields, from, to);
          if (set.size || remaining.length) throw new KeyRotationIncompleteError('A stored secret changed during key rotation');
        });
        const remainingSessions = await this.appSessions(connection);
        if (remainingSessions > 0) throw new KeyRotationIncompleteError('App sessions appeared during key rotation');
        return { rewritten };
      } finally { await connection.close(); }
    }).catch((error: unknown) => {
      // Connection cleanup can also fail after a page committed. Keep verification's more specific advice.
      if (rewriting && !(error instanceof KeyRotationIncompleteError))
        throw new KeyRotationIncompleteError('Key rotation stopped while rewriting stored secrets', { cause: error });
      throw error;
    });
  }
  /** Lifts a key rotation's fence: grants CONNECT on this database back to `app` (`PUBLIC` stays revoked, as in bootstrap). */
  async restoreAppConnect(connection?: Connection): Promise<void> {
    await this.#on(connection, async ({ db }) => { await db.execute(sql`grant connect on database ${sql.identifier(this.databaseName)} to app`); });
  }
  /** Open sessions of the `app` role in this database: a key rotation needs every app process stopped. */
  async appSessions(connection?: Connection): Promise<number> {
    return this.#on(connection, ({ sql: query }) => countAppSessions(query));
  }
  /** Restore receipt belongs to the external protocol, never to a table overwritten by pg_restore. */
  newId(): string { return uuidv7(); }
}
/** Unlike a preflight refusal, some pages may already be committed. Never discard either rotation key. */
export class KeyRotationIncompleteError extends Error {
  constructor(reason: string, options?: ErrorOptions) {
    super(reason + '; run rotate-key.sh again to finish with the same keys', options);
    this.name = 'KeyRotationIncompleteError';
  }
}
/** A preflight refusal: after the revoke, `app` can still connect, so stopped app processes could start again. */
export class KeyRotationFenceError extends Error {
  constructor() {
    super('Key rotation refused: the app role can still connect after CONNECT was revoked from it and PUBLIC, through a grant '
      + 'from another role or a role it is a member of; remove that grant and retry');
    this.name = 'KeyRotationFenceError';
  }
}
export class KeyRotationSessionsError extends Error {
  constructor(count: number) {
    super('Key rotation refused: ' + count + ' app sessions remain; stop every app process and retry');
    this.name = 'KeyRotationSessionsError';
  }
}
