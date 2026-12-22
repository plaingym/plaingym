// SPDX-License-Identifier: AGPL-3.0-only
import pack from '../../../../../../packs/taekwondo.json' with { type: 'json' };
import { presetTimers } from '../pack-timers.js';
import type { DemoClassTemplate, DemoFlavour, DemoPromotion } from './types.js';

/** A taekwondo school, on the geup, poom and dan ranks of the taekwondo pack. */
const template = (name: string, weekdays: readonly number[], time: string, minutes: number, track: DemoClassTemplate['track'],
  tags: readonly string[], coach: DemoClassTemplate['coach'], extra: Partial<DemoClassTemplate> = {}): DemoClassTemplate =>
  ({ name, weekdays, time, minutes, track, tags, coach, capacity: null, ...extra });
/** Eleven adult classes, three kids classes, and a Saturday open mat each week. */
const templates: readonly DemoClassTemplate[] = [
  template('Fundamentals', [1, 3, 5], '06:30', 60, 'adult', ['Kicking Drills', 'Fundamentals'], 'Jordan Lee', { capacity: 24 }),
  template('Poomsae All Levels', [1, 3], '12:00', 60, 'adult', ['Poomsae', 'All Levels'], 'Sam Okafor'),
  template('Taekwondo All Levels', [1, 2, 3, 4], '18:00', 75, 'adult', ['Kicking Drills', 'Poomsae', 'All Levels'], 'Ana Ribeiro',
    { capacity: 30 }),
  template('Competition Sparring', [2, 4], '19:30', 60, 'adult', ['Sparring', 'All Levels'], 'Sam Okafor'),
  template('Kids Taekwondo', [2, 4], '17:00', 45, 'kids', ['Kicking Drills', 'Fundamentals', 'Kids'], 'Priya Nair', { capacity: 20 }),
  template('Kids Taekwondo', [6], '09:00', 45, 'kids', ['Poomsae', 'All Levels', 'Kids'], 'Priya Nair', { capacity: 20 }),
  template('Open Mat', [6], '10:30', 120, 'adult', ['Sparring', 'All Levels'], null, { programs: [] }),
];

const geup10 = '10 geup (white belt)', geup9 = '9 geup (white belt with yellow stripe)', geup8 = '8 geup (yellow belt)',
  geup7 = '7 geup (yellow belt with green stripe)', geup6 = '6 geup (green belt)', geup5 = '5 geup (green belt with blue stripe)',
  geup4 = '4 geup (blue belt)', geup3 = '3 geup (blue belt with red stripe)', geup2 = '2 geup (red belt)',
  geup1 = '1 geup (red belt with black stripe)', poom1 = '1 poom (red-and-black belt)', dan1 = '1 dan (black belt)',
  dan2 = '2 dan (black belt)', dan3 = '3 dan (black belt)', dan5 = '5 dan (black belt)';
/** Promotion-ready with the criteria below: Marcus, Sofia, Tom, Ava, and Leo. */
const promotions: Readonly<Record<string, readonly DemoPromotion[]>> = {
  'Marcus Rivera': [[geup10, 0, 900], [geup6, 0, 500], [geup4, 0, 300], [geup2, 0, 120]],
  'Sofia Rivera': [[geup10, 0, 300], [geup9, 0, 220], [geup8, 0, 150], [geup7, 0, 70]],
  'Mateo Rivera': [[geup10, 0, 400], [geup9, 0, 200], [geup8, 0, 30]],
  'Lucia Rivera': [[geup10, 0, 150]],
  'Daniel Chen': [[geup10, 0, 60], [geup9, 0, 20]],
  'Ava Chen': [[geup10, 0, 500], [geup9, 0, 300], [geup8, 0, 100]],
  'Aisha Khan': [[geup10, 0, 1100], [geup4, 0, 800], [geup2, 0, 400], [geup1, 0, 200]],
  'Tom Becker': [[geup10, 0, 200], [geup9, 0, 160], [geup8, 0, 90]],
  'Leo Becker': [[geup10, 0, 250]],
  'Tobi Adeyemi': [[geup10, 0, 500], [geup7, 0, 300], [geup5, 0, 150], [geup4, 0, 50]],
  // A junior black belt: twelve years old, with a first poom.
  'Kemi Adeyemi': [[geup2, 0, 300], [geup1, 0, 160], [poom1, 0, 40]],
  'Elena Petrova': [[geup10, 0, 1500], [geup6, 0, 1200], [geup3, 0, 800], [geup1, 0, 400], [dan1, 0, 200]],
  'Kenji Watanabe': [[geup10, 0, 400], [geup8, 0, 250], [geup6, 0, 60]],
  "Grace O'Neill": [[geup10, 0, 180], [geup9, 0, 120], [geup8, 0, 75]],
  'Owen Murphy': [[geup10, 0, 220], [geup9, 0, 100]],
  'Bruno Silva': [[geup10, 0, 30]],
  'Luis Ortega': [[geup10, 0, 700], [geup6, 0, 400]],
  'Marta Novak': [[geup10, 0, 800], [geup9, 0, 600]],
};
/** The adult and kids programs have the same target on their own rank systems. */
const criteria = { classes: 10, days: 65, perRank: false } as const;

