// SPDX-License-Identifier: AGPL-3.0-only
import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { runInTransaction, assertNoTransaction } from '@plaingym/shared/transaction';
import { advisoryLockNamespace, advisoryLocks } from './locks.js';
import { errorCauses } from './errors.js';
import { HouseholdAccessError, householdQueries, type HouseholdScope } from './household.js';
import { privilegedMemberships } from './security/memberships.js';
export type Sql = ReturnType<typeof postgres>;
export type Database = PostgresJsDatabase;
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
export type Connection = ReturnType<typeof openConnection>;
/** Only validated version/snapshot identifiers or fixed instructions are included in this diagnostic. */
export class SchemaCompatibilityError extends Error {
  constructor(message: string) { super(message); this.name = 'SchemaCompatibilityError'; }
}
/**
 * SQLSTATE codes and `postgres.js`/Node network codes that mean the database itself is unusable for every gym:
 * the connection broke or was refused, the server is shutting down or full, the role's login is refused, or the
 * server is a read-only replica. Class `08` (connection exceptions) and the driver's `CONNECTION_*` codes count too.
 */
const connectionErrorCodes = new Set([
  '25006', // read_only_sql_transaction: failed over to, or pointed at, a read-only replica
  '28000', '28P01', // invalid authorization or password: the role's login was revoked or its password rotated
  '53300', // too_many_connections
  '57P01', '57P02', '57P03', '57P04', // admin or crash shutdown, cannot connect now, database dropped
  'CONNECT_TIMEOUT', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
]);
/**
 * Whether an error, or one of its causes (Drizzle wraps driver errors), means the database connection itself failed,
 * so work for other gyms would fail the same way and should stop instead of logging one error per gym.
 */
export function isConnectionError(error: unknown): boolean {
  for (const cause of errorCauses(error)) {
    const code = 'code' in cause ? cause.code : undefined;
    if (typeof code === 'string' && (code.startsWith('08') || code.startsWith('CONNECTION_') || connectionErrorCodes.has(code))) return true;
  }
  return false;
}
/** The updater passes the verified, highest rollback floor alongside this database's Compose configuration. */
export function assertSchemaCompatibility(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.SCHEMA_ROLLBACK_FLOOR) return;
  // A release X.Y.Z, or on an install following nightly prereleases X.Y.0-nightly.N, which the updater sorts above every
  // X.(Y-1).Z release and below X.Y.0: as (X, Y, Z, 1, 0) and (X, Y, 0, 0, N).
  const parse = (value: string | undefined) => {
    const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-nightly\.([1-9]\d*))?(?:\+[A-Za-z0-9.-]+)?$/.exec(value ?? '');
    if (!match || (match[4] !== undefined && match[3] !== '0')) return undefined;
    return [...match.slice(1, 4).map(Number), match[4] === undefined ? 1 : 0, Number(match[4] ?? 0)];
  };
  const current = parse(env.APP_VERSION), floor = parse(env.SCHEMA_ROLLBACK_FLOOR);
  if (!current || !floor || ![...current, ...floor].every(Number.isSafeInteger)) throw new SchemaCompatibilityError('Invalid or missing application/schema version; keep schema-compatibility.yaml with the database');
  const comparison = current.reduce((order, part, index) => order || part - floor[index]!, 0);
  if (comparison < 0) {
    const migratedBy = parse(env.SCHEMA_RELEASE)?.every(Number.isSafeInteger) ? env.SCHEMA_RELEASE : env.SCHEMA_ROLLBACK_FLOOR;
    const snapshot = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(env.SCHEMA_SNAPSHOT ?? '') ? env.SCHEMA_SNAPSHOT : '(see version-history.tsv)';
    throw new SchemaCompatibilityError(`Cannot start ${env.APP_VERSION}: the database was upgraded by ${migratedBy} and requires at least ${env.SCHEMA_ROLLBACK_FLOOR}. Retry ${migratedBy} or update to a compatible release, or run update.sh --rollback within that floor. To go back below it, restore pre-upgrade snapshot ${snapshot} using docs/restoring.md, if still available; update.sh --rollback checks its availability. A restore loses changes made since the upgrade.`);
  }
}
/**
 * Raw infrastructure entry point. Feature code imports scoped helpers instead.
 * context 'system' sets app.system for every connection in the pool (the authentication adapter's pool).
 */
