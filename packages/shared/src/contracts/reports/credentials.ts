// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { dateSchema, idSchema } from '../common.js';
import { credentialHoldersSchema, credentialSettingsResponseSchema, credentialStateSchema } from '../credentials.js';
import type { EndpointContract } from '../definition.js';

/** Which holders a report lists: active members, staff profiles, or both when absent. */
export const credentialReportHolderSchema = z.enum(['members', 'staff']);
export const credentialReportSorts = ['expiresOn', 'name', 'type', 'state'] as const;
const days = z.union([z.int(), z.string().regex(/^\d{1,3}$/).transform(Number)]).pipe(z.int().min(1).max(365));
/**
 * Every filter is optional: without one the report lists every active member and staff profile for each type they may
 * hold. `withinDays` replaces each type's own expiring window for this read.
 */
export const credentialReportQuerySchema = z.strictObject({
  typeId: idSchema.optional(),
  holder: credentialReportHolderSchema.optional(),
  state: credentialStateSchema.optional(),
  withinDays: days.optional(),
  sort: z.enum(credentialReportSorts).default('expiresOn'),
  direction: z.enum(['asc', 'desc']).default('asc'),
});
/** A type the report covers; `restricted` ones are listed only to staff with `credentials.restricted`. */
export const credentialReportTypeSchema = z.strictObject({
  id: idSchema, name: z.string(), holders: credentialHoldersSchema, restricted: z.boolean(),
});
/** One holder's standing for one type, from the record that decides it (none when `missing`). */
export const credentialReportRowSchema = z.strictObject({
  holder: z.strictObject({ kind: z.enum(['member', 'staff']), id: idSchema, name: z.string() }),
  typeId: idSchema, state: credentialStateSchema, recordId: idSchema.nullable(), number: z.string().nullable(),
  issuedOn: dateSchema.nullable(), expiresOn: dateSchema.nullable(),
});
export const credentialReportResponseSchema = z.strictObject({ data: z.strictObject({
  /** The gym-zone day the states are judged on. */
  today: dateSchema,
  types: z.array(credentialReportTypeSchema),
  rows: z.array(credentialReportRowSchema),
}) });
/** Turns the dashboard's credentials tile on or off; `revision` is the gym's credential options revision (0 before any). */
export const credentialTileRequestSchema = z.strictObject({ enabled: z.boolean(), revision: z.int32().nonnegative() });

export const credentialReportContracts = {
  credentials: { method: 'get', path: '/api/reports/credentials',
    // Credentials alone open it, without the other reports' `reports.read`, so front desk sees what it records.
    permission: { kind: 'staff', capability: 'credentials.read' },
    description: 'Restricted types and their rows are left out without `credentials.restricted`; a restricted type filter reads as not found.',
    query: credentialReportQuerySchema, response: credentialReportResponseSchema },
  credentialTile: { method: 'put', path: '/api/credentials/settings/dashboard-tile',
    permission: { kind: 'staff', capability: 'settings.manage' },
    body: credentialTileRequestSchema, response: credentialSettingsResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type CredentialReportQuery = z.input<typeof credentialReportQuerySchema>;
export type CredentialReportResponse = z.infer<typeof credentialReportResponseSchema>;
export type CredentialReportRow = z.infer<typeof credentialReportRowSchema>;
export type CredentialReportType = z.infer<typeof credentialReportTypeSchema>;
export type CredentialTileRequest = z.infer<typeof credentialTileRequestSchema>;
