// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { credentialRecords, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import * as c from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import type { Principal } from '../../core/context.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakeUploads, type Uploads } from '../../infra/storage/index.js';
import { createCredentialReviewService } from '../credentials/review.js';
import { createHouseholdAdultFacts, createMemberHouseholdContext } from '../members/household-users.context.js';
import { createPortalAuthRoutes } from './auth.routes.js';
import { createPortalCredentialRoutes } from './credentials.routes.js';
import { createPortalCredentialService } from './credentials.js';
import { adultPrincipal, answerFor, otherPayerPrincipal, outsidePrincipals, payerPrincipal, portalApp, portalFixture, portalTestHeaders,
  send, type PortalFixture } from './household.fixture.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-03-09T15:00:00Z');
let f: PortalFixture, card: string, closed: string, check: string, elsewhere: string;
const stores = new Map<string, FakeUploads>();
const uploadsFor = async (gymId: string): Promise<Uploads> => {
  if (!stores.has(gymId)) stores.set(gymId, new FakeUploads(gymId, clock));
  return stores.get(gymId)!;
};
beforeAll(async () => {
  f = await portalFixture(factory);
  card = (await factory('credentialTypes', f.gymId, { name: 'Governing body membership', holders: 'members', hasNumber: true, expires: true,
    allowsProof: true, allowsSelfSubmission: true })).id;
  closed = (await factory('credentialTypes', f.gymId, { name: 'First aid', holders: 'both', expires: false })).id;
  check = (await factory('credentialTypes', f.gymId, { name: 'Background check', holders: 'members', restricted: true, expires: true })).id;
  const otherGym = uuidv7(); await factory('gyms', otherGym);
  elsewhere = (await factory('credentialTypes', otherGym, { name: 'Elsewhere', allowsSelfSubmission: true })).id;
  await factory('credentialRecords', f.gymId, { typeId: card, memberId: f.adult.id, status: 'current', number: 'OLD-1', expiresOn: '2026-03-20',
    provider: 'Body office', reference: 'REF-1', verifiedBy: f.staffUser.id, verifiedAt: new Date('2025-03-20Z'), createdAt: new Date('2025-03-20Z') });
  await factory('credentialRecords', f.gymId, { typeId: check, memberId: f.adult.id, status: 'current', expiresOn: '2027-01-01' });
  await factory('credentialRecords', f.gymId, { typeId: card, memberId: f.outsider.id, status: 'current', number: 'OUT-1', expiresOn: '2027-01-01' });
});

const service = () => createPortalCredentialService({ households: createMemberHouseholdContext(db.forGym), householdScope: db.forHousehold, clock,
  uploadsFor, adultFacts: createHouseholdAdultFacts(db.forGym) });
const app = (principal: Principal) => portalApp(db, f, principal, createPortalCredentialRoutes(service()), clock);
const png = () => { const bytes = new Uint8Array(64); bytes.set([137, 80, 78, 71, 13, 10, 26, 10]); return bytes; };
async function submit(server: ReturnType<typeof app>, fields: Record<string, string>, file: Uint8Array | null = png()) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  if (file) form.set('file', new Blob([Uint8Array.from(file)]), 'card.png');
  // A browser declares the length of what it sends; serialize the form the same way.
  const encoded = new Request('http://localhost/', { method: 'POST', body: form });
  const body = new Uint8Array(await encoded.arrayBuffer());
  return server.request('/api/portal/credentials/submissions', { method: 'POST', body,
    headers: { origin: 'http://localhost', 'content-type': encoded.headers.get('content-type')!, 'content-length': String(body.byteLength), ...portalTestHeaders(server) } });
}
const list = async (principal: Principal) => c.portalCredentialsResponseSchema.parse(
  await answerFor(await send(app(principal), 'GET', '/api/portal/credentials'), principal.kind === 'member' ? principal.scope.householdId : '', 'list')).data;
const reason = async (response: Response) => ((await response.json()) as { error: { details?: { reason?: string[] } } }).error.details?.reason;

