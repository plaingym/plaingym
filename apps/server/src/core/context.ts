// SPDX-License-Identifier: AGPL-3.0-only
import type { Clock, MemberScope, SignedLink, StaffRole } from '@plaingym/shared';

export interface GymContext {
  readonly gymId: string;
  /** Default domain selected by the tenant resolver, never the request's alias. */
  readonly defaultHostname?: string | null;
  readonly timezone: string;
  readonly enabledModules: ReadonlySet<string>;
  /** The gym's language (a listed pack's tag); absent reads as English. */
  readonly language?: string;
  /** The gym's country for date, number and money formats; absent or null keeps the English formats. */
  readonly region?: string | null;
  /** Whether visitors and members may choose another language; absent reads as on. */
  readonly languageSwitcher?: boolean;
}

export type Principal =
  | { readonly kind: 'anonymous' }
  | {
      readonly kind: 'staff';
      readonly userId: string;
      readonly gymId: string;
      readonly roles: readonly StaffRole[];
    }
  | { readonly kind: 'member'; readonly userId: string; readonly scope: MemberScope }
  | { readonly kind: 'kiosk'; readonly gymId: string; readonly deviceId: string }
  | {
      readonly kind: 'signed_link';
      readonly gymId: string;
      readonly linkId: string;
      /** Display and routing metadata; authorization reloads the link by gymId and linkId. */
      readonly householdId: string;
      readonly link: SignedLink;
    };

export interface RequestContext {
  readonly requestId: string;
  readonly gym: GymContext;
  readonly principal: Principal;
  readonly clock: Clock;
  /** The client address behind the trusted proxy, or `unknown` without a socket. */
  readonly clientIp?: string;
  /**
   * The request's language and formatting locale, set by the language middleware (`core/language.ts`); absent before it
   * runs, which reads as English. Code without the context reads them with `currentLanguage()` and
   * `currentFormattingLocale()`.
   */
  readonly language?: string;
  readonly formattingLocale?: string;
}

export interface RequestEnvironment {
  Variables: { context: RequestContext };
}
