// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen } from '@testing-library/react';
import type { Integrations } from '@plaingym/shared/contracts';
import { integrations, renderSection, serve } from './fixtures.test-helper.js';
const client = vi.hoisted(() => ({ GET: vi.fn(), PUT: vi.fn(), POST: vi.fn(), DELETE: vi.fn() }));
vi.mock('../../../lib/api.js', () => ({ api: client, createApiClient: () => client }));

const reason = /Whoever runs this install manages email, SMS and payments/;
const managed: Integrations = { ...integrations, integrationsEditable: false, paymentsEditable: false, backups: null, revision: 4,
  email: { ...integrations.email, source: 'gym', host: 'smtp.gym.test', port: 587, security: 'starttls', from: 'desk@gym.test',
    signInAfterRemove: { password: false, magicLink: true } },
  payments: { configured: true, mode: 'live', webhookRegistered: true, accountLocked: true, testData: null, importedCustomersOnly: false } };
let current: Integrations;
beforeEach(() => { for (const fn of Object.values(client)) fn.mockReset(); serve(client.GET, () => current); });
afterEach(cleanup);

describe('Settings → Email and payments managed by the operator', () => {
  it('shows the sections with the reason and offers no way to change them', async () => {
    current = managed; renderSection();
    expect(await screen.findByText(reason)).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Email' })).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Payments' })).toBeDefined();
    expect(screen.getByText(/smtp\.gym\.test/)).toBeDefined();
    expect(await screen.findByRole('form', { name: 'SMS daily cap' })).toBeDefined();
    expect(screen.getAllByRole('form')).toHaveLength(1);
    expect(screen.queryByRole('textbox')).toBeNull();
    // The help button beside the cap's label has no text of its own.
    expect(screen.getAllByRole('button').map((button) => button.textContent || button.getAttribute('aria-label'))).toEqual(['More about Daily text cap', 'Save daily text cap', 'More about Accept bank payments', 'Reload']);
    expect(client.PUT).not.toHaveBeenCalled();
  });
  it('shows a gym on the install’s email and without Stripe the same way', async () => {
    current = { ...managed, email: integrations.email, payments: integrations.payments }; renderSection();
    expect(await screen.findByText(reason)).toBeDefined();
    expect(screen.getByText(/Stripe isn’t connected/)).toBeDefined();
    expect(await screen.findByRole('form', { name: 'SMS daily cap' })).toBeDefined();
    expect(screen.getAllByRole('form')).toHaveLength(1);
  });
  it('keeps the forms when owners may change them, and the demo’s own text in a sandbox', async () => {
    current = { ...managed, integrationsEditable: true, paymentsEditable: true }; renderSection();
    expect(await screen.findByRole('form', { name: 'Payments' })).toBeDefined();
    expect(screen.queryByText(reason)).toBeNull();
    cleanup();
    current = { ...managed, sandbox: true }; renderSection();
    expect(await screen.findByText(/This sandbox uses the demo/)).toBeDefined();
    expect(screen.queryByText(reason)).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Email' })).toBeNull();
  });
});

describe('Settings → Payments open to owners while the operator manages email and SMS', () => {
  const messaging = /Whoever runs this install manages email and SMS/;
  it('offers the Stripe key form and keeps email and SMS read-only', async () => {
    current = { ...managed, paymentsEditable: true, payments: integrations.payments }; renderSection();
    expect(await screen.findByText(messaging)).toBeDefined();
    expect(screen.queryByText(reason)).toBeNull();
    const form = await screen.findByRole('form', { name: 'Payments' });
    expect(form.querySelector('input')).not.toBeNull();
    expect(screen.getByRole('heading', { name: 'Email' })).toBeDefined();
    expect(screen.getByText(/smtp\.gym\.test/)).toBeDefined();
    expect(screen.getByRole('heading', { name: 'SMS' })).toBeDefined();
    expect(screen.getAllByRole('form').map((each) => each.getAttribute('aria-label')).sort()).toEqual(['Payments', 'SMS daily cap']);
    expect(screen.getAllByRole('button').map((button) => button.textContent)).not.toContain('Change email settings');
    expect(client.PUT).not.toHaveBeenCalled();
  });
  it('lets the owner replace a connected key and switch bank debits', async () => {
    current = { ...managed, paymentsEditable: true }; renderSection();
    expect(await screen.findByText(messaging)).toBeDefined();
    expect(await screen.findByRole('form', { name: 'Payments' })).toBeDefined();
    expect((screen.getByRole('switch') as HTMLInputElement).disabled).toBe(false);
  });
});
