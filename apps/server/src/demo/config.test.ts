// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { demoBootCheck } from './config.js';
import { startRuntime } from '../core/runtime.js';
import { demoSeedRevision } from './runtime.js';

const env = { DEMO_MODE: 'true', TENANCY: 'multi', DEMO_DOMAIN: 'demo.example.test' };
it('validates the ready pool and idle lifetime settings', () => {
  expect(demoBootCheck(env)).toMatchObject({ poolSize: 5, idleHours: 2, maxSandboxes: 50 });
  expect(demoBootCheck({ ...env, DEMO_POOL_SIZE: '0', DEMO_IDLE_HOURS: '0.5' })).toMatchObject({ poolSize: 0, idleHours: 0.5 });
  for (const value of ['-1', '1.5', '51', 'NaN']) expect(() => demoBootCheck({ ...env, DEMO_POOL_SIZE: value })).toThrow(/DEMO_POOL_SIZE/);
  expect(demoBootCheck({ ...env, DEMO_MAX_SANDBOXES: '8', DEMO_POOL_SIZE: '5' }).poolSize).toBe(5);
  for (const size of ['6', '7', '8']) expect(() => demoBootCheck({ ...env, DEMO_MAX_SANDBOXES: '8', DEMO_POOL_SIZE: size })).toThrow(/three slots/);
  expect(() => demoBootCheck({ ...env, DEMO_MAX_SANDBOXES: '2', DEMO_POOL_SIZE: '0' })).toThrow(/DEMO_POOL_SIZE/);
  for (const value of ['0', '-1', '25', 'NaN', 'Infinity']) expect(() => demoBootCheck({ ...env, DEMO_IDLE_HOURS: value })).toThrow(/DEMO_IDLE_HOURS/);
});
it('stamps seeded gyms with the running version and commit, so a nightly from another commit counts as another release', () => {
  expect(demoSeedRevision({ APP_VERSION: '1.2.0-nightly.5', APP_REVISION: 'bf312f49' })).toBe('1.2.0-nightly.5 bf312f49');
  expect(demoSeedRevision({ APP_VERSION: '1.2.0-nightly.5', APP_REVISION: '108b71c3' }))
    .not.toBe(demoSeedRevision({ APP_VERSION: '1.2.0-nightly.5', APP_REVISION: 'bf312f49' }));
});
it('accepts only test secret/restricted keys and requires the install webhook secret', () => {
  expect(demoBootCheck(env).stripe).toBeUndefined();
  for (const testKey of ['sk_test_SYNTHETIC', 'rk_test_SYNTHETIC']) {
    expect(demoBootCheck({ ...env, DEMO_STRIPE_TEST_KEY: testKey, DEMO_STRIPE_WEBHOOK_SECRET: 'whsec_SYNTHETIC' }).stripe)
      .toEqual({ testKey, webhookSecret: 'whsec_SYNTHETIC' });
  }
  for (const testKey of ['rk_other_SYNTHETIC', 'pk_test_SYNTHETIC', 'sk_test_', 'rk_test_bad value'])
    expect(() => demoBootCheck({ ...env, DEMO_STRIPE_TEST_KEY: testKey })).toThrow(/test-mode/);
  expect(() => demoBootCheck({ ...env, DEMO_STRIPE_TEST_KEY: 'sk_test_SYNTHETIC' })).toThrow(/DEMO_STRIPE_WEBHOOK_SECRET/);
});
it('refuses startup with live or non-test restricted keys before opening the database', async () => {
  for (const testKey of ['sk_live_SYNTHETIC', 'rk_live_SYNTHETIC', 'rk_other_SYNTHETIC'])
    await expect(startRuntime({ ...env, DEMO_STRIPE_TEST_KEY: testKey })).rejects.toThrow(/live|test-mode/);
});
