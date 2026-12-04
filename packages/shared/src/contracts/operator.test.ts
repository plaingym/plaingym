// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { operatorApiPrefix, operatorContracts, operatorCreateGymRequestSchema, operatorDeleteGymRequestSchema, operatorDocumentContract,
  operatorGymStatusResponseSchema, operatorHostnameParamsSchema, operatorHostnameResponseSchema } from './index.js';

const gymId = '019a0af0-9c00-7000-8000-0000000000aa';

describe('operator contracts', () => {
  it('sit under the operator prefix and declare no gym permission', () => {
    for (const contract of [...Object.values(operatorContracts), operatorDocumentContract]) {
      expect(contract.path.startsWith(operatorApiPrefix + '/'), contract.path).toBe(true);
      expect(contract).not.toHaveProperty('permission');
    }
    expect(new Set(Object.values(operatorContracts).map((contract) => `${contract.method} ${contract.path}`)).size)
      .toBe(Object.keys(operatorContracts).length);
  });

  it('take what gym-app gyms create takes, with its slug, timezone and currency rules', () => {
    const create = { slug: 'north-gym', hostname: 'North.Example.Test', ownerEmail: 'owner@example.test', name: 'North Gym',
      timezone: 'America/Vancouver', currency: 'CAD' };
    expect(operatorCreateGymRequestSchema.parse(create)).toEqual(create);
    for (const change of [{ slug: 'North Gym' }, { timezone: 'PST' }, { currency: 'dollars' }, { name: ' ' }, { extra: true }])
      expect(operatorCreateGymRequestSchema.safeParse({ ...create, ...change }).success, JSON.stringify(change)).toBe(false);
  });

  it('confirm a delete with the slug, name a hostname in the path and answer with the gym status', () => {
    expect(operatorDeleteGymRequestSchema.safeParse({ slug: 'north-gym' }).success).toBe(true);
    expect(operatorDeleteGymRequestSchema.safeParse({}).success).toBe(false);
    expect(operatorHostnameParamsSchema.parse({ gymId, hostname: 'north.example.test' })).toEqual({ gymId, hostname: 'north.example.test' });
    expect(operatorHostnameResponseSchema.safeParse({ data: { hostname: 'north.example.test', kind: 'custom', verifiedAt: null } }).success).toBe(true);
    for (const status of ['active', 'suspended', 'deleting'])
      expect(operatorGymStatusResponseSchema.safeParse({ data: { gymId, status } }).success).toBe(true);
    expect(operatorGymStatusResponseSchema.safeParse({ data: { gymId, status: 'paused' } }).success).toBe(false);
  });
});
