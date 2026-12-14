// SPDX-License-Identifier: AGPL-3.0-only
// What the cross-gym sweep aims at another gym: a gym's records, found by name, and requests built from the running
// OpenAPI document, so a route added to the application is swept without anyone widening a list by hand.
import { createClass, expect, missingId, type Document, type Operation, type RecordId, type Schema } from '../support.js';
import { signaturePng } from '../portal.js';
import { listRange } from '../dates.js';
import type { Context } from './support.js';

export interface Route { method: string; path: string; operation: Operation; kind: string; purpose?: string }
export const routeKey = (route: Pick<Route, 'method' | 'path'>) => `${route.method} ${route.path}`;

/** Routes the multi-gym sweep leaves out, each for a stated reason. The sweep fails if one stops matching a route, so the list can't rot. */
export const outOfScope: { pattern: RegExp; reason: string }[] = [
  { pattern: /^\/api\/demo(\/|$)/, reason: 'sandbox routes exist only in demo mode' },
  { pattern: /^\/api\/setup(\/|$)/, reason: 'the first-run wizard of a single-gym install; a multi-gym install creates its gyms with the CLI' },
  { pattern: /^\/api\/health\/(update|auto-update)$/, reason: 'the install\'s own release state, not gym data' },
  { pattern: /^\/api\/website\/design\/preview\/\{version\}\//, reason: 'a website design preview\'s stylesheet and files are named by content hashes, not record IDs; the design API tests request them across gyms' },
];

/** Every operation of the document, split into the ones the sweep covers (everything that isn't public) and the ones it leaves out. */
export function routesOf(document: Document) {
  const swept: Route[] = [], excluded: Route[] = [], open: Route[] = [];
  for (const [path, operations] of Object.entries(document.paths)) for (const [method, operation] of Object.entries(operations)) {
    if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
    const route = { method: method.toUpperCase(), path, operation, kind: operation.permission.kind, purpose: operation.permission.purpose };
    if (route.kind === 'public') open.push(route);
    else if (outOfScope.some((entry) => entry.pattern.test(path))) excluded.push(route);
    else swept.push(route);
  }
  return { swept, excluded, open };
}

/** What one gym holds that no other gym may ever see: its resource IDs, names and addresses. */
export interface Target { ids: Record<string, string>; secrets: string[]; checkinCode: string }

/** The open requests of a gym's cover classes that start within the hour, which `coverRequestOf` passes over. Left open, one would
 * change between a slice's two snapshots when its class starts, since a class shows its request only while it is ahead. */
export function passedOverCoverRequests(rows: readonly { id: string; name: string; startsAt: string; coverRequest: { id: string } | null }[],
  name: string, now: number) {
  return rows.filter((row) => row.name === name && row.coverRequest !== null && Date.parse(row.startsAt) <= now + 3_600_000)
    .map((row) => ({ sessionId: row.id, requestId: row.coverRequest!.id }));
}

/** An open cover request on a class of its own, apart from the gym's class, which other specs and the sweep's controls use.
 * A later slice or run finds it again while the class is more than an hour ahead, after withdrawing the open request of each
 * cover class within the hour (`passedOverCoverRequests`). It answers the class's ID and the request's. */
export async function coverRequestOf(gym: Context, coachId: string): Promise<{ sessionId: string; requestId: string }> {
  const name = gym.name + ' cover class', now = Date.now();
  const listed = await gym.owner.json<{ data: { id: string; name: string; startsAt: string; coverRequest: { id: string } | null }[] }>('/api/schedule/sessions?'
    + new URLSearchParams({ from: new Date(now).toISOString(), until: new Date(now + 14 * 86_400_000).toISOString(), status: 'scheduled', limit: '100' }));
  // An earlier run's cover class within the hour is passed over: withdraw its request, so no class starts with one open during a slice.
  for (const passed of passedOverCoverRequests(listed.data, name, now))
    await gym.owner.json(`/api/schedule/sessions/${passed.sessionId}/cover-request/withdraw`, 'POST', { requestId: passed.requestId });
  const found = listed.data.find((row) => row.name === name && row.coverRequest !== null && Date.parse(row.startsAt) > now + 3_600_000);
  if (found?.coverRequest) return { sessionId: found.id, requestId: found.coverRequest.id };
  const session = await createClass(gym.owner, name, { programId: gym.program.id });
  // A request is for the class's coach, so the class needs one first.
  await gym.owner.json(`/api/schedule/sessions/${session.id}/coach`, 'POST', { coachId, revision: session.revision });
  const asked = (await gym.owner.json<{ data: { coverRequest: { id: string } | null } }>(`/api/schedule/sessions/${session.id}/cover-request`, 'POST', {})).data;
  expect(asked.coverRequest?.id, `${gym.slug} fixture holds a cover request`).toBeTruthy();
  return { sessionId: session.id, requestId: asked.coverRequest!.id };
}

export async function targetOf(gym: Context): Promise<Target> {
  const { owner } = gym;
  const discount = (await owner.json<{ data: RecordId }>('/api/billing/discounts', 'POST', {
    name: gym.name + ' discount ' + crypto.randomUUID(), currency: 'USD', waivesSignupFee: true, planIds: [gym.planId],
  })).data;
  const roles = (await owner.json<{ data: (RecordId & { userId: string })[] }>('/api/staff/roles?limit=100')).data;
  const profiles = (await owner.json<{ data: RecordId[] }>('/api/staff/profiles?limit=100')).data;
  const householdUsers = (await owner.json<{ data: RecordId[] }>(`/api/households/${gym.householdId}/users?limit=100`)).data;
  const cover = await coverRequestOf(gym, profiles[0]?.id ?? missingId);
  // An invitation nobody has accepted, so revoking one is aimed at a real record too.
  await owner.json(`/api/households/${gym.householdId}/portal-invitations`, 'POST', { email: `pending-${crypto.randomUUID()}@${gym.slug}.example.invalid`, delivery: 'print', scope: 'payer' });
  const invitations = (await owner.json<{ data: RecordId[] }>(`/api/households/${gym.householdId}/portal-invitations`)).data;
  // The member's QR check-in code, issued by the household (reading it shows no code until one is issued).
  const codePath = `/api/portal/members/${gym.student.id}/checkin-code`;
  const state = (await gym.household.json<{ data: { revision: number } }>(codePath)).data;
  const checkin = (await gym.household.json<{ data: { code: string } }>(codePath, 'POST', { revision: state.revision })).data;
  expect(checkin.code).toBeTruthy();
  // Private website previews need a real photo even while the public website is off.
  // Reuse it across sweep slices so fixture preparation cannot exhaust the gallery.
  const website = (await owner.json<{ data: { revision: number; photos: RecordId[] } }>('/api/website')).data;
  const photo = website.photos[0] ?? (await owner.json<{ data: { photos: RecordId[] } }>('/api/website/photos', 'POST',
    { revision: website.revision, contentType: 'image/png', base64: signaturePng().toString('base64'), alt: gym.name + ' mats' })).data.photos.at(-1)!;
  expect((await owner.request('/api/website/photos/' + photo.id)).status).toBe(200);
  // A text display document, reused across sweep slices so they stay under the gym's 50.
  const documentTitle = gym.name + ' house rules';
  const documents = (await owner.json<{ data: (RecordId & { title: string })[] }>('/api/displays/documents')).data;
  const displayDocument = documents.find((row) => row.title === documentTitle) ?? (await owner.json<{ data: RecordId }>('/api/displays/documents', 'POST',
    { kind: 'text', title: documentTitle, body: 'Be kind to every training partner.' })).data;
  // A promotion for the gym's student, reused across sweep slices so PATCH /api/promotions/{id} targets a real record.
  const promotions = (await owner.json<{ data: RecordId[] }>(`/api/promotions?memberId=${gym.student.id}&limit=100`)).data;
  const promotion = promotions[0] ?? (await owner.json<{ data: RecordId }>('/api/promotions', 'POST', {
    memberId: gym.student.id, programId: gym.program.id, rankId: gym.rankId, rankSystemId: gym.rankSystemId,
    subRank: 0, promotedAt: new Date(Date.now() - 86_400_000).toISOString(),
  })).data;
  const ids: Record<string, string> = { memberId: gym.student.id, householdId: gym.householdId, sessionId: gym.sessionId, bookingId: gym.bookingId,
    invoiceId: gym.invoiceId, signatureId: gym.signatureId, deviceId: gym.deviceId, tagId: gym.tagId, programId: gym.program.id, rankSystemId: gym.rankSystemId,
    rankId: gym.rankId, promotionId: promotion.id, staffRoleId: roles.at(-1)?.id ?? missingId, userId: roles.at(-1)?.userId ?? missingId, staffProfileId: profiles[0]?.id ?? missingId,
    templateId: gym.templateId, planId: gym.planId, householdUserId: householdUsers[0]?.id ?? missingId, invitationId: invitations[0]?.id ?? missingId,
    chargeTypeId: gym.chargeTypeId, packId: gym.classPackId, discountId: discount.id, taxRateId: gym.taxRateId, membershipId: gym.membershipId, paymentId: gym.paymentId, refundId: gym.refundId,
    paymentMethodId: gym.paymentMethodId, linkId: gym.linkId, campaignId: gym.campaignId, announcementId: gym.announcementId, attendanceId: gym.attendanceId, scheduleTemplateId: gym.scheduleTemplateId, classTagId: gym.classTagId,
    exportId: gym.exportId, importId: gym.importId, uploadId: gym.uploadId, previewId: gym.previewId, paidInvoiceId: gym.paidInvoiceId, photoId: photo.id,
    instructorId: gym.instructorId, windowId: gym.windowId, timeOffId: gym.timeOffId, lessonTypeId: gym.lessonTypeId, privateBookingId: gym.privateBookingId,
    timerId: gym.timerId, coverSessionId: cover.sessionId, coverRequestId: cover.requestId, displayDocumentId: displayDocument.id,
    // The credential routes name a credential type `typeId` and a credential record `recordId`.
    typeId: gym.credentialTypeId, recordId: gym.credentialRecordId };
  // Every kind of record exists in the gym's fixtures: an ID nothing holds would make a refusal prove nothing.
  for (const [name, id] of Object.entries(ids)) expect(id, `${gym.slug} fixture holds a ${name}`).toBeTruthy();
  const secrets = [...new Set([...Object.values(ids).filter((value) => value !== missingId), gym.gymId, gym.name, gym.student.lastName, gym.sessionName,
    `@${gym.slug}.example.invalid`, gym.kioskToken, checkin.code, gym.stripeKey])];
  return { ids, secrets, checkinCode: checkin.code };
}

/** The routes whose body's `requestId` names the session's cover request; on other routes it is an idempotency key. */
const coverActions = new Set(['POST /api/schedule/sessions/{id}/cover', 'POST /api/schedule/sessions/{id}/cover-request/withdraw']);

/** The ID in `target` that a path parameter names. A bare `id` is the resource its route is about. */
export function idFor(route: Route, name: string, target: Target) {
  const { ids } = target;
  // A receipt exists for a paid invoice only.
  if (name === 'invoiceId' && route.path.endsWith('/receipt')) return ids.paidInvoiceId ?? missingId;
  if (name === 'id' && route.path.includes('/previews/')) return ids.previewId ?? missingId;
  // A private lesson route's booking is a private lesson, not a class booking.
  if (name === 'bookingId' && route.path.includes('/privates/bookings/')) return ids.privateBookingId ?? missingId;
  // A cover action's request is on the cover class, and the route finds the request by both IDs.
  if (name === 'id' && coverActions.has(routeKey(route))) return ids.coverSessionId ?? missingId;
  if (name !== 'id') return ids[name] ?? missingId;
  const kinds: [RegExp, string][] = [[/^\/api\/(portal\/)?bookings(\/|$)|\/bookings\/\{id\}/, 'bookingId'], [/^\/api\/attendance/, 'attendanceId'],[/^\/api\/programs/, 'programId'], [/^\/api\/rank-systems/, 'rankSystemId'],
    [/^\/api\/ranks/, 'rankId'], [/^\/api\/promotions/, 'promotionId'], [/^\/api\/schedule\/sessions/, 'sessionId'], [/^\/api\/schedule\/templates/, 'scheduleTemplateId'], [/^\/api\/schedule\/tags/, 'classTagId'],
    [/^\/api\/kiosk\/devices/, 'deviceId'], [/^\/api\/exports/, 'exportId'], [/^\/api\/imports/, 'importId'], [/^\/api\/timers/, 'timerId'], [/^\/api\/displays\/documents/, 'displayDocumentId']];
  const kind = kinds.find(([pattern]) => pattern.test(route.path));
  return (kind && ids[kind[1]]) ?? missingId;
}
export const pathFor = (route: Route, target: Target) => route.path.replace(/\{(\w+)\}/g, (_, name: string) => idFor(route, name, target));
export const pathParams = (route: Route) => [...route.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!);

/** A record ID property's own kind, where its name doesn't say it (a coach is a staff profile). */
const idAliases: Record<string, string> = { coachId: 'staffProfileId', dropInChargeTypeId: 'chargeTypeId', tagIds: 'classTagId', programIds: 'programId', taxRateIds: 'taxRateId',
  memberIds: 'memberId', householdIds: 'householdId' };
const idNamed = (name: string, target: Target) => target.ids[idAliases[name] ?? name] ?? target.ids[name.replace(/Ids$/, 'Id')];

/** What the PNG a photo or logo body carries, as base64. */
const imageBase64 = () => signaturePng().toString('base64');
const patterns: [string, string][] = [['{2}$', 'US'], ['#[0-9a-fA-F]', '#aabbcc'], ['2[0-3]', '12:00'], ['\\S+', 'leaked'], ['{3}$', 'USD'], ['{64}', 'a'.repeat(64)],
  ['[a-z][a-z0-9-]*', 'leaked'], ['{4,12}', '9999'], ['{4,8}', '9999'], ['utc|', 'UTC'], ['rk_', 'rk_test_leaked'], ['AGE-SECRET', 'AGE-SECRET-KEY-1LEAKED'],
  ['(0|[1-9][0-9]*)', '0'], ['A-Za-z0-9+/]', imageBase64()]]; // the last is the base64 patterns

export interface Aim { target: Target; /** The revision a record's body must carry, by route; 1 when unknown. */ revision?: number; /** Also fill optional properties that name a record. */ optionalIds: boolean; /** The instant a list's date range and a request's dates are computed from; the current time when left out. */ now?: number }

function stringOf(schema: Schema, name: string, aim: Aim) {
  if (schema.format === 'uuid') return idNamed(name, aim.target) ?? missingId;
  const at = (aim.now ?? Date.now()) + 2 * 86_400_000;
  if (schema.format === 'date') return new Date(at).toISOString().slice(0, 10);
  if (schema.format === 'date-time') return new Date(at).toISOString();
  if (schema.format === 'email') return 'leak@example.invalid';
  if (schema.format === 'uri') return 'https://example.invalid/leak';
  if (schema.pattern) return patterns.find(([part]) => schema.pattern!.includes(part))?.[1] ?? 'leaked';
  return 'Leaked'.padEnd(schema.minLength ?? 0, 'x');
}
const namesRecord = (name: string, schema: Schema) => (schema.format === 'uuid' || schema.items?.format === 'uuid') && /Ids?$/.test(name);
const hasIdProperty = (schema: Schema): boolean => Object.entries(schema.properties ?? {}).some(([name, property]) => namesRecord(name, property)
  || (property.type === 'object' && hasIdProperty(property)) || (property.type === 'array' && !!property.items && hasIdProperty(property.items)));

/** A valid value for `schema`: required properties, and the optional ones that name a record when `aim.optionalIds`. */
export function valueOf(schema: Schema, name: string, aim: Aim): unknown {
  const options = schema.anyOf ?? schema.oneOf;
  if (options?.length) return valueOf(options.find((option) => option.type !== 'null') ?? options[0]!, name, aim);
  // The image bodies carry a PNG, so a type the PNG doesn't match is not what stops them.
  if (schema.enum) return name === 'contentType' && schema.enum.includes('image/png') ? 'image/png' : schema.enum[0];
  switch (schema.type) {
    case 'string': return stringOf(schema, name, aim);
    case 'integer': case 'number': return name === 'revision' ? aim.revision ?? 1 : typeof schema.minimum === 'number' ? schema.minimum + (schema.exclusiveMinimum ? 1 : 0) || 1 : 1;
    case 'boolean': return false;
    case 'array': {
      const item = schema.items;
      if (!item) return [];
      if (item.format === 'uuid') { const id = idNamed(name, aim.target); return id ? [id] : (schema.minItems ?? 0) > 0 ? [missingId] : []; }
      return (schema.minItems ?? 0) > 0 || (item.type === 'object' && hasIdProperty(item)) ? [valueOf(item, name, aim)] : [];
    }
    case 'object': {
      const out: Record<string, unknown> = {}, required = new Set(schema.required ?? []);
      for (const [key, property] of Object.entries(schema.properties ?? {}))
        if (required.has(key) || (aim.optionalIds && namesRecord(key, property))) out[key] = valueOf(property, key, aim);
      // An update that changes nothing is refused for its shape, so one that carries only a revision changes the first plain field,
      // or else its first date (a membership update takes only a price or a due date).
      if (Object.keys(out).every((key) => key === 'revision') && 'revision' in out) {
        const fields = Object.entries(schema.properties ?? {}).filter(([key]) => key !== 'revision');
        const plain = fields.find(([, property]) => ['string', 'number'].includes(property.type ?? '') && !property.format)
          ?? fields.find(([, property]) => property.type === 'string' && property.format === 'date');
        if (plain) out[plain[0]] = valueOf(plain[1], plain[0], aim);
      }
      // A class or window that ends after it starts.
      if (typeof out.startsAt === 'string' && typeof out.endsAt === 'string') out.endsAt = new Date(Date.parse(out.startsAt) + 3_600_000).toISOString();
      return out;
    }
    default: return null;
  }
}

/** The JSON bodies a route takes, one per alternative the schema offers (a link request has one per purpose). */
export function bodiesOf(route: Route, aim: Aim): unknown[] {
  const schema = route.operation.requestBody?.content['application/json']?.schema;
  if (!schema) return [];
  const alternatives = schema.anyOf ?? schema.oneOf;
  const bodies = (alternatives ?? [schema]).map((alternative) => valueOf(alternative, '', aim));
  // OpenAPI cannot express this refinement: a member recipient is valid only for the text channel.
  if (routeKey(route) === 'POST /api/links/send') return bodies.flatMap(body => {
    const fields = { ...body as Record<string, unknown> };
    delete fields.recipientMemberId;
    return [{ ...fields, channel: 'email' }, { ...fields, channel: 'sms', recipientMemberId: aim.target.ids.memberId }];
  });
  // A cover action names its session's request, and `requestId` elsewhere is an idempotency key, so only these routes take the target's request.
  if (coverActions.has(routeKey(route))) return bodies.map((body) => ({ ...(body as Record<string, unknown>), requestId: aim.target.ids.coverRequestId ?? missingId }));
  return bodies;
}
export const hasJsonBody = (route: Route) => !!route.operation.requestBody?.content['application/json'];
/** Whether a body or query holds any of the target's record IDs, so the route is aimed at the target even with no ID in its path. */
export function namesTarget(value: unknown, target: Target): boolean {
  const ids = new Set(Object.values(target.ids).filter((id) => id !== missingId));
  const walk = (node: unknown): boolean => typeof node === 'string' ? ids.has(node) : Array.isArray(node) ? node.some(walk)
    : node && typeof node === 'object' ? Object.values(node).some(walk) : false;
  return walk(value);
}

/** The query string of a request: every required parameter, and (when `aim.optionalIds`) the optional ones that filter by a record,
 * aimed at `aim.target`. Without them a list shows everything the gym holds. */
export function queryOf(route: Route, aim: Aim) {
  const query = new URLSearchParams();
  const known: Record<string, string> = { ...listRange(aim.now ?? Date.now()), limit: '100', offset: '0' };
  for (const parameter of route.operation.parameters ?? []) {
    if (parameter.in !== 'query') continue;
    // A `tagId` filter names a class tag, apart from the member list's, which names a member tag.
    const name = parameter.name === 'tagId' && !/^\/api\/members(\/|$)/.test(route.path) ? 'classTagId' : parameter.name;
    const schema = parameter.schema ?? {}, id = schema.format === 'uuid' && (aim.optionalIds || parameter.required) ? idNamed(name, aim.target) : undefined;
    // A range of calendar dates (private lesson open times) takes the days of the same instants.
    if (parameter.name in known && parameter.required) query.set(parameter.name, schema.format === 'date' ? known[parameter.name]!.slice(0, 10) : known[parameter.name]!);
    else if (id) query.set(parameter.name, id);
    else if (parameter.required) query.set(parameter.name, String(valueOf(schema, parameter.name, aim)));
  }
  const text = query.toString();
  return text ? '?' + text : '';
}

const takes = (route: Route, name: string) => !!route.operation.parameters?.some((parameter) => parameter.in === 'query' && parameter.name === name);
const pagesByOffset = (route: Route) => takes(route, 'offset');
/** A list that pages by a cursor: each page's `pagination.nextAfter` is the `after` of the next one. */
const pagesByCursor = (route: Route) => takes(route, 'after');

/** The query a snapshot reads a list with: `queryOf`'s, and for a list that pages the page from `offset`, or after the
 * cursor `after`, with the most rows one holds (100; 50 by default). */
export function snapshotQuery(route: Route, aim: Aim, offset = 0, after?: string) {
  const query = new URLSearchParams(queryOf(route, aim).slice(1));
  if (pagesByOffset(route)) {
    query.set('limit', '100');
    query.set('offset', String(offset));
  } else if (pagesByCursor(route)) {
    query.set('limit', '100');
    if (after) query.set('after', after);
  }
  const text = query.toString();
  return text ? '?' + text : '';
}

/** Every row of a list as the gym's owner reads it, page by page up to its total or its last cursor; nothing for a route
 * that answers no list. */
async function everyRow(gym: Context, route: Route, aim: Aim) {
  const rows: unknown[] = [], cursors = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const response = await gym.owner.request<{ data?: unknown; pagination?: { total?: number; nextAfter?: string | null } }>(
      route.path + snapshotQuery(route, aim, rows.length, after));
    if (response.status !== 200 || !Array.isArray(response.body?.data)) {
      // A list that stopped part way would leave the records past that page out of the comparison.
      expect(rows.length, `${route.path} answered ${response.status} past its first page`).toBe(0);
      return undefined;
    }
    rows.push(...response.body.data);
    if (pagesByCursor(route)) {
      const next = response.body.pagination?.nextAfter;
      if (!next) return rows;
      expect(cursors.has(next), `${route.path} gave the cursor ${next} again`).toBe(false);
      cursors.add(next);
      after = next;
    } else if (!pagesByOffset(route) || response.body.data.length === 0 || rows.length >= (response.body.pagination?.total ?? 0)) return rows;
  }
}

