// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auditEvents, displayDocuments, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import {
  displayDocumentFileResponseSchema, displayDocumentListResponseSchema, displayDocumentResponseSchema, displayPagePath,
  type DisplayDocumentFile,
} from '@plaingym/shared/contracts';
import type { StaffRole } from '@plaingym/shared';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { createServerRegistry, type RouteRegistration } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { TestClock } from '../../core/clock.js';
import { setLogSink } from '../../core/log.js';
import { withDemoGym } from '../../demo/request.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { authorize } from '../staff/auth.permissions.js';
import { waiverDocumentFixture } from '../waivers/document.fixture.js';
import { documentReadBudget } from '../waivers/document-read.js';
import { createDisplayDocumentService, documentFileNamingAge, documentFilePrefix, documentFileSweepAge } from './documents.js';
import { paragraphs } from './documents.page.js';
import { createDocumentRoutes, createDocumentTiles } from './documents.routes.js';
import { createDocumentFileSweep } from './documents.sweep.js';
import { createHubRoutes } from './hub.routes.js';
import { createDisplayLinkService, createDisplayMiddleware } from './link.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-02T18:00:00Z');
const stores = new Map<string, FakeUploads>();
const store = (gymId: string) => { let uploads = stores.get(gymId); if (!uploads) stores.set(gymId, uploads = new FakeUploads(gymId, clock)); return uploads; };
const service = createDisplayDocumentService({ uploadsFor: async (gymId) => store(gymId), scope: db.forGym, clock });
const links = createDisplayLinkService({ scope: db.forGym, clock });
const access = createDisplayMiddleware({ links, store: () => undefined, limit: 1000 });
const routes = [...createDocumentRoutes({ service: () => service, access, scope: db.forGym }),
  ...createHubRoutes({ access, providers: [createDocumentTiles(() => service)], scope: db.forGym })];

async function gym() {
  const gymId = uuidv7(); await factory('gyms', gymId, { name: 'Harbour Gym' });
  const user = await factory('authUser', gymId);
  return { gymId, user };
}
type Gym = Awaited<ReturnType<typeof gym>>;
const staff = (g: Gym, role: StaffRole = 'owner'): Principal => ({ kind: 'staff', gymId: g.gymId, userId: g.user.id, roles: [role] });
const context = (g: Gym) => ({ gymId: g.gymId, actor: { kind: 'user' as const, userId: g.user.id } });
/** `language` is the gym's; `demo` is the kind of demo gym the demo request guard holds the request's gym as. */
function server(g: Gym, principal: Principal = { kind: 'anonymous' }, mounted: readonly RouteRegistration[] = routes,
  { language, demo }: { language?: string; demo?: 'showcase' | 'private' } = {}) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: g.gymId, timezone: 'UTC', enabledModules: new Set(), ...language ? { language } : {} }, principal, clock,
      requestId: 'documents-test', clientIp: '203.0.113.9' });
    await (demo ? withDemoGym({ id: g.gymId, settings: { demo: { sandbox: true, ready: true, kind: demo, expiresAt: '2099-01-01T00:00:00.000Z' } } } as unknown as
      Parameters<typeof withDemoGym>[0], next) : next());
  });
  app.onError(errorHandler);
  createServerRegistry({ routes: mounted }).mount(app, authorize, () => new Set());
  return app;
}
async function linkOf(g: Gym) {
  return (await links.create(context(g), { revision: (await links.read(g.gymId)).revision })).link!.token;
}
const send = (app: OpenAPIHono<RequestEnvironment>, method: string, path: string, body?: unknown) =>
  app.request(path, { method, ...body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } });
function upload(app: OpenAPIHono<RequestEnvironment>, bytes: Uint8Array, name: string, type: string) {
  const form = new FormData(); form.set('file', new File([Buffer.from(bytes)], name, { type }));
  return app.request('/api/displays/document-files', { method: 'POST', body: form });
}
const jpeg = () => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, ...Array.from({ length: 200 }, (_, i) => i % 251), 0xff, 0xd9]);
const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const creed = 'Respect every partner.\nTrain with care.\n\nKeep the mats clean.';
async function uploaded(g: Gym, bytes: Uint8Array): Promise<DisplayDocumentFile> {
  return service.uploadFile(context(g), bytes);
}
const ref = (file: DisplayDocumentFile) => ({ key: file.key, hash: file.hash });