export function openConnection(url: string, max = 20, context?: 'system') {
  // postgres.js URL parameters override connection options. Never inherit a role,
  // database or URL search path that could resolve names to objects outside public.
  const connectionUrl = new URL(url);
  connectionUrl.searchParams.set('search_path', 'public');
  const client = postgres(connectionUrl.toString(), { max, connect_timeout: 10, onnotice: () => undefined,
    connection: { search_path: 'public', ...(context === 'system' ? { 'app.system': 'on' } : {}) } });
  // No schema here: the relational tx.query API would reach every table, system tables included, without an import the lint can check.
  const db = drizzle(client);
  return { sql: client, db, close: () => client.end({ timeout: 5 }) };
}
export function validateUuid(value: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error('Expected a UUID');
  }
}
const statementTimeouts = new AsyncLocalStorage<number>();
/**
 * Runs `fn` with a PostgreSQL `statement_timeout` of `ms` milliseconds on every `forGym`, `forHousehold` and
 * `forSystem` transaction it opens, so a statement stuck in the database is cancelled (SQLSTATE 57014) and its
 * pooled connection is given back. The limit is set transaction-locally and ends with each transaction.
 */
export function withStatementTimeout<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  if (!Number.isSafeInteger(ms) || ms < 1) throw new Error('Statement timeout must be a positive integer');
  return statementTimeouts.run(ms, fn);
}
/** The limit `withStatementTimeout` set for the current async context, if any. */
export const currentStatementTimeout = (): number | undefined => statementTimeouts.getStore();
async function applyStatementTimeout(tx: Transaction) {
  const limit = statementTimeouts.getStore();
  if (limit) await tx.execute(sql`select set_config('statement_timeout', ${limit + 'ms'}, true)`);
}
export function scopedDatabase(db: Database) {
  async function forGym<T>(gymId: string, fn: (tx: Transaction) => Promise<T>): Promise<T> {
    validateUuid(gymId);
    assertNoTransaction('Nested database scope');
    return runInTransaction(() => db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.gym_id', ${gymId}, true)`);
      await applyStatementTimeout(tx);
      return fn(tx);
    }));
  }
  async function forHousehold<T>(scope: HouseholdScope, fn: (queries: Awaited<ReturnType<typeof householdQueries>>) => Promise<T>) {
    if (scope.kind === 'user') {
      validateUuid(scope.householdId);
      validateUuid(scope.userId);
    } else if (scope.kind === 'signed_link') {
      validateUuid(scope.linkId);
      if (!(scope.now instanceof Date) || !Number.isFinite(scope.now.getTime())) throw new HouseholdAccessError('household_access_denied');
    } else {
      throw new HouseholdAccessError('household_access_denied');
    }
    return forGym(scope.gymId, async (tx) => fn(await householdQueries(tx, scope)));
  }
  /**
   * One short transaction in system context, for system-table infrastructure only (lint-restricted):
   * tenancy lookup, job claiming, the webhook inbox, setup, restore. Never nests with a gym scope.
   */
  async function forSystem<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    assertNoTransaction('Nested database scope');
    return runInTransaction(() => db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.system', 'on', true)`);
      await applyStatementTimeout(tx);
      return fn(tx);
    }));
  }
  return { forGym, forHousehold, forSystem };
}
/**
 * Connections per use, budgeted against the shipped `max_connections` (`deploy/compose.yaml`) minus the slots
 * reserved for superusers. Queries beyond a pool's size wait in the pool instead of failing at the server.
 * A maintenance CLI snapshot (`update.sh` takes one before upgrading) can run beside the app's own backup.
 */
