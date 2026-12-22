// SPDX-License-Identifier: AGPL-3.0-only
import { createContext, useContext, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { Alert } from '../../components/ui/alert.js';
import { Badge } from '../../components/ui/table.js';
import { t } from '../../lib/i18n.js';
import { ApiError } from '../../lib/api.js';
import { memberDeleteBlockedReason } from '@plaingym/shared/contracts';
import { useDialogOperation } from '../../components/ui/dialog.js';
export const text = (key: string) => t('members/members:' + key);
export function Field({ name, value, onChange, type = 'text', required = false }: { name: string; value: string; onChange: (value: string) => void; type?: string; required?: boolean }) {
  // Beside a taller neighbour (the phone field), the label's grid cell stretches: its text and input stay at the top.
  return <Label className="grid content-start gap-2">{text(name)}<Input type={type} value={value} required={required} onChange={(event) => onChange(event.target.value)}/></Label>;
}
export function ErrorMessage({ error }: { error: unknown }) {
  const key = !(error instanceof ApiError) ? 'failed' : error.reason.includes(memberDeleteBlockedReason) ? 'deleteMemberBlocked'
    : error.reason.includes('member_busy') ? 'memberBusy' : error.reason.includes('own_birth_date') ? 'ownBirthDateRefused'
    : error.reason.includes('opens_own_notes') ? 'opensOwnNotesRefused' : error.reason.includes('member_login_birth_date') ? 'memberLoginBirthDateRefused' : error.status === 409 ? 'conflict' : 'failed';
  return error ? <Alert variant="error" focusOnReveal role="alert">{text(key)}</Alert> : null;
}
/** Where the member list and profile check, after a save's reread, whether their reads worked; a screen outside them needs no notice. */
export const MemberReadNotice = createContext<(() => void) | null>(null);
export function useMemberSave() {
  const client = useQueryClient(), [error, setError] = useState<unknown>(), [busy, setBusy] = useState(false), report = useContext(MemberReadNotice);
  useDialogOperation(busy);
  return { error, busy, async save(action: () => Promise<unknown>, done?: () => void) {
    setBusy(true); setError(undefined);
    try { await action(); await client.invalidateQueries({ queryKey: ['members'] }); report?.(); done?.(); }
    catch (error) { setError(error); }
    finally { setBusy(false); }
  } };
}
export { useDraft } from '../../lib/use-draft.js';
export function Panel({ title, children }: { title: string; children: ReactNode }) {
  return <section className="min-w-0 space-y-4 rounded-xl border border-border bg-card p-4 sm:p-6"><h2 className="text-lg font-semibold">{title}</h2>{children}</section>;
}
const statusTones = { active: 'success', trial: 'default', prospect: 'default', frozen: 'warning', cancelled: 'muted', visitor: 'muted' } as const;
export function StatusBadge({ status }: { status: keyof typeof statusTones }) {
  return <Badge tone={statusTones[status]} className="shrink-0">{text('status.' + status)}</Badge>;
}