export const flavour: DemoFlavour = {
  id: 'taekwondo',
  pack: 'taekwondo',
  gymName: 'Riverside Taekwondo School',
  ranks: true,
  programs: { adult: 'Taekwondo', kids: 'Kids Taekwondo' },
  criteria: { adult: criteria, kids: criteria },
  templates,
  cancelledClass: 'Competition Sparring',
  promotions,
  // Two classes a week since the last grade leave the next one partly earned.
  student: { promotions: [[geup10, 0, 240], [geup9, 0, 160], [geup8, 0, 80]], waitlistClass: 'Competition Sparring' },
  staff: {
    'Ana Ribeiro': { rank: dan5, bio: 'Head instructor. Teaches the evening classes and runs the competition squad.' },
    'Jordan Lee': { rank: dan2, bio: 'Teaches the early fundamentals classes; patient with beginners.' },
    'Priya Nair': { rank: dan1, bio: 'Runs the kids program: games, balance, and good manners on and off the mat.' },
    'Sam Okafor': { rank: dan3, bio: 'Poomsae and sparring coach.' },
  },
  covers: [
    { name: 'Fundamentals', coach: 'Jordan Lee', past: true, asks: 'coach', note: 'Family wedding out of town.', taken: 'Ana Ribeiro' },
    { name: 'Kids Taekwondo', coach: 'Priya Nair', past: true, asks: 'owner', note: 'Priya is at a coaching seminar.', taken: 'Jordan Lee' },
    { name: 'Poomsae All Levels', coach: 'Sam Okafor', past: true, asks: 'owner', note: 'Sam is off sick.', swapped: 'Priya Nair' },
    { name: 'Poomsae All Levels', coach: 'Sam Okafor', past: false, asks: 'owner', note: 'Sam is away at a competition. Can someone take poomsae?' },
    { name: 'Fundamentals', coach: 'Jordan Lee', past: false, asks: 'coach', note: 'Dentist appointment that morning.' },
    { name: 'Taekwondo All Levels', coach: 'Ana Ribeiro', past: false, asks: 'owner', note: 'Travelling to a referee course.', taken: 'Jordan Lee' },
  ],
  // Fictional text and contact details; the address and phone are sample values, the email uses the reserved `.invalid` domain.
  website: {
    tagline: 'Friendly taekwondo for adults and kids, beginners always welcome.',
    about: 'This is a sample gym for trying PlainGym. Classes run Monday, Wednesday and Friday mornings, Monday and '
      + 'Wednesday lunchtimes and Monday to Thursday evenings, with kids classes after school and on Saturday mornings. '
      + 'Your first class is free: book a trial and borrow a uniform.',
    photoAlt: 'Sunlit training mats in a sample taekwondo school',
    phone: '555-0100', email: 'hello@example.invalid',
    address: { line1: '120 Sample Street', city: 'Riverside', region: 'CA', postalCode: '90000', country: 'US' },
  },
  privateLessons: ['A short one-to-one session on one kick, poomsae or question.', 'A full hour one-to-one with a coach, at your pace.'],
  timers: presetTimers(pack, ['Sparring']),
  // Fictional sample documents.
  creed: {
    title: 'School creed',
    body: [
      'I come to learn, and I stay patient while I do.',
      'I say what is true and finish what I start.',
      'I help the newest person on the mat.',
      'I keep my partner safe, however hard we train.',
      'I leave my temper outside and take my manners home.',
    ].join('\n\n'),
  },
  rules: {
    title: 'School rules',
    rules: [
      'Check in at the front desk or the kiosk before class.',
      'Wear a clean uniform and your own belt.',
      'Keep toenails and fingernails short.',
      'Take off rings, watches and other jewellery before training.',
      'Leave your shoes at the edge of the mat.',
      'Bow to your partner before and after every drill.',
      'Tell your coach about any injury before you start.',
      'Spar only when a coach is running it, in the protective gear they ask for.',
    ],
  },
  credentials: { governingBodies: ['National governing body'], kidsTag: 'Kids' },
};
