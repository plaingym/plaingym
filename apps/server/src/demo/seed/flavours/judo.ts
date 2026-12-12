// SPDX-License-Identifier: AGPL-3.0-only
import pack from '../../../../../../packs/judo.json' with { type: 'json' };
import { presetTimers } from '../pack-timers.js';
import type { DemoClassTemplate, DemoFlavour, DemoPromotion } from './types.js';

/** A judo club, on the kyu and dan ranks of the judo pack. */
const template = (name: string, weekdays: readonly number[], time: string, minutes: number, track: DemoClassTemplate['track'],
  tags: readonly string[], coach: DemoClassTemplate['coach'], extra: Partial<DemoClassTemplate> = {}): DemoClassTemplate =>
  ({ name, weekdays, time, minutes, track, tags, coach, capacity: null, ...extra });
/** Eleven adult classes, three kids classes, and a Saturday open mat each week. */
const templates: readonly DemoClassTemplate[] = [
  template('Fundamentals', [1, 3, 5], '06:30', 60, 'adult', ['Tachi-waza', 'Kata', 'Fundamentals'], 'Jordan Lee', { capacity: 24 }),
  template('Ne-waza All Levels', [1, 3], '12:00', 60, 'adult', ['Ne-waza', 'All Levels'], 'Sam Okafor'),
  template('Tachi-waza All Levels', [1, 2, 3, 4], '18:00', 75, 'adult', ['Tachi-waza', 'All Levels'], 'Ana Ribeiro', { capacity: 30 }),
  template('Competition Randori', [2, 4], '19:30', 60, 'adult', ['Randori', 'All Levels'], 'Sam Okafor'),
  template('Kids Judo', [2, 4], '17:00', 45, 'kids', ['Tachi-waza', 'Fundamentals', 'Kids'], 'Priya Nair', { capacity: 20 }),
  template('Kids Judo', [6], '09:00', 45, 'kids', ['Ne-waza', 'All Levels', 'Kids'], 'Priya Nair', { capacity: 20 }),
  template('Open Mat', [6], '10:30', 120, 'adult', ['Randori', 'All Levels'], null, { programs: [] }),
];

/** The plus grades are the pack's sub-ranks of the kyu below them. */
const kyu6 = '6 kyu (white belt)', kyu5 = '5 kyu (yellow belt)', kyu4 = '4 kyu (orange belt)', kyu3 = '3 kyu (green belt)',
  kyu2 = '2 kyu (blue belt)', kyu1 = '1 kyu (brown belt)', dan1 = '1 dan (black belt)', dan2 = '2 dan (black belt)',
  dan4 = '4 dan (black belt)';
/** Promotion-ready with the criteria below: Marcus, Sofia, Tom, Ava, and Leo. */
const promotions: Readonly<Record<string, readonly DemoPromotion[]>> = {
  'Marcus Rivera': [[kyu6, 0, 900], [kyu4, 0, 500], [kyu3, 0, 300], [kyu3, 1, 120]],
  'Sofia Rivera': [[kyu6, 0, 300], [kyu6, 1, 220], [kyu5, 0, 150], [kyu5, 1, 70]],
  'Mateo Rivera': [[kyu6, 0, 400], [kyu6, 1, 200], [kyu5, 0, 30]],
  'Lucia Rivera': [[kyu6, 0, 150]],
  'Daniel Chen': [[kyu6, 0, 60], [kyu6, 1, 20]],
  'Ava Chen': [[kyu6, 0, 500], [kyu6, 1, 300], [kyu5, 0, 100]],
  'Aisha Khan': [[kyu6, 0, 1100], [kyu3, 0, 800], [kyu2, 0, 400], [kyu2, 1, 200]],
  'Tom Becker': [[kyu6, 0, 200], [kyu6, 1, 160], [kyu5, 0, 90]],
  'Leo Becker': [[kyu6, 0, 250]],
  'Tobi Adeyemi': [[kyu6, 0, 500], [kyu4, 0, 300], [kyu3, 0, 150], [kyu3, 1, 50]],
  'Kemi Adeyemi': [[kyu6, 0, 300], [kyu6, 1, 200], [kyu5, 0, 120], [kyu5, 1, 40]],
  'Elena Petrova': [[kyu6, 0, 1500], [kyu3, 0, 1200], [kyu2, 0, 800], [kyu1, 0, 400], [dan1, 0, 200]],
  'Kenji Watanabe': [[kyu6, 0, 400], [kyu5, 0, 250], [kyu4, 0, 60]],
  "Grace O'Neill": [[kyu6, 0, 180], [kyu6, 1, 120], [kyu5, 0, 75]],
  'Owen Murphy': [[kyu6, 0, 220], [kyu6, 1, 100]],
  'Bruno Silva': [[kyu6, 0, 30]],
  'Luis Ortega': [[kyu6, 0, 700], [kyu4, 0, 400]],
  'Marta Novak': [[kyu6, 0, 800], [kyu6, 1, 600]],
};
/** The adult and kids programs have the same target on their own rank systems. */
const criteria = { classes: 10, days: 65, perRank: false } as const;

