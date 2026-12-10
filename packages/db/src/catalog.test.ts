// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { expect, inject, it } from 'vitest';
import { closeDatabase, initializeDatabase, openConnection } from './client.js';
import { migrateDatabase } from './migrate.js';
import { applySecurity } from './security/apply.js';
import { assertCatalog } from './security/catalog.js';
import { privilegedMemberships } from './security/memberships.js';
import { cloneDatabase, databaseUrl, useTestDatabase } from './testing/database.js';
import { createFactories } from './testing/factories.js';
import { uuidv7 } from './id.js';
import { households } from './schema/members.js';
const database = useTestDatabase();
it('refuses to initialize application access with maintenance credentials', async () => {
  await expect(initializeDatabase(database.maintenanceUrl)).rejects.toThrow('restricted app');
  try { await initializeDatabase(database.appUrl); } finally { await closeDatabase(); }
});
it('lists direct and transitive privileged memberships from the app role', async () => {
  await expect(privilegedMemberships(database.app.sql)).resolves.toEqual([]);
  const admin = openConnection(databaseUrl(inject('testDatabase').adminUrl, database.name), 1);
  const sql = admin.sql;
  try {
    await sql`begin`;
    await sql`grant pg_monitor to app`;
    await sql`set local role app`;
    await expect(privilegedMemberships(sql)).resolves.toEqual([
      'pg_monitor', 'pg_read_all_settings', 'pg_read_all_stats', 'pg_stat_scan_tables',
    ]);
  } finally {
    try { await sql`rollback`; } finally { await admin.close(); }
  }
});
it('creates independent template clones with restricted app connections', async () => {
  const other = await cloneDatabase(inject('testDatabase'));
  try {
    expect(other.name).not.toBe(database.name);
    const gym = uuidv7();
    const first = createFactories(database), second = createFactories(other);
    await first('gyms', gym); await second('gyms', gym);
    await first('households', gym);
    expect(await database.forGym(gym, (tx) => tx.select().from(households))).toHaveLength(1);
    expect(await other.forGym(gym, (tx) => tx.select().from(households))).toEqual([]);
    expect(await assertCatalog(other.app.sql)).toEqual({ tableCount: 114, tenantTableCount: 102 });
  } finally { await other.cleanup(); }
});
it('serializes concurrent migration runners and keeps security setup idempotent', async () => {
  await Promise.all([migrateDatabase(database.maintenanceUrl), migrateDatabase(database.maintenanceUrl)]);
  expect(await assertCatalog(database.app.sql)).toEqual({ tableCount: 114, tenantTableCount: 102 });
});
// The image smoke test runs only where an image is built, so its copies of these values are checked here.
it('keeps the image smoke test in step with the schema and the app restore settings', async () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const smoke = read('../../../deploy/test/smoke.mjs');
  const { tableCount } = await assertCatalog(database.app.sql);
  expect(Number(/const expectedTables = (\d+);/.exec(smoke)?.[1]),
    `Update expectedTables in deploy/test/smoke.mjs to ${tableCount}`).toBe(tableCount);
  const overrides = (source: string) => /const restoreOverrides = \{([^}]*)\};/.exec(source)?.[1]?.replace(/\s/g, '');
  const app = overrides(read('../../../apps/server/src/areas/health/backups.database.ts'));
  expect(app, 'Find restoreOverrides in apps/server/src/areas/health/backups.database.ts').toBeTruthy();
  expect(overrides(smoke), 'Copy restoreOverrides into deploy/test/smoke.mjs').toBe(app);
});
it('keeps the image smoke test dump and restore arguments in step with the app', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const smoke = read('../../../deploy/test/smoke.mjs');
  const app = read('../../../apps/server/src/areas/health/backups.database.ts');
  // Every quoted option in the list but the database, which differs; the smoke names its dump file outside its lists.
  const options = (source: string, list: RegExp) => list.exec(source)?.[1]?.match(/'[^']*'/g)
    ?.filter((option) => !option.startsWith("'--dbname="));
  for (const [tool, list] of [['pg_dump', 'dumpArguments'], ['pg_restore', 'restoreArguments']] as const) {
    const expected = options(app, new RegExp(`this\\.tool\\('${tool}', \\[([^\\]]*)\\]`));
    expect(expected, `Find the ${tool} arguments in apps/server/src/areas/health/backups.database.ts`).toBeTruthy();
    expect(options(smoke, new RegExp(`const ${list} = \\[([^\\]]*)\\]`)),
      `Copy the ${tool} arguments into ${list} in deploy/test/smoke.mjs`).toEqual(expected);
  }
});
/**
 * How the smoke test's `connection` string differs from the variables the app's `tool()` connects pg_dump and pg_restore with,
 * checked in both directions: what the smoke lacks or sets differently, and what it sets that the app no longer does.
 */