export const connectionBudget = {
  /** The app process's pool; `DATABASE_POOL_MAX` overrides it. */
  application: 8,
  /** The authentication adapter's system-context pool. */
  authentication: 2,
  /** The app's backup: the advisory-lock session and pg_dump (or pg_restore during a restore). */
  backup: 2,
  /** A maintenance CLI snapshot: one app and one system connection, the lock session, and pg_dump. */
  maintenanceCli: 4,
} as const;
let application: ReturnType<typeof scopedDatabase> | undefined;
let applicationConnection: Connection | undefined;
let systemConnection: Connection | undefined;
export async function assertRestrictedAppRole(sql: Sql): Promise<void> {
  const [role] = await sql`
    select current_user as name, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication,
      pg_has_role(current_user, 'maintenance', 'MEMBER') as maintenance_member
    from pg_roles where rolname = current_user
  `;
  if (!role || role.name !== 'app' || role.rolsuper || role.rolbypassrls || role.rolcreatedb ||
      role.rolcreaterole || role.rolreplication || role.maintenance_member) {
    throw new Error('Application requires the restricted app database role');
  }
}
export async function initializeDatabase(url: string, max: number = connectionBudget.application,
  systemMax: number = connectionBudget.authentication) {
  assertSchemaCompatibility();
  if (applicationConnection) throw new Error('Database already initialized');
  for (const size of [max, systemMax]) if (!Number.isSafeInteger(size) || size < 1) throw new Error('Pool sizes must be positive integers');
  const connection = openConnection(url, max);
  const system = openConnection(url, systemMax, 'system');
  try {
    await assertRestrictedAppRole(connection.sql);
    const names = await privilegedMemberships(connection.sql);
    if (names.length) {
      throw new Error('Database catalog check failed:\n' + names.map(name => 'app is a member of privileged role ' + name).join('\n'));
    }
    applicationConnection = connection;
    systemConnection = system;
    application = scopedDatabase(connection.db);
  } catch (error) { await connection.close(); await system.close(); throw error; }
}
export async function closeDatabase() {
  const connection = applicationConnection, system = systemConnection;
  application = undefined; applicationConnection = undefined; systemConnection = undefined;
  try { await connection?.close(); } finally { await system?.close(); }
}
function current() {
  if (!application) throw new Error('Initialize the database before serving requests');
  return application;
}
/**
 * The authentication adapter's handle: a separate two-connection app-role pool whose connections always
 * carry system context, because the adapter issues its own queries outside our transactions. Lint limits it to infra/auth.
 */
export function systemDatabase() {
  if (!systemConnection) throw new Error('Initialize the database before serving requests');
  return systemConnection.db;
}
export const forGym: ReturnType<typeof scopedDatabase>['forGym'] = (gymId, fn) => current().forGym(gymId, fn);
export const forHousehold: ReturnType<typeof scopedDatabase>['forHousehold'] = (scope, fn) => current().forHousehold(scope, fn);
export const forSystem: ReturnType<typeof scopedDatabase>['forSystem'] = (fn) => current().forSystem(fn);
/** A dedicated one-connection pool keeps the session advisory lock through Drizzle's migrations. */
export async function withMigrationConnection<T>(url: string, folder: string, after: (connection: Connection) => Promise<T>) {
  assertSchemaCompatibility();
  const connection = openConnection(url, 1);
  let locked = false;
  try {
    const [role] = await connection.sql`select current_user as name`;
    if (role?.name !== 'maintenance') throw new Error('Migrations require maintenance');
    await connection.sql`select pg_advisory_lock(${advisoryLockNamespace}::int, ${advisoryLocks.migrations}::int)`;
    locked = true;
    await migrate(connection.db, { migrationsFolder: folder });
    return await after(connection);
  } finally {
    try { if (locked) await connection.sql`select pg_advisory_unlock(${advisoryLockNamespace}::int, ${advisoryLocks.migrations}::int)`; }
    finally { await connection.close(); }
  }
}
