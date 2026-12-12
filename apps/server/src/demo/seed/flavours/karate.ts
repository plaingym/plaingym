// SPDX-License-Identifier: AGPL-3.0-only
import pack from '../../../../../../packs/karate.json' with { type: 'json' };
import { presetTimers } from '../pack-timers.js';
import type { DemoClassTemplate, DemoFlavour, DemoPromotion } from './types.js';

/** A karate dojo, on the kyu and dan ranks of the karate pack. */
const template = (name: string, weekdays: readonly number[], time: string, minutes: number, track: DemoClassTemplate['track'],
  tags: readonly string[], coach: DemoClassTemplate['coach'], extra: Partial<DemoClassTemplate> = {}): DemoClassTemplate =>
  ({ name, weekdays, time, minutes, track, tags, coach, capacity: null, ...extra });
/** Eleven adult classes, three kids classes, and a Saturday open mat each week. */
const templates: readonly DemoClassTemplate[] = [
  template('Fundamentals', [1, 3, 5], '06:30', 60, 'adult', ['Kihon', 'Fundamentals'], 'Jordan Lee', { capacity: 24 }),
  template('Kata All Levels', [1, 3], '12:00', 60, 'adult', ['Kata', 'All Levels'], 'Sam Okafor'),
  template('Karate All Levels', [1, 2, 3, 4], '18:00', 75, 'adult', ['Kihon', 'Kata', 'All Levels'], 'Ana Ribeiro', { capacity: 30 }),
  template('Competition Kumite', [2, 4], '19:30', 60, 'adult', ['Kumite', 'All Levels'], 'Sam Okafor'),
  template('Kids Karate', [2, 4], '17:00', 45, 'kids', ['Kihon', 'Fundamentals', 'Kids'], 'Priya Nair', { capacity: 20 }),
  template('Kids Karate', [6], '09:00', 45, 'kids', ['Kata', 'All Levels', 'Kids'], 'Priya Nair', { capacity: 20 }),
  template('Open Mat', [6], '10:30', 120, 'adult', ['Kumite', 'All Levels'], null, { programs: [] }),
];

const kyu9 = '9 kyu (white belt)', kyu8 = '8 kyu (yellow belt)', kyu7 = '7 kyu (orange belt)', kyu6 = '6 kyu (green belt)',
  kyu5 = '5 kyu (blue belt)', kyu4 = '4 kyu (purple belt)', kyu3 = '3 kyu (brown belt)', kyu2 = '2 kyu (brown belt)',
  kyu1 = '1 kyu (brown belt)', dan1 = '1 dan (black belt)', dan2 = '2 dan (black belt)', dan3 = '3 dan (black belt)',
  dan5 = '5 dan (black belt)';
/** Promotion-ready with the criteria below: Marcus, Sofia, Tom, Ava, and Leo. */
const promotions: Readonly<Record<string, readonly DemoPromotion[]>> = {
  'Marcus Rivera': [[kyu9, 0, 900], [kyu5, 0, 500], [kyu4, 0, 300], [kyu3, 0, 120]],
  'Sofia Rivera': [[kyu9, 0, 300], [kyu8, 0, 220], [kyu7, 0, 150], [kyu6, 0, 70]],
  'Mateo Rivera': [[kyu9, 0, 400], [kyu8, 0, 200], [kyu7, 0, 30]],
  'Lucia Rivera': [[kyu9, 0, 150]],
  'Daniel Chen': [[kyu9, 0, 60], [kyu8, 0, 20]],
  'Ava Chen': [[kyu9, 0, 500], [kyu8, 0, 300], [kyu7, 0, 100]],
  'Aisha Khan': [[kyu9, 0, 1100], [kyu4, 0, 800], [kyu2, 0, 400], [kyu1, 0, 200]],
  'Tom Becker': [[kyu9, 0, 200], [kyu8, 0, 160], [kyu7, 0, 90]],
  'Leo Becker': [[kyu9, 0, 250]],
  'Tobi Adeyemi': [[kyu9, 0, 500], [kyu6, 0, 300], [kyu5, 0, 150], [kyu4, 0, 50]],
  'Kemi Adeyemi': [[kyu9, 0, 300], [kyu8, 0, 200], [kyu7, 0, 120], [kyu6, 0, 40]],
  'Elena Petrova': [[kyu9, 0, 1500], [kyu5, 0, 1200], [kyu3, 0, 800], [kyu1, 0, 400], [dan1, 0, 200]],
  'Kenji Watanabe': [[kyu9, 0, 400], [kyu7, 0, 250], [kyu5, 0, 60]],
  "Grace O'Neill": [[kyu9, 0, 180], [kyu8, 0, 120], [kyu7, 0, 75]],
  'Owen Murphy': [[kyu9, 0, 220], [kyu8, 0, 100]],
  'Bruno Silva': [[kyu9, 0, 30]],
  'Luis Ortega': [[kyu9, 0, 700], [kyu5, 0, 400]],
  'Marta Novak': [[kyu9, 0, 800], [kyu8, 0, 600]],
};
/** The adult and kids programs have the same target on their own rank systems. */
const criteria = { classes: 10, days: 65, perRank: false } as const;

