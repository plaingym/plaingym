// SPDX-License-Identifier: AGPL-3.0-only
import { ShellServicesContext } from '../../../app/context.js';
import type { ReactNode } from 'react';
import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { healthTileIds, type GymSettings, type Integrations } from '@plaingym/shared/contracts';
import { IntegrationsSettings } from './section.js';

export const settings: GymSettings = { id: '01900000-0000-7000-8000-000000000001', name: 'Gym', slug: 'gym',
  timezone: 'America/Vancouver', currency: 'CAD', address: {}, branding: {}, websiteEnabled: false, existingSiteUrl: null,
  bookingWindowDays: 14, cancellationCutoffMinutes: 60, openMatCountsAsClass: false, billingEnabled: false, bankDebitsEnabled: false,
  memberEmailsEnabled: false, memberSmsEnabled: false, smsDailyCap: 1000, retryDays: [3, 7], dropInChargeTypeId: null, revision: 3, createdAt: '2026-11-01T12:00:00Z', updatedAt: '2026-11-01T12:00:00Z' };
export const integrations: Integrations = {
  sms: { configured: false, provider: 'twilio', unreadable: false, accountSid: null, authKind: null, from: null, messagingServiceSid: null, baseUrl: 'https://api.twilio.com' },
  email: { source: 'none', unreadable: false, googleConfigured: false, host: null, port: null, security: null, from: null, signIn: { password: true, magicLink: false },
    signInAfterSave: { password: false, magicLink: true }, signInAfterRemove: null, removeBlocked: false },
  payments: { configured: false, mode: null, webhookRegistered: false, accountLocked: false, testData: null, importedCustomersOnly: false },
  backups: { configured: false, destination: null, publicKey: null, pending: null, retentionBudgetBytes: 8_000_000_000 },
  sandbox: false, integrationsEditable: true, paymentsEditable: true, revision: 3,
};
export const health = (lastReceivedAt: string | null, latestRestorableAt: string | null) => ({ data: { generatedAt: '2026-11-02T12:00:00Z', tiles: [
  { id: 'last_backup', status: 'healthy', checkedAt: '2026-11-02T12:00:00Z', message: 'ok', details: { latestRestorableAt, ageSeconds: 60, overdue: false,
    retainedBytes: 1, retentionBudgetBytes: 8_000_000_000, pruningStopped: false, keyReminder: true } },
  { id: 'stripe_webhooks', status: 'healthy', checkedAt: '2026-11-02T12:00:00Z', message: 'ok', details: { lastReceivedAt, lastProcessedAt: lastReceivedAt, pending: 0, failed: 0 } },
  ...healthTileIds.filter(id => id !== 'last_backup' && id !== 'stripe_webhooks').map((id) => ({ id, status: 'unavailable', checkedAt: null, message: 'n/a', details: null })),
] } });
export const reply = (status: number, body?: unknown) => ({ response: { ok: status < 300, status }, ...(status < 300 ? { data: body } : { error: body }) });
export const refusal = (status: number, field: string, code: string) => reply(status, { error: { code: 'conflict', message: 'private server text', details: { [field]: [code] } }, requestId: 'r' });
/** The section under a fresh query cache, as the settings page renders it. */
export const renderSection = (children?: ReactNode, cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })) => render(<QueryClientProvider client={cache}><ShellServicesContext.Provider value={({ signInWithPassword: async () => {}, requestMagicLink: async () => {}, signOut: async () => {}, loadBootstrap: async () => ({ gym: { id: 'gym', name: 'Gym', timezone: 'America/Los_Angeles', currency: 'USD', enabledModules: [] }, session: null, login: { password: true, magicLink: false } }) })}><IntegrationsSettings/>{children}</ShellServicesContext.Provider></QueryClientProvider>);
/** Answers GETs for the settings, the integrations and the health checks. */
export function serve(GET: { mockImplementation(fn: (path: string) => Promise<unknown>): unknown }, current: () => Integrations, tiles = health(null, null)) {
  GET.mockImplementation(async (path: string) => path === '/api/settings' ? reply(200, { data: settings })
    : path === '/api/health/backups' ? reply(200, { data: { available: true, configured: current().backups?.configured ?? false,
      pruningHeld: false, revision: current().revision, manual: null } })
    : path === '/api/health' ? reply(200, tiles) : reply(200, { data: current() }));
}