describe('gym documents on the display link', () => {
  it('show a text creed, a 3-page PDF and a JPEG, each from its hub tile, in order', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    const text = await service.create(context(g), { kind: 'text', title: 'Our creed', body: creed });
    const pdfBytes = await waiverDocumentFixture(3), pdfFile = await uploaded(g, pdfBytes);
    expect(pdfFile).toMatchObject({ contentType: 'application/pdf', pages: 3, bytes: pdfBytes.length });
    expect(pdfFile.key.startsWith(documentFilePrefix(g.gymId))).toBe(true);
    const pdf = await service.create(context(g), { kind: 'pdf', title: 'House rules', file: ref(pdfFile) });
    const image = await service.create(context(g), { kind: 'image', title: 'Poster', file: ref(await uploaded(g, jpeg())) });
    expect([text.position, pdf.position, image.position]).toEqual([0, 1, 2]);
    expect(pdf.file).toEqual({ contentType: 'application/pdf', bytes: pdfBytes.length, pages: 3 });

    const hub = await (await app.request(displayPagePath(token))).text();
    const hrefs = [...hub.matchAll(/href="([^"]+)" data-kind="document"/g)].map((match) => match[1]);
    expect(hrefs).toEqual([displayPagePath(token, 'document', text.id), displayPagePath(token, 'documentFile', pdf.id),
      displayPagePath(token, 'document', image.id)]);
    expect(hub).toContain('PDF · 3 pages');

    const textPage = await app.request(displayPagePath(token, 'document', text.id));
    expect(textPage.status).toBe(200);
    expect(textPage.headers.get('Cache-Control')).toBe('no-store');
    expect(textPage.headers.get('X-Robots-Tag')).toContain('noindex');
    const html = await textPage.text();
    expect(html).toContain('Our creed');
    expect(html.match(/<p class="whitespace-pre-line[^"]*">/g)).toHaveLength(2);
    expect(html).toContain('Keep the mats clean.');

    const pdfResponse = await app.request(displayPagePath(token, 'documentFile', pdf.id));
    expect(pdfResponse.status).toBe(200);
    expect(pdfResponse.headers.get('Content-Type')).toBe('application/pdf');
    expect(pdfResponse.headers.get('Content-Disposition')).toBe('inline; filename="document.pdf"');
    expect(pdfResponse.headers.get('Content-Security-Policy')).toContain('sandbox');
    expect(Buffer.from(await pdfResponse.arrayBuffer()).equals(Buffer.from(pdfBytes))).toBe(true);
    expect(await (await app.request(displayPagePath(token, 'document', pdf.id))).text()).toContain(displayPagePath(token, 'documentFile', pdf.id));

    const imagePage = await (await app.request(displayPagePath(token, 'document', image.id))).text();
    expect(imagePage).toContain(`<img src="${displayPagePath(token, 'documentFile', image.id)}" alt="Poster"`);
    const imageResponse = await app.request(displayPagePath(token, 'documentFile', image.id));
    expect(imageResponse.headers.get('Content-Type')).toBe('image/jpeg');
    expect(new Uint8Array(await imageResponse.arrayBuffer())).toEqual(jpeg());
    expect((await app.request(displayPagePath(token, 'documentFile', text.id))).status).toBe(404);
  });
  it('show text with markup as text', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    const document = await service.create(context(g), { kind: 'text', title: '<b>Rules</b>', body: '<script>alert(1)</script> & <img src=x onerror=alert(1)>' });
    const html = await (await app.request(displayPagePath(token, 'document', document.id))).text();
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;b&gt;Rules&lt;/b&gt;');
  });
  it('are not found under a regenerated link, and found under the new one', async () => {
    const g = await gym(), old = await linkOf(g), app = server(g);
    const document = await service.create(context(g), { kind: 'image', title: 'Poster', file: ref(await uploaded(g, jpeg())) });
    expect((await app.request(displayPagePath(old, 'document', document.id))).status).toBe(200);
    const fresh = await linkOf(g);
    for (const page of ['document', 'documentFile'] as const) {
      expect((await app.request(displayPagePath(old, page, document.id))).status).toBe(404);
      expect((await app.request(displayPagePath(fresh, page, document.id))).status).toBe(200);
    }
  });
  it('do not show another gym\'s documents at this gym, nor a malformed ID', async () => {
    const a = await gym(), b = await gym(), tokenA = await linkOf(a);
    const theirs = await service.create(context(b), { kind: 'image', title: 'Theirs', file: ref(await uploaded(b, jpeg())) });
    const app = server(a);
    for (const page of ['document', 'documentFile'] as const) {
      expect((await app.request(displayPagePath(tokenA, page, theirs.id))).status).toBe(404);
      expect((await app.request(displayPagePath(tokenA, page, 'not-an-id'))).status).toBe(404);
    }
    expect(await (await app.request(displayPagePath(tokenA))).text()).not.toContain('Theirs');
  });
  it('say a one-page PDF is one page', async () => {
    const g = await gym(), token = await linkOf(g);
    const pdf = await service.create(context(g), { kind: 'pdf', title: 'Rules', file: ref(await uploaded(g, await waiverDocumentFixture(1))) });
    const html = await (await server(g).request(displayPagePath(token, 'document', pdf.id))).text();
    expect(html).toContain('a one-page PDF');
    expect(html).not.toContain('1 pages');
  });
  it.each([
    ['en', 'This document is a PDF of 3 pages. Open it in this screen&#39;s browser', 'QR code'],
    ['pt-BR', 'Este documento é um PDF de 3 páginas. Abra-o no navegador desta tela', 'QR code'],
  ])('name a PDF\'s QR code in %s on a gym and its private demo copy, not on the demo showcase', async (language, start, code) => {
    const g = await gym(), token = await linkOf(g);
    const pdf = await service.create(context(g), { kind: 'pdf', title: 'Rules', file: ref(await uploaded(g, await waiverDocumentFixture(3))) });
    const read = async (kind?: 'showcase' | 'private') => {
      const response = await server(g, { kind: 'anonymous' }, routes, { language, ...kind ? { demo: kind } : {} })
        .request(displayPagePath(token, 'document', pdf.id));
      expect(response.status).toBe(200);
      return response.text();
    };
    for (const html of [await read(), await read('private')]) {
      expect(html).toContain(start);
      expect(html).toContain(code);
    }
    const showcase = await read('showcase');
    expect(showcase).toContain(start + '.');
    expect(showcase).not.toContain(code);
  });
  it('limit how often one address reads a file', async () => {
    const g = await gym(), token = await linkOf(g);
    const image = await service.create(context(g), { kind: 'image', title: 'Poster', file: ref(await uploaded(g, jpeg())) });
    const app = server(g, { kind: 'anonymous' }, createDocumentRoutes({ service: () => service, access, scope: db.forGym }));
    const path = displayPagePath(token, 'documentFile', image.id);
    for (let read = 0; read < documentReadBudget; read++) expect((await app.request(path)).status).toBe(200);
    expect((await app.request(path)).status).toBe(429);
  });
});