export const flavour: DemoFlavour = {
  id: 'karate',
  pack: 'karate',
  gymName: 'Riverside Karate Dojo',
  ranks: true,
  programs: { adult: 'Karate', kids: 'Kids Karate' },
  criteria: { adult: criteria, kids: criteria },
  templates,
  cancelledClass: 'Competition Kumite',
  promotions,
  // Two classes a week since the last grade leave the next one partly earned.
  student: { promotions: [[kyu9, 0, 240], [kyu8, 0, 160], [kyu7, 0, 80]], waitlistClass: 'Competition Kumite' },
  staff: {
    'Ana Ribeiro': { rank: dan5, bio: 'Head instructor. Teaches the evening classes and runs the competition squad.' },
    'Jordan Lee': { rank: dan2, bio: 'Teaches the early fundamentals classes; patient with beginners.' },
    'Priya Nair': { rank: dan1, bio: 'Runs the kids program: games, focus, and good manners in and out of the dojo.' },
    'Sam Okafor': { rank: dan3, bio: 'Kata and competition coach.' },
  },
  covers: [
    { name: 'Fundamentals', coach: 'Jordan Lee', past: true, asks: 'coach', note: 'Family wedding out of town.', taken: 'Ana Ribeiro' },
    { name: 'Kids Karate', coach: 'Priya Nair', past: true, asks: 'owner', note: 'Priya is at a coaching seminar.', taken: 'Jordan Lee' },
    { name: 'Kata All Levels', coach: 'Sam Okafor', past: true, asks: 'owner', note: 'Sam is off sick.', swapped: 'Priya Nair' },
    { name: 'Kata All Levels', coach: 'Sam Okafor', past: false, asks: 'owner', note: 'Sam is away at a competition. Can someone take Kata?' },
    { name: 'Fundamentals', coach: 'Jordan Lee', past: false, asks: 'coach', note: 'Dentist appointment that morning.' },
    { name: 'Karate All Levels', coach: 'Ana Ribeiro', past: false, asks: 'owner', note: 'Travelling to a referee course.', taken: 'Jordan Lee' },
  ],
  // Fictional text and contact details; the address and phone are sample values, the email uses the reserved `.invalid` domain.
  website: {
    tagline: 'Friendly karate for adults and kids, beginners always welcome.',
    about: 'This is a sample gym for trying PlainGym. Classes run Monday, Wednesday and Friday mornings, Monday and '
      + 'Wednesday lunchtimes and Monday to Thursday evenings, with kids classes after school and on Saturday mornings. '
      + 'Your first class is free: book a trial and borrow a uniform.',
    photoAlt: 'Sunlit training mats in a sample karate dojo',
    phone: '555-0100', email: 'hello@example.invalid',
    address: { line1: '120 Sample Street', city: 'Riverside', region: 'CA', postalCode: '90000', country: 'US' },
  },
  privateLessons: ['A short one-to-one session on one technique, kata or question.', 'A full hour one-to-one with a coach, at your pace.'],
  timers: presetTimers(pack, ['Kumite']),
  // Fictional sample documents.
  creed: {
    title: 'Dojo kun',
    body: [
      'I train to build my character before my technique.',
      'I am honest, and I keep my word.',
      'I give full effort to every repetition.',
      'I treat everyone with courtesy, in the dojo and outside it.',
      'I use karate only to protect, never to start a fight.',
    ].join('\n\n'),
  },
  rules: {
    title: 'Dojo rules',
    rules: [
      'Check in at the front desk or the kiosk before class.',
      'Arrive clean, with short nails and a washed uniform.',
      'Take off rings, watches and other jewellery before training.',
      'Wear sandals off the mat and never shoes on it.',
      'Bow when you step into and out of the dojo.',
      'Tell your coach about any injury before you start.',
      'Control every strike and kick, and wear the protective gear your coach asks for.',
    ],
  },
  credentials: { governingBodies: ['National governing body'], kidsTag: 'Kids' },
};
