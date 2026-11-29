// SPDX-License-Identifier: AGPL-3.0-only
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { beforeAll, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { ImportPlanRequest } from '@plaingym/shared/contracts';
import { TestClock } from '../../../core/clock.js';
import { IMPORT_CHUNK_SIZE } from '../pipeline.js';
import { PREVIEW_MEMORY_BYTES } from '../pipeline.budget.js';
import { autoMatch, parseCsv } from '../pipeline.csv.js';
import { peopleMapper } from './people.js';
import { richPeople } from './people.compat.fixtures.js';
import type { MapperContext } from './registry.js';

const database = useTestDatabase(), gymId = uuidv7(), clock = new TestClock('2026-10-22T12:00:00Z');
beforeAll(async () => {
  await createFactories(database)('gyms', gymId);
});

/** The mixed 100,000-row export with a Collection column, which it lacks. */
function csv() {
  const lines = richPeople(100_000).csv.trimEnd().split('\r\n');
  return lines.map((line, index) => line + (index === 0 ? ',Collection' : ',' + ['', 'automatic', 'manual'][index % 3])).join('\r\n') + '\r\n';
}
/** The V8 heap and the array buffers (the parsed cells' offsets and the file index's typed arrays) in use. */
function inUse() {
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
}

/** The memory an upload's text, parsed rows and file index hold once the first chunk of a preview is analyzed. */
async function held(policy: 'update' | 'error', mapping: ImportPlanRequest['mapping'], gc: () => void) {
  gc();
  const before = inUse();
  const text = csv(), rows = parseCsv(text).rows;
  const plan: ImportPlanRequest = { uploadId: uuidv7(), mapper: 'people', duplicatePolicy: policy, mapping };
  const context: MapperContext = {
    gymId, actor: { kind: 'system' }, clock, runId: 'memory', timezone: 'UTC', sourceRows: rows, preview: true,
  };
  // Builds the file index and caches it for these rows. The transaction returns nothing: its connection keeps the last
  // result until its next transaction, and planned rows slice the upload text, which would leave one round's text in the
  // next round's first reading.
  await database.forGym(gymId, async tx => { await peopleMapper.analyze(tx, rows.slice(0, IMPORT_CHUNK_SIZE), plan, context); });
  gc();
  const after = inUse();
  // Using the rows here keeps them, and so the cached index, alive past the reading.
  expect(rows).toHaveLength(100_000);
  return { held: after - before, bytes: Buffer.byteLength(text), rows: rows.length };
}
const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;

it.skipIf(process.env.PEOPLE_MEMORY !== '1')(
  'holds a 100,000-row update preview with both household values mapped within its preview allowance', async () => {
    // Built here, so a skipped run neither parses the export nor changes the worker's V8 flags.
    const gc = (setFlagsFromString('--expose_gc'), runInNewContext('gc')) as () => void;
    const mapping = autoMatch(parseCsv(csv()).columns).filter(item => item.targetField !== 'medicalNotes');
    expect(mapping.map(item => item.targetField)).toEqual(expect.arrayContaining(['billingDay', 'collection']));
    const rounds: { error: number; update: number }[] = [];
    let size = { bytes: 0, rows: 0 };
    for (let round = 0; round < 3; round++) {
      const without = await held('error', mapping, gc), withValues = await held('update', mapping, gc);
      rounds.push({ error: without.held, update: withValues.held });
      size = withValues;
    }
    const error = median(rounds.map(round => round.error)), update = median(rounds.map(round => round.update));
    const { bytes, rows } = size;
    const allowance = Math.min(PREVIEW_MEMORY_BYTES, 4 * 1024 * 1024 + bytes * 8 + rows * 256);
    process.stderr.write(JSON.stringify({ rounds, error, update, index: update - error, perRow: (update - error) / rows,
      bytes, allowance }) + '\n');
    expect(update).toBeLessThanOrEqual(allowance);
  }, 300_000);
