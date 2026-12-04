// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import '@hono/zod-openapi';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { waiverContracts, waiverDocumentReadContracts } from '@plaingym/shared/contracts';
import { createApp } from '../../core/app.js';
import { TestClock } from '../../core/clock.js';
import type { Principal } from '../../core/context.js';
import { createTenantResolver, type TenancyMode } from '../../core/tenancy.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { createSignedLinkCheckout } from '../billing/signed-link-checkout.js';
import { createSignedLinksService } from '../links/service.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { createPortalAuthorization } from '../portal/auth.permissions.js';
import { payerPrincipal, portalFixture } from '../portal/household.fixture.js';
import { createPortalWaiverService } from '../portal/waivers.js';
import { createPortalWaiverRoutes } from '../portal/waivers.routes.js';
import { createLinkRoutes } from '../../public/links/links.routes.js';
import { checkoutReceipts } from '../../public/links/receipt.js';
import { createLinkPageService } from '../../public/links/service.js';
import { createPublicRoutes } from '../../public/pages/pages.routes.js';
import { createPublicPagesService } from '../../public/pages/service.js';
import { createWaiverDocumentDelivery } from './document-delivery.js';
import { waiverDocumentFixture } from './document.fixture.js';
import { createWaiversService } from './waivers.js';
import { createWaiverRoutes } from './waivers.routes.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-11-05T12:00:00Z');
const defaultHost = 'gym.example.test', secondHost = 'second.example.test', unverifiedHost = 'unverified.example.test';
const installOrigin = 'http://localhost:3000';

// One gym only: a single-gym install resolves no gym when the database holds a second one.
async function fixture() {
  const f = await portalFixture(factory);
  await factory('gymDomains', f.gymId, { hostname: defaultHost, kind: 'default', verifiedAt: clock.now() });
  await factory('gymDomains', f.gymId, { hostname: secondHost, kind: 'custom', verifiedAt: clock.now() });
  await factory('gymDomains', f.gymId, { hostname: unverifiedHost, kind: 'custom' });
  const uploads = new FakeUploads(f.gymId, clock), uploadsFor = async () => uploads;
  const waiversFor = (origin: string) => createWaiversService({ scope: db.forGym, clock, uploadsFor,
    documentDelivery: createWaiverDocumentDelivery({ uploadsFor, clock, key: new Uint8Array(32).fill(5), originFor: async () => origin }) });
  const waivers = waiversFor(`https://${defaultHost}`), mutation = { gymId: f.gymId, actor: { kind: 'system' as const } };
  const document = await waivers.uploadDocument(mutation, await waiverDocumentFixture());
  const template = await waivers.createTemplate(mutation, { name: 'Participation', kind: 'waiver', body: '', document });
  const links = createSignedLinksService({ scope: db.forGym, clock });
  const link = await links.create(mutation, { purpose: 'sign_waiver', householdId: f.household.id, memberId: f.payer.id,
    expiresAt: new Date(clock.now().getTime() + 86_400_000).toISOString() });
  function app(mode: TenancyMode, principal: Principal) {
    // The gym's own origin, as the runtime gives it: the install's address, or the default hostname.
    const origin = mode === 'single' ? installOrigin : `https://${defaultHost}`, service = waiversFor(origin);
    const checkout = createSignedLinkCheckout({ scope: db.forGym, clock, originFor: async () => origin,
      paymentsFor: async () => { throw new Error('No payments here'); } });
    return createApp({ clock, skipSetup: true, tenancy: mode, origin, rateLimit: { limit: 10_000 },
      contributions: { routes: [
        ...createWaiverRoutes(service),
        ...createPortalWaiverRoutes(createPortalWaiverService({ waivers: () => service, households: createMemberHouseholdContext(db.forGym), householdScope: db.forHousehold })),
        ...createLinkRoutes({ service: createLinkPageService({ scope: db.forHousehold, waivers: service, checkout }), links, receipts: checkoutReceipts(new Uint8Array(32).fill(6)) }),
        ...createPublicRoutes({ service: createPublicPagesService({ scope: db.forGym, clock, waivers: service, notifyStaff: async () => {} }) }),
      ] },
      resolveGym: createTenantResolver({ mode, system: db.forSystem }),
      session: async (c, next) => { c.set('context', { ...c.get('context'), principal }); await next(); },
      authorize: createPortalAuthorization(createMemberHouseholdContext(db.forGym)),
    });
  }
  const staff: Principal = { kind: 'staff', gymId: f.gymId, userId: f.staffUser.id, roles: ['owner'] };
  const anonymous: Principal = { kind: 'anonymous' };
  const at = (path: string) => path.replace('{templateId}', template.id);
  /** Every page that previews an uploaded waiver, with how it asks for the document: a JSON answer or a redirect. */
  const surfaces = [
    { name: 'staff', principal: staff, path: at(waiverContracts.document.path) },
    { name: 'portal', principal: payerPrincipal(f), path: at(waiverDocumentReadContracts.portal.path) },
    { name: 'household', principal: payerPrincipal(f), path: at(waiverDocumentReadContracts.household.path) },
    { name: 'signed link', principal: anonymous, path: at(waiverDocumentReadContracts.link.path), headers: { authorization: `Bearer ${link.token}` } },
    { name: 'signed link frame', principal: anonymous, path: `/l/${link.token}/documents/${template.id}` },
    { name: 'public', principal: anonymous, path: at(waiverDocumentReadContracts.public.path) },
    { name: 'public frame', principal: anonymous, path: at(waiverDocumentReadContracts.public.path) + '?view=1' },
  ];
  async function issued(mode: TenancyMode, surface: (typeof surfaces)[number], host: string) {
    const server = app(mode, surface.principal);
    const response = await server.request(`https://${defaultHost}${surface.path}`, { headers: { host, ...surface.headers } });
    if (response.status === 302) return { server, url: new URL(response.headers.get('location')!) };
    expect(response.status, `${surface.name}: ${await response.clone().text()}`).toBe(200);
    return { server, url: new URL((await response.json() as { data: { url: string } }).data.url) };
  }
  return { app, surfaces, issued };
}
let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => { f = await fixture(); });

describe('the hostname of a waiver preview', () => {
  it.each([[secondHost, secondHost], ['Second.Example.Test:443', secondHost], [defaultHost, defaultHost]])(
    'issues a multi-gym page read at %s a document it may frame', async (host, expected) => {
      for (const surface of f.surfaces) {
        const { server, url } = await f.issued('multi', surface, host);
        expect(url.origin, surface.name).toBe(`https://${expected}`);
        const document = await server.request(url.href, { headers: { host: url.host } });
        expect(document.status, surface.name).toBe(200);
        expect(document.headers.get('content-type')).toBe('application/pdf');
        expect(document.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
        expect(document.headers.get('x-frame-options')).toBe('SAMEORIGIN');
      }
    });

  it.each(['stranger.example.net', unverifiedHost])('issues nothing on a multi-gym install at %s, which names no gym', async host => {
    for (const surface of f.surfaces) {
      const response = await f.app('multi', surface.principal).request(`https://${defaultHost}${surface.path}`,
        { headers: { host, ...surface.headers } });
      expect(response.status, surface.name).toBe(404);
      expect(response.headers.get('location'), surface.name).toBeNull();
    }
  });

  it.each(['stranger.example.net', secondHost, unverifiedHost, 'localhost:9999'])(
    'keeps a single-gym install on its own address when the request says %s', async host => {
      for (const surface of f.surfaces) expect((await f.issued('single', surface, host)).url.origin, surface.name).toBe(installOrigin);
    });
});
