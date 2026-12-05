// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'hono';
import { AppError } from '@plaingym/shared';
import { setupContracts } from '@plaingym/shared/contracts';
import { restoreStagingDirectory } from '../../core/maintenance-credentials.js';
import { route } from '../../core/registry.js';
import type { RequestEnvironment } from '../../core/context.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { createSetupService } from './setup.js';
import { defaultSetupRestore, type createSetupRestore } from './setup.restore.js';
import { importStep, type ImportStep } from './import-step.js';
import { inWizardLanguage, setupError, wizardLanguageHeader } from './setup.language.js';

type Service = ReturnType<typeof createSetupService>;
function owner(c: Context<RequestEnvironment>): MutationContext {
  const { gym, principal } = c.get('context');
  if (principal.kind !== 'staff' || principal.gymId !== gym.gymId) throw new AppError('not_found', setupError('setup/errors:gymNotFound'));
  if (!principal.roles.includes('owner')) throw new AppError('forbidden', setupError('setup/errors:ownerRequired'));
  return { gymId: gym.gymId, actor: { kind: 'user', userId: principal.userId } };
}
/** What the runtime knows about this install: its encryption key, public origin and environment. */
export interface SetupConfig { key: Buffer; origin: string; env: NodeJS.ProcessEnv }
export interface SetupRoutesOptions {
  /** The runtime's own values. Without them (and without a `service`), every setup route answers that setup is not configured. */
  config?: SetupConfig;
  /** Tests and the runtime may supply built parts instead of having them made from `config`. */
  service?: () => Service; restore?: () => ReturnType<typeof createSetupRestore>; importStep?: () => ImportStep;
}
/** Finishing (step 8) goes through the import step, which hands fresh starts back to the setup service. */
export function createSetupRoutes(options: SetupRoutesOptions = {}) {
  const { config, restore: providedRestore, importStep: getImportStep = importStep } = options;
  let built: Service | undefined, restore: ReturnType<typeof createSetupRestore> | undefined;
  const getService = (): Service => {
    if (options.service) return options.service();
    if (!config) throw new AppError('unavailable', setupError('setup/errors:setupNotConfigured'));
    return built ??= createSetupService(config);
  };
  const getRestore = () => {
    if (providedRestore) return providedRestore();
    if (!config) throw new AppError('unavailable', setupError('setup/errors:restoreNotConfigured'));
    return restore ??= defaultSetupRestore(getService(), config.env);
  };
  const recover = async () => { if (providedRestore || (config && restoreStagingDirectory(config.env))) await getRestore().recover(); };
  const { status, start, owner: account, restore: begin, restoreStatus } = setupContracts;
  const response = <T>(schema: T) => ({ 200: { description: 'Setup result', content: { 'application/json': { schema } } } });
  const body = <T>(schema: T) => ({ body: { required: true as const, content: { 'application/json': { schema } } } });
  const wizard = <T>(c: Context<RequestEnvironment>, fn: () => T) => inWizardLanguage(c.req.header(wizardLanguageHeader), fn);
  return [
    route({ ...status, responses: response(status.response) }, (c) => wizard(c, async () => { await recover(); return c.json({ data: await getService().status() }, 200); })),
    route({ ...start, request: body(start.body), responses: response(start.response) }, (c) => wizard(c, async () => { await recover(); return c.json({ data: await getService().start() }, 200); })),
    route({ ...account, request: body(account.body), responses: response(account.response) }, (c) => wizard(c, async () => { await recover(); return c.json({ data: await getService().owner(c.req.valid('json')) }, 200); })),
    route({ ...begin, request: body(begin.body), responses: response(begin.response) }, (c) => wizard(c, async () => c.json({ data: await getRestore().start(c.req.valid('json')) }, 200))),
    route({ ...restoreStatus, request: { params: restoreStatus.params }, responses: response(restoreStatus.response) },
      (c) => wizard(c, async () => c.json({ data: await getRestore().status(c.req.valid('param').jobId) }, 200))),
    ...(['gym', 'packs', 'website', 'smtp', 'google', 'decide', 'stripe', 'backups', 'confirmBackupKey', 'finish'] as const).map((name) => {
      const contract = setupContracts[name];
      return route({ ...contract, request: body(contract.body), responses: response(contract.response) }, (c) => wizard(c, async () => {
        const context = owner(c), input = c.req.valid('json');
        const service = getService();
        switch (name) {
          case 'gym': return c.json({ data: await service.gym(context, setupContracts.gym.body.parse(input)) }, 200);
          case 'packs': return c.json({ data: await service.packs(context, setupContracts.packs.body.parse(input)) }, 200);
          case 'website': return c.json({ data: await service.website(context, setupContracts.website.body.parse(input)) }, 200);
          case 'smtp': return c.json({ data: await service.smtp(context, setupContracts.smtp.body.parse(input)) }, 200);
          case 'google': return c.json({ data: await service.google(context, setupContracts.google.body.parse(input)) }, 200);
          case 'decide': return c.json({ data: await service.decide(context, setupContracts.decide.body.parse(input)) }, 200);
          case 'stripe': return c.json({ data: await service.stripe(context, setupContracts.stripe.body.parse(input)) }, 200);
          case 'backups':
            // The answer holds the new backup private key, shown once: no cache may keep it.
            c.header('Cache-Control', 'no-store');
            return c.json({ data: await service.backups(context, setupContracts.backups.body.parse(input)) }, 200);
          case 'confirmBackupKey': return c.json({ data: await service.confirmBackupKey(context, setupContracts.confirmBackupKey.body.parse(input)) }, 200);
          case 'finish': return c.json({ data: await getImportStep().finish(service, context, setupContracts.finish.body.parse(input)) }, 200);
        }
      }));
    }),
  ];
}
/** Registered unconfigured so the route table is complete; the runtime passes `createSetupRoutes({ config })` in its place. */
export const routes = createSetupRoutes();
