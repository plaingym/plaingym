// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'hono';
import { AppError } from '@plaingym/shared';
import { autoUpdateContracts, type AutoUpdateOffer, type AutoUpdateSettings as AutoUpdateSettingsResponse, type Updater } from '@plaingym/shared/contracts';
import { route, type RouteRegistration } from '../../core/registry.js';
import { tenancyMode, type TenancyMode } from '../../core/tenancy.js';
import { createContextTranslator } from '../../core/language.js';
import { createAutoUpdateSettings, requestLapsed, type AutoUpdateRequestState, type AutoUpdateSetting, type NamedAutoUpdateRequestState,
  type AutoUpdateSettings } from '../settings/auto-update.js';
import { atOrPast } from './release-version.js';
import { offeredUpdate, updateChannel, updaterMode } from './updates.js';
import { runningVersion } from './version.js';

const t = createContextTranslator();

export interface AutoUpdateRouteOptions {
  settings?: AutoUpdateSettings;
  tenancy?: TenancyMode;
  env?: NodeJS.ProcessEnv;
  /** What installs this server's updates; by default `UPDATER`, read once when the routes are created. */
  updater?: Updater;
  /** The newer release the update check offers; by default the shared release check's cached answer. */
  offer?: (now: Date) => Promise<AutoUpdateOffer | null>;
}
/**
 * Settings → Updates: the owner's switch for automatic patch updates and the start hour of its nightly three-hour
 * window. The install's nightly timer reads both through
 * `gym-app auto-update check`; the app never touches Docker. An install serving several gyms has no timer, so there
 * the switch reads as unavailable and can't be changed. Beside them, the channel the install follows (`UPDATE_CHANNEL`),
 * which only the server's `.env` changes.
 *
 * Where the updater container installs updates (`UPDATER=sidecar`), an owner can also ask it to install the version the
 * update check offers ("Update now") and withdraw that request. The app only stores the request, which the updater reads
 * through the same command and checks against the signed release manifest itself.
 */
export function createAutoUpdateRoutes(options: AutoUpdateRouteOptions = {}): readonly RouteRegistration[] {
  const settings = options.settings ?? createAutoUpdateSettings();
  const env = options.env ?? process.env, updater = options.updater ?? updaterMode(env);
  const offer = options.offer ?? ((now: Date) => offeredUpdate(env, now));
  const available = () => (options.tenancy ?? tenancyMode()) === 'single';
  /** The offer matters only where the updater can act on it, and only to an install with one gym. */
  const present = async (value: AutoUpdateSetting, request: NamedAutoUpdateRequestState, now: Date): Promise<AutoUpdateSettingsResponse> => {
    const running = runningVersion(env).version.trim();
    // A pending request the server already reached is left out until the updater ends it, and so is the result before it,
    // which the settings page would otherwise show as the last request. One that has lapsed is `lapsedRequest` instead,
    // where the updater container installs updates, as on Health: the page says so, lets an owner dismiss it (the same
    // cancel) and offers Update now again.
    const reached = !!request.request && atOrPast(running, request.request.version);
    const lapsed = !reached && !!request.request && requestLapsed(request.request, now), over = reached || lapsed;
    return {
      enabled: value.enabled, available: available(), revision: value.revision, windowStart: value.windowStart, channel: updateChannel(env),
      updater, offer: updater === 'sidecar' && available() ? await offer(now) : null,
      request: over ? null : request.request, lapsedRequest: lapsed && updater === 'sidecar' ? request.request : null,
      lastRequest: over ? null : request.lastRequest, requestRevision: request.revision,
    };
  };
  const owner = (c: Context) => {
    const context = c.get('context');
    if (context.principal.kind !== 'staff' || context.principal.gymId !== context.gym.gymId) throw new AppError('not_found', 'Gym not found');
    return { context, gymId: context.gym.gymId, userId: context.principal.userId };
  };
  /** Answers with the stored switch and the request (the one a change just saved, if any), naming who asked (inside the gym). */
  const answer = async (c: Context, gymId: string, now: Date, request?: AutoUpdateRequestState) => {
    const [value, current] = await Promise.all([settings.get(gymId), request ? settings.name(gymId, request) : settings.namedRequest(gymId)]);
    c.header('Cache-Control', 'no-store');
    return c.json({ data: await present(value, current, now) }, 200);
  };
  const { get, update, request, cancel } = autoUpdateContracts;
  const json = <T>(schema: T) => ({ body: { required: true, content: { 'application/json': { schema } } } });
  return [
    route({ ...get, responses: { 200: { description: 'The automatic patch update switch', content: { 'application/json': { schema: get.response } } } } }, async (c) => {
      const { context, gymId } = owner(c);
      return answer(c, gymId, context.clock.now());
    }),
    route({ ...update, request: json(update.body),
      responses: { 200: { description: 'The saved switch', content: { 'application/json': { schema: update.response } } } },
    }, async (c) => {
      const { context, gymId, userId } = owner(c);
      if (!available()) throw new AppError('conflict', t('health/auto-update:error.multi'));
      const saved = await settings.update({ gymId, actor: { kind: 'user', userId } }, c.req.valid('json'));
      c.header('Cache-Control', 'no-store');
      return c.json({ data: await present(saved, await settings.namedRequest(gymId), context.clock.now()) }, 200);
    }),
    route({ ...request, request: json(request.body),
      responses: { 200: { description: 'The stored request', content: { 'application/json': { schema: request.response } } } },
    }, async (c) => {
      const { context, gymId, userId } = owner(c);
      if (!available()) throw new AppError('conflict', t('health/auto-update:error.multi'));
      if (updater !== 'sidecar') throw new AppError('conflict', t('health/auto-update:error.noUpdater'));
      const body = c.req.valid('json'), now = context.clock.now();
      // Only the version the check offers right now: never one the page made up, an older one or the running one.
      if ((await offer(now))?.version !== body.version) throw new AppError('conflict', t('health/auto-update:error.notOffered'));
      const saved = await settings.requestUpdate({ gymId, actor: { kind: 'user', userId } }, { version: body.version, revision: body.revision });
      return answer(c, gymId, now, saved);
    }),
    route({ ...cancel, request: json(cancel.body),
      responses: { 200: { description: 'The request withdrawn', content: { 'application/json': { schema: cancel.response } } } },
    }, async (c) => {
      const { context, gymId, userId } = owner(c);
      if (!available()) throw new AppError('conflict', t('health/auto-update:error.multi'));
      const saved = await settings.cancelRequest({ gymId, actor: { kind: 'user', userId } }, c.req.valid('json'));
      return answer(c, gymId, context.clock.now(), saved);
    }),
  ];
}
export const routes = createAutoUpdateRoutes();