describe('the documents staff API', () => {
  const contracts = [['GET', '/api/displays/documents'], ['POST', '/api/displays/documents'], ['PUT', '/api/displays/document-order']] as const;
  for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const) it('lets ' + role + (['owner', 'admin'].includes(role) ? '' : ' not') + ' manage documents', async () => {
    const g = await gym(), app = server(g, staff(g, role)), allowed = role === 'owner' || role === 'admin';
    const list = await send(app, 'GET', '/api/displays/documents');
    expect(list.status).toBe(allowed ? 200 : 403);
    const created = await send(app, 'POST', '/api/displays/documents', { kind: 'text', title: 'Rules', body: 'Be kind.' });
    expect(created.status).toBe(allowed ? 201 : 403);
    expect((await upload(app, jpeg(), 'poster.jpg', 'image/jpeg')).status).toBe(allowed ? 200 : 403);
    for (const [method, path] of contracts) expect((await send(server(g, { kind: 'anonymous' }), method, path, method === 'GET' ? undefined : {})).status).toBe(401);
    if (allowed) expect(created.headers.get('Cache-Control')).toBe('no-store');
  });
  it('creates, edits, orders and deletes documents, audited, with their files', async () => {
    const g = await gym(), app = server(g, staff(g)), token = await linkOf(g);
    const file = displayDocumentFileResponseSchema.parse(await (await upload(app, await waiverDocumentFixture(2), 'rules.pdf', 'application/pdf')).json()).data;
    expect(file).toMatchObject({ contentType: 'application/pdf', pages: 2 });
    const pdf = displayDocumentResponseSchema.parse(await (await send(app, 'POST', '/api/displays/documents',
      { kind: 'pdf', title: 'Rules', file: ref(file) })).json()).data;
    const text = displayDocumentResponseSchema.parse(await (await send(app, 'POST', '/api/displays/documents',
      { kind: 'text', title: 'Creed', body: creed })).json()).data;
    const edited = displayDocumentResponseSchema.parse(await (await send(app, 'PUT', '/api/displays/documents/' + text.id,
      { kind: 'text', title: 'Our creed', body: 'Show up.', revision: text.revision })).json()).data;
    expect(edited).toMatchObject({ title: 'Our creed', body: 'Show up.', revision: text.revision + 1 });
    expect((await send(app, 'PUT', '/api/displays/documents/' + text.id, { kind: 'text', title: 'Stale', body: 'x', revision: text.revision })).status).toBe(409);
    expect((await send(app, 'PUT', '/api/displays/documents/' + text.id, { kind: 'pdf', title: 'Rules', revision: edited.revision })).status).toBe(400);

    const ordered = displayDocumentListResponseSchema.parse(await (await send(app, 'PUT', '/api/displays/document-order', { ids: [text.id, pdf.id] })).json()).data;
    expect(ordered.map((document) => document.id)).toEqual([text.id, pdf.id]);
    expect((await send(app, 'PUT', '/api/displays/document-order', { ids: [text.id] })).status).toBe(409);

    // Files uploaded just now are left to the daily sweep, after a replacement and after a delete.
    const replacement = await uploaded(g, await waiverDocumentFixture(3));
    const replaced = displayDocumentResponseSchema.parse(await (await send(app, 'PUT', '/api/displays/documents/' + pdf.id,
      { kind: 'pdf', title: 'Rules', file: ref(replacement), revision: pdf.revision })).json()).data;
    expect(replaced.file).toMatchObject({ pages: 3 });
    expect((await store(g.gymId).head(file.key))?.deletedAt).toBeFalsy();

    const removed = await send(app, 'DELETE', '/api/displays/documents/' + pdf.id, { revision: replaced.revision });
    expect(removed.status).toBe(200);
    expect((await store(g.gymId).head(replacement.key))?.deletedAt).toBeFalsy();
    for (const page of ['document', 'documentFile'] as const) expect((await server(g).request(displayPagePath(token, page, pdf.id))).status).toBe(404);
    expect((await send(app, 'DELETE', '/api/displays/documents/' + pdf.id, { revision: replaced.revision })).status).toBe(404);

    const audits = await db.forGym(g.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.gymId, g.gymId)));
    expect(audits.map((row) => row.action).filter((action) => action.startsWith('display.document')).sort()).toEqual([
      'display.document.created', 'display.document.created', 'display.document.deleted', 'display.document.reordered',
      'display.document.updated', 'display.document.updated']);
    expect(JSON.stringify(audits)).not.toContain(file.key);
  });
  it('refuses an 11 MiB file, a 21-page PDF and an SVG', async () => {
    const g = await gym(), app = server(g, staff(g));
    const big = new Uint8Array(11 * 1024 * 1024); big.set(new TextEncoder().encode('%PDF-1.7\n'));
    await expect(service.uploadFile(context(g), big)).rejects.toMatchObject({ code: 'invalid_request', details: { reason: ['tooLarge'] } });
    expect((await upload(app, big, 'big.pdf', 'application/pdf')).status).toBe(400);
    await expect(service.uploadFile(context(g), await waiverDocumentFixture(21))).rejects.toMatchObject({ code: 'invalid_request' });
    expect((await upload(app, svg, 'logo.svg', 'image/svg+xml')).status).toBe(400);
    await expect(service.uploadFile(context(g), svg)).rejects.toMatchObject({ details: { reason: ['fileType'] } });
    expect(await store(g.gymId).list()).toEqual([]);
    expect((await send(app, 'POST', '/api/displays/document-files', { file: 'x' })).status).toBe(400);
  });
  it('checks a named file again: its gym, digest, kind and that no other document has it', async () => {
    const a = await gym(), b = await gym(), file = await uploaded(a, jpeg()), pdf = await uploaded(a, await waiverDocumentFixture(1));
    await expect(service.create(context(b), { kind: 'image', title: 'Theirs', file: ref(file) })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(service.create(context(a), { kind: 'image', title: 'Changed', file: { key: file.key, hash: '0'.repeat(64) } })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(service.create(context(a), { kind: 'pdf', title: 'Wrong kind', file: ref(file) })).rejects.toMatchObject({ details: { reason: ['fileKind'] } });
    await expect(service.create(context(a), { kind: 'image', title: 'Wrong kind', file: ref(pdf) })).rejects.toMatchObject({ details: { reason: ['fileKind'] } });
    await service.create(context(a), { kind: 'image', title: 'Poster', file: ref(file) });
    await expect(service.create(context(a), { kind: 'image', title: 'Again', file: ref(file) })).rejects.toMatchObject({ details: { reason: ['fileUsed'] } });
  });
  it('answers another gym\'s document IDs with 404', async () => {
    const a = await gym(), b = await gym();
    const theirs = await service.create(context(b), { kind: 'text', title: 'Theirs', body: 'Private.' });
    const app = server(a, staff(a));
    expect((await send(app, 'PUT', '/api/displays/documents/' + theirs.id, { kind: 'text', title: 'Mine', body: 'x', revision: theirs.revision })).status).toBe(404);
    expect((await send(app, 'DELETE', '/api/displays/documents/' + theirs.id, { revision: theirs.revision })).status).toBe(404);
    expect((await send(app, 'PUT', '/api/displays/document-order', { ids: [theirs.id] })).status).toBe(409);
    const list = displayDocumentListResponseSchema.parse(await (await send(app, 'GET', '/api/displays/documents')).json()).data;
    expect(list).toEqual([]);
    expect(await service.find(b.gymId, theirs.id)).toMatchObject({ title: 'Theirs', body: 'Private.' });
    // Staff of another gym are refused before anything is read.
    expect((await send(server(a, staff(b)), 'GET', '/api/displays/documents')).status).toBe(403);
  });
  it('refuses the 51st document', async () => {
    const g = await gym();
    for (let index = 0; index < 50; index++) await service.create(context(g), { kind: 'text', title: 'Rule ' + index, body: 'Rule ' + index });
    const response = await send(server(g, staff(g)), 'POST', '/api/displays/documents', { kind: 'text', title: 'One more', body: 'x' });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('at most 50 documents');
    expect((await service.list(g.gymId)).length).toBe(50);
  });
  it('gives one uploaded file to one of two concurrent creates, also at a gym with no documents', async () => {
    const g = await gym(), file = ref(await uploaded(g, jpeg()));
    const results = await Promise.allSettled([1, 2].map((n) => service.create(context(g), { kind: 'image', title: 'Poster ' + n, file })));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { details: { reason: ['fileUsed'] } } });
    expect((await service.list(g.gymId)).map((document) => document.position)).toEqual([0]);
    // A change naming a file another document has is refused too, however the requests interleave.
    const other = await service.create(context(g), { kind: 'image', title: 'Other', file: ref(await uploaded(g, jpeg())) });
    const fresh = ref(await uploaded(g, jpeg()));
    const raced = await Promise.allSettled([service.create(context(g), { kind: 'image', title: 'New', file: fresh }),
      service.update(context(g), other.id, { kind: 'image', title: 'Other', file: fresh, revision: other.revision })]);
    expect(raced.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await db.forGym(g.gymId, (tx) => tx.select({ id: displayDocuments.id }).from(displayDocuments)
      .where(eq(displayDocuments.fileKey, fresh.key)))).toHaveLength(1);
  });
  it('gives concurrent creates distinct positions, at a gym with no documents and one with some', async () => {
    for (const before of [0, 2]) {
      const g = await gym();
      for (let index = 0; index < before; index++) await service.create(context(g), { kind: 'text', title: 'First ' + index, body: 'x' });
      await Promise.all([0, 1, 2, 3, 4].map((n) => service.create(context(g), { kind: 'text', title: 'Rule ' + n, body: 'x' })));
      expect((await service.list(g.gymId)).map((document) => document.position)).toEqual([...Array(before + 5).keys()]);
    }
  });
  it('keeps the display link\'s revision while documents change', async () => {
    const g = await gym(); await linkOf(g);
    const revision = (await links.read(g.gymId)).revision;
    const document = await service.create(context(g), { kind: 'text', title: 'Rules', body: 'x' });
    await service.update(context(g), document.id, { kind: 'text', title: 'Rules', body: 'y', revision: document.revision });
    await service.reorder(context(g), { ids: [document.id] });
    expect((await links.read(g.gymId)).revision).toBe(revision);
  });
  it('refuses to name an upload close to the age the sweep removes it at', async () => {
    const g = await gym(), later = new TestClock(clock.now());
    const aged = createDisplayDocumentService({ uploadsFor: async (gymId) => store(gymId), scope: db.forGym, clock: later });
    const file = ref(await uploaded(g, jpeg()));
    later.set(new Date(clock.now().getTime() + documentFileNamingAge));
    await expect(aged.create(context(g), { kind: 'image', title: 'Late', file })).rejects.toMatchObject({ details: { reason: ['fileMissing'] } });
    later.set(new Date(clock.now().getTime() + documentFileNamingAge - 1000));
    const named = await aged.create(context(g), { kind: 'image', title: 'In time', file });
    // Sending the document's own file back later is no new naming, however old the file is.
    later.set(new Date(clock.now().getTime() + 3 * documentFileNamingAge));
    await expect(aged.update(context(g), named.id, { kind: 'image', title: 'Renamed', file, revision: named.revision }))
      .resolves.toMatchObject({ title: 'Renamed' });
  });
  it('lets a gym upload 10 files a minute', async () => {
    const g = await gym(), app = server(g, staff(g), createDocumentRoutes({ service: () => service, access, scope: db.forGym }));
    for (let index = 0; index < 10; index++) expect((await upload(app, jpeg(), 'poster.jpg', 'image/jpeg')).status).toBe(200);
    expect((await upload(app, jpeg(), 'poster.jpg', 'image/jpeg')).status).toBe(429);
    expect((await store(g.gymId).list(documentFilePrefix(g.gymId))).length).toBe(10);
  });
  it('keeps text documents working without file storage, and says files are unavailable', async () => {
    const g = await gym(), bare = createDisplayDocumentService({ scope: db.forGym, clock });
    await expect(bare.create(context(g), { kind: 'text', title: 'Rules', body: 'Be kind.' })).resolves.toMatchObject({ kind: 'text' });
    await expect(bare.uploadFile(context(g), jpeg())).rejects.toMatchObject({ code: 'unavailable' });
  });
});

