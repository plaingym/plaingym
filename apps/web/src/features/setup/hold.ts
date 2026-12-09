// SPDX-License-Identifier: AGPL-3.0-only
import { createContext } from 'react';

export type StripeConnected = { mode: 'test' | 'live' | null; webhookRegistered: boolean };

export const SetupHoldContext = createContext<{
  connected: StripeConnected | null;
  hold(connected: StripeConnected): void;
  /** The wizard answers once the next step is known, so the step keeps its confirmation on screen until then. */
  release(): void | Promise<void>;
  /**
   * Whether the step holds something a page reload would take: a request being sent, a typed value or an error message.
   * Only that, never what was typed. Pass a stable function.
   */
  keep?(open: boolean): void;
} | null>(null);

/** Notifies the wizard while the registered final step is finishing setup; once it finishes, it calls `SetupDoneContext`. */
export const SetupFinishingContext = createContext<((finishing: boolean) => void) | null>(null);

/** Tells the wizard the registered final step finished setup, so the wizard shows its own completion screen in place of the step. */
export const SetupDoneContext = createContext<(() => void) | null>(null);
