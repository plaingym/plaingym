// SPDX-License-Identifier: AGPL-3.0-only
import { expect } from 'vitest';
import { createRoundTimerRequestSchema } from '@plaingym/shared/contracts';
import { loadContentPacks } from '../../../areas/ranks/packs.loader.js';
import { matProfiles } from '../mat.js';
import { demoStaff } from '../members.js';
import { classPrograms, demoFlavours } from './index.js';
import type { DemoFlavour, DemoPromotion } from './types.js';

/**
 * What every flavour file's test checks without a database: the folder's list has it, and everything it names resolves
 * against its content pack and the shared sample data. The seed tests run it through the steps themselves.
 */
export async function expectValidFlavour(flavour: DemoFlavour, file: string) {
  expect(flavour.id).toBe(file);
  expect(demoFlavours.get(file)).toBe(flavour);
  const pack = (await loadContentPacks()).find((item) => item.id === flavour.pack);
  if (!pack) throw new Error(`No content pack "${flavour.pack}"`);
  const program = (name: string) => pack.programs.find((item) => item.name === name);
  for (const name of Object.values(flavour.programs)) expect(program(name), name).toBeDefined();

  const tags = new Set(pack.classTags.map((tag) => tag.name)), coaches: readonly string[] = demoStaff.map((row) => row.displayName);
  const allowedTags = new Set([...tags, flavour.credentials.kidsTag]);
  for (const item of flavour.templates) {
    for (const tag of item.tags) expect(allowedTags.has(tag), `${item.name}: ${tag}`).toBe(true);
    // A martial arts pack's class levels are class tags: each class has exactly one.
    if (tags.has('Fundamentals'))
      expect(item.tags.filter((tag) => tag === 'Fundamentals' || tag === 'All Levels'), item.name).toHaveLength(1);
    if (item.coach) expect(coaches).toContain(item.coach);
    expect(item.weekdays.every((day) => Number.isInteger(day) && day >= 0 && day <= 6), item.name).toBe(true);
    for (const name of classPrograms(flavour, item)) expect(program(name), `${item.name}: ${name}`).toBeDefined();
    // Members train by a class's name, so one name is one track.
    expect(new Set(flavour.templates.filter((other) => other.name === item.name).map((other) => other.track)).size, item.name).toBe(1);
  }
  // The schedule has mornings and lunchtimes on some weekdays only, and the cover requests fall on any of them.
  expect(JSON.stringify(flavour)).not.toMatch(/this weekend|every weekday morning/i);
  const adultClasses = new Set(flavour.templates.filter((item) => item.track === 'adult' && classPrograms(flavour, item).length > 0)
    .map((item) => item.name));
  expect(adultClasses.has(flavour.cancelledClass), flavour.cancelledClass).toBe(true);
  expect(adultClasses.has(flavour.student.waitlistClass), flavour.student.waitlistClass).toBe(true);
  // The student books no class that names its own programs, so it can't be the one they wait for.
  expect(flavour.templates.filter((item) => item.programs).map((item) => item.name)).not.toContain(flavour.student.waitlistClass);
  // One open training session in no program, so its visits count toward no grade.
  expect(flavour.templates.filter((item) => !classPrograms(flavour, item).length).map((item) => item.coach)).toEqual([null]);
  for (const cover of flavour.covers)
    expect(flavour.templates.some((item) => item.name === cover.name && item.coach === cover.coach), `${cover.name} by ${cover.coach}`).toBe(true);
  expect(Object.keys(flavour.staff).sort()).toEqual([...coaches].sort());

  for (const name of Object.keys(flavour.promotions)) expect(matProfiles, name).toHaveProperty([name]);
  expect('criteria' in flavour).toBe(flavour.ranks);
  if (!flavour.ranks) {
    expect(Object.values(flavour.promotions).flat()).toEqual([]);
    expect(flavour.student.promotions).toEqual([]);
  } else {
    const resolves = (track: 'adult' | 'kids', promotions: readonly DemoPromotion[], who: string) => {
      const system = pack.rankSystems.find((item) => item.id === program(flavour.programs[track])?.rankSystemId);
      if (!system) throw new Error(`The ${track} program has no rank system`);
      for (const [rank, subRank] of promotions) {
        const found = system.ranks.find((item) => item.name === rank);
        expect(found, `${who}: ${rank}`).toBeDefined();
        expect(subRank, `${who}: ${rank}`).toBeLessThanOrEqual(found!.subRanks.length);
      }
      const days = promotions.map(([, , daysAgo]) => daysAgo);
      expect(days, `${who}, oldest first`).toEqual([...days].sort((a, b) => b - a));
    };
    for (const [name, promotions] of Object.entries(flavour.promotions)) resolves(matProfiles[name]!.track, promotions, name);
    resolves('adult', flavour.student.promotions, 'the student');
    expect(flavour.student.promotions.length).toBeGreaterThan(0);
  }

  // The safeguarding requirement covers a tag that every kids class carries and no adult class has; no governing body is named twice or after a real one.
  expect(flavour.templates.some((row) => row.track === 'kids')).toBe(true);
  for (const row of flavour.templates) {
    if (row.track === 'kids') expect(row.tags, `${row.name} (${row.track})`).toContain(flavour.credentials.kidsTag);
    else expect(row.tags, `${row.name} (${row.track})`).not.toContain(flavour.credentials.kidsTag);
  }
  expect(new Set(flavour.credentials.governingBodies).size).toBe(flavour.credentials.governingBodies.length);
  for (const name of flavour.credentials.governingBodies) expect(name).toMatch(/ governing body$/);

  for (const timer of flavour.timers) expect(createRoundTimerRequestSchema.safeParse(timer).success, timer.name).toBe(true);
  expect(new Set(flavour.timers.map((timer) => timer.name)).size).toBe(flavour.timers.length);
  for (const text of [flavour.gymName, flavour.website.tagline, flavour.website.about, flavour.website.photoAlt, flavour.creed.title,
    flavour.creed.body, flavour.rules.title, ...flavour.rules.rules, ...flavour.privateLessons]) expect(text.trim()).not.toBe('');
}
