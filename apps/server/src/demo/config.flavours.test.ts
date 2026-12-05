// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
import { chosenFlavour, demoBootCheck, enabledFlavours, flavourPoolSize, installFlavour, sandboxFlavourId, showcaseHostnameOf, storedFlavour } from './config.js';

vi.mock('./seed/flavours/flavours.gen.js', async original => (await import('./flavours.test-helper.js')).withFixtureFlavours(original));
const env = { DEMO_MODE: 'true', TENANCY: 'multi', DEMO_DOMAIN: 'demo.example.test' };

it('runs only the default flavour without DEMO_FLAVOURS, with the same pool, hostnames and capacity check as before', () => {
  for (const value of [undefined, '', ' ']) {
    const config = demoBootCheck({ ...env, ...(value === undefined ? {} : { DEMO_FLAVOURS: value }) });
    expect(config).toEqual({ enabled: true, domain: 'demo.example.test', maxSandboxes: 50, poolSize: 5, idleHours: 2 });
    expect(enabledFlavours(config)).toEqual(['bjj']);
    expect(flavourPoolSize(config, 'bjj')).toBe(5);
    expect(showcaseHostnameOf(config, 'bjj')).toBe('showcase.demo.example.test');
  }
  expect(demoBootCheck({ ...env, DEMO_MAX_SANDBOXES: '8', DEMO_POOL_SIZE: '5' }).poolSize).toBe(5);
  expect(() => demoBootCheck({ ...env, DEMO_MAX_SANDBOXES: '8', DEMO_POOL_SIZE: '6' })).toThrow(/three slots.*DEMO_POOL_SIZE 6, DEMO_MAX_SANDBOXES 8/);
  // Naming only the default is the same install.
  expect(enabledFlavours(demoBootCheck({ ...env, DEMO_FLAVOURS: 'bjj' }))).toEqual(['bjj']);
  expect(() => demoBootCheck({ ...env, DEMO_FLAVOURS: 'bjj', DEMO_MAX_SANDBOXES: '8', DEMO_POOL_SIZE: '6' })).toThrow(/three slots/);
});
it('reads the flavours in order, the first the default, each other with its own pool and showcase host', () => {
  const config = demoBootCheck({ ...env, DEMO_FLAVOURS: ' judo , bjj,fixture-rankless', DEMO_FLAVOUR_POOL_SIZE: '3' });
  expect(config.flavours).toEqual(['judo', 'bjj', 'fixture-rankless']);
  expect(installFlavour(config)).toBe('judo');
  expect([flavourPoolSize(config, 'judo'), flavourPoolSize(config, 'bjj'), flavourPoolSize(config, 'fixture-rankless')]).toEqual([5, 3, 3]);
  expect(showcaseHostnameOf(config, 'judo')).toBe('showcase.demo.example.test');
  expect(showcaseHostnameOf(config, 'bjj')).toBe('showcase-bjj.demo.example.test');
  expect(showcaseHostnameOf(config, 'fixture-rankless')).toBe('showcase-fixture-rankless.demo.example.test');
  expect(demoBootCheck({ ...env, DEMO_FLAVOURS: 'bjj,judo' }).flavourPoolSize).toBe(2);
  // A link or request naming a flavour the install doesn't run gets the default.
  for (const [id, expected] of [['bjj', 'bjj'], ['curling', 'judo'], [undefined, 'judo'], ['', 'judo'], ['JUDO', 'judo']] as const)
    expect(chosenFlavour(config, id)).toBe(expected);
  // A sandbox stores no flavour for the seed's default, so one seeded before flavours reads the same.
  expect([storedFlavour('bjj'), storedFlavour('judo')]).toEqual([undefined, 'judo']);
  expect([sandboxFlavourId({}), sandboxFlavourId({ flavour: 'judo' })]).toEqual(['bjj', 'judo']);
});
it('refuses an unknown, malformed or repeated flavour with the list of flavours', () => {
  for (const value of ['curling', 'bjj,curling', 'BJJ', 'bjj,', 'bjj judo'])
    expect(() => demoBootCheck({ ...env, DEMO_FLAVOURS: value }))
      .toThrow(/^Invalid DEMO_FLAVOURS: ".*" is not a demo flavour\. Flavours: bjj, fixture-rankless, (?:[a-z-]+, )*judo(?:, [a-z-]+)*$/);
  expect(() => demoBootCheck({ ...env, DEMO_FLAVOURS: 'bjj,judo,bjj' })).toThrow(/named twice/);
  for (const value of ['-1', '1.5', 'NaN']) expect(() => demoBootCheck({ ...env, DEMO_FLAVOURS: 'bjj,judo', DEMO_FLAVOUR_POOL_SIZE: value })).toThrow(/DEMO_FLAVOUR_POOL_SIZE/);
});
it('checks that the pools, two slots per flavour and one copy fit, and refuses a cap too small with the numbers', () => {
  // 5 + 2 × 2 = 9 pool gyms, 3 × 2 showcase slots, one copy: 16.
  const three = { ...env, DEMO_FLAVOURS: 'bjj,judo,fixture-rankless' };
  expect(demoBootCheck({ ...three, DEMO_MAX_SANDBOXES: '16' }).maxSandboxes).toBe(16);
  expect(() => demoBootCheck({ ...three, DEMO_MAX_SANDBOXES: '15' })).toThrow(
    'Invalid demo capacity: 3 flavours need 16 sandboxes (pools 5 + 2 × 2 = 9, two per flavour for its showcase and replacement = 6, one private copy), but DEMO_MAX_SANDBOXES is 15. Lower DEMO_POOL_SIZE or DEMO_FLAVOUR_POOL_SIZE, or raise DEMO_MAX_SANDBOXES.');
  expect(demoBootCheck({ ...three, DEMO_MAX_SANDBOXES: '7', DEMO_POOL_SIZE: '0', DEMO_FLAVOUR_POOL_SIZE: '0' }).maxSandboxes).toBe(7);
  expect(() => demoBootCheck({ ...three, DEMO_MAX_SANDBOXES: '6', DEMO_POOL_SIZE: '0', DEMO_FLAVOUR_POOL_SIZE: '0' })).toThrow(/need 7 sandboxes/);
  expect(demoBootCheck(three).maxSandboxes).toBe(50);
});
