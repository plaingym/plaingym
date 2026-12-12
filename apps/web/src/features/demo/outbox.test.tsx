// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { api } from '../../lib/api.js';
import { OutboxPage } from './outbox.js';

vi.mock('../../lib/api.js', () => ({ api: { GET: vi.fn() } }));
vi.mock('../../lib/instant.js', () => ({ useGymTime: () => ({ instantLabel: (iso: string) => 'at ' + iso }) }));
afterEach(cleanup);
const sentAt = '2026-11-01T12:00:00Z';

it('says in one sentence what the outbox holds, labels each field and links back to the gym', async () => {
  vi.mocked(api.GET).mockResolvedValue({ response: new Response(), data: { next: null, data: [
    { id: '019a0000-0000-7000-8000-000000000001', channel: 'sms', recipient: '+12025550110', subject: '', text: 'Class reminder', sentAt },
    { id: '019a0000-0000-7000-8000-000000000002', channel: 'email', recipient: 'member@example.test', subject: 'Welcome', text: 'Hello', sentAt },
  ] } } as Awaited<ReturnType<typeof api.GET>>);
  render(<OutboxPage />);
  await screen.findByRole('heading', { name: 'Welcome' });
  expect(screen.getByText('Emails and texts from this demo gym arrive here instead of being sent.')).toBeDefined();
  expect(screen.getByRole('link', { name: 'Back to the gym' }).getAttribute('href')).toBe('/admin');
  expect(screen.getByText('+1 (202) 555-0110')).toBeDefined();
  expect(screen.getByText('member@example.test')).toBeDefined();
  expect(screen.getAllByRole('term').map(term => term.textContent)).toEqual(['To', 'Sent', 'To', 'Sent']);
});
