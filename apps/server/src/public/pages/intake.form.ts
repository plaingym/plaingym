// SPDX-License-Identifier: AGPL-3.0-only
import { AppError } from '@plaingym/shared';
import { dateSchema, publicTrialRequestSchema, type WaiverSigner, type WaiverTemplate } from '@plaingym/shared/contracts';
import { joinPhone } from '@plaingym/shared/phone-countries';
import { validateSignatureImage } from '../../areas/waivers/snapshot.js';
import { joinFieldProblems } from './join.service.js';

/** The form field a body path of the shared applicant and signer rules is typed into. */
function formField(path: string) {
  if (path === 'contact.name') return 'contactName';
  const signer = /\.signatures\.(\d+)\.signer(?:\.(name|relationship))?$/.exec(path);
  return signer ? `waiver-${signer[1]}-${signer[2] ?? 'kind'}` : path.slice(path.lastIndexOf('.') + 1);
}

/**
 * What is wrong with a refused native trial or drop-in post: its field names, each with the key of the message to show
 * under it, worded as the page script words them. Like `namesRefusedFields`, it reads only what was sent and the gym's
 * date, never names the hidden field, and decides nothing about what is refused.
 */
export async function intakeFieldProblems(fields: FormData, templates: readonly WaiverTemplate[], now: Date, timezone: string) {
  const typed = (name: string) => String(fields.get(name) ?? '');
  const value = (name: string) => typed(name).trim();
  const problems = new Map<string, string>();
  const add = (name: string, key: string) => { if (!problems.has(name)) problems.set(name, key); };
  const refuse = (path: string) => {
    const name = formField(path);
    add(name, name === 'email' ? 'fieldEmail' : name !== 'dateOfBirth' ? 'fieldInvalid'
      : dateSchema.safeParse(typed(name)).success ? 'fieldBirthDate' : 'fieldDate');
  };
  for (const name of ['firstName', 'lastName', 'dateOfBirth', 'contactName', 'email']) if (!value(name)) add(name, 'fieldRequired');
  const phone = joinPhone(typed('phoneCountry'), typed('phone'));
  const parsed = publicTrialRequestSchema.safeParse({ contact: { name: typed('contactName'), email: typed('email'), ...(phone ? { phone } : {}) },
    member: { firstName: typed('firstName'), lastName: typed('lastName'), dateOfBirth: typed('dateOfBirth') }, honeypot: '' });
  for (const issue of parsed.error?.issues ?? []) refuse(issue.path.join('.'));

  const signers = templates.map((_template, i): WaiverSigner => {
    const name = value(`waiver-${i}-name`), relationship = value(`waiver-${i}-relationship`);
    if (!name) add(`waiver-${i}-name`, 'fieldRequired');
    if (value(`waiver-${i}-kind`) !== 'guardian') return { kind: 'self', name };
    if (!relationship) add(`waiver-${i}-relationship`, 'fieldRequired');
    return { kind: 'guardian', name, relationship };
  });
  const contact = { name: value('contactName'), email: value('email'), ...(phone ? { phone } : {}) };
  const member = { firstName: value('firstName'), lastName: value('lastName'), dateOfBirth: typed('dateOfBirth') };
  for (const problem of joinFieldProblems(contact, [{ member, signatures: signers.map(signer => ({ signer })) }], now, timezone)) {
    const path = problem.path.join('.');
    if (problem.kind !== 'guardian') refuse(path);
    // A refused date of birth says nothing about who must sign.
    else if (!problems.has('dateOfBirth')) add(formField(path), 'fieldGuardian');
  }

  for (const [i] of templates.entries()) {
    const file = fields.get(`waiver-${i}-image`);
    if (!(file instanceof File) || !file.size || file.size > 256 * 1024) add(`waiver-${i}-image`, 'fieldImage');
    else {
      try { validateSignatureImage(Buffer.from(await file.arrayBuffer())); }
      catch (error) {
        if (!(error instanceof AppError) || error.code !== 'invalid_request') throw error;
        add(`waiver-${i}-image`, 'fieldPng');
      }
    }
    if (typed(`waiver-${i}-consent`) !== 'on') add(`waiver-${i}-consent`, 'fieldConsent');
  }
  return problems;
}
