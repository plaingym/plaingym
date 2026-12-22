// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { and, asc, eq, gt, inArray, or } from 'drizzle-orm';
import { forGym, forSystem, gyms, gymDomains, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { localDate } from '@plaingym/shared/time';
import { demoCopyRequest, idSchema, type DemoRole } from '@plaingym/shared/contracts';
import type { DemoService } from './service.js';
import { logError, logWarn } from '../core/log.js';
import { gymsWithLiveJobs } from '../infra/jobs/postgres.js';
import { chosenFlavour, enabledFlavours, flavourPoolSize, installFlavour, requireDemo, sandboxFlavourId, sandboxSettings, showcaseHostnameOf,
  storedFlavour, type DemoConfig, type SandboxSettings, type SeedRecovery } from './config.js';
import { demoText } from './queries.js';
import { topUpBoardCheckIns } from './seed/displays.js';
import { topUpBirthday } from './seed/member-notes.js';
import { defaultFlavourId, demoFlavours } from './seed/flavours/index.js';

const day = 86_400_000;
/** A waiting ticket that nobody polls for this long lapses and frees its place in line. */
export const ticketLapseMs = 300_000;
/** A poll moves a waiting ticket's lapse this far past the lapse period, so the row is written at most once a minute. */
const ticketKeepStepMs = 60_000;
/** A waiting ticket ends this long after it was issued, polled or not. */
export const ticketLifetimeMs = 3_600_000;
/** How long a served copy's handoff token opens it. */
const handoffWindowMs = 600_000;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
type Gym = typeof gyms.$inferSelect;
const settingsOf = (gym: Gym) => gym.settings as Record<string, unknown>;
const queueOrder = (gym: Gym) => sandboxSettings(gym.settings)?.ticketOrder ?? `${gym.createdAt.toISOString()}:${gym.id}`;
/** Reservations, ready claims and bearer consumption commit under row locks. No seed holds a transaction. */
export function createDemoPool(options: {
  config: DemoConfig; service: DemoService; key: Buffer; clock: Clock;
  scope?: typeof forGym; system?: typeof forSystem;
  /**
   * Brings a waiting gym's sample check-ins into the current week and its sample birthday to today; the demo's leaderboard
   * and birthday top-ups by default.
   */
  topUp?: (gymId: string) => Promise<void>;
}) {
  const scope = options.scope ?? forGym, system = options.system ?? forSystem;
  const topUp = options.topUp ?? (async (gymId: string) => {
    await topUpBoardCheckIns(gymId, { scope, clock: options.clock });
    await topUpBirthday(gymId, { scope, clock: options.clock });
  });
  /** Runs just before a waiting gym is first shown: it may have been seeded last week. A failure costs only those check-ins. */
  async function freshen(gymId: string) {
    try { await topUp(gymId); }
    catch (error) { logError('demo.top_up_failed', { gymId }, error); }
  }
  /** Each flavour keeps its own pool and showcase; a ticket, a ready gym and a showcase only ever pair within one flavour. */
  const flavours = enabledFlavours(options.config), defaultFlavour = installFlavour(options.config);
  const showcaseHostname = showcaseHostnameOf(options.config, defaultFlavour);
  /** Each flavour's showcase host, and the flavour it shows. */
  const showcaseHostnames: ReadonlyMap<string, string> = new Map(flavours.map(flavour => [showcaseHostnameOf(options.config, flavour), flavour]));
  const flavourOf = (gym: Pick<Gym, 'settings'>) => sandboxFlavourId(sandboxSettings(gym.settings) ?? {});
  /** The flavour a gym's name says, for a gym reserved before its flavour was stored; the seed's default when none has that name. */
  const flavourNamed = (name: string) => [...demoFlavours.values()].find(flavour => flavour.gymName === name)?.id ?? defaultFlavourId;
  let wake: () => Promise<void> = async () => {};
  let checkpoint: (recovery: SeedRecovery) => Promise<void> = async () => {};
  let recoveryFor: (ticketHash: string) => Promise<SeedRecovery | undefined> = async () => undefined;
  /** Set when the process shuts down: a running refill finishes its current step and then returns. */
  let stopped = false;
  /** Starts a refill now. A failure never fails the caller: the scheduled refill does the same work. */
  async function nudge() {
    try { await wake(); }
    catch (error) { logError('demo.wake_failed', {}, error); }
  }
  const pendingTicket = (ticket: string, position = 1) => ({ pending: true as const, ticket, position, retryAfterSeconds: 2 as const });
  /** For a request whose ticket is already stored on a gym: if building the answer fails, the visitor still gets the ticket. */
  async function answer<T>(ticket: string, gymId: string, build: () => Promise<T>) {
    try { return await build(); }
    catch (error) { logError('demo.copy_answer_failed', { gymId }, error); return pendingTicket(ticket); }
  }
  const all = () => system(tx => tx.select().from(gyms).orderBy(asc(gyms.createdAt), asc(gyms.id)));
  /** The address each of these gyms is on. */
  const hostnamesOf = async (gymIds: string[]): Promise<ReadonlyMap<string, string>> => new Map(gymIds.length
    ? (await system(tx => tx.select({ gymId: gymDomains.gymId, hostname: gymDomains.hostname }).from(gymDomains)
      .where(and(inArray(gymDomains.gymId, gymIds), eq(gymDomains.kind, 'default'))))).map(row => [row.gymId, row.hostname])
    : []);
  const copyToken = (ticket: string) => createHmac('sha256', options.key).update('demo-copy-v1:' + ticket).digest('base64url');
  const idleExpiry = (now: Date) => new Date(now.getTime() + (options.config.idleHours ?? 2) * 3_600_000).toISOString();
  /** A ready gym another release seeded (or one from before gyms recorded it): it lacks what this release's seed adds. */
  const outdated = (gym: Gym) => {
    const demo = sandboxSettings(gym.settings), revision = options.service.seedRevision;
    return revision !== undefined && !!demo?.ready && demo.seedRevision !== revision;
  };
  async function update(gymId: string, change: (demo: SandboxSettings, gym: Gym) => SandboxSettings, action = 'demo.lifecycle_updated') {
    return scope(gymId, async tx => {
      const [gym] = await tx.select().from(gyms).where(eq(gyms.id, gymId)).for('update');
      const demo = sandboxSettings(gym?.settings);
      if (!gym || !demo) throw new AppError('not_found', 'Not found');
      const next = change(demo, gym);
      if (next === demo) return demo;
      await tx.update(gyms).set({ settings: { ...settingsOf(gym), demo: next }, revision: gym.revision + 1, updatedAt: options.clock.now() }).where(eq(gyms.id, gymId));
      await writeAudit(tx, { gymId, actorKind: 'system', action, targetType: 'gym', targetId: gymId, occurredAt: options.clock.now() });
      return next;
    });
  }
  /** Retires a pool gym, an unseeded ticket or a showcase now; the expiry pass deletes it. A showcase gives up its host in the same step. */
  async function retire(gymId: string, now: Date): Promise<boolean> {
    const [gym] = await system(tx => tx.select().from(gyms).where(eq(gyms.id, gymId)));
    if (sandboxSettings(gym?.settings)?.kind !== 'showcase') {
      let retired = false;
      await update(gymId, demo => {
        if (demo.allocationPending || !(demo.kind === 'pool' || (demo.kind === 'queued' && !demo.ready))) return demo;
        retired = true;
        return { ...demo, kind: 'retired', expiresAt: now.toISOString() };
      });
      return retired;
    }
    return system(async tx => {
      const [old] = await tx.select().from(gyms).where(eq(gyms.id, gymId)).for('update');
      const demo = sandboxSettings(old?.settings);
      if (!old || demo?.kind !== 'showcase') return false;
      await tx.update(gymDomains).set({ hostname: `retired-${old.id}.${options.config.domain}` }).where(and(eq(gymDomains.gymId, old.id), eq(gymDomains.kind, 'default')));
      await tx.update(gyms).set({ settings: { ...settingsOf(old), demo: { ...demo, kind: 'retired', expiresAt: now.toISOString() } } }).where(eq(gyms.id, old.id));
      return true;
    });
  }
  /**
   * Makes a ready pool gym its flavour's showcase on the flavour's host, retiring the showcase it replaces in the same
   * transaction, so the host is never left without a showcase. A showcase of another flavour still on the host (the
   * install's default flavour changed) is retired in that step too.
   */
  async function promote(next: Gym, showcase: Gym | undefined, hostname: string, now: Date): Promise<boolean> {
    // Before the swap: from then on the gym is the showcase, which nothing writes.
    await freshen(next.id);
    return system(async tx => {
      const [holder] = await tx.select({ gymId: gymDomains.gymId }).from(gymDomains).where(eq(gymDomains.hostname, hostname));
      const ids = [...new Set([next.id, ...(showcase ? [showcase.id] : []), ...(holder ? [holder.gymId] : [])])];
      const locked = await tx.select().from(gyms).where(inArray(gyms.id, ids)).orderBy(asc(gyms.id)).for('update');
      const candidate = locked.find(gym => gym.id === next.id);
      const flavour = showcaseHostnames.get(hostname);
      if (!candidate || candidate.status !== 'active' || sandboxSettings(candidate.settings)?.kind !== 'pool'
        || !sandboxSettings(candidate.settings)?.ready || flavourOf(candidate) !== flavour) return false;
      if (showcase && !locked.some(gym => gym.id === showcase.id)) return false;
      const replaced = locked.filter(gym => gym.id !== next.id && (gym.id === showcase?.id || gym.id === holder?.gymId));
      // Only showcases give up a host here; anything else holding it stops the swap.
      if (replaced.some(gym => sandboxSettings(gym.settings)?.kind !== 'showcase')) return false;
      for (const old of replaced) {
        await tx.update(gymDomains).set({ hostname: `retired-${old.id}.${options.config.domain}` }).where(and(eq(gymDomains.gymId, old.id), eq(gymDomains.kind, 'default')));
        await tx.update(gyms).set({ settings: { ...settingsOf(old), demo: { ...sandboxSettings(old.settings)!, kind: 'retired', expiresAt: now.toISOString() } } }).where(eq(gyms.id, old.id));
      }
      await tx.update(gymDomains).set({ hostname }).where(and(eq(gymDomains.gymId, next.id), eq(gymDomains.kind, 'default')));
      await tx.update(gyms).set({ settings: { ...settingsOf(candidate), demo: { ...sandboxSettings(candidate.settings)!, kind: 'showcase', promotedAt: now.toISOString(), expiresAt: new Date(now.getTime() + day).toISOString() } } }).where(eq(gyms.id, next.id));
      return true;
    });
  }
  const shownSince = (gym: Pick<Gym, 'settings' | 'createdAt'>) =>
    new Date(sandboxSettings(gym.settings)!.promotedAt ?? sandboxSettings(gym.settings)!.seededAt ?? gym.createdAt);
  /** The showcase of another flavour that a change of the install's default leaves on the new default's host, if any. */
  async function leftOnDefaultHost(tx: Transaction) {
    const [gym] = await tx.select({ id: gyms.id, settings: gyms.settings, createdAt: gyms.createdAt }).from(gyms)
      .innerJoin(gymDomains, eq(gymDomains.gymId, gyms.id)).where(eq(gymDomains.hostname, showcaseHostname));
    return gym && sandboxSettings(gym.settings)?.kind === 'showcase' && flavourOf(gym) !== defaultFlavour ? gym : undefined;
  }
  let parkedReportedAt = 0;
  /** A showcase still waiting there a day after it was put there isn't being replaced: logged, at most once an hour. */
  function reportParked(gym: Pick<Gym, 'id' | 'settings' | 'createdAt'>, now: Date) {
    const age = now.getTime() - shownSince(gym).getTime();
    if (age < day || now.getTime() - parkedReportedAt < 3_600_000) return;
    parkedReportedAt = now.getTime();
    logWarn('demo.showcase_parked', { gymId: gym.id, flavour: flavourOf(gym), ageHours: Math.floor(age / 3_600_000) });
  }
  async function completed(gym: Gym, ticket: string) {
    const demo = sandboxSettings(gym?.settings);
    if (!gym || !demo || demo.ticketHash !== hash(ticket) || !demo.ready || demo.kind !== 'private'
      || Date.parse(demo.expiresAt) <= options.clock.now().getTime()) throw new AppError('not_found', 'Not found');
    const gymId = gym.id;
    const [domain] = await system(tx => tx.select().from(gymDomains).where(and(eq(gymDomains.gymId, gymId), eq(gymDomains.kind, 'default'))));
    if (!domain) throw new AppError('not_found', 'Not found');
    return { gymId, origin: `https://${domain.hostname}`, expiresAt: demo.expiresAt,
      kioskToken: options.service.kioskTokenFor(gymId), handoffToken: copyToken(ticket), flavour: sandboxFlavourId(demo) };
  }
  function assigned(demo: SandboxSettings, ticketHash: string, input: { role: DemoRole; page: string }, now: Date): SandboxSettings {
    return { ...demo, kind: 'private', allocatedAt: now.toISOString(), lastActivityAt: now.toISOString(), expiresAt: idleExpiry(now),
      ticketHash, ticketExpiresAt: new Date(now.getTime() + 3_600_000).toISOString(), copy: input,
      handoffExpiresAt: new Date(now.getTime() + handoffWindowMs).toISOString() };
  }
  const liveTicket = (demo: SandboxSettings | null, now: Date) => Boolean(demo?.kind === 'queued' && demo.ticketHash && demo.copy
    && demo.ticketExpiresAt && Date.parse(demo.ticketExpiresAt) > now.getTime());
  /** A ready gym given back to the pool: it keeps its seed and none of a ticket's fields. */
  function unticketedPool(demo: SandboxSettings): SandboxSettings {
    const next: SandboxSettings = { ...demo, kind: 'pool' };
    delete next.allocationPending; delete next.ticketHash; delete next.ticketExpiresAt; delete next.ticketEndsAt; delete next.ticketOrder;
    delete next.copy; delete next.handoffHash; delete next.handoffExpiresAt;
    return next;
  }
  const ticketRow = async (ticket: string) => (await system(tx => tx.select().from(gyms)
    .where(eq(demoText('ticketHash'), hash(ticket))).limit(1)))[0];
  async function finishAllocation(gym: Gym) {
    await freshen(gym.id);
    const completed = await update(gym.id, demo => {
      if (!demo.allocationPending || demo.kind !== 'queued' || !demo.ready || !demo.ticketHash || !demo.copy) return demo;
      if (!liveTicket(demo, options.clock.now())) return demo;
      const next = assigned(demo, demo.ticketHash, demo.copy, options.clock.now());
      // A served ticket no longer lapses unpolled: it answers with its copy until the ticket's hour ends, and for at
      // least the handoff window, so a ticket served just before its end can still open its copy.
      const now = options.clock.now().getTime();
      next.ticketExpiresAt = new Date(Math.max(Date.parse(demo.ticketEndsAt ?? demo.ticketExpiresAt!), now + handoffWindowMs)).toISOString();
      delete next.allocationPending; delete next.ticketEndsAt;
      return next;
    }, 'demo.allocated');
    gym.settings = { ...settingsOf(gym), demo: completed };
  }
  /**
   * Gives a new visitor's unfinished claim back to the pool: they get an error and no ticket, so nobody could open the
   * copy. A claim whose transition did commit is left alone and returned: that copy is the visitor's. If this fails too,
   * refill finishes the claim.
   */
  async function release(gymId: string, ticketHash: string): Promise<SandboxSettings | undefined> {
    try {
      const demo = await update(gymId, demo => {
        if (!demo.allocationPending || demo.kind !== 'queued' || demo.ticketHash !== ticketHash) return demo;
        return unticketedPool(demo);
      }, 'demo.allocation_released');
      return demo.kind === 'private' && demo.ticketHash === ticketHash ? demo : undefined;
    } catch (error) { logError('demo.release_failed', { gymId }, error); return undefined; }
  }
  /** A queued reservation with no ticket on it: nobody can open it, and refill never seeds it. */
  const unticketed = (demo: SandboxSettings | null) => demo?.kind === 'queued' && !demo.ticketHash;
  /** Looks again under the row lock, so a reservation that has a ticket by now is left alone. */
  const retireUnticketed = (gymId: string, now: Date) => update(gymId, demo => unticketed(demo)
    ? { ...demo, kind: 'retired', expiresAt: now.toISOString() } : demo);
  /** A pool gym that was never finished. Only refill seeds, one job at a time, so a seed it finds started was interrupted. */
  const unready = (demo: SandboxSettings) => demo.kind === 'pool' && !demo.ready;
  const gone = (error: unknown) => error instanceof AppError && error.code === 'not_found';
  const copyUnavailable = () => new AppError('unavailable', 'Demo copy unavailable');
  /**
   * For a request whose ticket store failed. True when the ticket is stored all the same (only the answer was lost): on the
   * reservation, or on a ready gym it has moved to since. Otherwise the empty reservation is deleted, which frees its slot;
   * if that fails too, refill does it.
   */
  async function storedAfterAll(gymId: string, ticket: string): Promise<boolean> {
    try {
      // First, so that a store still committing is waited for. A reservation refill has deleted already leaves nothing
      // to release.
      const demo = await retireUnticketed(gymId, options.clock.now())
        .catch((error: unknown) => { if (gone(error)) return undefined; throw error; });
      if (demo?.ticketHash === hash(ticket) || await ticketRow(ticket)) return true;
      if (demo?.kind === 'retired') await options.service.expire(gymId);
    } catch (error) { logError('demo.release_failed', { gymId }, error); }
    return false;
  }
  /** All allocators lock the same pool/queue rows in ID order, and select tickets in arrival order.
   * `exclude` names gyms with live jobs: refill must not claim them or jump an older ticket blocked by one.
   * Only system lifecycle metadata moves between gyms; seeded gym-owned data never moves.
   * Each flavour is its own line: a ticket takes only a ready gym of its own flavour, and waits only behind its flavour's older tickets.
   */
  async function allocateReady(visitor?: { ticket: string; input: { role: DemoRole; page: string }; flavour: string },
    exclude?: ReadonlySet<string>) {
    const allocated = await system(async tx => {
      const locked = await tx.select().from(gyms).where(inArray(demoText('kind'), ['pool', 'queued']))
        .orderBy(asc(gyms.id)).for('update');
      const now = options.clock.now(), changes: Gym[] = [];
      const waiting = locked.filter(row => row.status === 'active' && liveTicket(sandboxSettings(row.settings), now)
        && !sandboxSettings(row.settings)?.allocationPending)
        .sort((a, b) => queueOrder(a).localeCompare(queueOrder(b)));
      const ready = locked.filter(row => {
        const demo = sandboxSettings(row.settings);
        return row.status === 'active' && !exclude?.has(row.id) && demo?.ready && demo.kind === 'pool'
          && Date.parse(demo.expiresAt) > now.getTime();
      // Visitors get this release's sample data first; outdated gyms serve only while no current one is ready.
      }).sort((a, b) => Number(outdated(a)) - Number(outdated(b)) || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
      // While another flavour's showcase is on the default's host, one of the default's ready gyms is kept to take it over.
      const spare = ready.findIndex(row => !outdated(row) && flavourOf(row) === defaultFlavour);
      const keptBack = spare >= 0 && Boolean(await leftOnDefaultHost(tx));
      if (keptBack) ready.splice(spare, 1);
      async function save(row: Gym, demo: SandboxSettings) {
        const [saved] = await tx.update(gyms).set({ settings: { ...settingsOf(row), demo }, revision: row.revision + 1, updatedAt: now })
          .where(eq(gyms.id, row.id)).returning();
        Object.assign(row, saved!);
      }
      // The flavours with an older ticket left waiting: a newer ticket of the same flavour would jump it.
      const blocked = new Set<string>();
      for (const reservation of waiting) {
        const flavour = flavourOf(reservation);
        if (blocked.has(flavour)) continue;
        // A busy older ticket keeps its place: serving a newer ticket would jump the queue.
        if (exclude?.has(reservation.id)) { blocked.add(flavour); continue; }
        const index = ready.findIndex(row => flavourOf(row) === flavour);
        const candidate = (index >= 0 ? ready.splice(index, 1)[0] : undefined)
          ?? (sandboxSettings(reservation.settings)?.ready ? reservation : undefined);
        if (!candidate) { blocked.add(flavour); continue; }
        const ticket = sandboxSettings(reservation.settings)!;
        if (candidate.id !== reservation.id) await save(reservation, unticketedPool(ticket));
        const demo = { ...sandboxSettings(candidate.settings)!, kind: 'queued' as const, allocationPending: true,
          ticketHash: ticket.ticketHash!, ticketExpiresAt: ticket.ticketExpiresAt!, ticketOrder: ticket.ticketOrder ?? queueOrder(reservation),
          ...(ticket.ticketEndsAt ? { ticketEndsAt: ticket.ticketEndsAt } : {}), copy: ticket.copy!, handoffHash: ticket.handoffHash! };
        await save(candidate, demo);
        changes.push(candidate);
      }
      let own: Gym | undefined;
      // A new arrival can only take a remaining pool gym after every older live ticket of its flavour was served.
      if (visitor && !blocked.has(visitor.flavour)) {
        const candidate = ready.find(row => sandboxSettings(row.settings)?.kind === 'pool' && flavourOf(row) === visitor.flavour);
        if (candidate) {
          const demo = { ...sandboxSettings(candidate.settings)!, kind: 'queued' as const, allocationPending: true,
            ticketHash: hash(visitor.ticket), ticketExpiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
            copy: visitor.input, handoffHash: hash(copyToken(visitor.ticket)) };
          await save(candidate, demo); changes.push(candidate); own = candidate;
        }
      }
      return { changes, own, keptBack };
    });
    // A durable claim stays inaccessible until its gym-scoped private transition and audit commit together.
    // If this process ends here, refill finishes the claim instead of allocating that ticket a second time.
    // Finish the other committed claims even when the visitor's own claim fails, then surface that own error.
    try {
      if (allocated.own) await finishAllocation(allocated.own);
    } catch (error) {
      const own = allocated.own!, finished = await release(own.id, hash(visitor!.ticket));
      if (!finished) throw error;
      own.settings = { ...settingsOf(own), demo: finished };
      logError('demo.allocation_failed', { gymId: own.id }, error);
    } finally {
      for (const gym of allocated.changes) {
        if (gym === allocated.own) continue;
        try { await finishAllocation(gym); }
        catch (error) { logError('demo.allocation_failed', { gymId: gym.id }, error); }
      }
    }
    return { gym: allocated.own, count: allocated.changes.length, keptBack: allocated.keptBack };
  }
  /**
   * A ticket still waiting for its copy: on a queued reservation or claim, or on one a seed recovery retired, whose
   * replacement takes the ticket over. Tickets issued before they had an end keep their hour and are never moved.
   */
  const waitingTicket = (demo: SandboxSettings) => (demo.kind === 'queued' || demo.kind === 'retired')
    && Boolean(demo.ticketHash && demo.ticketExpiresAt && demo.ticketEndsAt);
  /**
   * A poll keeps a waiting ticket's place: its lapse moves past the lapse period from now, but never past the end of the
   * ticket's hour. A ticket nobody polls lapses, and refill frees its reservation. The gym's revision is left alone:
   * this is the queue's own bookkeeping, and a seed running on the reservation revises the gym itself.
   */
  async function keepPlace(gymId: string, ticketHash: string) {
    await scope(gymId, async tx => {
      const [gym] = await tx.select().from(gyms).where(eq(gyms.id, gymId)).for('update');
      const demo = sandboxSettings(gym?.settings), now = options.clock.now();
      if (!gym || !demo || demo.ticketHash !== ticketHash || !waitingTicket(demo)) return;
      const lapses = Date.parse(demo.ticketExpiresAt!), ends = Date.parse(demo.ticketEndsAt!);
      if (lapses <= now.getTime() || lapses - now.getTime() >= ticketLapseMs || lapses >= ends) return;
      const ticketExpiresAt = new Date(Math.min(now.getTime() + ticketLapseMs + ticketKeepStepMs, ends)).toISOString();
      await tx.update(gyms).set({ settings: { ...settingsOf(gym), demo: { ...demo, ticketExpiresAt } }, updatedAt: now }).where(eq(gyms.id, gymId));
      await writeAudit(tx, { gymId, actorKind: 'system', action: 'demo.ticket_kept', targetType: 'gym', targetId: gymId, occurredAt: now });
    });
  }
  async function progress(ticket: string) {
    requireDemo(options.config);
    const now = options.clock.now().getTime();
    let row = await ticketRow(ticket);
    if (!row) {
      // A pending recovery keeps the ticket until its end: the payload's lapse is a snapshot that these polls never move
      // on, and the replacement starts a fresh lapse (`recoverSeed`).
      const recovery = await recoveryFor(hash(ticket));
      if (recovery?.demo.ticketExpiresAt && Date.parse(recovery.demo.ticketEndsAt ?? recovery.demo.ticketExpiresAt) > now) return pendingTicket(ticket);
      // Recovery may have created the new reservation and finished its job between the two reads.
      row = await ticketRow(ticket);
    }
    const demo = sandboxSettings(row?.settings);
    if (!row || !demo || !demo.ticketExpiresAt || Date.parse(demo.ticketExpiresAt) <= now) throw new AppError('not_found', 'Not found');
    if (demo.ready && demo.kind === 'private') return completed(row, ticket);
    if (waitingTicket(demo) && Date.parse(demo.ticketExpiresAt) - now < ticketLapseMs && Date.parse(demo.ticketExpiresAt) < Date.parse(demo.ticketEndsAt!)) {
      // A failed write doesn't fail the poll: the ticket is still live, and the next poll tries again.
      try { await keepPlace(row.id, demo.ticketHash!); }
      catch (error) { logError('demo.ticket_keep_failed', { gymId: row.id }, error); }
    }
    const waiting = await system(tx => tx.select({ id: gyms.id, createdAt: gyms.createdAt, order: demoText('ticketOrder'),
      ready: demoText('ready'), started: demoText('seedStartedAt'), flavour: demoText('flavour'),
      allocationPending: demoText('allocationPending') }).from(gyms)
      .where(and(eq(gyms.status, 'active'), gt(demoText('expiresAt'), new Date(now).toISOString()), or(
        and(eq(demoText('kind'), 'queued'), gt(demoText('ticketExpiresAt'), new Date(now).toISOString())),
        and(eq(demoText('kind'), 'pool'), eq(demoText('ready'), 'false')))))
      .orderBy(asc(gyms.createdAt), asc(gyms.id)));
    waiting.sort((a, b) => (a.order ?? `${a.createdAt.toISOString()}:${a.id}`).localeCompare(b.order ?? `${b.createdAt.toISOString()}:${b.id}`));
    if (!waiting.some(gym => gym.started && gym.ready === 'false')) await nudge();
    // The place in line counts only the ticket's own flavour and excludes claims already being finalized.
    const line = waiting.filter(gym => gym.allocationPending !== 'true'
      && sandboxFlavourId({ flavour: gym.flavour ?? undefined }) === flavourOf(row));
    return pendingTicket(ticket, Math.max(1, line.findIndex(gym => gym.id === row.id) + 1));
  }
  async function recoverSeed(payload: unknown) {
    requireDemo(options.config);
    const input = payload as Partial<SeedRecovery> | null;
    const gymId = idSchema.parse(input?.gymId), demo = sandboxSettings({ demo: input?.demo });
    if (!demo || demo.ready || !demo.seedStartedAt || !['queued', 'pool'].includes(demo.kind ?? '')) throw new Error('Invalid seed recovery');
    const rows = await all(), previous = rows.find(gym => gym.id === gymId);
    let recoveryDemo = demo;
    if (previous) {
      let recoverable = false;
      await update(gymId, current => {
        if (current.ready || !['queued', 'pool', 'retired'].includes(current.kind ?? '')) return current;
        recoverable = true;
        // A ready pool gym may have already taken this reservation's ticket. Never revive the old payload's bearer.
        // A retried recovery finds the gym it retired: keep the payload's kind and expiry, not the retirement time.
        recoveryDemo = current.kind === 'retired' ? { ...current, kind: demo.kind!, expiresAt: demo.expiresAt } : current;
        return { ...current, kind: 'retired', expiresAt: options.clock.now().toISOString() };
      });
      if (!recoverable) return;
      // The retired row still owns its ticket until deletion commits. The checkpoint retries this recovery.
      if (await options.service.expire(gymId) !== 'removed')
        throw new AppError('unavailable', 'Demo seed cleanup is pending');
    }
    const now = options.clock.now().getTime();
    // A gym still here holds its ticket's current lapse. Once it is gone, the payload's lapse is a snapshot the visitor's
    // polls never moved on (`progress` answers them from this job), so a waiting ticket lives until its end.
    const lapses = !previous && recoveryDemo.ticketHash && recoveryDemo.ticketEndsAt ? recoveryDemo.ticketEndsAt
      : recoveryDemo.ticketExpiresAt ?? recoveryDemo.expiresAt;
    if (Date.parse(lapses) <= now) return;
    // The durable job keeps the ticket across deletion and bootstrap; reserve is idempotent for this recovery.
    if (recoveryDemo.ticketHash && rows.some(gym => gym.id !== gymId && sandboxSettings(gym.settings)?.ticketHash === recoveryDemo.ticketHash)) return;
    // The replacement starts a fresh lapse, never past the ticket's end: a visitor who left lets it lapse again.
    const replacement = recoveryDemo.ticketHash && recoveryDemo.ticketEndsAt ? { ...recoveryDemo,
      ticketExpiresAt: new Date(Math.min(now + ticketLapseMs, Date.parse(recoveryDemo.ticketEndsAt))).toISOString() } : recoveryDemo;
    await options.service.reserve(recoveryDemo.kind, { gymId, demo: replacement });
  }
  /** Each running flavour's showcase address, for the flavours whose showcase is ready on its own host. */
  async function showcases(): Promise<ReadonlyMap<string, string>> {
    // The active showcase remains available past its replacement deadline until the swap commits.
    const rows = await system(tx => tx.select({ id: gyms.id, settings: gyms.settings, hostname: gymDomains.hostname }).from(gyms)
      .innerJoin(gymDomains, and(eq(gymDomains.gymId, gyms.id), eq(gymDomains.kind, 'default')))
      .where(and(eq(gyms.status, 'active'), eq(demoText('kind'), 'showcase'), eq(demoText('ready'), 'true')))
      .orderBy(asc(gyms.createdAt), asc(gyms.id)));
    const found = new Map<string, string>();
    for (const row of rows) {
      // Only a gym of the flavour, on that flavour's own host: a showcase never serves another flavour's gym.
      const flavour = showcaseHostnames.get(row.hostname);
      if (flavour && flavour === flavourOf(row) && !found.has(flavour))
        found.set(flavour, `https://${row.hostname}/demo#kioskToken=${options.service.kioskTokenFor(row.id)}`);
    }
    return found;
  }
  return {
    showcaseHostname, showcaseHostnames, flavours, defaultFlavour, progress, recoverSeed,
    setWake(callback: () => Promise<void>) { wake = callback; },
    /**
     * Called when the process shuts down, before the job worker is stopped. A running refill returns after the seed or
     * cleanup step under way, instead of seeding the rest of the pool first; its job hands the rest to another process
     * (`demo.jobs.ts`), or the next process's refill carries on.
     */
    stop() { stopped = true; },
    isStopped() { return stopped; },
    setRecoveryCheckpoint(callback: (recovery: SeedRecovery) => Promise<void>) { checkpoint = callback; },
    setRecoveryLookup(callback: (ticketHash: string) => Promise<SeedRecovery | undefined>) { recoveryFor = callback; },
    /** The flavour's showcase address (the install's default flavour without one), or none while it is starting. */
    async showcase(flavour = defaultFlavour) {
      return (await showcases()).get(flavour);
    },
    showcases,
    /**
     * The flavour of a copy asked for on this host without naming one, if it is a showcase host: that of the showcase on
     * screen there while the install runs it (another than the host's own only while the default changes), else the host's.
     */
    async copyFlavourAt(hostname: string): Promise<string | undefined> {
      const hostFlavour = showcaseHostnames.get(hostname);
      if (!hostFlavour) return undefined;
      const [gym] = await system(tx => tx.select({ settings: gyms.settings }).from(gyms)
        .innerJoin(gymDomains, eq(gymDomains.gymId, gyms.id)).where(eq(gymDomains.hostname, hostname)));
      const demo = sandboxSettings(gym?.settings);
      return demo?.kind === 'showcase' && flavours.includes(sandboxFlavourId(demo)) ? sandboxFlavourId(demo) : hostFlavour;
    },
    /** A private copy of the named flavour, else of the showcase it was asked from (`hostFlavour`), else of the default.
     * A flavour the install doesn't run gets the default, as a link naming one does. */
    async request(body: unknown, hostFlavour?: string) {
      requireDemo(options.config);
      const parsed = demoCopyRequest.parse(body), ticket = randomBytes(32).toString('base64url'), now = options.clock.now();
      const input = { role: parsed.role, page: parsed.page }, flavour = chosenFlavour(options.config, parsed.flavour ?? hostFlavour);
      const { gym, keptBack } = await allocateReady({ ticket, input, flavour });
      if (gym) { await nudge(); return answer(ticket, gym.id, () => completed(gym, ticket)); }
      let reservation;
      try { reservation = await options.service.reserve('queued', undefined, storedFlavour(flavour)); }
      catch (error) {
        // Every slot is taken while a ready gym is kept back for the default's host: run that swap now.
        if (keptBack && error instanceof AppError && error.code === 'rate_limited') await nudge();
        throw error;
      }
      try {
        await update(reservation.gymId, (demo, gym) => {
          // A request stalled long enough finds its reservation retired by refill: never revive it. (`pool` is a
          // reservation refill recovered before its settings were written.)
          if (demo.ticketHash || (demo.kind !== 'queued' && demo.kind !== 'pool')) throw copyUnavailable();
          return { ...demo, kind: 'queued', ticketHash: hash(ticket), copy: input, ticketOrder: queueOrder(gym),
            ticketExpiresAt: new Date(now.getTime() + ticketLapseMs).toISOString(),
            ticketEndsAt: new Date(now.getTime() + ticketLifetimeMs).toISOString(), handoffHash: hash(copyToken(ticket)) };
        });
      } catch (error) {
        if (!await storedAfterAll(reservation.gymId, ticket)) throw gone(error) ? copyUnavailable() : error;
        logError('demo.ticket_store_failed', { gymId: reservation.gymId }, error);
      }
      return answer(ticket, reservation.gymId, () => progress(ticket));
    },
    /** Called only by an install job: the job worker serializes the null-gym lane across processes and renews its lease. */
    async refill() {
      requireDemo(options.config);
      const cleanupFailed = new Set<string>(), passedOver = new Set<string>(), adopted = new Set<string>();
      // A gym with a live lease waits for the next refill, so one long job cannot hold up the others.
      // Leave every busy gym untouched for this run: never expire, seed or promote work beneath a running job.
      const busy = await gymsWithLiveJobs({ clock: options.clock, system });
      let noRoom = false;
      for (let count = 0; count < options.config.maxSandboxes * 4 + 4; count++) {
        // Each pass does at most one step; a shutdown waits for that step only.
        if (stopped) return;
        // Keep the full inventory for showcase and pool-size decisions: a busy gym still counts,
        // and only the filtered rows below skip work beneath a running job.
        const inventory = await all(), now = options.clock.now();
        const rows = inventory.filter(gym => !busy.has(gym.id));
        const stale = rows.find(gym => { const demo = sandboxSettings(gym.settings); return !cleanupFailed.has(gym.id) && demo && demo.kind !== 'showcase'
          && (Date.parse(demo.expiresAt) <= now.getTime() || (demo.kind === 'queued' && Date.parse(demo.ticketExpiresAt ?? demo.expiresAt) <= now.getTime())); });
        if (stale) {
          try {
            const after = await update(stale.id, demo => {
              if (Date.parse(demo.expiresAt) <= now.getTime()) return { ...demo, kind: 'retired', expiresAt: now.toISOString() };
              if (demo.kind !== 'queued' || Date.parse(demo.ticketExpiresAt ?? demo.expiresAt) > now.getTime()) return demo;
              // A ready gym whose ticket lapsed (its seed finished after the visitor left, or a lapsed claim) was never
              // opened: it goes back to the pool for the next visitor, without the ticket, instead of its seed being lost.
              return demo.ready ? unticketedPool(demo) : { ...demo, kind: 'retired', expiresAt: now.toISOString() };
            });
            // A lease that starts after the snapshot defers deletion after the `deleting` mark; leave it for the next run.
            if (after.kind !== 'pool' && await options.service.expire(stale.id) === 'deferred') cleanupFailed.add(stale.id);
          }
          catch (error) { cleanupFailed.add(stale.id); logError('demo.cleanup_failed', { gymId: stale.id }, error); }
          continue;
        }
        // A request stores its ticket right after reserving. A reservation still without one minutes later was left by a
        // request that failed or ended in between: retire it, and the pass above deletes it.
        const abandoned = rows.find(gym => !cleanupFailed.has(gym.id) && unticketed(sandboxSettings(gym.settings))
          && now.getTime() - gym.createdAt.getTime() >= 300_000);
        if (abandoned) {
          try { await retireUnticketed(abandoned.id, now); }
          catch (error) { cleanupFailed.add(abandoned.id); logError('demo.cleanup_failed', { gymId: abandoned.id }, error); }
          continue;
        }
        // A gym of a flavour the install no longer runs, or that no code knows, is retired: a pool gym or showcase
        // the install doesn't want, or a visitor's copy that can't be seeded. A queued copy of a known flavour still seeds.
        // Such a showcase on a running flavour's host (the install's default flavour changed) keeps serving there until
        // that flavour has a gym for the host: `promote` retires it as the host's holder in the same step.
        const leftoverHosts = await hostnamesOf(rows.filter(gym => sandboxSettings(gym.settings)?.kind === 'showcase'
          && !flavours.includes(flavourOf(gym))).map(gym => gym.id));
        const unwanted = rows.find(gym => {
          const demo = sandboxSettings(gym.settings);
          if (!demo || cleanupFailed.has(gym.id) || demo.allocationPending) return false;
          const flavour = sandboxFlavourId(demo);
          if (demo.kind === 'showcase') return !flavours.includes(flavour) && !showcaseHostnames.has(leftoverHosts.get(gym.id) ?? '');
          return demo.kind === 'pool' ? !flavours.includes(flavour) : demo.kind === 'queued' && !demo.ready && !demoFlavours.has(flavour);
        });
        if (unwanted) {
          try {
            if (await retire(unwanted.id, now)) logWarn('demo.flavour_retired', { gymId: unwanted.id, flavour: flavourOf(unwanted) });
            else cleanupFailed.add(unwanted.id);
          } catch (error) { cleanupFailed.add(unwanted.id); logError('demo.cleanup_failed', { gymId: unwanted.id }, error); }
          continue;
        }
        const orphan = rows.find(gym => !sandboxSettings(gym.settings) && /^demo-(?:reservation|replacement)\.[0-9a-f-]{36}@example[.]invalid$/.test(String(settingsOf(gym).bootstrapOwnerEmail ?? '')));
        // An orphan was named after its flavour before the reservation could store it; its name recovers it.
        if (orphan) {
          adopted.add(orphan.id);
          await options.service.recover(orphan.id, 'pool', undefined, storedFlavour(flavourNamed(orphan.name)));
          continue;
        }
        const claimed = rows.find(gym => !cleanupFailed.has(gym.id) && sandboxSettings(gym.settings)?.allocationPending);
        if (claimed) {
          // A claim whose finish fails stays committed: the next refill finishes it, and this run carries on.
          try { await finishAllocation(claimed); }
          catch (error) { cleanupFailed.add(claimed.id); logError('demo.allocation_failed', { gymId: claimed.id }, error); continue; }
          // A claim that can't finish must not take every later iteration. One whose ticket lapsed just now is left to
          // the expiry pass above, which gives its gym back before anything else is seeded.
          const unfinished = sandboxSettings(claimed.settings);
          if (unfinished?.allocationPending && Date.parse(unfinished.ticketExpiresAt ?? unfinished.expiresAt) > options.clock.now().getTime())
            cleanupFailed.add(claimed.id);
          continue;
        }
        const showcaseHosts = () => hostnamesOf(inventory.filter(gym => sandboxSettings(gym.settings)?.kind === 'showcase').map(gym => gym.id));
        /** What a flavour's showcase and pool need, given the address of every showcase. */
        const planOf = (flavour: string, hosts: ReadonlyMap<string, string>) => {
          const hostname = showcaseHostnameOf(options.config, flavour);
          const showcase = inventory.find(gym => sandboxSettings(gym.settings)?.kind === 'showcase' && flavourOf(gym) === flavour);
          const since = showcase && shownSince(showcase);
          // After an update, a showcase an older release seeded is replaced as soon as a current gym is ready. A new local
          // date replaces it too, which covers a new week: today's sample birthday stays on today, the leaderboard counts
          // only the current week, and the read-only showcase gains no check-ins.
          // A showcase off its flavour's host (the install's default flavour changed) moves to a gym on the right one.
          const replace = !showcase || outdated(showcase) || now.getTime() - since!.getTime() >= day
            || localDate(since!, showcase.timezone) !== localDate(now, showcase.timezone) || hosts.get(showcase.id) !== hostname;
          const pool = inventory.filter(gym => gym.status === 'active' && sandboxSettings(gym.settings)?.kind === 'pool' && flavourOf(gym) === flavour);
          // Outdated pool gyms don't count toward the pool size and never become the showcase.
          const current = pool.filter(gym => !outdated(gym));
          const next = current.find(gym => !busy.has(gym.id) && !passedOver.has(gym.id) && sandboxSettings(gym.settings)?.ready);
          const old = pool.find(gym => outdated(gym) && !busy.has(gym.id) && !cleanupFailed.has(gym.id));
          // The showcase now on the flavour's host: its own, or one left there by a change of the install's default.
          const holder = [...hosts].find(([, host]) => host === hostname)?.[0];
          // A showcase on another running flavour's host (the install's default changed) is that host's only gym: it moves
          // only after that host's flavour has taken the host, whose `promote` retires it there.
          const parked = Boolean(showcase) && hosts.get(showcase!.id) !== hostname && showcaseHostnames.has(hosts.get(showcase!.id) ?? '');
          return { flavour, hostname, holder, showcase, replace, parked, current, next, old, full: current.length >= flavourPoolSize(options.config, flavour) };
        };
        type Plan = ReturnType<typeof planOf>;
        // A failed claim given back, a lapsed ticket's gym or an interrupted seed can leave a flavour's pool over size.
        // This looks only at the pool as it is, so a trim that didn't finish is done by the next pass, and it comes
        // before any seed, so a surplus gym takes none. An interrupted seed goes first, then the newest unstarted gym.
        // A ready gym is kept: its seed is spent.
        const live = (gym: Gym) => Date.parse(sandboxSettings(gym.settings)!.expiresAt) > now.getTime();
        const trimmable = (gym: Gym) => !busy.has(gym.id) && !cleanupFailed.has(gym.id) && unready(sandboxSettings(gym.settings)!);
        // Over size means over the pool's size, or over the one gym an empty pool needs while the showcase is due for
        // replacement. A gym this run adopted may be the reservation a visitor's request is still setting up, and a gym
        // this run failed on isn't seeded: neither makes another gym surplus. A later run counts them.
        const surplusOf = ({ flavour, current, replace }: Plan) => {
          const pool = current.filter(gym => live(gym) && !adopted.has(gym.id) && !cleanupFailed.has(gym.id));
          if (pool.length <= Math.max(flavourPoolSize(options.config, flavour), replace ? 1 : 0)) return undefined;
          return pool.findLast(gym => trimmable(gym) && sandboxSettings(gym.settings)!.seedStartedAt) ?? pool.findLast(trimmable);
        };
        // Only a pool with an unfinished gym can be trimmed, so a settled one skips the read of the showcases' hosts.
        if (rows.some(gym => sandboxSettings(gym.settings) && trimmable(gym))) {
          const hosts = await showcaseHosts();
          const surplus = flavours.map(flavour => surplusOf(planOf(flavour, hosts))).find(Boolean);
          if (surplus) {
            try {
              await update(surplus.id, demo => unready(demo) ? { ...demo, kind: 'retired', expiresAt: now.toISOString() } : demo);
            } catch (error) { cleanupFailed.add(surplus.id); logError('demo.cleanup_failed', { gymId: surplus.id }, error); }
            continue;
          }
        }
        // A swap waits while a job holds either showcase.
        const swappable = (plan: Plan) => plan.replace && plan.next && !plan.parked && ![plan.showcase?.id, plan.holder].some(id => id && busy.has(id));
        // A gym the swap passed over (claimed meanwhile, or its host held by a gym that isn't a showcase) isn't tried again this run.
        const swapIn = async (plan: Plan) => { if (!await promote(plan.next!, plan.showcase, plan.hostname, now)) passedOver.add(plan.next!.id); };
        // The install's default changed and another flavour's showcase is still on the new default's host. It isn't replaced
        // there, and its flavour can't move to its own host, until the new default's takes this one. So that comes before the
        // visitors: the default's first ready gym goes to the host, and a new gym for it is seeded ahead of the tickets'.
        let showcaseSeed: Gym | undefined;
        // Only a showcase of another flavour than the default can be in the way, so a one-flavour demo skips the read.
        const left = inventory.some(gym => sandboxSettings(gym.settings)?.kind === 'showcase' && flavourOf(gym) !== defaultFlavour)
          ? await system(leftOnDefaultHost) : undefined;
        if (left) {
          reportParked(left, now);
          const plan = planOf(defaultFlavour, await showcaseHosts());
          if (swappable(plan)) { await swapIn(plan); continue; }
          if (!plan.current.length && !noRoom) {
            try { await options.service.reserve('pool', undefined, storedFlavour(defaultFlavour)); continue; }
            catch (error) {
              if (!(error instanceof AppError) || error.code !== 'rate_limited') throw error;
              // The cap is full: the visitors carry on, and the pool pass below makes room where it can.
              noRoom = true;
            }
          }
          // A seed that failed once takes its turn in line, so it can't hold the visitors back run after run.
          showcaseSeed = rows.find(gym => {
            const demo = sandboxSettings(gym.settings);
            return !cleanupFailed.has(gym.id) && plan.current.some(item => item.id === gym.id)
              && !demo!.ready && !demo!.seedStartedAt && !demo!.replacementFor;
          });
        }
        if (rows.some(row => liveTicket(sandboxSettings(row.settings), now))
          && rows.some(row => sandboxSettings(row.settings)?.ready && ['pool', 'queued'].includes(sandboxSettings(row.settings)?.kind ?? ''))) {
          if ((await allocateReady(undefined, busy)).count) continue;
        }
        // A ticket that is already prepared and still here waits behind an older ticket of its flavour that is busy or
        // failed. Allocation can't advance that line during this refill, so the flavour's newer tickets, pool and
        // showcase are left for the next one; the other flavours carry on.
        const held = new Set<string>();
        const waiting = showcaseSeed ?? [...rows].sort((a, b) => queueOrder(a).localeCompare(queueOrder(b))).find(gym => {
          const demo = sandboxSettings(gym.settings), flavour = flavourOf(gym);
          if (gym.status !== 'active' || !demo || cleanupFailed.has(gym.id) || !demoFlavours.has(flavour) || held.has(flavour)) return false;
          if (demo.kind === 'queued' && demo.ticketHash && demo.copy) {
            if (demo.ready) held.add(flavour);
            return !demo.ready;
          }
          return demo.kind === 'pool' && !demo.ready;
        });
        if (waiting) {
          const previous = sandboxSettings(waiting.settings)!;
          if (previous.seedStartedAt) {
            // A previous lease ended mid-seed. Seed steps aren't repeatable: discard the partial gym.
            const recovery = { gymId: waiting.id, demo: previous };
            await checkpoint(recovery);
            try { await recoverSeed(recovery); }
            catch (error) { cleanupFailed.add(waiting.id); logError('demo.cleanup_failed', { gymId: waiting.id }, error); continue; }
            continue;
          }
          await options.service.prepare(waiting.id);
          continue;
        }
        // Each flavour's showcase and pool, the default first. A flavour that has neither a showcase nor a gym on the way
        // gets one before any pool fills, so every flavour's showcase starts within the first few seeds.
        const hosts = await showcaseHosts();
        const plans = flavours.filter(flavour => !held.has(flavour)).map(flavour => planOf(flavour, hosts));
        const swap = plans.find(swappable);
        if (swap) { await swapIn(swap); continue; }
        // Retire an outdated pool gym once current ones fill the pool, or when the cap leaves no room for a current one.
        // The expiry pass above deletes it. A visitor's claim since the read leaves the gym as it is.
        const retireOld = async (old: Gym) => {
          let retired = false;
          await update(old.id, demo => {
            if (demo.kind !== 'pool' || !demo.ready || demo.allocationPending) return demo;
            retired = true;
            return { ...demo, kind: 'retired', expiresAt: now.toISOString() };
          });
          if (!retired) cleanupFailed.add(old.id);
        };
        const overdue = plans.find(plan => plan.old && plan.full);
        if (overdue) { await retireOld(overdue.old!); continue; }
        // Every pool reservation counts toward capacity, including one still waiting to be seeded.
        // Even a zero-sized pool needs one reservation when the showcase is due for replacement.
        const wanted = (plan: typeof plans[number]) => !plan.full || (plan.current.length === 0 && plan.replace);
        const fill = plans.find(plan => !plan.showcase && plan.current.length === 0) ?? plans.find(wanted);
        if (!fill) return;
        try { await options.service.reserve('pool', undefined, storedFlavour(fill.flavour)); }
        catch (error) {
          if (!(error instanceof AppError) || error.code !== 'rate_limited') throw error;
          // Any flavour's outdated pool gym makes room: it never becomes a showcase, and its own flavour may not be filling.
          const old = fill.old ?? plans.find(plan => plan.old)?.old;
          if (!old) return;
          await retireOld(old);
        }
      }
    },
    async handoff(gymId: string, token: string, clientIp: string) {
      let target: { role: DemoRole; page: string } | undefined;
      let original: SandboxSettings | undefined;
      await update(gymId, demo => {
        if (demo.kind !== 'private' || !demo.ready || demo.handoffHash !== hash(token) || !demo.copy
          || Date.parse(demo.handoffExpiresAt ?? '') <= options.clock.now().getTime()) throw new AppError('not_found', 'Not found');
        target = demo.copy;
        original = demo;
        const rest = { ...demo };
        delete rest.handoffHash; delete rest.handoffExpiresAt;
        return rest;
      });
      let response: Response;
      try {
        response = await options.service.login(gymId, { role: target!.role }, clientIp);
        if (response.status >= 400) throw new AppError('unavailable', 'Demo login failed');
      } catch (error) {
        // A failed login must leave the original bearer usable, without overwriting a newer lifecycle state.
        await update(gymId, demo => demo.kind === 'private' && demo.ready && !demo.handoffHash
          && demo.ticketHash === original!.ticketHash && demo.allocatedAt === original!.allocatedAt
          ? { ...demo, handoffHash: original!.handoffHash!, handoffExpiresAt: original!.handoffExpiresAt! } : demo);
        throw error;
      }
      return { response, redirect: target!.page, kioskToken: options.service.kioskTokenFor(gymId) };
    },
    async touch(gymId: string, knownGym?: Gym) {
      const gym = knownGym?.id === gymId ? knownGym : (await scope(gymId, tx => tx.select().from(gyms).where(eq(gyms.id, gymId))))[0];
      const demo = sandboxSettings(gym?.settings), now = options.clock.now();
      if (!demo || demo.kind !== 'private' || !demo.allocatedAt || Date.parse(demo.expiresAt) <= now.getTime()
        || now.getTime() - Date.parse(demo.lastActivityAt ?? demo.allocatedAt) < 300_000) return;
      const current = await update(gymId, (current, gym) => gym.status !== 'active' || current.kind !== 'private'
        || Date.parse(current.expiresAt) <= now.getTime()
        || now.getTime() - Date.parse(current.lastActivityAt ?? current.allocatedAt!) < 300_000
        ? current : { ...current, lastActivityAt: now.toISOString(),
          expiresAt: new Date(Math.min(Date.parse(current.allocatedAt!) + day, Date.parse(idleExpiry(now)))).toISOString() });
      if (knownGym?.id === gymId) knownGym.settings = { ...settingsOf(knownGym), demo: current };
    },
    async eligible(gymId: string) {
      const [gym] = await scope(gymId, tx => tx.select().from(gyms).where(eq(gyms.id, gymId)));
      const demo = sandboxSettings(gym?.settings);
      return Boolean(gym && gym.status === 'active' && (!demo || (demo.ready && (!demo.kind || demo.kind === 'private') && Date.parse(demo.expiresAt) > options.clock.now().getTime())));
    },
    async jobPolicy(gymId: string, readGym?: () => Promise<Pick<Gym, 'status' | 'settings'> | undefined>): Promise<boolean | 'skip' | 'defer'> {
      const gym = readGym ? await readGym() : (await scope(gymId, tx => tx.select().from(gyms).where(eq(gyms.id, gymId))))[0];
      if (!gym || gym.status !== 'active') return 'skip';
      const demo = sandboxSettings(gym.settings);
      if (!demo) return true;
      if (['showcase', 'retired'].includes(demo.kind ?? '') || Date.parse(demo.expiresAt) <= options.clock.now().getTime()) return 'skip';
      return demo.ready && (!demo.kind || demo.kind === 'private') ? true : 'defer';
    },
    async listEligibleGyms() {
      const rows = await system(tx => tx.select({ id: gyms.id, timezone: gyms.timezone, settings: gyms.settings })
        .from(gyms).where(eq(gyms.status, 'active')));
      return rows.filter(gym => {
        const demo = sandboxSettings(gym.settings);
        return !demo || (demo.ready && (!demo.kind || demo.kind === 'private') && Date.parse(demo.expiresAt) > options.clock.now().getTime());
      }).map(gym => ({ gymId: gym.id, timezone: gym.timezone }));
    },
  };
}
export type DemoPool = ReturnType<typeof createDemoPool>;
