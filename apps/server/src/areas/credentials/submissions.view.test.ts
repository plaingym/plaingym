// SPDX-License-Identifier: AGPL-3.0-only
// The holder's own view of a type beside a hold on a linked staff profile: the hold is only a yes (current or expiring),
// and it is read together with the member's own records, as staff read the two.
import { describe, expect, it } from 'vitest';
import { ownCredentialsView, type OwnRecordRow, type OwnTypeRow } from './submissions.js';

const today = '2026-03-09';
const type: OwnTypeRow = { id: '0195a000-0000-7000-8000-000000000001', name: 'CPR', holders: 'both', hasNumber: true, expires: true, validityMonths: 12,
  allowsProof: false, allowsSelfSubmission: true, reminderDays: [30, 7], archivedAt: null };
const record = (fields: Partial<OwnRecordRow>): OwnRecordRow => ({ id: '0195a000-0000-7000-8000-0000000000a1', typeId: type.id, number: 'N-1', issuedOn: null,
  expiresOn: null, status: 'current', hasProof: false, rejectionReason: null, verifiedAt: null, createdAt: new Date('2025-03-01Z'), ...fields });
const view = (records: OwnRecordRow[], held?: 'current' | 'expiring', waiting = false) => ownCredentialsView([type], records, today, {
  forHolder: () => true, manageable: true, waiting: new Set(waiting ? [type.id] : []), held: new Map(held ? [[type.id, held]] : []) })[0]!;

describe('a type a linked staff profile holds', () => {
  it('reads as expiring with Send when the profile\'s record is inside the window, and the member has none', () => {
    expect(view([], 'expiring')).toMatchObject({ state: 'expiring', record: null, heldOnProfile: true, canSubmit: true });
  });
  it('reads as current with no Send when the profile\'s record is outside the window', () => {
    expect(view([], 'current')).toMatchObject({ state: 'current', record: null, heldOnProfile: true, canSubmit: false });
  });
  it('keeps the member\'s own expiring record when the profile\'s is expiring too, with Send', () => {
    const own = record({ expiresOn: '2026-04-01' });
    expect(view([own], 'expiring')).toMatchObject({ state: 'expiring', record: { id: own.id }, heldOnProfile: true, canSubmit: true });
  });
  it('outranks an own record that has expired, with its history kept', () => {
    const own = record({ expiresOn: '2026-01-01' });
    const result = view([own], 'current');
    expect(result).toMatchObject({ state: 'current', record: null, heldOnProfile: true, canSubmit: false });
    expect(result.history.map(row => row.id)).toEqual([own.id]);
  });
  it('outranks an own expiring record while the hold isn\'t, but not an own record outside the window', () => {
    expect(view([record({ expiresOn: '2026-04-01' })], 'current')).toMatchObject({ state: 'current', record: null, canSubmit: false });
    const later = record({ expiresOn: '2027-03-01' });
    expect(view([later], 'current')).toMatchObject({ state: 'current', record: { id: later.id }, heldOnProfile: true, canSubmit: false });
    expect(view([later], 'expiring')).toMatchObject({ state: 'current', record: { id: later.id }, canSubmit: true });
  });
  it('shows the hold beside a waiting renewal, which stays shown and blocks a second Send', () => {
    const waiting = record({ status: 'pending', expiresOn: '2028-01-01' });
    expect(view([waiting], 'expiring')).toMatchObject({ state: 'expiring', record: null, waiting: true, heldOnProfile: true, canSubmit: false });
    expect(view([], 'expiring', true)).toMatchObject({ state: 'expiring', record: null, waiting: true, canSubmit: false });
  });
  it('changes nothing for a type no profile holds', () => {
    expect(view([record({ expiresOn: '2026-01-01' })])).toMatchObject({ state: 'expired', heldOnProfile: false, canSubmit: true });
    expect(view([], undefined, true)).toMatchObject({ state: 'pending', heldOnProfile: false, canSubmit: false });
  });
});
