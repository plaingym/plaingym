// SPDX-License-Identifier: AGPL-3.0-only
// The Credentials report: who holds which credential, who lapses next, and who is missing one the gym expects.
import { forGym } from '@plaingym/db';
import { AppError, canStaff } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { credentialDay } from '../credentials/state.js';
import { readCredentialStandings, type CredentialStandingRow } from './credentials.query.js';
import type { ReportContext } from './range.js';

type Sort = (typeof c.credentialReportSorts)[number];
/** Needs-action first: expired, expiring, pending, missing, then current. */
const stateOrder: Record<c.CredentialState, number> = { expired: 0, expiring: 1, pending: 2, missing: 3, current: 4 };
const text = (a: string, b: string) => a.localeCompare(b, 'en', { sensitivity: 'base' });
/** A row's expiry date and number as shown: one its type no longer takes stays stored but isn't shown. */
const expiryOf = (row: CredentialStandingRow) => row.type.expires ? row.record?.expiresOn ?? null : null;
const numberOf = (row: CredentialStandingRow) => row.type.hasNumber ? row.record?.number ?? null : null;
/** Rows without an expiry date (missing, or a credential that never expires) sort after every dated row in either direction. */
function compare(sort: Sort, direction: 1 | -1) {
  return (a: CredentialStandingRow, b: CredentialStandingRow) => {
    let order = 0;
    if (sort === 'expiresOn') {
      const left = expiryOf(a), right = expiryOf(b);
      if (left === null || right === null) { if (left !== right) return left === null ? 1 : -1; }
      else order = direction * (left < right ? -1 : left > right ? 1 : 0);
    } else if (sort === 'state') order = direction * (stateOrder[a.state] - stateOrder[b.state]);
    else if (sort === 'type') order = direction * text(a.type.name, b.type.name);
    else order = direction * text(a.holder.name, b.holder.name);
    return order || text(a.holder.name, b.holder.name) || text(a.type.name, b.type.name)
      || (a.holder.id < b.holder.id ? -1 : a.holder.id > b.holder.id ? 1 : 0) || (a.type.id < b.type.id ? -1 : 1);
  };
}

export function createCredentialReportService(scope: typeof forGym = forGym) {
  return {
    async get(context: ReportContext, input: c.CredentialReportQuery): Promise<c.CredentialReportResponse> {
      const query = c.credentialReportQuerySchema.parse(input);
      const includeRestricted = !!context.staff && canStaff(context.staff.roles, 'credentials.restricted');
      const today = credentialDay(context.clock.now(), context.timezone);
      const result = await scope(context.gymId, tx => readCredentialStandings(tx, { gymId: context.gymId, today, includeRestricted,
        typeId: query.typeId, holder: query.holder, state: query.state, withinDays: query.withinDays }));
      // A restricted type reads as not found for anyone who may not see it, like an archived or unknown one.
      if (!result) throw new AppError('not_found', 'Credential type not found');
      const rows = [...result.rows].sort(compare(query.sort, query.direction === 'asc' ? 1 : -1));
      return c.credentialReportResponseSchema.parse({ data: { today,
        types: result.types.map(type => ({ id: type.id, name: type.name, holders: type.holders, restricted: type.restricted })),
        rows: rows.map(row => ({ holder: row.holder, typeId: row.type.id, state: row.state, recordId: row.record?.id ?? null,
          number: numberOf(row), issuedOn: row.record?.issuedOn ?? null, expiresOn: expiryOf(row) })) } });
    },
  };
}
