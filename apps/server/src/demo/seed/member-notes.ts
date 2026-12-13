// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { forGym, gyms } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { latestBirthDateForAge, localDate } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { createMembersService } from '../../areas/members/members.js';
import { sandboxSettings } from '../config.js';
import type { SeedStep } from './index.js';
import { demoHouseholds, findDemoMembers, findHousehold, memberKey } from './members.js';

/** Staff notes on two sample members, which the owner and coach logins read on their profiles. */
export const demoStaffNotes: Readonly<Record<string, string>> = {
  'Marcus Rivera': 'Helps run the Saturday morning class. Happy to mentor new members.',
  "Grace O'Neill": 'Asked about private lessons before her first competition. Prefers evening classes.',
};
/** The sample member whose birthday is the gym's today, and the age it marks. */
export const demoBirthday = { member: 'Kenji Watanabe', age: 27 } as const;

type Options = { scope?: typeof forGym; clock?: Clock };
const actor = (gymId: string): MutationContext => ({ gymId, actor: { kind: 'system' } });

/** Staff notes on the sample members, and a birthday today. Repeating it changes nothing. */
export function memberNotesSeed(options: Options = {}): SeedStep {
  return { id: 'memberNotes', kind: 'shared', async run(context) {
    const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
    const service = createMembersService({ scope, clock }), found = await findDemoMembers(service, context.gymId);
    for (const [name, note] of Object.entries(demoStaffNotes)) {
      const member = found.get(name);
      if (!member) continue;
      const notes = await service.getStaffNotes(context.gymId, member.id);
      if (notes.staffNotes === null) await service.updateStaffNotes(actor(context.gymId), member.id, { staffNotes: note, revision: notes.revision });
    }
    await seedBirthday(context.gymId, context.timezone, { scope, clock });
  } };
}

/**
 * Moves the sample member's birth date to the gym's today, keeping their age, so the dashboard and their profile show a
 * birthday. A pool gym may wait days before it is shown, so the pool runs this again just before (`topUpBirthday`).
 */
async function seedBirthday(gymId: string, timezone: string, options: Required<Options>) {
  // Only the member's own seeded household is read: the pool runs this while a visitor waits for the gym.
  const service = createMembersService(options), home = demoHouseholds.find(row => row.members.some(person => memberKey(person) === demoBirthday.member))!;
  const household = await findHousehold(service, gymId, home);
  if (!household) return;
  const member = (await service.listMembers(gymId, { householdId: household.id, limit: 100, offset: 0 })).data
    .find(row => memberKey(row) === demoBirthday.member);
  if (!member) return;
  const today = localDate(options.clock.now(), timezone);
  // On 29 February only a leap year's birth date has its birthday that day.
  const age = today.endsWith('-02-29') ? demoBirthday.age - (demoBirthday.age % 4) : demoBirthday.age;
  const dateOfBirth = latestBirthDateForAge(age, today);
  if (member.dateOfBirth !== dateOfBirth) await service.updateMember(actor(gymId), member.id, { dateOfBirth, revision: member.revision });
}

/**
 * Brings the sample birthday to the gym's today, for a seeded gym about to be shown. Only a gym still waiting for a
 * visitor: a visitor's copy and the showcase are never changed.
 */
export async function topUpBirthday(gymId: string, options: Options = {}): Promise<void> {
  const scope = options.scope ?? forGym;
  const [gym] = await scope(gymId, tx => tx.select({ timezone: gyms.timezone, settings: gyms.settings }).from(gyms).where(eq(gyms.id, gymId)));
  const kind = sandboxSettings(gym?.settings)?.kind;
  if (!gym || (kind !== 'pool' && kind !== 'queued')) return;
  await seedBirthday(gymId, gym.timezone, { scope, clock: options.clock ?? defaultClock });
}
