// SPDX-License-Identifier: AGPL-3.0-only
import { bodyLimit } from 'hono/body-limit';
import type { MiddlewareHandler } from 'hono';
import { AppError } from '@plaingym/shared';
import { brandingContracts, credentialSubmissionContracts, maxDisplayBackgroundBytes, portalCredentialContracts, publicContracts, waiverContracts,
  websiteContracts } from '@plaingym/shared/contracts';
import { documentByteLimit } from '../infra/pdf/document.js';
import { pdfText } from '../infra/pdf/messages.js';
import { proofTooLarge, proofUploadBytes } from '../areas/credentials/proofs.js';
import { documentsText, documentUploadBytes } from '../areas/displays/documents.js';
import { MAX_CSV_BYTES } from '../areas/imports/pipeline.csv.js';
import type { RequestEnvironment } from './context.js';
import { cspReportPath } from './csp.js';

export interface BodyLimits {
  /** Bytes allowed for any route without its own entry. */
  readonly default: number;
  /** Exact path or `prefix/*` → bytes. */
  readonly routes: Readonly<Record<string, number>>;
  /** A `routes` key → the refusal a body over that route's cap gets, so it reads as the route's own; others get the generic one. */
  readonly refusals?: Readonly<Record<string, () => AppError>>;
}
/** The display document upload's refusal of a file over its size, shared by the route and the app's body limit. */
export const documentUploadTooLarge = () =>
  new AppError('invalid_request', documentsText('displays/documents:tooLarge'), { reason: ['tooLarge'] });
/** The displays' background image is the largest JSON body (2 MB as base64), then photos (720 kB); a CSV upload carries its multipart framing. Join's form and admission
 * carry a family's signature images (4 MiB, checked again by join itself). The native join form gets twice that here,
 * so join's own check answers a declared oversized length with its page. Large routes require a declared length.
 * The public private lesson booking keeps its own 1 MiB check, which answers 413, so it gets twice that here. */
const join = 4 * 1024 * 1024;
/** A website design's save and an uploaded design image (base64 in JSON), as the design routes check them. */
export const websiteDesignSaveBytes = 1_300_000;
export const websiteDesignAssetBytes = 2_900_000;
/** Violation reports are a few hundred bytes each; the public report route takes a handful per request. */
export const cspReportBytes = 16 * 1024;
export const defaultBodyLimits: BodyLimits = {
  default: 1024 * 1024,
  routes: { '/api/auth/*': 64 * 1024, '/api/imports/uploads': MAX_CSV_BYTES + 1024 * 1024,
    // A display document's PDF or image (10 MiB) with its multipart framing; the route checks it again.
    '/api/displays/document-files': documentUploadBytes,
    // A credential's proof file (10 MiB) with its multipart framing; the upload route checks it again.
    '/api/credentials/proofs/*': proofUploadBytes,
    // A member's or staff member's own credential submission carries a proof file of the same size.
    [credentialSubmissionContracts.submitOwn.path]: proofUploadBytes, [portalCredentialContracts.submit.path]: proofUploadBytes,
    // A waiver template's PDF, which the upload route checks again.
    [waiverContracts.uploadDocument.path]: documentByteLimit,
    // A website design's save (1.3 MB) and an uploaded design image as base64 in JSON (2.9 MB); the routes check them again.
    [websiteContracts.saveDesign.path]: websiteDesignSaveBytes, [websiteContracts.uploadDesignAsset.path]: websiteDesignAssetBytes,
    '/join': 2 * join, '/join/signatures': join, [publicContracts.join.path]: join, '/api/public/privates/bookings': 2 * 1024 * 1024, [cspReportPath]: cspReportBytes,
    // The displays' background image as base64 in JSON; the upload route checks the image's size.
    [brandingContracts.uploadDisplayBackground.path]: Math.ceil(maxDisplayBackgroundBytes / 3) * 4 + 1024 },
  refusals: { '/api/displays/document-files': documentUploadTooLarge, '/api/credentials/proofs/*': proofTooLarge,
    [credentialSubmissionContracts.submitOwn.path]: proofTooLarge, [portalCredentialContracts.submit.path]: proofTooLarge,
    [waiverContracts.uploadDocument.path]: () => new AppError('invalid_request', pdfText('byteLimit')) },
};

/**
 * Caps every request body before anything reads it, including the auth handler and multipart parsing.
 * Large routes refuse bodies without a valid declared length before buffering; other streams stop at the cap.
 */
export function requestBodyLimit(limits: BodyLimits = defaultBodyLimits): MiddlewareHandler<RequestEnvironment> {
  const sizes = [limits.default, ...Object.values(limits.routes)];
  if (!sizes.every((size) => Number.isSafeInteger(size) && size > 0)) throw new Error('Body limits must be positive integers');
  const onError = () => { throw new AppError('invalid_request', 'Request too large'); };
  const limiter = new Map([...new Set(sizes)].map((size) => [size, bodyLimit({ maxSize: size, onError })]));
  const routes = Object.entries(limits.routes), refusals = limits.refusals ?? {};
  // A route with its own refusal gets its own limiter; it is the only one that answers differently.
  const routeLimiter = new Map(Object.entries(refusals).flatMap(([route, refusal]) => limits.routes[route] === undefined ? []
    : [[route, bodyLimit({ maxSize: limits.routes[route], onError: () => { throw refusal(); } })]]));
  return async (context, next) => {
    const path = context.req.path;
    const match = routes.find(([route]) => route.endsWith('/*')
      ? path === route.slice(0, -2) || path.startsWith(route.slice(0, -1)) : path === route);
    const size = match?.[1] ?? limits.default;
    if (size > defaultBodyLimits.default && context.req.raw.body !== null) {
      const length = context.req.header('content-length');
      if (context.req.header('transfer-encoding') !== undefined || length === undefined || !/^\d+$/.test(length)
        || !Number.isSafeInteger(Number(length))) throw new AppError('invalid_request', 'Content-Length required');
    }
    return ((match && routeLimiter.get(match[0])) ?? limiter.get(size)!)(context, next);
  };
}
