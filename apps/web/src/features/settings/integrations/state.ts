// SPDX-License-Identifier: AGPL-3.0-only
import { parseResponse } from '../../../lib/response.js';
import { useCallback } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { integrationsResponseSchema, type Integrations } from '@plaingym/shared/contracts';
import { api } from '../../../lib/api.js';
import { t } from '../../../lib/i18n.js';
import { SaveTimeoutError, useGymSettings, type Sent } from '../gym-settings.js';

export const integrationsKey = ['settings', 'integrations'] as const;
export const text = (key: string, values?: Record<string, string | number>) => t('settings/integrations:' + key, values);
async function fetchIntegrations(): Promise<Integrations> {
  const result = await api.GET('/api/settings/integrations');
  if (!result.response.ok) throw new Error('The integrations request failed');
  return parseResponse(integrationsResponseSchema, result.data).data;
}
/**
 * A refused change: its HTTP status, the server's refusal reason (`details` codes, never its message), whether a conflict
 * left the latest saved settings on screen (`moved`) or kept what was there, when the integrations were read again,
 * whether payments are still the gym's to change (`paymentsEditable`), and all the `details`, for a refusal that has more
 * than its reason.
 */
export interface Refused { status: number; reason: string | null; moved: boolean; paymentsEditable?: boolean; details?: Record<string, unknown> | undefined }
/** The reply to one change: a refusal's fields, or the picked result. */
export interface ChangeResult<T> extends Refused { result: T | null }
/**
 * The text for a refusal no section names in its own words: a conflict says whether the latest settings are shown, and a
 * change the install's operator manages names email and SMS only while payments stay the gym's own, and no service when
 * the integrations couldn't be read again.
 */
export const refusedText = (reply: { status: number; moved: boolean; reason?: string | null; paymentsEditable?: boolean }) =>
  text(reply.reason === 'operator_managed'
    ? (reply.paymentsEditable === undefined ? 'operatorManagedUnread' : reply.paymentsEditable ? 'operatorManagedMessaging' : 'operatorManaged')
    : reply.status === 409 ? (reply.moved ? 'conflict' : 'conflictKept') : 'error');
/** The text for a change that threw: one that timed out may still have gone through. */
export const failedText = (error: unknown) => text(error instanceof SaveTimeoutError ? 'timeout' : 'error');
const detailsOf = (body: unknown) => (body as { error?: { details?: Record<string, unknown> } } | undefined)?.error?.details;
const reasonOf = (body: unknown) => {
  const details = detailsOf(body);
  const first = details ? Object.values(details)[0] : undefined;
  return Array.isArray(first) && typeof first[0] === 'string' ? first[0] : null;
};

/**
 * The gym's email, SMS, payments and backups. Every change goes through the settings page's save queue with the page's one
 * gym revision, so it neither stales nor is staled by the other sections; its reply carries the new revision, which the
 * shared settings adopt, and the integrations it returns replace the ones shown. A 409 reloads both.
 * `gymFailed`: the gym settings couldn't be read again, so a change would send nothing.
 */
export function useIntegrations() {
  const cache = useQueryClient(), gym = useGymSettings();
  const query = useQuery({ queryKey: integrationsKey, queryFn: fetchIntegrations, staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false });
  const reload = useCallback(() => { gym.reload(); void query.refetch(); }, [gym.reload, query.refetch]);
  /** Reads a refused save: after a conflict or an operator-managed refusal, what is shown is out of date. */
  async function refused(saved: { status: number; error: unknown; moved: boolean }): Promise<Refused> {
    const reply: Refused = { status: saved.status, reason: reasonOf(saved.error), moved: saved.moved, details: detailsOf(saved.error) };
    if (saved.status !== 409 && reply.reason !== 'operator_managed') return reply;
    const reread = await query.refetch();
    // A failed read keeps the old values, which can't say who manages what now.
    return reread.isError || !reread.data ? reply : { ...reply, paymentsEditable: reread.data.paymentsEditable };
  }
  async function change<T>(send: (revision: number, signal: AbortSignal) => Promise<Sent>, pick: (data: unknown) => { integrations: Integrations; result: T }, options: { timeoutMs?: number } = {}): Promise<ChangeResult<T>> {
    const saved = await gym.save(send, { ...options, adopt: (data, current) => ({ ...current, revision: pick(data).integrations.revision }) });
    if (saved.status < 300) {
      const picked = pick(saved.data);
      cache.setQueryData(integrationsKey, picked.integrations);
      return { status: saved.status, reason: null, result: picked.result, moved: false };
    }
    return { ...await refused(saved), result: null };
  }
  return { integrations: query.data, gymId: gym.settings?.id, ready: Boolean(query.data && gym.settings), failed: query.isError || gym.failed, gymFailed: gym.failed, reload, change, refused };
}
/** Picks a reply whose data is the integrations themselves. */
export const integrationsOf = (data: unknown) => ({ integrations: parseResponse(integrationsResponseSchema, data).data, result: null });
