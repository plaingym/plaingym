// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { createRoute, OpenAPIHono, type RouteConfig, type RouteHandler } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { forGym, forSystem } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { operatorApiPrefix, operatorDocumentContract } from '@plaingym/shared/contracts';
import { clock as systemClock } from '../../core/clock.js';
import type { RequestContext, RequestEnvironment } from '../../core/context.js';
import { errorHandler, respondError } from '../../core/errors.js';
import { clientIp, type ClientIpOptions, type SharedRateLimitStore } from '../../core/rate-limit.js';
import { tenancyMode, type TenancyMode } from '../../core/tenancy.js';
import type { CreateGymInput, CreateGymResult } from '../../cli/gyms.js';
import type { GymDeleteService } from '../settings/gym-delete.js';
import { runningVersion } from '../health/version.js';
import { createOperatorTokenCheck } from './token.js';
import { createOperatorRoutes } from './routes.js';

/** What every operator action may use; the runtime passes them once, so an action never adds an option. */
export interface OperatorServices {
  /** System context, for the `gyms` and `gym_domains` rows an action reads or changes before naming one gym's context. */
  readonly system: typeof forSystem;
  /** One gym's context, for its own rows and the audit row each action writes there. */
  readonly scope: typeof forGym;
  readonly clock: Clock;
  /** `gym-app gyms create`'s service. */
  readonly createGym: (input: CreateGymInput) => Promise<CreateGymResult>;
  /** The staff Settings delete's service: mark `deleting`, wait for jobs, remove uploads, delete rows. */
  readonly gymDelete: GymDeleteService;
  /** Outbound HTTP, never inside a transaction. */
  readonly fetch: typeof fetch;
}
export interface OperatorApiOptions extends Partial<Pick<OperatorServices, 'system' | 'scope' | 'clock' | 'fetch'>>,
  Pick<OperatorServices, 'createGym' | 'gymDelete'> {
  /** Defaults to `TENANCY`. */
  readonly mode?: TenancyMode;
  /** Defaults to `OPERATOR_API_TOKEN`; unset or empty turns the operator API off. */
  readonly token?: string;
  /** The proxy trust the gym app uses, for a request the operator app serves directly. */
  readonly clientIp?: ClientIpOptions;
  /** Defaults to the runtime's shared rate-limit store. */
  readonly rateLimitStore?: SharedRateLimitStore;
}

/** An operator route: like `route()`, without a gym permission; the operator token authorizes every one. */
export interface OperatorRoute {
  /** `METHOD /path`, as the OpenAPI document lists it. */
  readonly id: string;
  mount(app: OpenAPIHono<RequestEnvironment>): void;
}
/** The OpenAPI security scheme every operator route names: the operator token as a bearer token. */
export const operatorSecurityScheme = 'operatorToken';
/** Contract fields spread into a definition hold Zod schemas; `request` and `responses` document the route (as `route()`). */
const contractOnly = new Set(['params', 'query', 'body', 'response', 'contentType']);
export function operatorRoute<const C extends RouteConfig>(definition: C, handler: RouteHandler<C, RequestEnvironment>): OperatorRoute {
  if (!isOperatorPath(definition.path)) throw new Error(`An operator route must be under ${operatorApiPrefix}/`);
  const config = createRoute({ ...definition, security: [{ [operatorSecurityScheme]: [] }] });
  const documented = Object.fromEntries(Object.entries(config).filter(([key]) => !contractOnly.has(key))) as unknown as typeof config;
  return {
    id: `${definition.method.toUpperCase()} ${definition.path}`,
    mount(app) { app.openapi(documented, handler); },
  };
}

export interface OperatorApi {
  /** The operator app, with its own OpenAPI registry: nothing here is listed in the gym API's document. */
  readonly app: OpenAPIHono<RequestEnvironment>;
  /** Every mounted operator route, the document included, in mount order. */
  readonly routes: readonly OperatorRoute[];
  /**
   * For the gym app: answers every request under `/api/operator/` from the operator app, before static assets and
   * tenant resolution, and passes every other request on.
   */
  readonly middleware: MiddlewareHandler<RequestEnvironment>;
}

/** Whether a path is the operator API's: `/api/operator` or under `/api/operator/`. */
export function isOperatorPath(path: string): boolean {
  return path === operatorApiPrefix || path.startsWith(operatorApiPrefix + '/');
}
/** The gym app's request context for a request the middleware hands on; the operator app reads its ID and client address. */
const handedOn = new WeakMap<Request, RequestContext>();

/**
 * The operator API: multi-gym installs only, and only with `OPERATOR_API_TOKEN` set. Otherwise it returns nothing, so
 * no operator path exists and each answers 404 as an unknown path. A configured token shorter than
 * `operatorTokenMinLength` throws, so a multi-gym install with one doesn't start. Operator routes never resolve a gym
 * from the request's hostname: each names its gym in the path.
 */
export function createOperatorApi(options: OperatorApiOptions): OperatorApi | undefined {
  const mode = options.mode ?? tenancyMode(), token = options.token ?? process.env.OPERATOR_API_TOKEN ?? '';
  if (mode !== 'multi' || token === '') return undefined;
  const check = createOperatorTokenCheck({ token, ...(options.clientIp ? { clientIp: options.clientIp } : {}),
    ...(options.rateLimitStore ? { store: options.rateLimitStore } : {}) });
  const services: OperatorServices = { system: options.system ?? forSystem, scope: options.scope ?? forGym,
    clock: options.clock ?? systemClock, fetch: options.fetch ?? globalThis.fetch.bind(globalThis),
    createGym: options.createGym, gymDelete: options.gymDelete };
  const app = new OpenAPIHono<RequestEnvironment>({
    defaultHook: (result, context) => { if (!result.success) return respondError(context, result.error); },
  });
  app.openAPIRegistry.registerComponent('securitySchemes', operatorSecurityScheme, { type: 'http', scheme: 'bearer' });
  app.use('*', async (context, next) => {
    const outer = handedOn.get(context.req.raw);
    const requestId = outer?.requestId ?? randomUUID();
    // No gym: an operator route reads its gym from its path, never from the request's hostname.
    context.set('context', { requestId, principal: { kind: 'anonymous' }, clock: services.clock,
      clientIp: outer?.clientIp ?? clientIp(context, options.clientIp) } as RequestContext);
    await next();
    context.res.headers.set('X-Request-ID', requestId);
    context.res.headers.set('Cache-Control', 'no-store');
  });
  app.onError(errorHandler);
  app.notFound((context) => respondError(context, new AppError('not_found', 'Not found.')));
  app.use('*', check);
  const document = operatorRoute(operatorDocumentContract, (context) => context.json(app.getOpenAPIDocument({
    openapi: '3.0.3', info: { title: 'PlainGym operator API', version: runningVersion().version },
  }), 200));
  const routes = [...createOperatorRoutes(services), document];
  if (new Set(routes.map((entry) => entry.id)).size !== routes.length) throw new Error('Duplicate operator route');
  for (const entry of routes) entry.mount(app);
  return {
    app, routes,
    async middleware(context, next) {
      if (!isOperatorPath(context.req.path)) return next();
      // The gym app has already resolved the client address (proxy trust included), so no server bindings are passed on.
      handedOn.set(context.req.raw, context.get('context'));
      return app.fetch(context.req.raw);
    },
  };
}
