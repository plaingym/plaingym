// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import type { StaffRole } from '@plaingym/shared';
import { exportDatasets } from '@plaingym/shared/contracts';
import type { ShellBootstrap } from '../../app/services.js';
import { useBootstrap } from '../../app/context.js';
import { ApiError, onApiError } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { ImportsPage } from './page.js';
const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../app/context.js', () => ({ useBootstrap: vi.fn() }));
vi.mock('../../lib/api.js', async importOriginal => ({ ...await importOriginal<typeof import('../../lib/api.js')>(), createJsonTransport: () => request }));
const id = '00000000-0000-7000-8000-000000000001', runId = '00000000-0000-7000-8000-000000000002';
const createdAt = '2026-10-22T12:00:00Z';
const uploaded = { id, filename: 'people.csv', rowCount: 1, columns: ['Name'],
  suggestedMapping: [{ sourceColumn: 'Name', targetField: 'firstName' }], expiresAt: createdAt };
function bootstrap(roles: StaffRole[] = ['owner']) {
  const data: ShellBootstrap = { gym: { id, name: 'Academy', timezone: 'UTC', currency: 'USD', enabledModules: [] }, session: { userId: id, displayName: 'Test User', roles, member: false }, login: { password: true, magicLink: false } };
  vi.mocked(useBootstrap).mockReturnValue(new QueryObserver(new QueryClient(), { queryKey: ['bootstrap'], queryFn: async () => data, initialData: data }).getCurrentResult());
}
const clients: QueryClient[] = [];
function start() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }); clients.push(client);
  return render(<QueryClientProvider client={client}><ImportsPage/></QueryClientProvider>);
}
beforeEach(() => { bootstrap(); request.mockReset(); });
afterEach(() => { cleanup(); for (const client of clients.splice(0)) client.clear(); vi.unstubAllGlobals(); });
describe('CSV admin workflow', () => {
  it('polls queued and computing previews to ready without starting another computation', async () => {
    let polls = 0;
    const preview = { data: [{ rowNumber: 2, values: { firstName: 'Polled preview' }, action: 'create', duplicateIds: [] }],
      pagination: { limit: 50, offset: 0, total: 1 }, summary: { totalRows: 1, create: 1, update: 0, skip: 0, errors: 0 } };
    const fetcher = vi.fn(async (path: string) => {
      if (path === '/api/imports/uploads') return Response.json({ data: uploaded });
      if (path.startsWith('/api/imports/preview?')) return Response.json({ status: 'queued', id: runId, uploadId: id });
      return Response.json(++polls === 1 ? { status: 'computing', id: runId, uploadId: id } : { status: 'ready', preview });
    });
    vi.stubGlobal('fetch', fetcher); start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    expect((await screen.findByRole('status')).textContent).toContain('preview');
    await screen.findByText('Polled preview', {}, { timeout: 4000 });
    expect(polls).toBe(2);
    expect(fetcher.mock.calls.filter(([path]) => path.startsWith('/api/imports/preview?'))).toHaveLength(1);
    expect(fetcher.mock.calls.filter(([path]) => path.startsWith(`/api/imports/uploads/${id}/previews/${runId}`))).toHaveLength(2);
    expect(screen.queryByRole('status')).toBeNull();
  });
  it('previews a credentials import with the member each row matched', async () => {
    const preview = { data: [
      { rowNumber: 2, values: { credentialType: 'Governing body membership', expiresOn: '2027-06-30', member: 'Ana Silva' }, action: 'create', duplicateIds: [] },
      { rowNumber: 3, values: { credentialType: 'Background check', expiresOn: null }, action: 'error', duplicateIds: [] },
    ], pagination: { limit: 50, offset: 0, total: 2 }, summary: { totalRows: 2, create: 1, update: 0, skip: 0, errors: 1 } };
    const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/imports/uploads') return Response.json({ data: uploaded });
      if (path.startsWith('/api/imports/preview?')) {
        expect(JSON.parse(String(init?.body)).mapper).toBe('credentials');
        return Response.json({ status: 'ready', preview });
      }
      return Response.json({ status: 'ready', preview });
    });
    vi.stubGlobal('fetch', fetcher); start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'credentials.csv')] } });
    fireEvent.change(await screen.findByLabelText('Import type'), { target: { value: 'credentials' } });
    expect(screen.getByRole('option', { name: 'Credentials' })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    await screen.findByText('Ana Silva');
    for (const heading of ['Credential type', 'Expiry date', 'Matched member']) expect(screen.getByRole('columnheader', { name: heading })).toBeTruthy();
    expect(screen.getByText('Errors: 1')).toBeTruthy();
  });

  // Each row holds every key its mapper writes, so the headers name exactly the ones a gym reads.
  it.each([
    { mapper: 'people', values: { externalId: 'x1', firstName: 'Ana', lastName: 'Silva', email: 'a@example.test', dateOfBirth: '2001-04-05',
      status: 'active', phone: '555', emailOptOut: false, tags: 'kids', householdExternalId: 'h-1', householdName: 'Silvas',
      householdEmail: 'home@example.test', householdPhone: '556', billingDay: 3, collection: 'manual', stripeCustomerId: 'cus_1',
      stripePaymentMethodId: 'pm_1', householdId: 'h1', familyKey: 'silva' },
    headers: ['External ID', 'First name', 'Last name', 'Email', 'Date of birth', 'Status', 'Phone', 'Email opt-out', 'Tags',
      'Household external ID', 'Household name', 'Household email', 'Household phone', 'Billing day', 'How the household pays',
      'Stripe customer ID', 'Stripe payment method ID'] },
    { mapper: 'mat', values: { externalId: 'x1', firstName: 'Ana', lastName: 'Silva', email: 'a@example.test', dateOfBirth: '2001-04-05',
      program: 'Adults', rank: 'Blue', subRank: 1, promotedAt: '2026-01-10T08:00:00.000Z', occurredAt: '', classTags: 'gi',
      memberId: 'm1', memberRevision: 1, record: 'promotion', programId: 'p1', programRevision: 2, sourceKey: 'k1', rankId: 'r1',
      rankSystemId: 's1', rankRevision: 3 },
    headers: ['External ID', 'First name', 'Last name', 'Email', 'Date of birth', 'Program', 'Rank', 'Sub-rank', 'Promotion date',
      'Attendance date', 'Class tags', 'Record'] },
    { mapper: 'memberships', values: { plan: 'Unlimited', nextDueOn: '2027-01-03', member: 'Ana Silva', memberId: 'm1', householdId: 'h1',
      planId: 'p1', householdRevision: 1, planRevision: 4, membershipId: 'ms1', membershipRevision: 5, amountCents: 9000, currency: 'USD',
      interval: 'monthly', billingDay: 3, anniversaryOn: null, anniversaryExplicit: false, commitmentEndsOn: null, scheduleUpdates: '[]' },
    headers: ['Plan', 'Next due date', 'Matched member', 'Amount in cents', 'Currency', 'Billing interval', 'Billing day', 'Commitment end date'] },
    { mapper: 'credentials', values: { credentialType: 'Belt', credentialNumber: 'GB-1', issuedOn: '2026-07-01', expiresOn: '2027-06-30',
      member: 'Ana Silva', memberId: 'm1', typeId: 't1', typeRevision: 2, recordId: 'r1', recordRevision: 3 },
    headers: ['Credential type', 'Credential number', 'Issue date', 'Expiry date', 'Matched member'] },
  ])('shows the $mapper preview columns a gym reads, by name', async ({ mapper, values, headers }) => {
    const preview = { data: [{ rowNumber: 2, values, action: 'create', duplicateIds: [] }],
      pagination: { limit: 50, offset: 0, total: 1 }, summary: { totalRows: 1, create: 1, update: 0, skip: 0, errors: 0 } };
    vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/imports/uploads' ? Response.json({ data: uploaded }) : Response.json({ status: 'ready', preview })));
    start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], `${mapper}.csv`)] } });
    fireEvent.change(await screen.findByLabelText('Import type'), { target: { value: mapper } });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    await screen.findByRole('table');
    expect(screen.getByText(t('imports/pipeline:previewAge'))).toBeTruthy();
    expect(screen.getAllByRole('columnheader').map(header => header.textContent)).toEqual(['Row', 'Action', ...headers]);
    if (mapper === 'mat') expect(screen.getByRole('cell', { name: 'Promotion' })).toBeTruthy();
    if (mapper === 'people') expect(screen.getByRole('cell', { name: 'No' })).toBeTruthy();
  });
  it('shows queue busy and polled failures and allows a new preview', async () => {
    const message = t('imports/pipeline:previewBusy');
    let busy = true;
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/imports/uploads') return Response.json({ data: uploaded });
      if (path.startsWith('/api/imports/preview?')) return busy
        ? Response.json({ error: { code: 'unavailable', message } }, { status: 503 })
        : Response.json({ status: 'computing', id: runId, uploadId: id });
      return Response.json({ status: 'failed', message: t('imports/pipeline:previewTimedOut') });
    }));
    start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    busy = false; fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(t('imports/pipeline:previewTimedOut')));
    expect((screen.getByRole('button', { name: 'Preview' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it('ignores an in-flight poll when the plan changes', async () => {
    const answer = Promise.withResolvers<Response>();
    const fetcher = vi.fn(async (path: string) => path === '/api/imports/uploads' ? Response.json({ data: uploaded })
      : path.startsWith('/api/imports/preview?') ? Response.json({ status: 'queued', id: runId, uploadId: id }) : answer.promise);
    vi.stubGlobal('fetch', fetcher); start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    expect((screen.getByRole('button', { name: 'Preview' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Import type'), { target: { value: 'memberships' } });
    expect((screen.getByRole('button', { name: 'Preview' }) as HTMLButtonElement).disabled).toBe(true);
    answer.resolve(Response.json({ status: 'failed', message: 'Old preview failure' }));
    await waitFor(() => expect(clients[0]!.isFetching()).toBe(0));
    expect(screen.queryByRole('alert')).toBeNull(); expect(screen.queryByRole('status')).toBeNull();
    expect((screen.getByRole('button', { name: 'Preview' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it.each(['network', '502'] as const)('retries a transient %s poll failure', async failure => {
    let polls = 0;
    const fetcher = vi.fn(async (path: string) => {
      if (path === '/api/imports/uploads') return Response.json({ data: uploaded });
      if (path.startsWith('/api/imports/preview?')) return Response.json({ status: 'queued', id: runId, uploadId: id });
      if (++polls === 1) {
        if (failure === 'network') throw new TypeError('Failed to fetch');
        return new Response('Bad gateway', { status: 502 });
      }
      return Response.json({ status: 'ready', preview: { data: [{ rowNumber: 2, values: { firstName: 'Retried preview' }, action: 'create', duplicateIds: [] }],
        pagination: { limit: 50, offset: 0, total: 1 }, summary: { totalRows: 1, create: 1, update: 0, skip: 0, errors: 0 } } });
    });
    vi.stubGlobal('fetch', fetcher); start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    await screen.findByText('Retried preview');
    expect(polls).toBe(2); expect(screen.queryByRole('alert')).toBeNull();
  });
  it('does not retry a failed ticket', async () => {
    let polls = 0;
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/imports/uploads') return Response.json({ data: uploaded });
      if (path.startsWith('/api/imports/preview?')) return Response.json({ status: 'queued', id: runId, uploadId: id });
      polls++;
      return Response.json({ status: 'failed', message: 'Preview stopped' });
    }));
    start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Preview stopped');
    expect(polls).toBe(1);
    expect((screen.getByRole('button', { name: 'Preview' }) as HTMLButtonElement).disabled).toBe(false);
  });
  it.each([
    { status: 'succeeded', processedRows: 1000, committedRows: 1000, errorCount: 0, outcome: 'Complete' },
    { status: 'failed', processedRows: 1000, committedRows: 999, errorCount: 1, outcome: 'Finished with 1 row error; review the error report' },
    { status: 'failed', processedRows: 1000, committedRows: 998, errorCount: 2, outcome: 'Finished with 2 row errors; review the error report' },
    { status: 'failed', processedRows: 500, committedRows: 499, errorCount: 1, outcome: 'Failed; review the error report' },
  ])('distinguishes the import outcome: $outcome', async ({ outcome, ...counts }) => {
    const job = { id: runId, uploadId: id, mapper: 'people', dryRun: false, totalRows: 1000,
      createdAt, completedAt: createdAt, ...counts };
    request.mockResolvedValue({ data: job });
    vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path === '/api/imports/uploads'
      ? { data: uploaded } : { data: [], pagination: { limit: 50, offset: 0, total: 0 } })));
    start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Dry run' }));
    const status = await screen.findByRole('status');
    await waitFor(() => expect(status.textContent).toContain('Import CSV: ' + outcome));
    expect(status.textContent).toContain('Committed: ' + new Intl.NumberFormat('en').format(counts.committedRows));
    expect(status.textContent).toContain('Processed: ' + new Intl.NumberFormat('en').format(counts.processedRows) + '/1,000');
    if (counts.processedRows === 1000) expect(status.textContent).not.toContain('Failed');
  });
  it('says nothing about a preview\'s age on a dry run\'s result', async () => {
    const job = { id: runId, uploadId: id, mapper: 'people', dryRun: true, status: 'succeeded', totalRows: 1,
      processedRows: 1, committedRows: 0, errorCount: 0, createdAt, completedAt: createdAt };
    request.mockResolvedValue({ data: job });
    vi.stubGlobal('fetch', vi.fn(async (path: string) => Response.json(path === '/api/imports/uploads'
      ? { data: uploaded } : { data: [], pagination: { limit: 50, offset: 0, total: 0 } })));
    start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Dry run' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Dry run: Complete'));
    expect(screen.queryByText(t('imports/pipeline:previewAge'))).toBeNull();
  });
  it('ignores a pending preview after the import type changes', async () => {
    let resolvePreview!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { resolvePreview = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/imports/uploads'
      ? Response.json({ data: uploaded }) : pending));
    start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    fireEvent.change(screen.getByLabelText('Import type'), { target: { value: 'memberships' } });
    expect((screen.getByRole('button', { name: 'Preview' }) as HTMLButtonElement).disabled).toBe(true);
    resolvePreview(Response.json({ status: 'ready', preview: { data: [{ rowNumber: 2, values: { firstName: 'Obsolete preview' }, action: 'create', duplicateIds: [] }],
      pagination: { limit: 50, offset: 0, total: 1 }, summary: { totalRows: 1, create: 1, update: 0, skip: 0, errors: 0 } } }));
    // Wait for the mutation callback as well as the response to finish.
    await waitFor(() => expect(clients[0]!.getMutationCache().getAll().every(mutation => mutation.state.status !== 'pending')).toBe(true));
    expect(screen.queryByText('Obsolete preview')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'First name' })).toBeNull();
    expect((screen.getByLabelText('Import type') as HTMLSelectElement).value).toBe('memberships');
  });
  it.each([
    { label: 'Import type', value: 'memberships' },
    { label: 'Duplicates', value: 'skip' },
    { label: 'Name', value: 'lastName' },
  ])('hides a pending preview failure after editing $label and shows a current failure', async ({ label, value }) => {
    const pending = Promise.withResolvers<Response>();
    const currentMessage = 'The preview queue is full. Please try again shortly.';
    let posts = 0;
    const fetcher = vi.fn(async (path: string) => {
      if (path === '/api/imports/uploads') return Response.json({ data: uploaded });
      return ++posts === 1 ? pending.promise
        : Response.json({ error: { code: 'unavailable', message: currentMessage } }, { status: 503 });
    });
    vi.stubGlobal('fetch', fetcher); start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Preview' });
    fireEvent.click(button);
    await waitFor(() => expect(posts).toBe(1));
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    expect(button.disabled).toBe(true);
    pending.resolve(Response.json({ error: { code: 'invalid_request', message: 'The old mapping needs a name column.' } }, { status: 400 }));
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(button);
    expect((await screen.findByRole('alert')).textContent).toBe(currentMessage);
  });
  it.each([
    { status: 500, code: 'unavailable', message: 'Private server detail' },
    { status: 503, code: 'unknown', message: 'Private server detail' },
    { status: 503, code: 'unavailable', message: 'x'.repeat(2001) },
    { status: 503, code: 'unavailable', message: '   ' },
  ])('hides unapproved preview messages: $status $code', async ({ status, code, message }) => {
    vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/imports/uploads'
      ? Response.json({ data: uploaded }) : Response.json({ error: { code, message } }, { status })));
    start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The request failed. Please try again.');
  });
  it.each([
    { label: 'Import type', value: 'memberships' },
    { label: 'Duplicates', value: 'skip' },
    { label: 'Name', value: 'lastName' },
  ])('clears preview errors when the plan changes: $label', async ({ label, value }) => {
    vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/imports/uploads'
      ? Response.json({ data: uploaded }) : Response.json({ error: { code: 'unavailable', message: 'Retry later' } }, { status: 503 })));
    start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    await screen.findByRole('alert');
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
  it.each([
    { status: 400, code: 'invalid_request', key: 'invalidMapping' },
    { status: 404, code: 'not_found', key: 'notFound' },
  ])('shows the API explanation for a preview $status', async ({ status, code, key }) => {
    const message = t('imports/pipeline:' + key);
    vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/imports/uploads'
      ? Response.json({ data: uploaded }) : Response.json({ error: { code, message } }, { status })));
    start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
  });
  it('notifies once when a preview or upload request is refused with 403', async () => {
    const observe = vi.fn(), stop = onApiError(observe);
    try {
      vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/imports/uploads'
        ? Response.json({ data: uploaded })
        : Response.json({ error: { code: 'forbidden', details: { reason: ['demo_showcase_read_only'] } } }, { status: 403 })));
      start();
      fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
      fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
      expect((await screen.findByRole('alert')).textContent).toBe(t('imports/pipeline:requestFailed'));
      expect(observe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 403, reason: ['demo_showcase_read_only'] }));
    } finally { stop(); }
  });
  it.each([true, false])('shows a preview 503 message with a safe fallback (JSON: %s)', async (json) => {
    const message = t('imports/pipeline:previewTimedOut');
    expect(message).toContain('Split the file');
    vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/imports/uploads'
      ? Response.json({ data: uploaded })
      : json ? Response.json({ error: { code: 'unavailable', message } }, { status: 503 })
        : new Response('upstream failed', { status: 503 })));
    start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    expect((await screen.findByRole('alert')).textContent).toContain(json ? message : 'The request failed. Please try again.');
    expect(document.body.textContent).not.toContain('upstream failed');
  });
  it('keeps a preview message from standing in for a later failure or a new upload', async () => {
    const message = t('imports/pipeline:previewTimedOut'), file = new File(['Name\nTest'], 'people.csv');
    const answers = [Response.json({ data: uploaded }), new Response(null, { status: 500 }), Response.json({ data: uploaded })];
    vi.stubGlobal('fetch', vi.fn(async (path: string) => path === '/api/imports/uploads' ? answers.shift()!
      : Response.json({ error: { code: 'unavailable', message } }, { status: 503 })));
    start();
    const upload = () => fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [file] } });
    upload();
    fireEvent.click(await screen.findByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(message));
    upload();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('The request failed. Please try again.'));
    upload();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
  it.each(['coach', 'front_desk', 'member'] as const)('does not expose imports or exports to %s', (role) => {
    bootstrap(role === 'member' ? [] : [role]); start();
    expect(screen.getByRole('alert').textContent).toContain('do not have permission'); expect(request).not.toHaveBeenCalled();
  });
  it('uploads, previews escaped values, and requires a successful dry run for the current mapping before commit', async () => {
    const job = { id: runId, uploadId: id, mapper: 'people', dryRun: true, status: 'succeeded', totalRows: 1200, processedRows: 1200,
      committedRows: 0, errorCount: 0, createdAt, completedAt: createdAt };
    request.mockImplementation(async (path: string) => {
      if (path === '/api/imports') return { data: { ...job, status: 'pending', processedRows: 0, completedAt: null } };
      return { data: job };
    });
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/imports/uploads') return Response.json({ data: { id, filename: 'people.csv', rowCount: 1, columns: ['Name'],
        suggestedMapping: [{ sourceColumn: 'Name', targetField: 'firstName' }], expiresAt: createdAt } });
      return Response.json({ status: 'ready', preview: { data: [{ rowNumber: 2, values: { firstName: '<script>secret()</script>' }, action: 'create', duplicateIds: [] }],
        pagination: { limit: 50, offset: 0, total: 1 }, summary: { totalRows: 1, create: 1, update: 0, skip: 0, errors: 0 } } });
    }));
    start();
    fireEvent.change(screen.getByLabelText(/CSV file/), { target: { files: [new File(['Name\nTest'], 'people.csv', { type: 'text/csv' })] } });
    await screen.findByRole('button', { name: 'Preview' });
    expect((screen.getByRole('button', { name: 'Commit import' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await screen.findByText(/<script>secret/); expect(document.querySelector('script')).toBeNull();
    expect(screen.getByRole('columnheader', { name: 'First name' })).toBeDefined();
    expect(screen.queryByRole('columnheader', { name: 'Values' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dry run' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Commit import' }) as HTMLButtonElement).disabled).toBe(false));
    expect(request).toHaveBeenCalledWith('/api/imports', expect.objectContaining({ dryRun: true, uploadId: id }));
    expect(screen.getByText(/Processed: 1,200\/1,200/)).toBeDefined();
    expect((screen.getByRole('progressbar') as HTMLProgressElement).value).toBe(1200);
    expect((screen.getByRole('progressbar') as HTMLProgressElement).max).toBe(1200);
    fireEvent.change(screen.getByLabelText('Import type'), { target: { value: 'mat' } });
    expect((screen.getByRole('button', { name: 'Commit import' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('stops polling and shows the empty-export message for a 409', async () => {
    const pending = { id: runId, datasets: [...exportDatasets], createdAt, status: 'pending', completedAt: null, downloadUrl: null, expiresAt: null };
    request.mockImplementation(async (path: string) => {
      if (path === '/api/exports') return { data: pending };
      throw new ApiError(409, 'request_failed');
    });
    start(); fireEvent.click(screen.getByRole('button', { name: 'Create export' }));
    expect((await screen.findByRole('alert')).textContent).toBe(t('imports/export:empty'));
    await new Promise(resolve => setTimeout(resolve, 3200));
    expect(request.mock.calls.filter(([path]) => path === '/api/exports/' + runId)).toHaveLength(1);
  });
  it('stops polling and shows the expired-link message for a 404', async () => {
    const pending = { id: runId, datasets: [...exportDatasets], createdAt, status: 'pending', completedAt: null, downloadUrl: null, expiresAt: null };
    request.mockImplementation(async (path: string) => {
      if (path === '/api/exports') return { data: pending };
      throw new ApiError(404, 'request_failed');
    });
    start(); fireEvent.click(screen.getByRole('button', { name: 'Create export' }));
    expect((await screen.findByRole('alert')).textContent).toBe(t('imports/export:expired'));
    expect(screen.queryAllByRole('status').some(node => node.textContent?.includes('Running'))).toBe(false);
  });
  it('drops a cached running status after a poll 404 and lets the owner create another export', async () => {
    const pending = { id: runId, datasets: [...exportDatasets], createdAt, status: 'pending', completedAt: null, downloadUrl: null, expiresAt: null };
    let polls = 0;
    request.mockImplementation(async (path: string) => {
      if (path === '/api/exports') return { data: pending };
      if (++polls === 1) return { data: { ...pending, status: 'running' } };
      throw new ApiError(404, 'request_failed');
    });
    start(); fireEvent.click(screen.getByRole('button', { name: 'Create export' }));
    expect((await screen.findByRole('status')).textContent).toContain('Running');
    expect((await screen.findByRole('alert', {}, { timeout: 4000 })).textContent).toBe(t('imports/export:expired'));
    expect(screen.queryAllByRole('status').some(node => node.textContent?.includes('Running'))).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 3200));
    expect(request.mock.calls.filter(([path]) => path === '/api/exports/' + runId)).toHaveLength(2);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Create export' });
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(request.mock.calls.filter(([path]) => path === '/api/exports')).toHaveLength(2));
  });
  it('stops polling a 5xx answer and keeps the generic failure message', async () => {
    const pending = { id: runId, datasets: [...exportDatasets], createdAt, status: 'pending', completedAt: null, downloadUrl: null, expiresAt: null };
    request.mockImplementation(async (path: string) => {
      if (path === '/api/exports') return { data: pending };
      throw new ApiError(500, 'request_failed');
    });
    start(); fireEvent.click(screen.getByRole('button', { name: 'Create export' }));
    expect((await screen.findByRole('alert')).textContent).toBe(t('imports/pipeline:requestFailed'));
    await new Promise(resolve => setTimeout(resolve, 3200));
    expect(request.mock.calls.filter(([path]) => path === '/api/exports/' + runId)).toHaveLength(1);
  });
  it('offers the expiring download after the export finishes and hides internal errors', async () => {
    const job = { id: runId, datasets: [...exportDatasets], createdAt, status: 'succeeded', completedAt: createdAt,
      downloadUrl: 'https://files.example.test/export.zip', expiresAt: '2026-10-22T13:00:00Z' };
    request.mockImplementation(async (path: string) => ({ data: path === '/api/exports' ? { ...job, status: 'pending', completedAt: null, downloadUrl: null, expiresAt: null } : job }));
    start(); fireEvent.click(screen.getByRole('button', { name: 'Create export' }));
    expect((await screen.findByRole('link', { name: 'Download CSV archive' })).getAttribute('href')).toBe(job.downloadUrl);
    request.mockRejectedValueOnce(new Error('private SQL password'));
    fireEvent.click(screen.getByRole('button', { name: 'Create export' }));
    expect((await screen.findByRole('alert')).textContent).toContain('request failed');
    expect(document.body.textContent).not.toContain('private SQL');
  });
});
