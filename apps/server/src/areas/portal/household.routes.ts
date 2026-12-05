// SPDX-License-Identifier: AGPL-3.0-only
import { z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { AppError } from '@plaingym/shared';
import { portalContracts as contracts, portalLeaderboardContracts, portalMemberParamsSchema } from '@plaingym/shared/contracts';
import { route as plainRoute } from '../../core/registry.js';
import { deleteAppCookie } from '../../core/cookies.js';
import { languageCookie } from '../../core/language.js';
import { portalRoute as route, portalIdentity } from './auth.permissions.js';
import { createPortalHouseholdService, ok, type PortalHouseholdService } from './household.js';

/** A photo is at most 512 KiB once decoded; its base64 JSON body gets the staff upload's cap. */
const photoBodyLimit = bodyLimit({ maxSize: 720_000, onError: () => { throw new AppError('invalid_request', 'Request too large'); } });

export function createPortalHouseholdProfileRoutes(service: PortalHouseholdService = createPortalHouseholdService()) {
  const { profile, members, updateMember, household, updateHousehold, memberships, uploadMemberPhoto, removeMemberPhoto } = contracts, { changeMemberHidden, changeMemberPhoto } = portalLeaderboardContracts;
  return [
    route({ ...uploadMemberPhoto, middleware: photoBodyLimit, request: { params: uploadMemberPhoto.params, body: { required: true, content: { 'application/json': { schema: uploadMemberPhoto.body } } } }, responses: ok('Member with the new photo', uploadMemberPhoto.response) }, async c => {
      const context = c.get('context'); c.header('Cache-Control', 'no-store');
      return c.json({ data: await service.uploadPhoto(portalIdentity(context), c.req.valid('param').memberId, c.req.valid('json'), context.gym.timezone) }, 200);
    }),
    route({ ...removeMemberPhoto, request: { params: removeMemberPhoto.params, body: { required: true, content: { 'application/json': { schema: removeMemberPhoto.body } } } }, responses: ok('Member without a photo', removeMemberPhoto.response) }, async c => {
      const context = c.get('context'); c.header('Cache-Control', 'no-store');
      return c.json({ data: await service.removePhoto(portalIdentity(context), c.req.valid('param').memberId, c.req.valid('json').revision, context.gym.timezone) }, 200);
    }),
    // The photo read returns the image bytes, so it is declared here rather than as a JSON contract or a household answer.
    plainRoute({ method: 'get', path: '/api/portal/members/{memberId}/photo', permission: { kind: 'member', capability: 'profile.read' },
      request: { params: portalMemberParamsSchema }, responses: { 200: { description: 'Member photo', content: { 'image/jpeg': { schema: z.string().openapi({ format: 'binary' }) } } } },
    }, async c => {
      const result = await service.photo(portalIdentity(c.get('context')), c.req.valid('param').memberId);
      return new Response(result.stream, { headers: { 'Content-Type': result.contentType, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
    }),
    route({ ...contracts.changeMemberSmsConsent, request: { params: contracts.changeMemberSmsConsent.params, body: { required: true, content: { 'application/json': { schema: contracts.changeMemberSmsConsent.body } } } }, responses: ok('Updated SMS consent', contracts.changeMemberSmsConsent.response) }, async c => {
      const context = c.get('context'); c.header('Cache-Control', 'no-store');
      return c.json({ data: await service.changeMemberSmsConsent(portalIdentity(context), c.req.valid('param').memberId, c.req.valid('json'), context.gym.timezone) }, 200);
    }),
    route({ ...changeMemberHidden, request: { params: changeMemberHidden.params, body: { required: true, content: { 'application/json': { schema: changeMemberHidden.body } } } }, responses: ok('Updated leaderboard choice', changeMemberHidden.response) }, async c => {
      const context = c.get('context'); c.header('Cache-Control', 'no-store');
      return c.json({ data: await service.changeLeaderboardHidden(portalIdentity(context), c.req.valid('param').memberId, c.req.valid('json'), context.gym.timezone) }, 200);
    }),
    route({ ...changeMemberPhoto, request: { params: changeMemberPhoto.params, body: { required: true, content: { 'application/json': { schema: changeMemberPhoto.body } } } }, responses: ok('Updated leaderboard photo choice', changeMemberPhoto.response) }, async c => {
      const context = c.get('context'); c.header('Cache-Control', 'no-store');
      return c.json({ data: await service.changeLeaderboardPhoto(portalIdentity(context), c.req.valid('param').memberId, c.req.valid('json'), context.gym.timezone) }, 200);
    }),
    route({ ...contracts.changeMemberLanguage, request: { params: contracts.changeMemberLanguage.params, body: { required: true, content: { 'application/json': { schema: contracts.changeMemberLanguage.body } } } }, responses: ok('Updated member language', contracts.changeMemberLanguage.response) }, async c => {
      const context = c.get('context'), memberId = c.req.valid('param').memberId; c.header('Cache-Control', 'no-store');
      const data = await service.changeLanguage(portalIdentity(context), memberId, c.req.valid('json'), context.gym);
      // The login's own language is saved now, so the switcher's earlier choice in this browser no longer overrides it.
      if (context.principal.kind === 'member' && context.principal.scope.memberId === memberId) deleteAppCookie(c, languageCookie);
      return c.json({ data }, 200);
    }),
    route({ ...contracts.changeHouseholdSmsConsent, request: { body: { required: true, content: { 'application/json': { schema: contracts.changeHouseholdSmsConsent.body } } } }, responses: ok('Updated billing phone SMS consent', contracts.changeHouseholdSmsConsent.response) }, async c => {
      c.header('Cache-Control', 'no-store');
      return c.json({ data: await service.changeHouseholdSmsConsent(portalIdentity(c.get('context')), c.req.valid('json')) }, 200);
    }),
    route({ ...profile, request: { params: profile.params }, responses: ok('Household member profile', profile.response) }, async c => {
      const context = c.get('context'); c.header('Cache-Control', 'no-store');
      return c.json({ data: await service.profile(portalIdentity(context), c.req.valid('param').memberId, context.gym.timezone) }, 200);
    }),
    route({ ...members, request: { query: members.query }, responses: ok('Household members', members.response) }, async c => {
      const context = c.get('context'); c.header('Cache-Control', 'no-store');
      return c.json(await service.list(portalIdentity(context), c.req.valid('query'), context.gym.timezone), 200);
    }),
    route({ ...updateMember, request: { params: updateMember.params, body: { required: true, content: { 'application/json': { schema: updateMember.body } } } }, responses: ok('Updated household member', updateMember.response) }, async c => {
      const context = c.get('context');
      c.header('Cache-Control', 'no-store');
      return c.json({ data: await service.updateMember(portalIdentity(context), c.req.valid('param').memberId, c.req.valid('json'), context.gym.timezone) }, 200);
    }),
    route({ ...household, responses: ok('Household contact details', household.response) }, async c => {
      c.header('Cache-Control', 'no-store');
      return c.json({ data: await service.household(portalIdentity(c.get('context'))) }, 200);
    }),
    route({ ...updateHousehold, request: { body: { required: true, content: { 'application/json': { schema: updateHousehold.body } } } }, responses: ok('Updated household contact details', updateHousehold.response) }, async c => {
      c.header('Cache-Control', 'no-store');
      return c.json({ data: await service.updateHousehold(portalIdentity(c.get('context')), c.req.valid('json')) }, 200);
    }),
    route({ ...memberships, request: { params: memberships.params, query: memberships.query }, responses: ok('Member memberships (read-only)', memberships.response) }, async c => {
      c.header('Cache-Control', 'no-store');
      return c.json(await service.memberships(portalIdentity(c.get('context')), c.req.valid('param').memberId, c.req.valid('query')), 200);
    }),
  ];
}
export const routes = createPortalHouseholdProfileRoutes();
