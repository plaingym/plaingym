// SPDX-License-Identifier: AGPL-3.0-only
import { domainToASCII } from 'node:url';
import { and, eq, isNotNull } from 'drizzle-orm';
import { forSystem, gymDomains, gyms, type Transaction } from '@plaingym/db';
import type { MiddlewareHandler } from 'hono';
import { enabledModules } from './modules.js';
import type { RequestEnvironment, GymContext } from './context.js';
export type TenancyMode = 'single' | 'multi';
export function tenancyMode(value = process.env.TENANCY ?? 'single'): TenancyMode {
  if (value !== 'single' && value !== 'multi') throw new Error(`TENANCY must be single or multi (got "${value.slice(0, 40)}")`);
  return value;
}
/** The integrations `GYM_INTEGRATIONS` opens to gym owners: email, SMS, or payments (the Stripe key and bank debits). */
export type IntegrationKind = 'email' | 'sms' | 'payments';
const gymIntegrationsValues: readonly string[] = ['operator', 'gym', 'payments'];
/**
 * Whether gym owners may change the gym's integration of this kind. A single-gym install ignores the setting. On a
 * multi-gym install every kind is the operator's under `GYM_INTEGRATIONS=operator` (the default), `gym` opens every kind,
 * and `payments` opens payments only. An unknown value fails boot, whatever the kind.
 */