/** Records a gym's lists hold, as ID and (for records staff edit) revision: what a request aimed at the gym must leave as it was.
 * Ranged lists are read over the range around `now`, so snapshots to be compared take the same one.
 * A class also records its open cover request, which a withdrawal or a cover changes. */
export async function snapshot(gym: Context, target: Target, routes: Route[], now: number) {
  const stable = /^\/api\/(members|households|programs|ranks|rank-systems|schedule|member-tags|staff|kiosk\/devices|waivers\/templates|billing\/(plans|tax-rates|charge-types|class-packs|discounts)|privates\/(lesson-types|instructors|bookings))(\/|$)/;
  const own: Aim = { target, optionalIds: false, now };
  const lists = routes.filter((route) => route.method === 'GET' && route.kind === 'staff' && !route.path.includes('{') && !/^\/api\/(dashboard|health)/.test(route.path));
  const rows: Record<string, unknown> = {};
  for (const route of lists) {
    const listed = await everyRow(gym, route, own);
    if (!listed) continue;
    // A cursor list's rows have no `id` of their own: each is named by its member, or else its household.
    const named = !pagesByCursor(route) ? listed
      : (listed as { id?: unknown; memberId?: unknown; householdId?: unknown }[]).map((row) => ({ ...row, id: row.id ?? row.memberId ?? row.householdId }));
    const list = (named as { id?: unknown; revision?: unknown; coverRequest?: { id?: unknown } | null }[]).filter((row) => typeof row?.id === 'string');
    rows[route.path] = list.map((row) => route.path === '/api/schedule/sessions' ? [row.id, row.revision, row.coverRequest?.id ?? null]
      : stable.test(route.path) ? [row.id, row.revision] : [row.id]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  }
  return rows;
}
