// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { gyms, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createGoLiveService } from './go-live.js';

const db = useTestDatabase(), factory = createFactories(db);
const clock = new TestClock('2026-10-26T06:30:00Z');
const needsAttention = {
  id: 'public_contact', status: 'needs_attention',
  message: 'Add a public phone number or email address in Settings → Website, so people who can\'t join, book or pay online know how to reach you. You don\'t need to turn the website on.',
};
const ready = { id: 'public_contact', status: 'ready', message: 'Your public pages and member links show your public phone number or email address.' };

async function fixture(website?: Record<string, unknown>) {
  const gymId = uuidv7();
  await factory('gyms', gymId, { address: { line1: '1 Main Street', city: 'North' }, ...(website ? { settings: { modules: { website } } } : {}) });
  const service = createGoLiveService({ scope: db.forGym, clock, smtpConfigured: async () => true, paymentsConfigured: async () => false });
  const item = async (id = gymId) => (await service.checklist(id)).items.find(entry => entry.id === 'public_contact');
  const publish = (value: Record<string, unknown>) => db.forGym(gymId, tx => tx.update(gyms).set({ settings: { modules: { website: value } } }).where(eq(gyms.id, gymId)));
  return { gymId, service, item, publish };
}

describe('go-live public contact details item', () => {
  it('needs attention while the gym published no phone or email, an address alone included', async () => {
    expect(await (await fixture()).item()).toEqual(needsAttention);
    expect(await (await fixture({ phone: null, email: null, tagline: 'Train with us' })).item()).toEqual(needsAttention);
    expect(await (await fixture({ phone: '', email: null })).item()).toEqual(needsAttention);
  });
  it('clears once a phone or an email is published, with the website off, and returns when both are removed', async () => {
    const f = await fixture();
    await f.publish({ phone: '+1 (604) 555-0100' });
    expect(await f.item()).toEqual(ready);
    await f.publish({ email: 'hello@north.example.test' });
    expect(await f.item()).toEqual(ready);
    await f.publish({ phone: null, email: null });
    expect(await f.item()).toEqual(needsAttention);
  });
  it('reads a saved value the public pages would not show as none', async () => {
    expect(await (await fixture({ email: 'not an email' })).item()).toEqual(needsAttention);
  });
  it("reads only the request gym's details", async () => {
    const a = await fixture({ email: 'hello@a.example.test' }), b = await fixture();
    expect(await a.item()).toEqual(ready);
    expect(await a.item(b.gymId)).toEqual(needsAttention);
  });
  it('advises without blocking: the switches still turn on while the item needs attention', async () => {
    const f = await fixture(), before = await f.service.checklist(f.gymId);
    const after = await f.service.update({ gymId: f.gymId, actor: { kind: 'system' } }, { revision: before.revision, billingEnabled: true, memberEmailsEnabled: true });
    expect(after).toMatchObject({ billingEnabled: true, memberEmailsEnabled: true });
    expect(after.items.find(entry => entry.id === 'public_contact')).toEqual(needsAttention);
  });
});
