// SPDX-License-Identifier: AGPL-3.0-only
import type { CredentialRecord, CredentialState } from '@plaingym/shared/contracts';
import { Badge } from '../../components/ui/table.js';
import { recordsText } from './text.js';

const tones = { current: 'success', expiring: 'warning', expired: 'destructive', pending: 'default', missing: 'muted' } as const;

/** A credential's standing today: current, expiring, expired, waiting for review or missing. */
export function StateBadge({ state }: { state: CredentialState }) {
  return <Badge tone={tones[state]}>{recordsText('state.' + state)}</Badge>;
}

/** One record's badge: its standing while it counts, else revoked or rejected. */
export function RecordBadge({ record }: { record: Pick<CredentialRecord, 'state' | 'status'> }) {
  if (record.state) return <StateBadge state={record.state}/>;
  return <Badge tone="muted">{recordsText(record.status === 'rejected' ? 'status.rejected' : 'status.revoked')}</Badge>;
}