/** A point one side of a race stops at, and the other waits for. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

describe.each(['a delete', 'a file replacement'])('the file %s lets go', (kind) => {
  afterEach(() => { vi.restoreAllMocks(); });
  const pass = (milliseconds: number) => clock.set(new Date(clock.now().getTime() + milliseconds));
  /** A service whose transactions stay open, their work done, until `resume` opens. */
  function slowly() {
    const held = gate(), resume = gate();
    const slow = createDisplayDocumentService({ uploadsFor: async (gymId) => store(gymId), clock,
      scope: (gymId, run) => db.forGym(gymId, async (tx) => { const result = await run(tx); held.open(); await resume.opened; return result; }) });
    return { slow, held, resume };
  }
  /** Whether a request is still unanswered a moment later, as one waiting for a lock is. */
  async function waiting(request: Promise<unknown>) {
    let settled = false;
    void request.finally(() => { settled = true; }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    return !settled;
  }
  /** A document whose uploaded file is `age` old when the test begins; the file replacing it is new. */
  async function setup(age = 0) {
    const g = await gym(), file = ref(await uploaded(g, jpeg()));
    const document = await service.create(context(g), { kind: 'image', title: 'Poster', file });
    pass(age);
    const replacement = ref(await uploaded(g, jpeg()));
    const change = (by = service): Promise<unknown> => kind === 'a delete'
      ? by.remove(context(g), document.id, { revision: document.revision })
      : by.update(context(g), document.id, { kind: 'image', title: 'Poster', file: replacement, revision: document.revision });
    const create = (by = service) => Promise.allSettled([by.create(context(g), { kind: 'image', title: 'Second', file })]).then(([result]) => result!);
    const naming = () => db.forGym(g.gymId, (tx) => tx.select({ id: displayDocuments.id }).from(displayDocuments)
      .where(eq(displayDocuments.fileKey, file.key)));
    const marked = async () => Boolean((await store(g.gymId).head(file.key))?.deletedAt);
    /** The create succeeded, and its document is the one naming the file, which can still be read. */
    const hasItsFile = async (result: PromiseSettledResult<{ id: string }>) => {
      if (result.status !== 'fulfilled') throw result.reason;
      expect(await naming()).toEqual([{ id: result.value.id }]);
      await expect(service.file(g.gymId, result.value.id)).resolves.toMatchObject({ contentType: 'image/jpeg' });
    };
    return { g, file, document, uploads: store(g.gymId), change, create, naming, marked, hasItsFile };
  }
  const refused = { status: 'rejected', reason: { code: 'invalid_request', details: { reason: ['fileMissing'] } } };

  it('stays with a create that read it back before the change committed', async () => {
    const { uploads, change, create, hasItsFile } = await setup();
    const read = gate(), resume = gate(), get = uploads.get.bind(uploads);
    vi.spyOn(uploads, 'get').mockImplementationOnce(async (key) => { const body = await get(key); read.open(); await resume.opened; return body; });
    const created = create();
    await read.opened;
    await change();
    resume.open();
    await hasItsFile(await created);
  });
  it('stays with a create that waited for the change\'s transaction', async () => {
    const { change, create, hasItsFile } = await setup();
    const { slow, held, resume } = slowly();
    const changed = change(slow);
    await held.opened;
    const created = create();
    const waited = await waiting(created);
    resume.open();
    await changed;
    expect(waited).toBe(true);
    await hasItsFile(await created);
  });
  it('stays with a create that named it before the change had read its upload time', async () => {
    const { file, uploads, change, create, hasItsFile } = await setup(documentFileNamingAge - 1);
    const reading = gate(), resume = gate(), head = uploads.head.bind(uploads);
    let held = false;
    vi.spyOn(uploads, 'head').mockImplementation(async (key) => {
      if (key === file.key && !held) { held = true; reading.open(); await resume.opened; }
      return head(key);
    });
    const changed = change();
    await reading.opened;
    const created = await create();
    // The change judged the age under its lock, so the time that passes now changes nothing.
    pass(documentFileNamingAge);
    resume.open();
    await changed;
    await hasItsFile(created);
  });
  it('is refused to a create that read it back before it grew too old to be named', async () => {
    const { uploads, change, create, naming, marked } = await setup(documentFileNamingAge - 1);
    const read = gate(), resume = gate(), get = uploads.get.bind(uploads);
    vi.spyOn(uploads, 'get').mockImplementationOnce(async (key) => { const body = await get(key); read.open(); await resume.opened; return body; });
    const created = create();
    await read.opened;
    pass(documentFileSweepAge - documentFileNamingAge + 1);
    await change();
    resume.open();
    expect(await created).toMatchObject(refused);
    expect(await naming()).toEqual([]);
    expect(await marked()).toBe(true);
  });
  it('is refused to a create between the change\'s commit and its mark on an old file', async () => {
    const { uploads, change, create, naming, marked } = await setup(documentFileSweepAge);
    const marking = gate(), resume = gate(), mark = uploads.markDeleted.bind(uploads);
    vi.spyOn(uploads, 'markDeleted').mockImplementationOnce(async (key) => { marking.open(); await resume.opened; await mark(key); });
    const changed = change();
    await marking.opened;
    const created = await create();
    resume.open();
    await changed;
    expect(created).toMatchObject(refused);
    expect(await naming()).toEqual([]);
    expect(await marked()).toBe(true);
  });
  it('is judged only once a document change still in its transaction has ended', async () => {
    const { g, change } = await setup();
    const { slow, held, resume } = slowly();
    const other = slow.create(context(g), { kind: 'text', title: 'Rules', body: 'x' });
    await held.opened;
    const changed = change();
    const waited = await waiting(changed);
    resume.open();
    await Promise.all([other, changed]);
    expect(waited).toBe(true);
  });
  /** A second app process on the same database and storage, its clock behind the first one's. */
  const behind = (milliseconds: number) => createDisplayDocumentService({ uploadsFor: async (gymId) => store(gymId), scope: db.forGym,
    clock: { now: () => new Date(clock.now().getTime() - milliseconds) } });
  const apart = 30 * 60 * 1000;
  it('stays with a create on a process whose clock is behind, when the file has just grown too old to be named', async () => {
    const { change, create, hasItsFile } = await setup(documentFileNamingAge);
    await change();
    await hasItsFile(await create(behind(apart)));
  });
  it('is refused to a create on a process whose clock is behind, once it is old enough to be marked', async () => {
    const { uploads, change, create, naming, marked } = await setup(documentFileSweepAge);
    const marking = gate(), resume = gate(), mark = uploads.markDeleted.bind(uploads);
    vi.spyOn(uploads, 'markDeleted').mockImplementationOnce(async (key) => { marking.open(); await resume.opened; await mark(key); });
    const changed = change();
    await marking.opened;
    // Not marked yet, so only the slower process's own reading of the age can refuse it.
    const created = await create(behind(apart));
    resume.open();
    await changed;
    expect(created).toMatchObject(refused);
    expect(await naming()).toEqual([]);
    expect(await marked()).toBe(true);
  });
  it('is marked at once when it is already old enough for the daily sweep', async () => {
    const { change, marked } = await setup(documentFileSweepAge);
    await change();
    expect(await marked()).toBe(true);
  });
  it('is left to the daily sweep while it is younger than that', async () => {
    const { g, change, marked } = await setup(documentFileSweepAge - 1);
    const sweeper = createDocumentFileSweep({ uploadsFor: async (gymId) => store(gymId), scope: db.forGym, clock });
    await change();
    expect(await marked()).toBe(false);
    pass(1);
    await sweeper.sweep(g.gymId);
    expect(await marked()).toBe(true);
  });
  it.each(['head', 'markDeleted'] as const)('does not undo the change when storage refuses %s', async (call) => {
    const { g, file, document, uploads, change, naming, marked } = await setup(documentFileSweepAge);
    // The replacing file is read back before the change, so only a call for the old file fails.
    const real = uploads[call].bind(uploads);
    vi.spyOn(uploads, call).mockImplementation(async (key: string) => {
      if (key === file.key) throw new Error('storage refused');
      return real(key) as never;
    });
    const lines: string[] = [], previous = setLogSink((line) => { lines.push(line); });
    try { await change(); }
    finally { setLogSink(previous); vi.restoreAllMocks(); }
    expect(lines.filter((line) => line.includes('display.document.release_failed'))).toHaveLength(1);
    expect(await naming()).toEqual([]);
    expect(await service.find(g.gymId, document.id)).toEqual(kind === 'a delete' ? null : expect.objectContaining({ revision: document.revision + 1 }));
    expect(await marked()).toBe(false);
    await createDocumentFileSweep({ uploadsFor: async (gymId) => store(gymId), scope: db.forGym, clock }).sweep(g.gymId);
    expect(await marked()).toBe(true);
  });
  it('is left alone while another document names it', async () => {
    const { g, document, change, naming, marked } = await setup(documentFileSweepAge);
    // No request can make two documents share a file; a row that does keeps it all the same.
    const other = uuidv7();
    await db.forGym(g.gymId, async (tx) => {
      const [row] = await tx.select().from(displayDocuments).where(eq(displayDocuments.id, document.id));
      await tx.insert(displayDocuments).values({ ...row!, id: other, position: 1 });
    });
    await change();
    expect(await naming()).toEqual([{ id: other }]);
    expect(await marked()).toBe(false);
  });
});

describe('text paragraphs', () => {
  it('split on empty lines and keep line breaks inside a paragraph', () => {
    expect(paragraphs('One\nline two\n\n\r\n  \nThree\r\n\r\nFour  ')).toEqual(['One\nline two', 'Three', 'Four']);
  });
});
