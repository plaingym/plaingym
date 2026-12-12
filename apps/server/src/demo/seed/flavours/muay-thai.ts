// SPDX-License-Identifier: AGPL-3.0-only
import pack from '../../../../../../packs/muay-thai.json' with { type: 'json' };
import { presetTimers } from '../pack-timers.js';
import type { DemoClassTemplate, DemoFlavour } from './types.js';

/** A Muay Thai gym. Its content pack has no rank system, so it has no promotion criteria and no promotions. */
const template = (name: string, weekdays: readonly number[], time: string, minutes: number, track: DemoClassTemplate['track'],
  tags: readonly string[], coach: DemoClassTemplate['coach'], extra: Partial<DemoClassTemplate> = {}): DemoClassTemplate =>
  ({ name, weekdays, time, minutes, track, tags, coach, capacity: null, ...extra });
/** Eleven adult classes, three kids classes, and a Saturday open gym each week. */
const templates: readonly DemoClassTemplate[] = [
  template('Fundamentals', [1, 3, 5], '06:30', 60, 'adult', ['Pad Work', 'Fundamentals'], 'Jordan Lee', { capacity: 24 }),
  template('Lunchtime Pads and Bags', [1, 3], '12:00', 60, 'adult', ['Pad Work', 'Bag Work', 'All Levels'], 'Sam Okafor'),
  template('Muay Thai All Levels', [1, 2, 3, 4], '18:00', 75, 'adult', ['Pad Work', 'Clinch', 'All Levels'], 'Ana Ribeiro', { capacity: 30 }),
  template('Technical Sparring', [2, 4], '19:30', 60, 'adult', ['Sparring', 'All Levels'], 'Sam Okafor'),
  template('Kids Muay Thai', [2, 4], '17:00', 45, 'kids', ['Pad Work', 'Fundamentals', 'Kids'], 'Priya Nair', { capacity: 20 }),
  template('Kids Muay Thai', [6], '09:00', 45, 'kids', ['Pad Work', 'All Levels', 'Kids'], 'Priya Nair', { capacity: 20 }),
  template('Open Gym', [6], '10:30', 120, 'adult', ['Bag Work', 'All Levels'], null, { programs: [] }),
];

export const flavour: DemoFlavour = {
  id: 'muay-thai',
  pack: 'muay-thai',
  gymName: 'Riverside Muay Thai',
  ranks: false,
  programs: { adult: 'Muay Thai', kids: 'Kids Muay Thai' },
  templates,
  cancelledClass: 'Technical Sparring',
  promotions: {},
  student: { promotions: [], waitlistClass: 'Technical Sparring' },
  staff: {
    'Ana Ribeiro': { rank: 'Head coach', bio: 'Head coach. Teaches the evening classes and looks after the fight team.' },
    'Jordan Lee': { rank: 'Coach', bio: 'Teaches the early fundamentals classes; patient with beginners.' },
    'Priya Nair': { rank: 'Kids coach', bio: 'Runs the kids program: games, footwork, and good habits in and out of the gym.' },
    'Sam Okafor': { rank: 'Coach', bio: 'Pad work and sparring coach.' },
  },
  covers: [
    { name: 'Fundamentals', coach: 'Jordan Lee', past: true, asks: 'coach', note: 'Family wedding out of town.', taken: 'Ana Ribeiro' },
    { name: 'Kids Muay Thai', coach: 'Priya Nair', past: true, asks: 'owner', note: 'Priya is at a coaching seminar.', taken: 'Jordan Lee' },
    { name: 'Lunchtime Pads and Bags', coach: 'Sam Okafor', past: true, asks: 'owner', note: 'Sam is off sick.', swapped: 'Priya Nair' },
    { name: 'Lunchtime Pads and Bags', coach: 'Sam Okafor', past: false, asks: 'owner',
      note: 'Sam is away at a competition. Can someone take lunchtime pads?' },
    { name: 'Fundamentals', coach: 'Jordan Lee', past: false, asks: 'coach', note: 'Dentist appointment that morning.' },
    { name: 'Muay Thai All Levels', coach: 'Ana Ribeiro', past: false, asks: 'owner', note: 'Travelling to a coaching course.', taken: 'Jordan Lee' },
  ],
  website: {
    tagline: 'Friendly Muay Thai for adults and kids, beginners always welcome.',
    about: 'This is a sample gym for trying PlainGym. Classes run Monday, Wednesday and Friday mornings, Monday and '
      + 'Wednesday lunchtimes and Monday to Thursday evenings, with kids classes after school and on Saturday mornings. '
      + 'Your first class is free: book a trial and borrow a pair of gloves.',
    photoAlt: 'Sunlit training mats in a sample martial arts academy',
    phone: '555-0100', email: 'hello@example.invalid',
    address: { line1: '120 Sample Street', city: 'Riverside', region: 'CA', postalCode: '90000', country: 'US' },
  },
  privateLessons: ['A short one-to-one session on pads for one combination or question.', 'A full hour one-to-one with a coach, at your pace.'],
  // The pack's round preset, and intervals for conditioning.
  timers: [
    ...presetTimers(pack, [{ preset: 'Rounds', name: 'Muay Thai rounds' }]),
    { name: 'Tabata', rounds: 8, roundSeconds: 20, restSeconds: 10, prepSeconds: 10, warningSeconds: 0 },
  ],
  creed: {
    title: 'Gym creed',
    body: [
      'I respect my coaches, my partners and the gym.',
      'I train with patience and fight my own impatience first.',
      'I control my power, so my partners can train again tomorrow.',
      'I stay humble when things go well and keep working when they do not.',
      'I carry what I learn here with care outside it.',
    ].join('\n\n'),
  },
  rules: {
    title: 'Gym rules',
    rules: [
      'Check in at the front desk or the kiosk before class.',
      'Arrive clean, with short nails and fresh training clothes.',
      'Take off rings, watches and other jewellery before training.',
      'Wrap your hands, and bring a mouthguard and shin guards for sparring.',
      'Tell your coach about any injury before you start.',
      'Spar with control. Match your partner and stop as soon as they ask.',
      'Wipe down shared equipment and take your things home.',
    ],
  },
  credentials: { governingBodies: ['National governing body'], kidsTag: 'Kids' },
};
