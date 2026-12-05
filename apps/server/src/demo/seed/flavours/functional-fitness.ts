// SPDX-License-Identifier: AGPL-3.0-only
import type { DemoClassTemplate, DemoFlavour } from './types.js';

/**
 * A strength and conditioning gym. Its content pack has no rank system, so it has no promotion criteria and no
 * promotions. The households' children train in the teen class.
 */
const template = (name: string, weekdays: readonly number[], time: string, minutes: number, track: DemoClassTemplate['track'],
  tags: readonly string[], coach: DemoClassTemplate['coach'], extra: Partial<DemoClassTemplate> = {}): DemoClassTemplate =>
  ({ name, weekdays, time, minutes, track, tags, coach, capacity: null, kind: 'class', ...extra });
/** Eleven adult classes, three teen classes, and a Saturday open gym each week. */
const templates: readonly DemoClassTemplate[] = [
  template('Foundations', [1, 3, 5], '06:30', 60, 'adult', ['Strength', 'Mobility'], 'Jordan Lee', { capacity: 24 }),
  template('Lunchtime Conditioning', [1, 3], '12:00', 60, 'adult', ['Conditioning'], 'Sam Okafor'),
  template('All Levels', [1, 2, 3, 4], '18:00', 75, 'adult', ['Strength', 'Conditioning'], 'Ana Ribeiro', { capacity: 30 }),
  template('Weightlifting', [2, 4], '19:30', 60, 'adult', ['Weightlifting'], 'Sam Okafor'),
  template('Teen Strength', [2, 4], '17:00', 45, 'kids', ['Strength'], 'Priya Nair', { capacity: 20 }),
  template('Teen Strength', [6], '09:00', 45, 'kids', ['Strength'], 'Priya Nair', { capacity: 20 }),
  template('Open Gym', [6], '10:30', 120, 'adult', ['Open Gym'], null, { kind: 'open_mat' }),
];

export const flavour: DemoFlavour = {
  id: 'functional-fitness',
  pack: 'functional-fitness',
  gymName: 'Riverside Strength & Conditioning',
  ranks: false,
  programs: { adult: 'Functional Fitness', kids: 'Strength and Conditioning' },
  // Without ranks there is nothing to set criteria on; the seed reads none of these.
  criteria: { adult: { classes: 0, days: 0, perRank: false }, kids: { classes: 0, days: 0, perRank: false } },
  templates,
  cancelledClass: 'Weightlifting',
  promotions: {},
  student: { promotions: [], waitlistClass: 'Weightlifting' },
  staff: {
    'Ana Ribeiro': { rank: 'Head coach', bio: 'Head coach. Teaches the evening classes and writes the training plan.' },
    'Jordan Lee': { rank: 'Coach', bio: 'Teaches the early foundations classes; patient with beginners.' },
    'Priya Nair': { rank: 'Youth coach', bio: 'Runs Teen Strength: sound technique first, then weight on the bar.' },
    'Sam Okafor': { rank: 'Coach', bio: 'Weightlifting and conditioning coach.' },
  },
  covers: [
    { name: 'Foundations', coach: 'Jordan Lee', past: true, asks: 'coach', note: 'Family wedding out of town.', taken: 'Ana Ribeiro' },
    { name: 'Teen Strength', coach: 'Priya Nair', past: true, asks: 'owner', note: 'Priya is at a coaching seminar.', taken: 'Jordan Lee' },
    { name: 'Lunchtime Conditioning', coach: 'Sam Okafor', past: true, asks: 'owner', note: 'Sam is off sick.', swapped: 'Priya Nair' },
    { name: 'Lunchtime Conditioning', coach: 'Sam Okafor', past: false, asks: 'owner',
      note: 'Sam is at a weightlifting meet this weekend. Can someone take lunchtime?' },
    { name: 'Foundations', coach: 'Jordan Lee', past: false, asks: 'coach', note: 'Dentist appointment that morning.' },
    { name: 'All Levels', coach: 'Ana Ribeiro', past: false, asks: 'owner', note: 'Travelling to a coaching course.', taken: 'Jordan Lee' },
  ],
  website: {
    tagline: 'Strength and conditioning for adults and teens, beginners always welcome.',
    about: 'This is a sample gym for trying PlainGym. Classes run every weekday morning, lunchtime and evening, '
      + 'with Teen Strength after school and on Saturday mornings. Your first class is free: book a trial and bring clean training shoes.',
    // The same sample photo as the other flavours, described as what it shows.
    photoAlt: 'Sunlit training mats in a sample gym',
    phone: '555-0100', email: 'hello@example.invalid',
    address: { line1: '120 Sample Street', city: 'Riverside', region: 'CA', postalCode: '90000', country: 'US' },
  },
  privateLessons: ['A short one-to-one session on one lift or question.', 'A full hour one-to-one with a coach, at your pace.'],
  // The pack's timer presets.
  timers: [
    { name: 'Tabata', rounds: 8, roundSeconds: 20, restSeconds: 10, prepSeconds: 10, warningSeconds: 0 },
    { name: 'EMOM', rounds: 10, roundSeconds: 60, restSeconds: 0, prepSeconds: 10, warningSeconds: 10 },
    { name: 'AMRAP 20', rounds: 1, roundSeconds: 1200, restSeconds: 0, prepSeconds: 10, warningSeconds: 60 },
  ],
  // The display's text document holds the gym's rules; the rules sheet beside it covers the lifting floor.
  creed: {
    title: 'Gym rules',
    body: [
      'Check in at the front desk or the kiosk before class.',
      'Warm up with the class, and tell your coach about any injury before you start.',
      'Learn the movement before you add weight or speed.',
      'Cheer the last person to finish as loudly as the first.',
      'Wipe down your equipment and put it back where you found it.',
    ].join('\n\n'),
  },
  rules: {
    title: 'Lifting safety',
    rules: [
      'Check the bar, plates and collars before every set.',
      'Use collars on every loaded barbell.',
      'Set the rack and safety arms to your height before you squat or press.',
      'Keep clear of anyone who is lifting.',
      'Ask for a spotter before a heavy attempt.',
      'Stop when your technique breaks down.',
      'Lower weights under control unless your coach says to drop them.',
    ],
  },
};