describe('portal credentials through the household boundary', () => {
  it('lists each member the login reads, never a restricted type, another household\'s record or staff-only details', async () => {
    const payer = await list(payerPrincipal(f));
    expect(payer.members.map(member => [member.name, member.manageable])).toEqual([['Alex Rivera', false], ['Kim Rivera', true], ['Pat Rivera', true]]);
    const alex = payer.members.find(member => member.id === f.adult.id)!;
    // Every open type for members shows, with a record or as missing.
    expect(alex.credentials.map(item => [item.type.id, item.state])).toEqual([[closed, 'missing'], [card, 'expiring']]);
    expect(alex.credentials[1]).toMatchObject({ canSubmit: false, record: { number: 'OLD-1', status: 'current' } });
    const text = JSON.stringify(payer);
    for (const hidden of ['Background check', 'OUT-1', 'Body office', 'REF-1', check, elsewhere]) expect(text).not.toContain(hidden);
    const adult = await list(adultPrincipal(f));
    expect(adult.members.map(member => member.id)).toEqual([f.adult.id]);
    expect(adult.members[0]!.credentials.map(item => item.canSubmit)).toEqual([false, true]);
    expect((await list(otherPayerPrincipal(f))).members.map(member => member.id)).toEqual([f.outsider.id]);
    for (const principal of outsidePrincipals(f)) expect([401, 403, 404]).toContain((await send(app(principal), 'GET', '/api/portal/credentials')).status);
  });

  it('lets an adult send their own renewal with a card photo, which staff approve', async () => {
    const response = await submit(app(adultPrincipal(f)), { memberId: f.adult.id, typeId: card, number: 'NEW-2', issuedOn: '2026-03-01', expiresOn: '2027-03-31' });
    const sent = c.portalCredentialSubmissionResponseSchema.parse(await answerFor(response, f.household.id, 'submit')).data;
    expect(sent).toMatchObject({ status: 'pending', state: 'pending', hasProof: true, number: 'NEW-2' });
    const [row] = await db.forGym(f.gymId, tx => tx.select().from(credentialRecords).where(eq(credentialRecords.id, sent.id)));
    expect(row).toMatchObject({ memberId: f.adult.id, submittedBy: f.adultUser.id, status: 'pending' });
    expect(row!.proofKey).toMatch(new RegExp(`^${f.gymId}/credentials/${sent.id}/`));
    // Pending never counts: the old record still decides, until staff approve.
    const cardOf = async () => (await list(adultPrincipal(f))).members[0]!.credentials.find(item => item.type.id === card)!;
    let alex = await cardOf();
    expect(alex).toMatchObject({ state: 'expiring', canSubmit: false, record: { number: 'OLD-1' } });
    expect(alex.history.map(record => record.status)).toEqual(['pending', 'current']);
    expect((await reason(await submit(app(adultPrincipal(f)), { memberId: f.adult.id, typeId: card, expiresOn: '2027-03-31' })))).toEqual(['pending']);
    const review = createCredentialReviewService({ scope: db.forGym, clock, jobs: new FakeJobs(clock), uploadsFor });
    await review.approve({ gymId: f.gymId, userId: f.staffUser.id, roles: ['front_desk'], timezone: 'UTC' }, sent.id, { revision: 1 });
    alex = await cardOf();
    expect(alex).toMatchObject({ state: 'current', canSubmit: true, record: { id: sent.id, number: 'NEW-2', status: 'current' } });
  });

  it('lets the payer send a child\'s credential, never another adult\'s, and no one another household\'s', async () => {
    const response = await submit(app(payerPrincipal(f)), { memberId: f.child.id, typeId: card, expiresOn: '2027-01-31' });
    const sent = c.portalCredentialSubmissionResponseSchema.parse(await answerFor(response, f.household.id, 'child')).data;
    const [row] = await db.forGym(f.gymId, tx => tx.select().from(credentialRecords).where(eq(credentialRecords.id, sent.id)));
    expect(row).toMatchObject({ memberId: f.child.id, submittedBy: f.payerUser.id });
    const kim = (await list(payerPrincipal(f))).members.find(member => member.id === f.child.id)!;
    expect(kim.credentials.find(item => item.type.id === card)).toMatchObject({ state: 'pending', canSubmit: false });
    expect((await submit(app(payerPrincipal(f)), { memberId: f.adult.id, typeId: card, expiresOn: '2027-01-31' })).status).toBe(403);
    expect((await submit(app(adultPrincipal(f)), { memberId: f.payer.id, typeId: card, expiresOn: '2027-01-31' })).status).toBe(404);
    expect((await submit(app(otherPayerPrincipal(f)), { memberId: f.child.id, typeId: card, expiresOn: '2027-01-31' })).status).toBe(404);
  });

  it('refuses on the server a type that takes no submissions, a restricted or another gym\'s type, and a missing or extra file', async () => {
    const server = app(payerPrincipal(f)), before = (await (await uploadsFor(f.gymId)).list(`${f.gymId}/credentials/`)).length;
    const closedResponse = await submit(server, { memberId: f.payer.id, typeId: closed }, null);
    expect(closedResponse.status).toBe(400);
    expect(await reason(closedResponse)).toEqual(['no_submission']);
    for (const typeId of [check, elsewhere]) expect((await submit(server, { memberId: f.payer.id, typeId, expiresOn: '2027-01-01' }, null)).status).toBe(404);
    expect(await reason(await submit(server, { memberId: f.payer.id, typeId: card, expiresOn: '2027-01-01' }, null))).toEqual(['proof_required']);
    expect(await reason(await submit(server, { memberId: f.payer.id, typeId: card }))).toEqual(['expiry_required']);
    const bad = await submit(server, { memberId: f.payer.id, typeId: card, expiresOn: '2027-01-01' }, new Uint8Array([1, 2, 3, 4, 5]));
    expect(await reason(bad)).toEqual(['file_type']);
    expect((await (await uploadsFor(f.gymId)).list(`${f.gymId}/credentials/`)).length).toBe(before);
  });

  it('refuses a submission while one waits on a staff profile linked to the member, before storing its file, and only for that member', async () => {
    const licence = (await factory('credentialTypes', f.gymId, { name: 'Coaching licence', holders: 'both', expires: false,
      allowsProof: true, allowsSelfSubmission: true })).id;
    const login = await factory('authUser', f.gymId);
    const profile = await factory('staffProfiles', f.gymId, { userId: login.id, memberId: f.payer.id });
    await factory('credentialRecords', f.gymId, { typeId: licence, staffProfileId: profile.id, status: 'pending', submittedBy: login.id });
    const files = async () => (await (await uploadsFor(f.gymId)).list(`${f.gymId}/credentials/`)).length, before = await files();
    const refused = await submit(app(payerPrincipal(f)), { memberId: f.payer.id, typeId: licence });
    expect(refused.status).toBe(409);
    expect(await reason(refused)).toEqual(['pending']);
    expect(await files()).toBe(before);
    // The child has nothing waiting; another household's login can't send for this household's member, nor learn of it.
    expect((await submit(app(payerPrincipal(f)), { memberId: f.child.id, typeId: licence })).status).toBe(200);
    expect((await submit(app(otherPayerPrincipal(f)), { memberId: f.payer.id, typeId: licence })).status).toBe(404);
    expect((await submit(app(otherPayerPrincipal(f)), { memberId: f.outsider.id, typeId: licence })).status).toBe(200);
  });

  it('shows a type waiting on a linked staff profile as waiting with no Send, never leaking the profile record across households or gyms', async () => {
    const gymA = await portalFixture(factory), gymB = await portalFixture(factory);
    const listOf = async (gym: PortalFixture, principal: Principal) => c.portalCredentialsResponseSchema.parse(
      await answerFor(await send(portalApp(db, gym, principal, createPortalCredentialRoutes(service()), clock), 'GET', '/api/portal/credentials'),
        principal.kind === 'member' ? principal.scope.householdId : '', 'linked-list')).data;
    const missingType = (await factory('credentialTypes', gymA.gymId, { name: 'Coaching licence', holders: 'both', expires: false, allowsSelfSubmission: true })).id;
    const expiringType = (await factory('credentialTypes', gymA.gymId, { name: 'First aid', holders: 'both', expires: true, allowsSelfSubmission: true })).id;
    const expiredType = (await factory('credentialTypes', gymA.gymId, { name: 'Safeguarding', holders: 'both', expires: true, allowsSelfSubmission: true })).id;
    const staffOnly = (await factory('credentialTypes', gymA.gymId, { name: 'Key holder', holders: 'staff', expires: false, allowsSelfSubmission: true })).id;
    const restrictedType = (await factory('credentialTypes', gymA.gymId, { name: 'Background check', holders: 'both', restricted: true })).id;
    const otherGymType = (await factory('credentialTypes', gymB.gymId, { name: 'Coaching licence', holders: 'both', expires: false, allowsSelfSubmission: true })).id;

    // Member has an expiring First aid record and an expired Safeguarding record on the member side.
    const heldRecord = await factory('credentialRecords', gymA.gymId, { typeId: expiringType, memberId: gymA.payer.id, status: 'current',
      number: 'MEM-FA', expiresOn: '2026-03-25', createdAt: new Date('2025-03-25Z') });
    const oldRecord = await factory('credentialRecords', gymA.gymId, { typeId: expiredType, memberId: gymA.payer.id, status: 'current',
      number: 'MEM-SG', expiresOn: '2026-01-01', createdAt: new Date('2025-01-01Z') });

    // A staff profile linked to gymA.payer holds pending submissions across every shape, plus staff-only and restricted types.
    const staffLogin = await factory('authUser', gymA.gymId);
    const linked = await factory('staffProfiles', gymA.gymId, { userId: staffLogin.id, memberId: gymA.payer.id });
    const staffMissing = await factory('credentialRecords', gymA.gymId, { typeId: missingType, staffProfileId: linked.id, status: 'pending',
      number: 'STF-LIC-SECRET', issuedOn: '2026-03-02', proofKey: `${gymA.gymId}/credentials/stf/1`, submittedBy: staffLogin.id });
    await factory('credentialRecords', gymA.gymId, { typeId: expiringType, staffProfileId: linked.id, status: 'pending',
      number: 'STF-FA-SECRET', expiresOn: '2027-03-25', submittedBy: staffLogin.id });
    await factory('credentialRecords', gymA.gymId, { typeId: expiredType, staffProfileId: linked.id, status: 'pending',
      number: 'STF-SG-SECRET', expiresOn: '2027-01-01', submittedBy: staffLogin.id });
    await factory('credentialRecords', gymA.gymId, { typeId: staffOnly, staffProfileId: linked.id, status: 'pending', submittedBy: staffLogin.id });
    await factory('credentialRecords', gymA.gymId, { typeId: restrictedType, staffProfileId: linked.id, status: 'pending', submittedBy: staffLogin.id });

    // Another gym's linked staff profile waits too, to confirm cross-gym isolation.
    const otherLogin = await factory('authUser', gymB.gymId);
    const otherProfile = await factory('staffProfiles', gymB.gymId, { userId: otherLogin.id, memberId: gymB.payer.id });
    await factory('credentialRecords', gymB.gymId, { typeId: otherGymType, staffProfileId: otherProfile.id, status: 'pending', submittedBy: otherLogin.id });

    const payerView = await listOf(gymA, payerPrincipal(gymA));
    const pat = payerView.members.find(member => member.id === gymA.payer.id)!;
    const byType = (member: typeof pat, typeId: string) => member.credentials.find(item => item.type.id === typeId)!;
    // Missing + linked pending -> pending standing, no record, waiting, no Send.
    expect(byType(pat, missingType)).toMatchObject({ state: 'pending', record: null, history: [], waiting: true, canSubmit: false });
    // Expiring + linked pending -> keeps expiring standing and member's own record, shows waiting, no Send.
    expect(byType(pat, expiringType)).toMatchObject({ state: 'expiring', record: { id: heldRecord.id, number: 'MEM-FA' }, waiting: true, canSubmit: false });
    expect(byType(pat, expiringType).history.map(row => row.id)).toEqual([heldRecord.id]);
    // Expired + linked pending -> pending standing, no deciding record, earlier expired member record kept in history, waiting, no Send.
    expect(byType(pat, expiredType)).toMatchObject({ state: 'pending', record: null, waiting: true, canSubmit: false });
    expect(byType(pat, expiredType).history.map(row => row.id)).toEqual([oldRecord.id]);
    // Staff-only and restricted types never appear on the portal.
    expect(pat.credentials.map(item => item.type.id).sort()).toEqual([missingType, expiringType, expiredType].sort());
    // No staff profile ID, record ID, number, date or file leaves the household boundary.
    const serialized = JSON.stringify(payerView);
    for (const secret of [linked.id, staffMissing.id, 'STF-LIC-SECRET', 'STF-FA-SECRET', 'STF-SG-SECRET', '2026-03-02', '2027-03-25', 'Key holder', 'Background check', otherGymType])
      expect(serialized).not.toContain(secret);

    // Another member in the same household (child) and another household's login see none of Pat's waiting state.
    const kim = payerView.members.find(member => member.id === gymA.child.id)!;
    expect(byType(kim, missingType)).toMatchObject({ state: 'missing', waiting: false, canSubmit: true });
    const adultView = await listOf(gymA, adultPrincipal(gymA));
    expect(adultView.members.map(member => member.id)).toEqual([gymA.adult.id]);
    expect(byType(adultView.members[0]!, missingType)).toMatchObject({ state: 'missing', waiting: false, canSubmit: true });
    const outsiderView = await listOf(gymA, otherPayerPrincipal(gymA));
    expect(byType(outsiderView.members[0]!, missingType)).toMatchObject({ state: 'missing', waiting: false, canSubmit: true });
    // Gym B sees only its own waiting type, never Gym A's.
    const gymBView = await listOf(gymB, payerPrincipal(gymB));
    expect(byType(gymBView.members.find(member => member.id === gymB.payer.id)!, otherGymType)).toMatchObject({ state: 'pending', waiting: true, canSubmit: false });
    expect(JSON.stringify(gymBView)).not.toContain(missingType);

    // Once the linked submission is no longer pending, the portal offers Send again.
    await db.forGym(gymA.gymId, tx => tx.update(credentialRecords).set({ status: 'revoked' }).where(eq(credentialRecords.id, staffMissing.id)));
    const after = (await listOf(gymA, payerPrincipal(gymA))).members.find(member => member.id === gymA.payer.id)!;
    expect(byType(after, missingType)).toMatchObject({ state: 'missing', record: null, waiting: false, canSubmit: true });
  });

  it('shows a type a linked staff profile holds as held with no Send, refuses a submission of it, and leaks only the yes across households and gyms', async () => {
    const gymA = await portalFixture(factory), gymB = await portalFixture(factory);
    const listOf = async (gym: PortalFixture, principal: Principal) => c.portalCredentialsResponseSchema.parse(
      await answerFor(await send(portalApp(db, gym, principal, createPortalCredentialRoutes(service()), clock), 'GET', '/api/portal/credentials'),
        principal.kind === 'member' ? principal.scope.householdId : '', 'held-list')).data;
    const typeOf = async (gymId: string, name: string, fields: Record<string, unknown> = {}) =>
      (await factory('credentialTypes', gymId, { name, holders: 'both', expires: true, allowsProof: true, allowsSelfSubmission: true, ...fields })).id;
    const heldType = await typeOf(gymA.gymId, 'Coaching licence'), lapsedType = await typeOf(gymA.gymId, 'First aid');
    const ownType = await typeOf(gymA.gymId, 'Safeguarding'), restrictedType = await typeOf(gymA.gymId, 'Background check', { restricted: true, allowsProof: false, allowsSelfSubmission: false });
    const otherGymType = await typeOf(gymB.gymId, 'Coaching licence');
    // The member's own record of Safeguarding is expired; the profile holds it outside the window, so the member reads it as held.
    const own = await factory('credentialRecords', gymA.gymId, { typeId: ownType, memberId: gymA.payer.id, status: 'current', number: 'MEM-SG', expiresOn: '2026-01-01' });
    // Today is 2026-03-09 and the window 30 days. Expiring on the profile only; expiring on both sides; and a renewal waiting beside an expiring hold.
    const expiringType = await typeOf(gymA.gymId, 'CPR'), bothType = await typeOf(gymA.gymId, 'Manual handling'), waitingType = await typeOf(gymA.gymId, 'Fire marshal');
    const ownBoth = await factory('credentialRecords', gymA.gymId, { typeId: bothType, memberId: gymA.payer.id, status: 'current', number: 'MEM-MH', expiresOn: '2026-04-01' });
    const ownWaiting = await factory('credentialRecords', gymA.gymId, { typeId: waitingType, memberId: gymA.payer.id, status: 'pending', number: 'MEM-FM', expiresOn: '2028-01-01' });
    const staffLogin = await factory('authUser', gymA.gymId);
    const linked = await factory('staffProfiles', gymA.gymId, { userId: staffLogin.id, memberId: gymA.payer.id });
    const heldRecord = await factory('credentialRecords', gymA.gymId, { typeId: heldType, staffProfileId: linked.id, status: 'current',
      number: 'STF-LIC-SECRET', issuedOn: '2025-02-02', expiresOn: '2027-03-25', proofKey: `${gymA.gymId}/credentials/stf/held`, submittedBy: staffLogin.id });
    await factory('credentialRecords', gymA.gymId, { typeId: lapsedType, staffProfileId: linked.id, status: 'current', expiresOn: '2026-01-01', submittedBy: staffLogin.id });
    await factory('credentialRecords', gymA.gymId, { typeId: ownType, staffProfileId: linked.id, status: 'current', expiresOn: '2027-03-25', submittedBy: staffLogin.id });
    for (const [typeId, expiresOn] of [[expiringType, '2026-03-14'], [bothType, '2026-03-20'], [waitingType, '2026-03-14']] as const) {
      await factory('credentialRecords', gymA.gymId, { typeId, staffProfileId: linked.id, status: 'current', expiresOn, submittedBy: staffLogin.id });
    }
    await factory('credentialRecords', gymA.gymId, { typeId: restrictedType, staffProfileId: linked.id, status: 'current', expiresOn: '2027-03-25', submittedBy: staffLogin.id });
    const otherLogin = await factory('authUser', gymB.gymId);
    const otherProfile = await factory('staffProfiles', gymB.gymId, { userId: otherLogin.id, memberId: gymB.payer.id });
    await factory('credentialRecords', gymB.gymId, { typeId: otherGymType, staffProfileId: otherProfile.id, status: 'current', expiresOn: '2027-03-25', submittedBy: otherLogin.id });

    const payerView = await listOf(gymA, payerPrincipal(gymA));
    const pat = payerView.members.find(member => member.id === gymA.payer.id)!;
    const byType = (member: typeof pat, typeId: string) => member.credentials.find(item => item.type.id === typeId)!;
    // Held on the profile with no member record: held, no record, no Send. Lapsed on the profile: missing, Send stays.
    expect(byType(pat, heldType)).toMatchObject({ state: 'current', record: null, history: [], waiting: false, heldOnProfile: true, canSubmit: false });
    expect(byType(pat, lapsedType)).toMatchObject({ state: 'missing', heldOnProfile: false, canSubmit: true });
    // The member's own expired record doesn't hide the hold: held, no deciding record, the own record stays in the history, no Send.
    const ownView = byType(pat, ownType);
    expect(ownView).toMatchObject({ state: 'current', record: null, heldOnProfile: true, canSubmit: false });
    expect(ownView.history.map(row => row.id)).toEqual([own.id]);
    // A profile record that is expiring shows the type as expiring and keeps Send, so a renewal can go in; so does an expiring one on both sides.
    expect(byType(pat, expiringType)).toMatchObject({ state: 'expiring', record: null, heldOnProfile: true, canSubmit: true });
    expect(byType(pat, bothType)).toMatchObject({ state: 'expiring', record: { id: ownBoth.id }, heldOnProfile: true, canSubmit: true });
    // A renewal waiting beside an expiring hold: the hold shows, the waiting stays, no second Send.
    const waitingView = byType(pat, waitingType);
    expect(waitingView).toMatchObject({ state: 'expiring', record: null, waiting: true, heldOnProfile: true, canSubmit: false });
    expect(waitingView.history.map(row => row.id)).toEqual([ownWaiting.id]);
    expect(pat.credentials.map(item => item.type.id)).not.toContain(restrictedType);
    // Nothing of the staff record crosses the boundary.
    const serialized = JSON.stringify(payerView);
    for (const secret of [linked.id, heldRecord.id, 'STF-LIC-SECRET', '2025-02-02', '2027-03-25', otherGymType]) expect(serialized).not.toContain(secret);
    // Another member of the household, another household and another gym see none of it.
    expect(byType(payerView.members.find(member => member.id === gymA.child.id)!, heldType)).toMatchObject({ state: 'missing', heldOnProfile: false, canSubmit: true });
    expect(byType((await listOf(gymA, adultPrincipal(gymA))).members[0]!, heldType)).toMatchObject({ state: 'missing', heldOnProfile: false, canSubmit: true });
    expect(byType((await listOf(gymA, otherPayerPrincipal(gymA))).members[0]!, heldType)).toMatchObject({ state: 'missing', heldOnProfile: false, canSubmit: true });
    const gymBView = await listOf(gymB, payerPrincipal(gymB));
    expect(byType(gymBView.members.find(member => member.id === gymB.payer.id)!, otherGymType)).toMatchObject({ state: 'current', heldOnProfile: true, canSubmit: false });
    expect(JSON.stringify(gymBView)).not.toContain(heldType);

    // The server refuses a send for a held type, before storing its file, and still takes the member's other types and the child's.
    const files = async () => (await (await uploadsFor(gymA.gymId)).list(`${gymA.gymId}/credentials/`)).length, before = await files();
    const refused = await submit(portalApp(db, gymA, payerPrincipal(gymA), createPortalCredentialRoutes(service()), clock),
      { memberId: gymA.payer.id, typeId: heldType, expiresOn: '2028-01-01' });
    expect(refused.status).toBe(409);
    expect(await reason(refused)).toEqual(['held']);
    expect(await files()).toBe(before);
    // An own expired record doesn't open a send beside a hold outside the window either.
    const refusedOwn = await submit(portalApp(db, gymA, payerPrincipal(gymA), createPortalCredentialRoutes(service()), clock),
      { memberId: gymA.payer.id, typeId: ownType, expiresOn: '2028-01-01' });
    expect(refusedOwn.status).toBe(409);
    expect(await reason(refusedOwn)).toEqual(['held']);
    expect(await files()).toBe(before);
    // An expiring hold takes a renewal, whether the member has a record of their own or not.
    for (const typeId of [lapsedType, expiringType, bothType]) {
      const sent = await submit(portalApp(db, gymA, payerPrincipal(gymA), createPortalCredentialRoutes(service()), clock),
        { memberId: gymA.payer.id, typeId, expiresOn: '2028-01-01' });
      expect(sent.status).toBe(200);
    }
    const childSent = await submit(portalApp(db, gymA, payerPrincipal(gymA), createPortalCredentialRoutes(service()), clock),
      { memberId: gymA.child.id, typeId: heldType, expiresOn: '2028-01-01' });
    expect(childSent.status).toBe(200);
  });
});