export function gymIntegrationsEditable(mode: TenancyMode, env: NodeJS.ProcessEnv, kind: IntegrationKind): boolean {
  if (mode === 'single') return true;
  const value = env.GYM_INTEGRATIONS || 'operator';
  if (!gymIntegrationsValues.includes(value)) throw new Error('Invalid GYM_INTEGRATIONS');
  return value === 'gym' || (value === 'payments' && kind === 'payments');
}
/** A Host authority, never a forwarded header or URL supplied in request data. */
export function normalizeHostname(authority: string): string | null {
  if (!authority || /[\s/@\\?#,%]/.test(authority)) return null;
  const match = /^([^:]+)(?::([0-9]{1,5}))?$/.exec(authority);
  if (!match || (match[2] && Number(match[2]) > 65535)) return null;
  const hostname = domainToASCII(match[1]!.toLowerCase().replace(/\.$/, ''));
  if (!hostname || hostname.length > 253 || hostname.split('.').some((label) =>
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return hostname;
}
/** The gym a hostname names, whatever its status; `defaultHostname` only in multi mode. */
export interface HostnameGym {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly timezone: string;
  readonly websiteEnabled: boolean;
  readonly privateLessonsEnabled: boolean;
  readonly language: string;
  readonly region: string | null;
  readonly languageSwitcher: boolean;
  /** The gym's `default` hostname, never the request's alias; null when the gym has none. */
  readonly defaultHostname?: string | null;
}
/**
 * The gym a normalized hostname names: in single mode the install's one gym whatever the hostname (none when there
 * isn't exactly one), in multi mode the gym holding the hostname in `gym_domains`, once the hostname is verified (an
 * unverified one names no gym until the operator's check proves it reaches this install). Callers decide what a gym that
 * isn't `active` gets; tenant resolution serves only an active one.
 */
export async function gymForHostname(hostname: string, options: { mode: TenancyMode; system?: typeof forSystem }): Promise<HostnameGym | undefined> {
  const system = options.system ?? forSystem;
  const fields = { id: gyms.id, name: gyms.name, status: gyms.status, timezone: gyms.timezone, websiteEnabled: gyms.websiteEnabled,
    privateLessonsEnabled: gyms.privateLessonsEnabled, language: gyms.language, region: gyms.region, languageSwitcher: gyms.languageSwitcher };
  return system(async (tx) => {
    if (options.mode === 'single') {
      const rows = await tx.select(fields).from(gyms).limit(2);
      return rows.length === 1 ? rows[0] : undefined;
    }
    const [row] = await tx.select({ ...fields, kind: gymDomains.kind })
      .from(gymDomains).innerJoin(gyms, eq(gymDomains.gymId, gyms.id))
      .where(and(eq(gymDomains.hostname, hostname), isNotNull(gymDomains.verifiedAt))).limit(1);
    if (!row) return undefined;
    const { kind, ...gym } = row;
    if (kind === 'default') return { ...gym, defaultHostname: hostname };
    const [domain] = await tx.select({ hostname: gymDomains.hostname }).from(gymDomains)
      .where(and(eq(gymDomains.gymId, gym.id), eq(gymDomains.kind, 'default'))).limit(1);
    return { ...gym, defaultHostname: domain?.hostname ?? null };
  });
}
export function createTenantResolver(options: { mode?: TenancyMode; system?: typeof forSystem } = {}): MiddlewareHandler<RequestEnvironment> {
  const mode = options.mode ?? tenancyMode(), system = options.system ?? forSystem;
  return async (context, next) => {
    const hostname = normalizeHostname(context.req.header('host') ?? new URL(context.req.url).host);
    if (!hostname) return context.notFound();
    const gym = await gymForHostname(hostname, { mode, system });
    if (!gym || gym.status !== 'active') return context.notFound();
    const resolved: GymContext = { gymId: gym.id, timezone: gym.timezone, enabledModules: enabledModules(gym),
      language: gym.language, region: gym.region, languageSwitcher: gym.languageSwitcher,
      ...('defaultHostname' in gym ? { defaultHostname: gym.defaultHostname } : {}) };
    context.set('context', { ...context.get('context'), gym: resolved });
    await next();
  };
}
export const resolveGym = createTenantResolver();

/** Snapshot for report budgets: the verified hostnames of active gyms. Call it under a restore-gate lease, never from a report request. */
export async function reportHostnameSnapshot(system: typeof forSystem = forSystem): Promise<ReadonlyMap<string, string>> {
  const rows = await system((tx) => tx.select({ hostname: gymDomains.hostname, gymId: gyms.id }).from(gymDomains)
    .innerJoin(gyms, eq(gymDomains.gymId, gyms.id)).where(and(eq(gyms.status, 'active'), isNotNull(gymDomains.verifiedAt))));
  return new Map(rows.map((row) => [row.hostname, row.gymId]));
}

/** Active gyms for per-gym scheduled jobs. */
export async function listGyms(system: typeof forSystem = forSystem): Promise<readonly { gymId: string; timezone: string }[]> {
  const rows = await system((tx) => tx.select({ id: gyms.id, timezone: gyms.timezone }).from(gyms).where(eq(gyms.status, 'active')));
  return rows.map((row) => ({ gymId: row.id, timezone: row.timezone }));
}
/** The install's one gym in `single` mode, for the CLI. */
export async function singleGymId(system: typeof forSystem = forSystem): Promise<string> {
  const rows = await system((tx) => tx.select({ id: gyms.id }).from(gyms).limit(2));
  if (rows.length !== 1) throw new Error('Expected exactly one gym in this install');
  return rows[0]!.id;
}
/** A gym's default hostname from `gym_domains`, for links sent outside a request (multi mode). */
export async function defaultHostname(gymId: string, system: typeof forSystem = forSystem): Promise<string | null> {
  const [row] = await system((tx) => tx.select({ hostname: gymDomains.hostname }).from(gymDomains)
    .where(and(eq(gymDomains.gymId, gymId), eq(gymDomains.kind, 'default'))).limit(1));
  return row?.hostname ?? null;
}
/**
 * A gym's language and country, read inside its own `forGym` transaction: what a job needs for `personLocale` when it
 * addresses a person, since a job has no request's gym context. A missing row reads as English with no country.
 */
export async function gymLocaleIn(tx: Transaction, gymId: string): Promise<Pick<GymContext, 'language' | 'region'>> {
  const [row] = await tx.select({ language: gyms.language, region: gyms.region }).from(gyms).where(eq(gyms.id, gymId)).limit(1);
  return row ?? { language: 'en', region: null };
}
