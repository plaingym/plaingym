// SPDX-License-Identifier: AGPL-3.0-only
import type { forGym } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import type { Jobs, JobRecovery } from '../../../../infra/jobs/index.js';
import type { GymSettingsAccessor } from '../../../../core/interfaces/gym-settings.js';
import { createMembershipService } from '../../memberships.js';
import { createInvoiceTransitions } from '../../transitions/index.js';
import { createTransitionEffects, type TransitionEffectOptions } from '../../transitions/effects.js';
import { createTransitionNotifications } from '../../transitions/notifications.js';
import { configureTransitionEffects } from '../../transitions/transitions.jobs.js';
import type { PaymentsResolver, WebhookInbox } from '../inbox.js';
import { registerBillingWebhookHandlers, type HandlerOptions } from './index.js';

/** Call once before registering/starting the job worker. Share transitions with other billing consumers. */
export function composeBillingWebhooks(options: {
  inbox: WebhookInbox;
  jobs: Jobs;
  recovery?: JobRecovery;
  settings: GymSettingsAccessor;
  paymentsFor: PaymentsResolver;
  scope?: typeof forGym;
  clock?: Clock;
  afterCheckoutRecorded?: NonNullable<HandlerOptions['afterCheckoutRecorded']>;
  afterInvoicePaid?: NonNullable<TransitionEffectOptions['afterInvoicePaid']>;
  disputeAlerts?: HandlerOptions['disputeAlerts'];
  prepare: Parameters<typeof createTransitionNotifications>[0]['prepare'];
  staffRecipients: Parameters<typeof createTransitionNotifications>[0]['staffRecipients'];
  sms?: NonNullable<Parameters<typeof createTransitionNotifications>[0]['sms']>;
  /** Queues the notices of waitlist places a paid invoice's activation or credit grant fills. */
  promotionNotices?: TransitionEffectOptions['promotionNotices'];
}) {
  let retry: TransitionEffectOptions['retry'] | undefined;
  const notifications = createTransitionNotifications(options);
  const transitions = createInvoiceTransitions({ ...options, afterCommit: gymId => effects.publish(gymId) });
  const payments = async (gymId: string) => {
    const provider = await options.paymentsFor(gymId);
    if (!provider) throw new Error('Payments are not configured for this gym');
    return provider;
  };
  const effects = createTransitionEffects({ ...options, transitions,
    memberships: createMembershipService(options), notifications, payments,
    completeLink: async (gymId, linkId, paymentIntentId) => handlers.completeLink(gymId, await payments(gymId), linkId, paymentIntentId),
    async retry(invoiceId, context) {
      if (!retry) throw new Error('Billing retry runner is not configured');
      await retry(invoiceId, context);
    },
  });
  const handlers = registerBillingWebhookHandlers(options.inbox, { ...options, transitions });
  configureTransitionEffects(effects);
  return { transitions, effects, notifications, attachRetry(handler: TransitionEffectOptions['retry']) { retry = handler; } };
}
