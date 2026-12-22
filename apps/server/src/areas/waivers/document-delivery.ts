// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import { z } from 'zod';
import { AppError, type Clock } from '@plaingym/shared';
import { waiverDocumentSchema, type WaiverDocument } from '@plaingym/shared/contracts';
import type { UploadInfo, Uploads } from '../../infra/storage/index.js';
import { route } from '../../core/registry.js';
import { setPolicy } from '../../core/csp.js';
import type { RequestEnvironment } from '../../core/context.js';
import { normalizeHostname } from '../../core/tenancy.js';
import { documentReadLimit } from './document-read.js';
import type { PublicContact } from '../../public/pages/contact.js';
import { clock as defaultClock } from '../../core/clock.js';
import { logError } from '../../core/log.js';

export const documentDownloadPath = '/api/waivers/template-document';
const lifetimeMs = 300_000;
// Another app process may have issued the URL with a clock slightly ahead of this one.
const clockSkewMs = 60_000;
const byteLimit = 10 * 1024 * 1024;
const claimSchema = z.strictObject({ gymId: z.uuid(), document: waiverDocumentSchema, expires: z.number().int().safe() });
function notFound(): never { throw new AppError('not_found', 'Document not found'); }

/**
 * Check the immutable object's place and metadata through either provider before any of its bytes are read, and answer
 * what storage knows about it.
 */
export async function headWaiverDocument(uploads: Uploads, gymId: string, document: WaiverDocument): Promise<UploadInfo> {
  const prefix = `${gymId}/waivers/templates/`;
  if (!document.key.startsWith(prefix) || !/^[0-9a-f-]{36}\.pdf$/.test(document.key.slice(prefix.length))) notFound();
  const info = await uploads.head(document.key);
  if (!info || info.deletedAt || info.contentType !== 'application/pdf' || info.size !== document.bytes || info.size > byteLimit) notFound();
  return info;
}
const integrityFailure = () => new Error('Waiver document integrity failure');
/**
 * Passes the object's bytes through while counting and hashing them. A byte past the recorded size fails at once
 * (cancelling the source), and the last chunk is held back until the digest matches, so a reader never receives the
 * complete recorded length of altered bytes. Memory is one chunk, whatever the document's size.
 */
function checked(document: WaiverDocument, onFailure?: (error: Error) => void) {
  const hash = createHash('sha256');
  let size = 0, held: Uint8Array | undefined;
  const refuse = () => { const error = integrityFailure(); onFailure?.(error); return error; };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      // Empty storage chunks must not release the final data chunk before integrity is checked.
      if (!chunk.length) return;
      size += chunk.length;
      if (size > document.bytes || size > byteLimit) throw refuse();
      hash.update(chunk);
      if (held) controller.enqueue(held);
      held = chunk;
    },
    flush(controller) {
      if (size !== document.bytes || hash.digest('hex') !== document.hash) throw refuse();
      if (held) controller.enqueue(held);
    },
  });
}
async function checkedStream(uploads: Uploads, document: WaiverDocument, onFailure?: (error: Error) => void) {
  const stream = await uploads.get(document.key);
  if (!stream) notFound();
  return stream.pipeThrough(checked(document, onFailure));
}
/** For signing, which needs only the digest check: reads the object once, holding one chunk at a time. */
export async function verifyWaiverDocument(uploads: Uploads, gymId: string, document: WaiverDocument): Promise<void> {
  await headWaiverDocument(uploads, gymId, document);
  const reader = (await checkedStream(uploads, document)).getReader();
  while (!(await reader.read()).done) { /* Hashing happens as the chunks pass. */ }
}
/**
 * For the PDF queue, which needs the bytes themselves: one buffer of the recorded size, filled as the checked chunks
 * arrive. `onHead` receives what the check before the read learned, so a caller needn't ask storage again.
 */
export async function readWaiverDocument(uploads: Uploads, gymId: string, document: WaiverDocument,
  onHead?: (info: UploadInfo) => void): Promise<Uint8Array<ArrayBuffer>> {
  const info = await headWaiverDocument(uploads, gymId, document);
  onHead?.(info);
  const reader = (await checkedStream(uploads, document)).getReader(), bytes = new Uint8Array(document.bytes);
  let offset = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    bytes.set(next.value, offset);
    offset += next.value.length;
  }
  return bytes;
}

