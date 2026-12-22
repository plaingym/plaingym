// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { getTableColumns } from 'drizzle-orm';
import { openConnection } from './client.js';
import { uuidv7 } from './id.js';
import { attendances, classSessions, classTemplates, gyms } from './schema/index.js';
import { useTestDatabase } from './testing/database.js';
import { createFactories } from './testing/factories.js';

// The schema declares neither the `kind` columns nor `gyms.open_mat_counts_as_class`, and the database keeps them: the
// previous minor release selects them, and it has to run on this database after a rollback (README.md, 0093).
const database = useTestDatabase(), factory = createFactories(database);

it('declares none of the four columns, so no query built from the schema names them', () => {
  for (const table of [gyms, classTemplates, classSessions, attendances]) {
    const names = Object.values(getTableColumns(table)).map((column) => column.name);
    expect(names).not.toContain('kind');
    expect(names).not.toContain('open_mat_counts_as_class');
  }
});

it('stores the database defaults in new rows and keeps the checks', async () => {
  const gymId = uuidv7();
  await factory('gyms', gymId);
  const template = await factory('classTemplates', gymId);
  const session = await factory('classSessions', gymId, { templateId: template.id });
  const visit = await factory('attendances', gymId, { sessionId: session.id });
  const maintenance = openConnection(database.maintenanceUrl, 1);
  try {
    const [stored] = await maintenance.sql`select
      (select open_mat_counts_as_class from gyms where id = ${gymId}) as gym,
      (select kind from class_templates where id = ${template.id}) as template,
      (select kind from class_sessions where id = ${session.id}) as session,
      (select kind from attendances where id = ${visit.id}) as visit`;
    expect(stored).toEqual({ gym: false, template: 'class', session: 'class', visit: 'class' });
    const checks = await maintenance.sql<{ conname: string }[]>`select conname from pg_constraint
      where conname like ${'%\\_kind\\_check'} and conrelid in ('class_templates'::regclass, 'class_sessions'::regclass,
        'attendances'::regclass) order by conname`;
    expect(checks.map((row) => row.conname))
      .toEqual(['attendances_kind_check', 'class_sessions_kind_check', 'class_templates_kind_check']);
  } finally { await maintenance.close(); }
});
