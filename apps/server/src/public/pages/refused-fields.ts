// SPDX-License-Identifier: AGPL-3.0-only
import type { MiddlewareHandler } from 'hono';
import type { z } from 'zod';
import type { ErrorResponse } from '@plaingym/shared';
import type { PublicApplicant, PublicContact, WaiverSigner } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { joinFieldProblems } from './join.service.js';

/** The request body paths a visitor types or chooses. A refusal names no other path, never the hidden field's. */
const visitorField = /^(contact\.(name|email|phone)|(members\.\d+\.)?member\.(firstName|lastName|dateOfBirth)|(signers\.\d+|(members\.\d+\.)?(signatures|waivers)\.\d+\.signer)(\.(name|relationship))?)$/;

/** The one person a trial, drop-in or private lesson request is for, with the signers it carries. */
interface Applicant {
  contact: PublicContact; member?: PublicApplicant; signers?: WaiverSigner[]; waivers?: { signer: WaiverSigner }[];
}

/** The applicant and signer bounds the services check after the schema, by the paths of this request's body. */
function boundProblems(body: Applicant, now: Date, timezone: string) {
  if (!body.member) return [];
  const signers = body.signers ?? body.waivers?.map(waiver => waiver.signer) ?? [];
  return joinFieldProblems(body.contact, [{ member: body.member, signatures: signers.map(signer => ({ signer })) }], now, timezone)
    .map(problem => problem.path.join('.').replace(/^members\.0\.member\./, 'member.')
      .replace(/^members\.0\.signatures\.(\d+)\.signer/, body.signers ? 'signers.$1' : 'waivers.$1.signer'));
}

/**
 * Adds `details.fields` to a public form post's 400 that carries no details: the paths of the body that its schema
 * refuses, or else that break the applicant and signer bounds. It reads only what was sent and the gym's date, so it
 * says nothing about anyone on record, and it changes neither which requests are refused, nor the status or message.
 * Mount it after the route's body limit.
 */
export function namesRefusedFields(schema: z.ZodType): MiddlewareHandler<RequestEnvironment> {
  return async (ctx, next) => {
    await next();
    if (ctx.res.status !== 400) return;
    const refusal = await ctx.res.clone().json().catch(() => null) as ErrorResponse | null;
    if (!refusal?.error || refusal.error.details) return;
    const body: unknown = await ctx.req.json().catch(() => undefined);
    if (body === undefined) return;
    const parsed = schema.safeParse(body), context = ctx.get('context');
    const paths = parsed.success ? boundProblems(parsed.data as Applicant, context.clock.now(), context.gym.timezone)
      : parsed.error.issues.map(issue => issue.path.join('.'));
    const fields = [...new Set(paths.filter(path => visitorField.test(path)))];
    if (fields.length) ctx.res = Response.json({ ...refusal, error: { ...refusal.error, details: { fields } } }, { status: 400 });
  };
}
