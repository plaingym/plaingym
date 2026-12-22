// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { onApiError } from '../../lib/api.js';
import { loadLanguage } from '../../lib/i18n.js';
import { createWaiversClient, WaiverRequestError } from './api.js';

describe('waivers HTTP client', () => {
  it('notifies refusal listeners once on a 403 uploadDocument response and throws Error', async () => {
    const listener = vi.fn();
    const unsubscribe = onApiError(listener);
    try {
      const fetcher = vi.fn().mockResolvedValue(Response.json(
        { error: { details: { reason: ['role_required'] } } },
        { status: 403 },
      ));
      const client = createWaiversClient(fetcher as typeof fetch);
      const file = new File(['%PDF-1.4'], 'waiver.pdf', { type: 'application/pdf' });

      const failure = await client.uploadDocument(file).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).constructor).toBe(Error);
      expect((failure as Error).message).toBe('Document upload failed');
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ status: 403, reason: ['role_required'] }));
    } finally {
      unsubscribe();
    }
  });
  it.each([[400, 'invalid_request', 'too_slow'], [429, 'rate_limited', 'busy']])(
    'shows the server\'s message when an upload is refused (%s %s %s)', async (status, code, reason) => {
      const client = createWaiversClient(async () => Response.json({ error: { code, message: 'What to do now.', details: { reason: [reason] } } }, { status }));
      const failure = await client.uploadDocument(new File(['%PDF-1.4'], 'waiver.pdf', { type: 'application/pdf' })).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(WaiverRequestError);
      expect((failure as Error).message).toBe('What to do now.');
    });
  it.each([['en', 'The PDF must be no larger than 10 MiB.'], ['pt-BR', 'O PDF deve ter no máximo 10 MiB.']])(
    'words the app\'s refusal of a large PDF in the page\'s language (%s)', async (language, message) => {
      await loadLanguage(language);
      try {
        // The app-wide body limit answers in English: it runs before the request's language is known.
        const client = createWaiversClient(async () => Response.json({ error: { code: 'invalid_request', message: 'The PDF must be no larger than 10 MiB',
          details: { reason: ['too_large'] } } }, { status: 400 }));
        const failure = await client.uploadDocument(new File(['%PDF-1.4'], 'waiver.pdf', { type: 'application/pdf' })).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(WaiverRequestError);
        expect((failure as Error).message).toBe(message);
      } finally { await loadLanguage('en'); }
    });
});
