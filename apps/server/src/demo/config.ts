// SPDX-License-Identifier: AGPL-3.0-only
import { AppError } from '@plaingym/shared';
import { demoFlavourId } from '@plaingym/shared/contracts';
import { normalizeHostname } from '../core/tenancy.js';
import { defaultFlavourId, demoFlavours } from './seed/flavours/index.js';

export interface DemoConfig {
  enabled: boolean; domain: string; maxSandboxes: number;
  /** The default flavour's ready gyms (`DEMO_POOL_SIZE`). */
  poolSize?: number; idleHours?: number;
  /** The flavours this install runs (`DEMO_FLAVOURS`), the default first. Absent, only the seed's default flavour. */
  flavours?: readonly string[];
  /** Each other flavour's ready gyms (`DEMO_FLAVOUR_POOL_SIZE`). */
  flavourPoolSize?: number;
  stripe?: { testKey: string; webhookSecret: string };
}
/** The flavours an install runs, the default first. */
export const enabledFlavours = (config: Pick<DemoConfig, 'flavours'>): readonly string[] => config.flavours ?? [defaultFlavourId];
/** The flavour a visitor gets when they name none, or one the install doesn't run. */
export const installFlavour = (config: Pick<DemoConfig, 'flavours'>): string => enabledFlavours(config)[0]!;
/** The named flavour when the install runs it, else the install's default. */
export function chosenFlavour(config: Pick<DemoConfig, 'flavours'>, id: string | undefined | null): string {
  return id && enabledFlavours(config).includes(id) ? id : installFlavour(config);
}
/** How many ready gyms a flavour keeps: `DEMO_POOL_SIZE` for the default, `DEMO_FLAVOUR_POOL_SIZE` for each other. */
export function flavourPoolSize(config: Pick<DemoConfig, 'flavours' | 'poolSize' | 'flavourPoolSize'>, flavour: string): number {
  return flavour === installFlavour(config) ? config.poolSize ?? 5 : config.flavourPoolSize ?? 2;
}
/** A flavour's showcase host: `showcase.<domain>` for the default, `showcase-<flavour>.<domain>` for each other. */
export function showcaseHostnameOf(config: Pick<DemoConfig, 'flavours' | 'domain'>, flavour: string): string {
  return flavour === installFlavour(config) ? `showcase.${config.domain}` : `showcase-${flavour}.${config.domain}`;
}
/** The flavour a sandbox was seeded as: the one its settings name, else the seed's default. */
export const sandboxFlavourId = (demo: Pick<SandboxSettings, 'flavour'>): string => demo.flavour ?? defaultFlavourId;
/** The flavour to store on a new sandbox: none for the seed's default, so a default sandbox reads as it always has. */
export const storedFlavour = (flavour: string): string | undefined => flavour === defaultFlavourId ? undefined : flavour;

