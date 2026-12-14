// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { MiddlewareHandler } from 'hono';
import type { forGym } from '@plaingym/db';
import { AppError, type Translator } from '@plaingym/shared';
import { displayPagePaths } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { setPolicy } from '../../core/csp.js';
import { createContextTranslator, personLocale, withLocale } from '../../core/language.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import { createSettingsService } from '../settings/settings.js';
import { brandScheme } from '../../public/pages/theme.js';
import { displayPageDirectives, hubPage } from './hub.page.js';
import { createDisplayLinkService, displayAccess } from './link.js';
import type { DisplayTileProvider } from './tiles.js';
import messages from '../../../../../locales/en/displays/link.json' with { type: 'json' };

const defaultTranslator = createContextTranslator({ 'displays/link': messages });
/** The OpenAPI form of a display page path (`{token}` and the item's parameter). */
export const tokenParams = z.strictObject({ token: z.string().max(128) });
export const displayPageResponses = {
  200: { description: 'Display page' },
  404: { description: 'No such display link, or the page is off' },
  429: { description: 'Too many wrong display link tokens from this address' },
};

export interface HubRouteOptions {
  readonly access?: MiddlewareHandler<RequestEnvironment>;
  readonly providers?: readonly DisplayTileProvider[];
  readonly scope?: typeof forGym;
  readonly t?: Translator;
}
/**
 * `GET /display/{token}`: the display hub, with each provider's tiles in provider order, in the gym's language. Not
 * found when the link changes while the tiles are read.
 */
export function createHubRoutes(options: HubRouteOptions = {}): readonly RouteRegistration[] {
  const settings = createSettingsService(options.scope ? { scope: options.scope } : {});
  const links = createDisplayLinkService(options.scope ? { scope: options.scope } : {});
  const gymShell = async (gymId: string) => {
    const gym = await settings.get(gymId);
    return { gymName: gym.name, scheme: brandScheme(gym.branding, 'display') };
  };
  const t = options.t ?? defaultTranslator;
  const providers = [...options.providers ?? []].sort((a, b) => a.order - b.order);
  return [
    route({ method: 'get', path: displayPagePaths.hub, permission: { kind: 'public' }, middleware: options.access ?? displayAccess(),
      request: { params: tokenParams }, responses: displayPageResponses }, async (c) => {
      const context = c.get('context'), { token } = c.req.valid('param');
      // A shared screen shows the gym's language, whoever opened it.
      return withLocale(personLocale(null, context.gym), async () => {
        const tileContext = { gymId: context.gym.gymId, timezone: context.gym.timezone, token, clock: context.clock, t };
        const [shell, ...tiles] = await Promise.all([gymShell(context.gym.gymId), ...providers.map((provider) => provider.tiles(tileContext))]);
        // Regenerate can commit after the middleware's check and before a tile is read: the old link must never be
        // answered with the timers' new keys. Asked only once every tile is read, so any new key read is seen here.
        if (!await links.matches(context.gym.gymId, token)) throw new AppError('not_found', 'Not found.');
        setPolicy(c, displayPageDirectives);
        return c.html(hubPage({ ...shell, tiles: tiles.flat(), t }), 200);
      });
    }),
  ];
}
