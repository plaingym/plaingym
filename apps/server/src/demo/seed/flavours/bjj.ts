// SPDX-License-Identifier: AGPL-3.0-only
import pack from '../../../../../../packs/bjj.json' with { type: 'json' };
import { presetTimers } from '../pack-timers.js';
import type { DemoClassTemplate, DemoCover, DemoFlavour, DemoPromotion } from './types.js';

/** A Brazilian jiu-jitsu academy: the default flavour. */
const template = (name: string, weekdays: readonly number[], time: string, minutes: number, track: DemoClassTemplate['track'],
  tags: readonly string[], coach: DemoClassTemplate['coach'], extra: Partial<DemoClassTemplate> = {}): DemoClassTemplate =>
  ({ name, weekdays, time, minutes, track, tags, coach, capacity: null, ...extra });
/** Eleven adult classes, three kids classes, and a Saturday open mat each week. */
export const demoTemplates: readonly DemoClassTemplate[] = [
  template('Fundamentals', [1, 3, 5], '06:30', 60, 'adult', ['Gi', 'Fundamentals'], 'Jordan Lee', { capacity: 24 }),
  template('No-Gi All Levels', [1, 3], '12:00', 60, 'adult', ['No-Gi', 'All Levels'], 'Sam Okafor'),
  template('Gi All Levels', [1, 2, 3, 4], '18:00', 75, 'adult', ['Gi', 'All Levels'], 'Ana Ribeiro', { capacity: 30 }),
  template('Competition Training', [2, 4], '19:30', 60, 'adult', ['Competition Training', 'No-Gi', 'All Levels'], 'Sam Okafor'),
  template('Kids BJJ', [2, 4], '17:00', 45, 'kids', ['Gi', 'Fundamentals', 'Kids'], 'Priya Nair', { capacity: 20 }),
  template('Kids BJJ', [6], '09:00', 45, 'kids', ['Gi', 'All Levels', 'Kids'], 'Priya Nair', { capacity: 20 }),
  template('Open Mat', [6], '10:30', 120, 'adult', ['Open Mat', 'All Levels'], null, { programs: [] }),
];
/** Promotion-ready with the criteria below: Marcus, Sofia, Tom, Ava, and Leo. */
const promotions: Readonly<Record<string, readonly DemoPromotion[]>> = {
  'Marcus Rivera': [['White belt', 0, 900], ['Blue belt', 0, 500], ['Blue belt', 1, 300], ['Blue belt', 2, 120]],
  'Sofia Rivera': [['White belt', 0, 300], ['White belt', 1, 220], ['White belt', 2, 150], ['White belt', 3, 70]],
  'Mateo Rivera': [['White belt', 0, 400], ['Grey and white belt', 0, 200], ['Grey belt', 0, 30]],
  'Lucia Rivera': [['White belt', 0, 150]],
  'Daniel Chen': [['White belt', 0, 60], ['White belt', 1, 20]],
  'Ava Chen': [['White belt', 0, 500], ['Grey and white belt', 0, 300], ['Grey belt', 0, 100]],
  'Aisha Khan': [['White belt', 0, 1100], ['Blue belt', 0, 800], ['Purple belt', 0, 400], ['Purple belt', 1, 200]],
  'Tom Becker': [['White belt', 0, 200], ['White belt', 1, 160], ['White belt', 2, 90]],
  'Leo Becker': [['White belt', 0, 250]],
  'Tobi Adeyemi': [['White belt', 0, 500], ['Blue belt', 0, 300], ['Blue belt', 1, 150], ['Blue belt', 2, 50]],
  'Kemi Adeyemi': [['White belt', 0, 300], ['Grey and white belt', 0, 200], ['Grey belt', 0, 120], ['Grey and black belt', 0, 40]],
  'Elena Petrova': [['White belt', 0, 1500], ['Blue belt', 0, 1200], ['Purple belt', 0, 800], ['Brown belt', 0, 400], ['Brown belt', 1, 200]],
  'Kenji Watanabe': [['White belt', 0, 400], ['White belt', 2, 250], ['Blue belt', 0, 60]],
  "Grace O'Neill": [['White belt', 0, 180], ['White belt', 1, 120], ['White belt', 2, 75]],
  'Owen Murphy': [['White belt', 0, 220], ['White belt', 1, 100]],
  'Bruno Silva': [['White belt', 0, 30]],
  'Luis Ortega': [['White belt', 0, 700], ['Blue belt', 0, 400]],
  'Marta Novak': [['White belt', 0, 800], ['White belt', 1, 600]],
};
/** Two classes a week since the last stripe leave the next one partly earned. */
export const studentPromotions: readonly DemoPromotion[] = [['White belt', 0, 240], ['White belt', 1, 160], ['White belt', 2, 80]];
/** The competition team fills a small group class, so the student holds the first waitlist place. */
export const waitlistClass = 'Competition Training';
/** Three past covers give the coaching report its covers; three upcoming ones show the schedule's cover states. */
export const demoCovers: readonly DemoCover[] = [
  { name: 'Fundamentals', coach: 'Jordan Lee', past: true, asks: 'coach', note: 'Family wedding out of town.', taken: 'Ana Ribeiro' },
  { name: 'Kids BJJ', coach: 'Priya Nair', past: true, asks: 'owner', note: 'Priya is at a coaching seminar.', taken: 'Jordan Lee' },
  { name: 'No-Gi All Levels', coach: 'Sam Okafor', past: true, asks: 'owner', note: 'Sam is off sick.', swapped: 'Priya Nair' },
  { name: 'No-Gi All Levels', coach: 'Sam Okafor', past: false, asks: 'owner', note: 'Sam is away at a competition. Can someone take No-Gi?' },
  { name: 'Fundamentals', coach: 'Jordan Lee', past: false, asks: 'coach', note: 'Dentist appointment that morning.' },
  { name: 'Gi All Levels', coach: 'Ana Ribeiro', past: false, asks: 'owner', note: 'Travelling to a referee course.', taken: 'Jordan Lee' },
];
/** Fictional text and contact details; the address and phone are sample values, the email uses the reserved `.invalid` domain. */
export const demoWebsite = {
  tagline: 'Friendly jiu-jitsu for adults and kids, beginners always welcome.',
  about: 'This is a sample gym for trying PlainGym. Classes run Monday, Wednesday and Friday mornings, Monday and '
    + 'Wednesday lunchtimes and Monday to Thursday evenings, with kids classes after school and on Saturday mornings. '
    + 'Your first class is free: book a trial and borrow a gi.',
  photoAlt: 'Sunlit training mats in a sample martial arts academy',
  phone: '555-0100', email: 'hello@example.invalid',
  address: { line1: '120 Sample Street', city: 'Riverside', region: 'CA', postalCode: '90000', country: 'US' },
} as const;
export const demoTimers: DemoFlavour['timers'] = [
  // The pack's round preset under a shorter name, and intervals for conditioning.
  ...presetTimers(pack, [{ preset: 'Rolling rounds', name: 'BJJ rounds' }]),
  { name: 'Tabata', rounds: 8, roundSeconds: 20, restSeconds: 10, prepSeconds: 0, warningSeconds: 0 },
];
/** Fictional sample documents. */
export const demoCreed = {
  title: 'Student creed',
  body: [
    'I train to improve myself, not to prove myself.',
    'I show up, I listen, and I help the person next to me learn.',
    'I tap early and let go at once, so my partners go home healthy.',
    'I keep the mats clean and my word good.',
    'After every setback, I start again.',
  ].join('\n\n'),
} as const;
export const demoRules = {
  title: 'Gym rules',
  rules: [
    'Check in at the front desk or the kiosk before class.',
    'Arrive clean, with short nails and a washed uniform.',
    'Take off rings, watches and other jewellery before training.',
    'Wear sandals off the mat and never shoes on it.',
    'Tell your coach about any injury before you start.',
    'Respect every partner. Stop as soon as they tap or ask.',
    'Wipe down shared equipment and take your things home.',
  ],
} as const;

