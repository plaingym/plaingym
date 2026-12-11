// SPDX-License-Identifier: AGPL-3.0-only
import type { CreateRoundTimerRequest } from '@plaingym/shared/contracts';
import type { DemoCoach } from '../members.js';

/** The adult classes and the kids (or teen) classes; every sample member trains in one of the two. */
export type DemoTrack = 'adult' | 'kids';
/** Rank name, sub-rank, and days ago. */
export type DemoPromotion = readonly [rank: string, subRank: number, daysAgo: number];

export interface DemoClassTemplate {
  readonly name: string;
  /** Sunday is 0. */
  readonly weekdays: readonly number[];
  readonly time: string; readonly minutes: number; readonly track: DemoTrack;
  /** Class tags of the flavour's content pack. */
  readonly tags: readonly string[];
  readonly coach: DemoCoach | null; readonly capacity: number | null;
  /**
   * The pack programs the class belongs to, where its track's program alone doesn't fit: a flavour whose pack has its
   * own beginners' program puts the beginners' class there. None for the open training session, so its visits count
   * toward no program's grades.
   */
  readonly programs?: readonly string[];
}
/**
 * Who asks, who takes the class and how, for one class of the schedule. `asks` is the login that asks: the class's own
 * coach (`coach`, only Jordan has a login) or the owner (`owner`, who may ask for any coach). `taken` covers it by the
 * staff profile's login, `swapped` has the owner swap the coach, and neither leaves the request open.
 */
export interface DemoCover {
  readonly name: string; readonly coach: DemoCoach; readonly past: boolean; readonly asks: 'coach' | 'owner'; readonly note: string;
  readonly taken?: DemoCoach; readonly swapped?: DemoCoach;
}

/**
 * One kind of sample gym: everything the seed writes that depends on the discipline. Member names, households, ages,
 * attendance patterns, billing, waivers and the coaches' names are the same in every flavour (`members.ts`, `mat.ts`).
 * A flavour is one file in this folder that exports it as `flavour`, with `id` equal to the file name; the folder's
 * generated list (`flavours.gen.ts`, written by `pnpm generate`) picks it up.
 */
export type DemoFlavour = DemoFlavourContent & (
  | {
    /** Whether the pack has ranks. Without them the seed sets no promotion criteria and records no promotions. */
    readonly ranks: true;
    /**
     * Promotion criteria set on each rank that has none: classes since the last promotion and days at the rank. With
     * `perRank`, both grow with the rank's place in its system (the first rank once, the second twice, and so on).
     */
    readonly criteria: Readonly<Record<DemoTrack, { readonly classes: number; readonly days: number; readonly perRank: boolean }>>;
  }
  | { readonly ranks: false; readonly criteria?: never }
);

/** What every flavour holds, with ranks or without. */
interface DemoFlavourContent {
  readonly id: string;
  /** The content pack the foundation step applies (`packs/<pack>`). */
  readonly pack: string;
  /** The name a sandbox of this flavour gets. */
  readonly gymName: string;
  /** Each track's program, by its name in the pack. */
  readonly programs: Readonly<Record<DemoTrack, string>>;
  /** The weekly schedule, about fifteen classes and an open session. */
  readonly templates: readonly DemoClassTemplate[];
  /** A class whose next upcoming session the seed cancels. */
  readonly cancelledClass: string;
  /** Each sample member's promotions, oldest first, by name (`mat.ts`'s `matProfiles`). */
  readonly promotions: Readonly<Record<string, readonly DemoPromotion[]>>;
  /**
   * The one-click student's promotions, oldest first, and the small class whose waitlist they join; its sessions
   * need no other booking, as the seed books the competition team into it.
   */
  readonly student: { readonly promotions: readonly DemoPromotion[]; readonly waitlistClass: string };
  /** Each coach's rank and bio. */
  readonly staff: Readonly<Record<DemoCoach, { readonly rank: string; readonly bio: string }>>;
  readonly covers: readonly DemoCover[];
  /** The public website's text, the gym's contact details and the alt text of the website photo. */
  readonly website: {
    readonly tagline: string; readonly about: string; readonly photoAlt: string; readonly phone: string; readonly email: string;
    readonly address: { readonly line1: string; readonly city: string; readonly region: string; readonly postalCode: string; readonly country: string };
  };
  /** The descriptions of the 30-minute and the 1-hour private lesson (`privates.ts`'s `demoLessonTypes`, in order). */
  readonly privateLessons: readonly [string, string];
  /** The round timers, in the order the list shows them. */
  readonly timers: readonly CreateRoundTimerRequest[];
  /** The display's text document and its rules sheet (a PDF). */
  readonly creed: { readonly title: string; readonly body: string };
  readonly rules: { readonly title: string; readonly rules: readonly string[] };
  /**
   * The credentials only this kind of gym keeps (`credentials.ts`): its governing body memberships, the first needed to
   * check in (none in a gym whose members join none), and a class tag of a kids class: the coaches of classes with it
   * must hold the safeguarding course every flavour keeps.
   */
  readonly credentials: { readonly governingBodies: readonly string[]; readonly kidsTag: string };
}
