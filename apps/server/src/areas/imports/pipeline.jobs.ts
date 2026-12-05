// SPDX-License-Identifier: AGPL-3.0-only
import type { JobRegistration } from '../../core/registry.js';
import { z } from 'zod';
import { listedLanguage } from '@plaingym/shared';
import { idSchema } from '@plaingym/shared/contracts';
import { IMPORT_JOB, type ImportPipeline } from './pipeline.js';
// A locale this release can write in: a language pack it ships and a well-formed formatting locale.
function usable({ language, formattingLocale }: { language: string; formattingLocale: string }): boolean {
  try { return listedLanguage(language) === language && Intl.getCanonicalLocales(formattingLocale).length === 1; }
  catch { return false; }
}
// Read from a stored job: a newer release may add keys, which this one ignores after a rollback.
// `locale` is the one the run was started in; jobs queued by an earlier release have none, and one this release can't
// use (a newer release's shape or language, after a rollback) counts as none rather than failing the run.
export const importPayloadSchema = z.object({ id: idSchema,
  locale: z.object({ language: z.string().min(1), formattingLocale: z.string().min(1) }).refine(usable).optional().catch(undefined) });
export function createPipelineJobs(service: ImportPipeline): JobRegistration[] {
  // An import runs in the jobs batch lane, so the gym's webhooks and notices never wait behind one.
  return [{ id: IMPORT_JOB, lane: 'batch', handler: async (payload, context) => {
    const { id, locale } = importPayloadSchema.parse(payload);
    await service.run(context.gymId, id, context.attempt, locale);
  } }];
}

export const jobs: readonly JobRegistration[] = [];