/**
 * The origin of the page asking for its own waiver preview. The page and the document it frames must share one origin,
 * so on a multi-gym install the URL goes on the hostname the request came to: the tenant resolver chose the gym by it,
 * as one of that gym's own hostnames. Only the multi-gym resolver records the gym's default hostname. A single-gym
 * install answers any Host header, so nothing is taken from the request there. Links read away from the page (email,
 * text) pass no origin and stay on the gym's own.
 */
export function previewOrigin(ctx: Context<RequestEnvironment>): string | undefined {
  if (ctx.get('context').gym.defaultHostname === undefined) return undefined;
  const hostname = normalizeHostname(ctx.req.header('host') ?? new URL(ctx.req.url).host);
  return hostname ? `https://${hostname}` : undefined;
}

/** The runtime supplies a stable, purpose-derived key and the gym's canonical origin. */
export function createWaiverDocumentDelivery(options: {
  key: Uint8Array;
  originFor: (gymId: string) => Promise<string>;
  uploadsFor: (gymId: string) => Promise<Uploads>;
  clock?: Clock;
}) {
  if (options.key.length < 32) throw new Error('Waiver document signing key must have at least 32 bytes');
  const key = Uint8Array.from(options.key), clock = options.clock ?? defaultClock;
  const mac = (payload: string) => createHmac('sha256', key).update('waiver-document-v1\n').update(payload).digest();
  /**
   * Every read streams from storage once, holding only a chunk until the digest matches.
   * Altered bytes truncate the response before its declared length can be received, and the
   * refused download records the storage key once so staff can find the changed template.
   */
  async function stream(uploads: Uploads, gymId: string, document: WaiverDocument) {
    await headWaiverDocument(uploads, gymId, document);
    const body = await checkedStream(uploads, document,
      error => logError('waivers.document.integrity_failure', { key: document.key }, error));
    return { body, bytes: document.bytes };
  }
  const service = {
    /** `pageOrigin` comes only from `previewOrigin`; without it the URL is on the gym's own origin. */
    async issue(gymId: string, document: WaiverDocument, pageOrigin?: string) {
      const expires = clock.now().getTime() + lifetimeMs;
      const claim = claimSchema.parse({ gymId, document, expires });
      const payload = Buffer.from(JSON.stringify(claim)).toString('base64url');
      const origin = new URL(pageOrigin ?? await options.originFor(gymId));
      if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.href !== origin.origin + '/')
        throw new Error('Invalid waiver document origin');
      const url = new URL(documentDownloadPath, origin);
      url.searchParams.set('token', `${payload}.${mac(payload).toString('base64url')}`);
      return { data: { url: url.href, expiresAt: new Date(expires).toISOString() } };
    },
    async read(gymId: string, token: string) {
      if (token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) notFound();
      const [payload, signature] = token.split('.');
      const actual = Buffer.from(signature!, 'base64url'), expected = mac(payload!);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) notFound();
      let decoded: unknown;
      try { decoded = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')); } catch { notFound(); }
      const parsed = claimSchema.safeParse(decoded);
      if (!parsed.success) notFound();
      const claim = parsed.data, now = clock.now().getTime();
      if (claim.gymId !== gymId || claim.expires <= now || claim.expires > now + lifetimeMs + clockSkewMs) notFound();
      return stream(await options.uploadsFor(gymId), gymId, claim.document);
    },
  };
  return service;
}
export type WaiverDocumentDelivery = ReturnType<typeof createWaiverDocumentDelivery>;

/** Both disk and S3 documents use this response so their security headers are identical. */
export function createWaiverDocumentDownloadRoute(delivery: () => WaiverDocumentDelivery,
  contactFor?: (gymId: string) => Promise<PublicContact>) {
  return route({ method: 'get', path: documentDownloadPath, permission: { kind: 'public' },
    middleware: documentReadLimit(true, contactFor),
    // `tablet` marks a shared tablet's frame, for the wording of a retry page.
    request: { query: z.strictObject({ token: z.string().max(2048), tablet: z.literal('1').optional() }) },
    responses: { 200: { description: 'Waiver template document', content: { 'application/pdf': { schema: z.string().openapi({ format: 'binary' }) } } } },
  }, async ctx => {
    const document = await delivery().read(ctx.get('context').gym.gymId, ctx.req.valid('query').token);
    setPolicy(ctx, ["default-src 'none'", 'sandbox', "frame-ancestors 'self'"]);
    return ctx.body(document.body, 200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="waiver.pdf"',
      'Content-Length': String(document.bytes), 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'SAMEORIGIN' });
  });
}