export const flavour: DemoFlavour = {
  id: 'judo',
  pack: 'judo',
  gymName: 'Riverside Judo Club',
  ranks: true,
  programs: { adult: 'Judo', kids: 'Kids Judo' },
  criteria: { adult: criteria, kids: criteria },
  templates,
  cancelledClass: 'Competition Randori',
  promotions,
  // Two classes a week since the last grade leave the next one partly earned.
  student: { promotions: [[kyu6, 0, 240], [kyu6, 1, 160], [kyu5, 0, 80]], waitlistClass: 'Competition Randori' },
  staff: {
    'Ana Ribeiro': { rank: dan4, bio: 'Head instructor. Teaches the evening throwing classes and runs the competition squad.' },
    'Jordan Lee': { rank: dan1, bio: 'Teaches the early fundamentals classes; patient with beginners.' },
    'Priya Nair': { rank: kyu1, bio: 'Runs the kids program: games, safe falling, and good manners on and off the mat.' },
    'Sam Okafor': { rank: dan2, bio: 'Ground work and competition coach.' },
  },
  covers: [
    { name: 'Fundamentals', coach: 'Jordan Lee', past: true, asks: 'coach', note: 'Family wedding out of town.', taken: 'Ana Ribeiro' },
    { name: 'Kids Judo', coach: 'Priya Nair', past: true, asks: 'owner', note: 'Priya is at a coaching seminar.', taken: 'Jordan Lee' },
    { name: 'Ne-waza All Levels', coach: 'Sam Okafor', past: true, asks: 'owner', note: 'Sam is off sick.', swapped: 'Priya Nair' },
    { name: 'Ne-waza All Levels', coach: 'Sam Okafor', past: false, asks: 'owner', note: 'Sam is away at a competition. Can someone take Ne-waza?' },
    { name: 'Fundamentals', coach: 'Jordan Lee', past: false, asks: 'coach', note: 'Dentist appointment that morning.' },
    { name: 'Tachi-waza All Levels', coach: 'Ana Ribeiro', past: false, asks: 'owner', note: 'Travelling to a referee course.', taken: 'Jordan Lee' },
  ],
  // Fictional text and contact details; the address and phone are sample values, the email uses the reserved `.invalid` domain.
  website: {
    tagline: 'Friendly judo for adults and kids, beginners always welcome.',
    about: 'This is a sample gym for trying PlainGym. Classes run Monday, Wednesday and Friday mornings, Monday and '
      + 'Wednesday lunchtimes and Monday to Thursday evenings, with kids classes after school and on Saturday mornings. '
      + 'Your first class is free: book a trial and borrow a judogi.',
    photoAlt: 'Sunlit training mats in a sample judo club',
    phone: '555-0100', email: 'hello@example.invalid',
    address: { line1: '120 Sample Street', city: 'Riverside', region: 'CA', postalCode: '90000', country: 'US' },
  },
  privateLessons: ['A short one-to-one session on one throw, hold or question.', 'A full hour one-to-one with a coach, at your pace.'],
  timers: presetTimers(pack, ['Randori']),
  // Fictional sample documents.
  creed: {
    title: 'Dojo kun',
    body: [
      'I come to the dojo to grow stronger and kinder.',
      'I bow to my partners and look after their safety.',
      'I learn to fall, and I learn to get up again.',
      'I use my strength with care and self-control.',
      'What I learn here I share, so that we all improve together.',
    ].join('\n\n'),
  },
  rules: {
    title: 'Dojo rules',
    rules: [
      'Check in at the front desk or the kiosk before class.',
      'Arrive clean, with short nails and a washed judogi.',
      'Take off rings, watches and other jewellery before training.',
      'Wear sandals off the mat and never shoes on it.',
      'Bow when you step on and off the mat.',
      'Tell your coach about any injury before you start.',
      'Respect every partner. Stop as soon as they tap or call out.',
    ],
  },
  // Clubs here often hold their members in more than one governing body.
  credentials: { governingBodies: ['National governing body', 'Regional governing body'], kidsTag: 'Kids' },
};