function connectionDrift(app: string, smoke: string): string[] {
  const tool = /async tool\(([\s\S]*?)const command = this\.tools\(/.exec(app)?.[1] ?? '';
  const names = new Set([...tool.matchAll(/\b(PG[A-Z_]+):/g)].map((match) => match[1]!));
  if (!names.size) return ['Find the variables of tool() in apps/server/src/areas/health/backups.database.ts'];
  const connection = /const connection = '([^']*)'/.exec(smoke)?.[1] ?? '';
  const copied = new Map([...connection.matchAll(/\b(PG[A-Z_]+)=("[^"]*"|\S+)/g)].map((match) => [match[1]!, match[2]!]));
  // The smoke sets the database and options in its dump and restore commands; inside the Compose network it uses
  // the default port and no TLS.
  const elsewhere = ['PGDATABASE', 'PGOPTIONS', 'PGPORT', 'PGSSLMODE'];
  return [
    // A backtick literal with a placeholder has no fixed value to compare.
    ...[...tool.matchAll(/\b(PG[A-Z_]+): (?:'([^']*)'|"([^"]*)"|`([^`]*)`)/g)].filter((match) => !match[4]?.includes('${'))
      .map((match) => ({ name: match[1]!, value: (match[2] ?? match[3] ?? match[4])! }))
      .filter(({ name, value }) => copied.get(name) !== value)
      .map(({ name, value }) => `Set ${name}=${value} in the connection in deploy/test/smoke.mjs`),
    ...[...names].filter((name) => !copied.has(name) && !elsewhere.includes(name))
      .map((name) => `Add ${name} to the connection in deploy/test/smoke.mjs`),
    ...[...copied.keys()].filter((name) => !names.has(name)).map((name) =>
      `Remove ${name} from the connection in deploy/test/smoke.mjs, or set it in tool() in apps/server/src/areas/health/backups.database.ts`),
  ];
}
it('keeps the image smoke test\'s connection variables in step with the app', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const smoke = read('../../../deploy/test/smoke.mjs');
  const app = read('../../../apps/server/src/areas/health/backups.database.ts');
  expect(connectionDrift(app, smoke)).toEqual([]);
  const changed = (source: string, from: string, to: string) => {
    expect(source).toContain(from);
    return source.replace(from, to);
  };
  const reports = (name: string) => expect.arrayContaining([expect.stringContaining(name)]);
  expect(connectionDrift(changed(app, "PGCONNECT_TIMEOUT: '10'", "PGCONNECT_TIMEOUT: '20'"), smoke))
    .toEqual(reports('PGCONNECT_TIMEOUT'));
  expect(connectionDrift(changed(app, "PGUSER: 'maintenance',", "PGUSER: 'maintenance', PGAPPNAME: 'plaingym',"), smoke))
    .toEqual(reports('PGAPPNAME'));
  expect(connectionDrift(app, changed(smoke, 'PGUSER=maintenance', 'PGUSER=postgres'))).toEqual(reports('PGUSER'));
  const timeout = (literal: string) => changed(app, "PGCONNECT_TIMEOUT: '10'", `PGCONNECT_TIMEOUT: ${literal}`);
  expect(connectionDrift(timeout('"20"'), smoke)).toEqual(reports('PGCONNECT_TIMEOUT'));
  expect(connectionDrift(timeout('`20`'), smoke)).toEqual(reports('PGCONNECT_TIMEOUT'));
  expect(connectionDrift(timeout('"10"'), smoke)).toEqual([]);
  expect(connectionDrift(timeout('`${timeout}`'), smoke)).toEqual([]);
  expect(connectionDrift(changed(app, " PGCONNECT_TIMEOUT: '10',", ''), smoke)).toEqual(reports('PGCONNECT_TIMEOUT'));
  expect(connectionDrift(app, changed(smoke, 'PGCONNECT_TIMEOUT=10', 'PGCONNECT_TIMEOUT=10 PGAPPNAME=smoke')))
    .toEqual(reports('PGAPPNAME'));
});
it('detects policy, FORCE, unregistered table and privilege drift', async () => {
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    await maintenance.sql`alter table members no force row level security`;
    await expect(assertCatalog(database.app.sql)).rejects.toThrow('members: invalid forced gym policy');
    await applySecurity(maintenance.sql);
    await maintenance.sql`alter table members disable row level security`;
    await applySecurity(maintenance.sql);
    await expect(assertCatalog(database.app.sql)).rejects.toThrow('members: invalid forced gym policy');
    await maintenance.sql`alter table members enable row level security`;
    await applySecurity(maintenance.sql);
    await maintenance.sql`create policy permissive_leak on members for select to app using (true)`;
    await expect(assertCatalog(database.app.sql)).rejects.toThrow('members: invalid forced gym policy');
    await maintenance.sql`drop policy permissive_leak on members`;
    await maintenance.sql`grant update on audit_events to app`;
    await expect(assertCatalog(database.app.sql)).rejects.toThrow('audit_events');
    await applySecurity(maintenance.sql);
    await maintenance.sql`grant update (snapshot) on waiver_signatures to app`;
    await expect(assertCatalog(database.app.sql)).rejects.toThrow('waiver_signatures.snapshot');
    await applySecurity(maintenance.sql);
    await assertCatalog(database.app.sql);
    await maintenance.sql`grant truncate on members to app`;
    await expect(assertCatalog(database.app.sql)).rejects.toThrow('members: unexpected table privileges');
    await maintenance.sql`revoke truncate on members from app`;
    await maintenance.sql`create table rogue (id uuid primary key)`;
    await expect(assertCatalog(database.app.sql)).rejects.toThrow('rogue: unregistered system table');
    await maintenance.sql`drop table rogue`;
    await maintenance.sql`revoke select on members from app`;
    await applySecurity(maintenance.sql);
    await expect(assertCatalog(database.app.sql)).rejects.toThrow('members: unexpected table privileges');
    await maintenance.sql`grant select on members to app`;
    // System tables: their declared access policies, ENABLE and FORCE are all checked too.
    await maintenance.sql`create policy gym_leak on gyms for select to app using (true)`;
    await expect(assertCatalog(database.app.sql)).rejects.toThrow('gyms: invalid system access policy');
    await maintenance.sql`drop policy gym_leak on gyms`;
    await maintenance.sql`alter table auth_user no force row level security`;
    await expect(assertCatalog(database.app.sql)).rejects.toThrow('auth_user: invalid system access policy');
    await applySecurity(maintenance.sql);
    await maintenance.sql`alter table jobs disable row level security`;
    await expect(assertCatalog(database.app.sql)).rejects.toThrow('jobs: invalid system access policy');
    await maintenance.sql`alter table jobs enable row level security`;
    await applySecurity(maintenance.sql);
    await maintenance.sql`drop policy stripe_events_gym_policy on stripe_events`;
    await maintenance.sql`create policy stripe_events_gym_policy on stripe_events to app using (current_setting('app.system', true) = 'on' or true)`;
    await expect(assertCatalog(database.app.sql)).rejects.toThrow('stripe_events: invalid system access policy');
  } finally { await maintenance.close(); }
});