function parseFlavours(value: string | undefined): readonly string[] | undefined {
  // Compose passes an unset value as empty.
  if (value === undefined || value.trim() === '') return undefined;
  const ids = value.split(',').map(id => id.trim());
  const known = [...demoFlavours.keys()].sort().join(', ');
  for (const id of ids) {
    if (!demoFlavourId.safeParse(id).success || !demoFlavours.has(id)) throw new Error(`Invalid DEMO_FLAVOURS: "${id}" is not a demo flavour. Flavours: ${known}`);
  }
  if (new Set(ids).size !== ids.length) throw new Error('Invalid DEMO_FLAVOURS: a flavour is named twice');
  return ids;
}
/** Run before constructing any payment, email, or upload provider. */
export function demoBootCheck(env: NodeJS.ProcessEnv = process.env): DemoConfig {
  if (env.DEMO_MODE !== undefined && !['true', 'false'].includes(env.DEMO_MODE)) throw new Error('Invalid DEMO_MODE');
  const enabled = env.DEMO_MODE === 'true';
  if (!enabled) return { enabled, domain: '', maxSandboxes: 50 };
  if (env.TENANCY !== 'multi') throw new Error('DEMO_MODE requires TENANCY=multi');
  if (Object.values(env).some((value) => value && /(?:sk|rk|pk)_live_/i.test(value))) throw new Error('Demo mode refuses live Stripe keys');
  const testKey = env.DEMO_STRIPE_TEST_KEY;
  if (testKey && !/^(sk|rk)_test_[A-Za-z0-9]+$/.test(testKey)) throw new Error('DEMO_STRIPE_TEST_KEY requires a Stripe test-mode secret or restricted key');
  if (testKey && !/^whsec_[A-Za-z0-9]+$/.test(env.DEMO_STRIPE_WEBHOOK_SECRET ?? '')) throw new Error('Set DEMO_STRIPE_WEBHOOK_SECRET for the shared test endpoint');
  const domain = normalizeHostname(env.DEMO_DOMAIN ?? '');
  if (!domain || domain !== env.DEMO_DOMAIN || domain.length > 200) throw new Error('Set a valid DEMO_DOMAIN');
  const maxSandboxes = Number(env.DEMO_MAX_SANDBOXES ?? 50);
  if (!Number.isSafeInteger(maxSandboxes) || maxSandboxes < 1 || maxSandboxes > 1000) throw new Error('Invalid DEMO_MAX_SANDBOXES');
  const poolSize = Number(env.DEMO_POOL_SIZE ?? 5), idleHours = Number(env.DEMO_IDLE_HOURS ?? 2);
  const flavours = parseFlavours(env.DEMO_FLAVOURS);
  if (!Number.isSafeInteger(poolSize) || poolSize < 0) throw new Error('Invalid DEMO_POOL_SIZE');
  if (!flavours || flavours.length === 1) {
    if (poolSize > maxSandboxes - 3)
      throw new Error(`Invalid DEMO_POOL_SIZE: leave three slots for the showcase, its replacement and a private copy (DEMO_POOL_SIZE ${poolSize}, DEMO_MAX_SANDBOXES ${maxSandboxes})`);
  }
  const otherPoolSize = Number(env.DEMO_FLAVOUR_POOL_SIZE?.trim() || 2);
  if (!Number.isSafeInteger(otherPoolSize) || otherPoolSize < 0) throw new Error('Invalid DEMO_FLAVOUR_POOL_SIZE');
  if (flavours && flavours.length > 1) {
    // Each flavour keeps its pool and two slots for its showcase and that showcase's replacement; one more is for a private copy.
    const others = flavours.length - 1, pools = poolSize + others * otherPoolSize, showcases = flavours.length * 2, needed = pools + showcases + 1;
    if (needed > maxSandboxes) throw new Error(`Invalid demo capacity: ${flavours.length} flavours need ${needed} sandboxes`
      + ` (pools ${poolSize} + ${others} × ${otherPoolSize} = ${pools}, two per flavour for its showcase and replacement = ${showcases}, one private copy),`
      + ` but DEMO_MAX_SANDBOXES is ${maxSandboxes}. Lower DEMO_POOL_SIZE or DEMO_FLAVOUR_POOL_SIZE, or raise DEMO_MAX_SANDBOXES.`);
  }
  if (!Number.isFinite(idleHours) || idleHours <= 0 || idleHours > 24) throw new Error('Invalid DEMO_IDLE_HOURS');
  return { enabled, domain, maxSandboxes, poolSize, idleHours, ...(flavours ? { flavours, flavourPoolSize: otherPoolSize } : {}),
    ...(testKey ? { stripe: { testKey, webhookSecret: env.DEMO_STRIPE_WEBHOOK_SECRET! } } : {}) };
}
export function requireDemo(config: DemoConfig): void {
  if (!config.enabled) throw new AppError('not_found', 'Not found');
}
export interface SandboxSettings {
  sandbox: true; expiresAt: string; ready: boolean;
  kind?: 'pool' | 'queued' | 'private' | 'showcase' | 'retired';
  /** The demo flavour the gym was seeded as (`seed/flavours/`); absent reads as the default. */
  flavour?: string;
  seededAt?: string; seedStartedAt?: string; promotedAt?: string; allocatedAt?: string; lastActivityAt?: string;
  /** The release whose seed filled the gym (`DemoService.seedRevision` when it was ready). */
  seedRevision?: string;
  replacementFor?: string;
  ticketHash?: string; ticketOrder?: string;
  /** When the ticket lapses: a waiting ticket's moves on with each poll (`pool.ts`), a served one's is its end. */
  ticketExpiresAt?: string;
  /** The end of a waiting ticket's hour, which polls never move its lapse past. */
  ticketEndsAt?: string;
  copy?: { role: 'owner' | 'coach' | 'student'; page: string };
  handoffHash?: string; handoffExpiresAt?: string;
  allocationPending?: boolean;
}
export interface SeedRecovery { gymId: string; demo: SandboxSettings }
export function sandboxSettings(value: unknown): SandboxSettings | null {
  if (!value || typeof value !== 'object') return null;
  const demo = (value as { demo?: unknown }).demo;
  if (!demo || typeof demo !== 'object') return null;
  const item = demo as Partial<SandboxSettings>;
  return item.sandbox === true && typeof item.expiresAt === 'string' && Number.isFinite(Date.parse(item.expiresAt)) && typeof item.ready === 'boolean'
    ? item as SandboxSettings : null;
}
