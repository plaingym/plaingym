// SPDX-License-Identifier: AGPL-3.0-only
import { t } from '../pipeline.messages.js';
import type { Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import type { ImportIssue, ImportMapper, ImportPlanRequest, ImportPreviewRow } from '@plaingym/shared/contracts';
import type { MutationContext } from '../../../core/interfaces/common.js';
import type { CsvRow } from '../pipeline.csv.js';
import type { BankAccountImportRead } from '../../../infra/payments/index.js';

export interface PlannedRow extends ImportPreviewRow { issues: ImportIssue[] }
export interface MapperContext extends MutationContext {
  clock: Clock;
  runId: string;
  /** The gym's IANA timezone, for dates and times written without an offset. */
  timezone: string;
  /** Complete immutable source for deterministic within-file duplicate detection after a restart. */
  sourceRows: readonly CsvRow[];
  /** Preview allows no external reads. */
  preview?: boolean;
  /** Set for a commit: storage keys it stops naming, which the pipeline deletes only once the transaction has committed. */
  releasedFiles?: string[];
  /** When the run was created, for a mapper that tells records this run wrote from older ones. Unset for a preview. */
  startedAt?: Date;
  /**
   * Set for a commit: queues a job in the chunk's own transaction, such as a notice to a member. The worker sees it only once
   * the chunk commits, a rollback drops it, and a chunk that is delivered again finds itself done and queues nothing. Give
   * the job an idempotency key as well.
   */
  enqueue?: (name: string, payload: unknown, options: { idempotencyKey?: string; maxAttempts?: number }) => Promise<void>;
  stripePaymentMethods?: {
    currency: string;
    settingsRevision: number;
    banks: ReadonlyMap<string, NonNullable<BankAccountImportRead>>;
    notConnected: ReadonlySet<string>;
    failedChecks: ReadonlySet<string>;
  };
}
/** The job must prepare the chunk again after the mapper's inputs changed. */
export class ImportPreparationChanged extends Error {}
/** Analyze must be read-only. Commit uses only the supplied short transaction and audits its domain writes. */
export interface CsvMapper {
  id: ImportMapper;
  available: boolean;
  /** Resolve external references for this chunk before opening its database transaction. */
  prepare?(rows: readonly CsvRow[], plan: ImportPlanRequest, context: MapperContext): Promise<MapperContext>;
  analyze(tx: Pick<Transaction, 'select'>, rows: readonly CsvRow[], plan: ImportPlanRequest, context: MapperContext): Promise<PlannedRow[]>;
  commit(tx: Transaction, rows: readonly PlannedRow[], context: MapperContext): Promise<number>;
}
export function mapperStub(id: ImportMapper): CsvMapper {
  return { id, available: false,
    async analyze(_tx, rows) { return rows.map((row) => ({ ...row, action: 'error', duplicateIds: [],
      issues: [{ rowNumber: row.rowNumber, column: null, code: 'unknown_reference', message: t('imports/pipeline:mapperUnavailable') }] })); },
    async commit() { throw new Error('Import mapper is unavailable'); },
  };
}
export class MapperRegistry {
  readonly #mappers = new Map<ImportMapper, CsvMapper>();
  constructor(mappers: readonly CsvMapper[]) {
    for (const mapper of mappers) {
      if (this.#mappers.has(mapper.id)) throw new Error('Duplicate import mapper');
      this.#mappers.set(mapper.id, mapper);
    }
  }
  get(id: ImportMapper): CsvMapper {
    const mapper = this.#mappers.get(id);
    if (!mapper) throw new Error('Unknown import mapper');
    return mapper;
  }
}
