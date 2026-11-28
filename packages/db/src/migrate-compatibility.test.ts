// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { assertSchemaCompatibility } from './client.js';

it('allows the previous minor within the checked floor and refuses older images before opening the database', () => {
  const schema = { SCHEMA_ROLLBACK_FLOOR: 'v1.2.0', SCHEMA_RELEASE: 'v1.3.0', SCHEMA_SNAPSHOT: '00000000-0000-4000-8000-000000000001' };
  expect(() => assertSchemaCompatibility({ ...schema, APP_VERSION: '1.2.0' })).not.toThrow();
  expect(() => assertSchemaCompatibility({ ...schema, APP_VERSION: '1.3.0' })).not.toThrow();
  expect(() => assertSchemaCompatibility({ ...schema, APP_VERSION: '1.1.9' })).toThrow(/Cannot start 1.1.9.*v1.3.0.*v1.2.0.*00000000/);
  // Forward recovery comes first, so an owner reading only the crash log doesn't restore and lose newer data.
  expect(() => assertSchemaCompatibility({ ...schema, APP_VERSION: '1.1.9' }))
    .toThrow(/Retry v1\.3\.0 or update to a compatible release, or run update\.sh --rollback within that floor\. To go back below it, restore/);
  expect(() => assertSchemaCompatibility({ ...schema, APP_VERSION: '1.3.0+3.gabc1234' })).not.toThrow();
  expect(() => assertSchemaCompatibility({ ...schema, APP_VERSION: 'dev' })).toThrow(/Invalid or missing/);
  expect(() => assertSchemaCompatibility({ APP_VERSION: '1.0.0', SCHEMA_ROLLBACK_FLOOR: 'garbage' })).toThrow(/Invalid or missing/);
});
it("orders nightly prereleases as the updater does, as images and as the guard's floor", () => {
  const guard = (floor: string, release = floor) => ({ SCHEMA_ROLLBACK_FLOOR: floor, SCHEMA_RELEASE: release, SCHEMA_SNAPSHOT: '00000000-0000-4000-8000-000000000001' });
  // v1.1.9 < v1.2.0-nightly.2 < v1.2.0-nightly.10 < v1.2.0, a dry run's build metadata aside.
  for (const version of ['1.2.0-nightly.2', '1.2.0-nightly.10', '1.2.0', '1.2.0-nightly.2+0.gabc1234'])
    expect(() => assertSchemaCompatibility({ ...guard('v1.2.0-nightly.2'), APP_VERSION: version }), version).not.toThrow();
  for (const version of ['1.2.0-nightly.1', '1.1.9'])
    expect(() => assertSchemaCompatibility({ ...guard('v1.2.0-nightly.2', 'v1.2.0-nightly.3'), APP_VERSION: version }), version)
      .toThrow(/the database was upgraded by v1\.2\.0-nightly\.3 and requires at least v1\.2\.0-nightly\.2/);
  expect(() => assertSchemaCompatibility({ ...guard('v1.1.0'), APP_VERSION: '1.2.0-nightly.1' })).not.toThrow();
  expect(() => assertSchemaCompatibility({ ...guard('v1.2.0'), APP_VERSION: '1.2.0-nightly.9' })).toThrow(/requires at least v1\.2\.0/);
  for (const version of ['1.2.1-nightly.1', '1.2.0-nightly.0', '1.2.0-rc.1'])
    expect(() => assertSchemaCompatibility({ ...guard('v1.1.0'), APP_VERSION: version }), version).toThrow(/Invalid or missing/);
});
it('starts an image at or above a nightly floor and refuses one below it, by release order', () => {
  const guard = (floor: string, release = floor) => ({ SCHEMA_ROLLBACK_FLOOR: floor, SCHEMA_RELEASE: release, SCHEMA_SNAPSHOT: '00000000-0000-4000-8000-000000000001' });
  for (const version of ['1.2.0-nightly.3', '1.2.0-nightly.10', '1.2.0', '1.2.0-nightly.4+0.gabc1234'])
    expect(() => assertSchemaCompatibility({ ...guard('1.2.0-nightly.3'), APP_VERSION: version }), version).not.toThrow();
  for (const version of ['1.2.0-nightly.2', '1.1.9'])
    expect(() => assertSchemaCompatibility({ ...guard('1.2.0-nightly.3'), APP_VERSION: version }), version).toThrow(/Cannot start/);
  expect(() => assertSchemaCompatibility({ ...guard('1.2.0'), APP_VERSION: '1.2.0-nightly.9' })).toThrow(/Cannot start/);
  expect(() => assertSchemaCompatibility({ ...guard('1.2.0'), APP_VERSION: '1.2.1' })).not.toThrow();
  expect(() => assertSchemaCompatibility({ ...guard('1.1.0'), APP_VERSION: '1.2.0-nightly.1' })).not.toThrow();
  for (const version of ['1.2.0-rc.1', '1.2.1-nightly.1', '1.2.0-nightly.01'])
    expect(() => assertSchemaCompatibility({ ...guard('1.2.0-nightly.3'), APP_VERSION: version }), version).toThrow(/Invalid or missing/);
  // A floor in a form the updater never writes refuses every image, as an unreadable floor always has.
  for (const floor of ['1.2.1-nightly.1', '1.2.0-nightly.01', '1.2.0-rc.1'])
    expect(() => assertSchemaCompatibility({ ...guard(floor), APP_VERSION: '1.3.0' }), floor).toThrow(/Invalid or missing/);
  // An unreadable release names the floor as the version that upgraded the database.
  expect(() => assertSchemaCompatibility({ ...guard('1.2.0-nightly.3', '1.2.0-rc.1'), APP_VERSION: '1.1.9' }))
    .toThrow(/upgraded by 1\.2\.0-nightly\.3 and requires at least 1\.2\.0-nightly\.3/);
});
