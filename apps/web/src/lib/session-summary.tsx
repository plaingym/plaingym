// SPDX-License-Identifier: AGPL-3.0-only
import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import type { BookingSessionCounts } from '@plaingym/shared/contracts';

/** Booking numbers for the whole session, published by a session panel for the session dialog's summary. */
export type SessionCounts = BookingSessionCounts & { stale?: boolean };
interface SessionSummary {
  publish: (counts: SessionCounts | null) => void;
  /** The counts a panel last published, or `null`. */
  counts: SessionCounts | null;
  /** Rises each time something in the dialog changed the session's bookings or check-ins. */
  changed: number;
  notify: () => void;
}

const noop = () => undefined;
const SessionSummaryContext = createContext<SessionSummary | null>(null);

/** The session dialog provides this around its panels; a panel publishes through `usePublishSessionCounts`, so the schedule never imports a feature. */
export function SessionCountsProvider({ publish, counts = null, changed = 0, notify, children }: { publish: SessionSummary['publish']; counts?: SessionCounts | null; changed?: number; notify?: () => void; children: ReactNode }) {
  const value = useMemo(() => ({ publish, counts, changed, notify: notify ?? noop }), [publish, counts, changed, notify]);
  return <SessionSummaryContext.Provider value={value}>{children}</SessionSummaryContext.Provider>;
}

/** Shows `counts` in the surrounding session dialog's summary (`null` clears it). Does nothing outside a dialog, and clears the summary on unmount. */
export function usePublishSessionCounts(counts: SessionCounts | null) {
  const publish = useContext(SessionSummaryContext)?.publish;
  useEffect(() => {
    publish?.(counts);
  }, [publish, counts]);
  useEffect(() => () => publish?.(null), [publish]);
}

/** The counts another panel published to the surrounding session dialog (the list of bookings and check-ins), or `null` outside a dialog or before any arrive. */
export function useSessionCounts(): SessionCounts | null { return useContext(SessionSummaryContext)?.counts ?? null; }

/** A number that changes whenever a panel or the dialog reported a change; a panel that shows counts reloads when it changes. 0 outside a dialog. */
export function useSessionChanged(): number { return useContext(SessionSummaryContext)?.changed ?? 0; }

/** Tells the dialog (and so the panels that show counts) that this panel changed the session, for example a check-in. A no-op outside a dialog. */
export function useNotifySessionChanged(): () => void { return useContext(SessionSummaryContext)?.notify ?? noop; }