export const flavour: DemoFlavour = {
  id: 'bjj',
  pack: 'bjj',
  gymName: 'Demo academy',
  ranks: true,
  programs: { adult: 'BJJ', kids: 'Kids BJJ' },
  criteria: { adult: { classes: 12, days: 45, perRank: true }, kids: { classes: 10, days: 60, perRank: false } },
  templates: demoTemplates,
  cancelledClass: 'Competition Training',
  promotions,
  student: { promotions: studentPromotions, waitlistClass },
  staff: {
    'Ana Ribeiro': { rank: 'Black belt', bio: 'Head instructor. Teaches the evening gi classes and runs the competition team.' },
    'Jordan Lee': { rank: 'Brown belt', bio: 'Teaches the early fundamentals classes; patient with beginners.' },
    'Priya Nair': { rank: 'Purple belt', bio: 'Runs the kids program: games, movement, and good habits on and off the mat.' },
    'Sam Okafor': { rank: 'Black belt', bio: 'No-gi and competition coach.' },
  },
  covers: demoCovers,
  website: demoWebsite,
  privateLessons: ['A short one-to-one session on one technique or question.', 'A full hour one-to-one with a coach, at your pace.'],
  timers: demoTimers,
  creed: demoCreed,
  rules: demoRules,
  credentials: { governingBodies: ['National governing body'], kidsTag: 'Kids' },
};