describe('whether the portal lists its Credentials page', () => {
  const context = async (gym: PortalFixture, principal: Principal) => {
    const households = createMemberHouseholdContext(db.forGym);
    const routes = createPortalAuthRoutes(households, { adoptMemberLanguage: async () => false }, { requireManaged: async () => { throw new Error('unused'); } },
      async () => null, service());
    const response = await send(portalApp(db, gym, principal, routes, clock), 'GET', '/api/portal/context');
    return c.portalContracts.context.response.parse(await answerFor(response, gym.household.id, 'context')).data.memberCredentials;
  };
  const gymWith = async (...types: Record<string, unknown>[]) => {
    const gym = await portalFixture(factory);
    for (const type of types) await factory('credentialTypes', gym.gymId, type);
    return gym;
  };

  it('answers no without a type for members that is open and not restricted', async () => {
    const cases = [await gymWith(), await gymWith({ holders: 'members', restricted: true }), await gymWith({ holders: 'staff' }),
      await gymWith({ holders: 'both', archivedAt: new Date('2026-01-01Z') }),
      await gymWith({ holders: 'staff' }, { holders: 'members', restricted: true }, { holders: 'members', archivedAt: new Date('2026-01-01Z') })];
    for (const gym of cases) {
      expect(await context(gym, payerPrincipal(gym))).toBe(false);
      expect(await context(gym, adultPrincipal(gym))).toBe(false);
    }
  });

  it('answers yes with one type that members hold, to the payer and an adult member alike', async () => {
    for (const holders of ['members', 'both']) {
      const gym = await gymWith({ holders: 'staff' }, { holders });
      expect(await context(gym, payerPrincipal(gym))).toBe(true);
      expect(await context(gym, adultPrincipal(gym))).toBe(true);
    }
    // Other gyms' types (this file's other gyms have some) never count.
    const empty = await gymWith();
    expect(await context(empty, payerPrincipal(empty))).toBe(false);
  });

  it('leaves the page out, without refusing access, when the read fails', async () => {
    const gym = await gymWith({ holders: 'members' });
    const routes = createPortalAuthRoutes(createMemberHouseholdContext(db.forGym), { adoptMemberLanguage: async () => false },
      { requireManaged: async () => { throw new Error('unused'); } }, async () => null, { keptForMembers: async () => { throw new Error('down'); } });
    const response = await send(portalApp(db, gym, payerPrincipal(gym), routes, clock), 'GET', '/api/portal/context');
    expect(c.portalContracts.context.response.parse(await answerFor(response, gym.household.id, 'context')).data.memberCredentials).toBe(false);
  });
});
