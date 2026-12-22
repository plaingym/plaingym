// SPDX-License-Identifier: AGPL-3.0-only
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const source = (file: string) => readFileSync(resolve(root, 'apps/server/src', file), 'utf8');

/** Each production boundary is deliberately classified. New outbound call sites require review. */
const boundaries = {
  'infra/sms/member.ts': 'memberSmsEnabled, readable gym provider, consent and daily cap rechecked before member SMS delivery',
  'infra/sms/deliveries.ts': 'durable at-most-once delivery boundary whose member callers choose MemberSms for consent, switch and cap checks',
  'areas/settings/integrations.sms.ts': 'owner-initiated test to the submitted number is exempt from member switches, consent and the cap; sandbox changes are refused',
  'areas/health/auto-update.notices.ts': 'staff-only owner update notices are exempt from memberEmailsEnabled; gym SMTP and durable per-attempt delivery reservations',
  'areas/bookings/bookings.delivery.ts': 'memberEmailsEnabled, current booking and member or billing email suppression rechecked immediately before gym SMTP delivery',
  'areas/bookings/bookings.cancel-notice.ts': 'staff-chosen channels only, each under its own booking key; cancelled booking, erasure, memberEmailsEnabled and recipient email rechecked before gym SMTP, and memberNoticePhones rechecked before MemberSms enforces notices consent, switch and cap',
  'areas/credentials/digest.ts': 'weekly staff digest goes only to staff logins with credentials.manage (owners, admins, front desk) and is exempt; one key per address and week',
  'areas/credentials/reminders.ts': 'record, type steps, standing, erasure, opt-out, deliverability and memberEmailsEnabled rechecked before gym SMTP; one key per record and step; staff holders reach their staff login',
  'areas/bookings/bookings.sms.ts': 'independent promotion key; current promotion and memberNoticePhones rechecked, then MemberSms enforces notices consent, switch and cap',
  'areas/announcements/cancellation.sms.ts': 'session and keyed phone digest deduplicate the snapshot; MemberSms enforces notices consent, switch and cap at delivery',
  'areas/announcements/send.sms.ts': 'keyed announcement phone reservations; MemberSms rechecks the switch, announcements consent and daily cap, with quiet hours at the provider boundary',
  'areas/billing/runner/index.ts': 'billingEnabled: before reservation, create and confirm',
  'areas/billing/signed-link-checkout.ts': 'billingEnabled before payment preparation and delivery; setup is allowed while paused',
  'areas/billing/customers.ts': 'customer creation is preparatory, allowed while billing is paused',
  'areas/billing/transitions/notifications.ts': 'memberEmailsEnabled at recipient selection and immediately before sending; staff notices are exempt',
  'areas/billing/transitions/notifications.sms.ts': 'memberSmsEnabled before reservation and delivery; MemberSms rechecks gym-bound provider, number-bound notices consent and daily cap',
  'areas/billing/alerts/index.ts': 'memberEmailsEnabled: card expiry; owner disputes are exempt',
  'areas/billing/alerts/alerts.jobs.ts': 'separate card SMS job delegates to the alert sender; memberSmsEnabled guards the scan and MemberSms rechecks switch, notices consent and cap',
  'areas/billing/memberships.price-notice.ts': 'memberEmailsEnabled before reservation and after SMTP preparation; household recipient preferences, payer erasure and pending changes rechecked before delivery',
  'areas/announcements/cancellation.ts': 'memberEmailsEnabled and grouped member or household billing email preferences rechecked immediately before gym SMTP delivery',
  'areas/announcements/restored.ts': 'memberEmailsEnabled, the restored session, current places and grouped member or household billing email preferences rechecked immediately before gym SMTP delivery',
  'areas/announcements/restored.sms.ts': 'restored session, current places and keyed phone digest rechecked; MemberSms enforces notices consent, switch and cap at delivery',
  'areas/announcements/send.delivery.ts': 'memberEmailsEnabled and recipient preferences reloaded by MemberEmail immediately before gym SMTP delivery; an off switch skips the rest',
  'areas/announcements/send.ts': 'preview and send require member switches; sender email tests are exempt and typed-phone text tests bypass consent and switches but consume the daily cap',
  'areas/links/service.delivery.ts': 'memberEmailsEnabled reloaded from persisted settings immediately before delivery',
  'areas/links/service.ts': 'one-off send command: its last-moment checks and the memberEmailsEnabled reload stay in service.delivery, which calls this transport',
  'areas/links/campaigns.delivery.ts': 'campaign texts use MemberSms for the member text switch, consent and cap; email still uses the guarded signed-link delivery',
  'infra/email/member.ts': 'memberEmailsEnabled: member-targeted email adapter',
  'infra/email/deliveries.ts': 'keyed send state around a transport its callers chose; each caller above checks its own switch',
  'infra/email/smtp.ts': 'administrative SMTP test, delivery transport guarded by its member callers',
  'infra/auth/delivery.ts': 'security: requested login links are exempt',
  'infra/auth/email-change.ts': 'security: a login asked for its own sign-in email change link and notice; exempt',
  'infra/auth/password-notices.ts': 'security: a login is told once what happened to its password, in the gym\'s mail and under the job\'s own delivery key; exempt',
  'areas/staff/profiles.invitations.ts': 'staff invitations are exempt',
  'areas/members/household-users.invitations.ts': 'staff-initiated portal invitations use the gym SMTP mailer outside the transaction',
  'areas/privates/booking.notices.ts': 'booker confirmations and late-refund notices go through MemberEmail, which reloads memberEmailsEnabled and the member opt-out before gym SMTP; the instructor notice is a staff notice to their login and exempt',
  'public/pages/notifications.ts': 'staff-only owner/admin runtime recipients are exempt; visitor confirmations require memberEmailsEnabled',
  'areas/privates/cancel.jobs.ts': 'the student\'s cancellation email goes through MemberEmail (memberEmailsEnabled); the instructor\'s staff notice is exempt',
  'areas/schedule/cover.notices.ts': 'cover request and cover emails go only to staff logins (owners, admins, coaches) and are exempt',
  'areas/credentials/review.notices.ts': 'a member holder\'s review notice checks memberEmailsEnabled and the member notice address rules (anonymized, opt-out, undeliverable) before and inside the guarded send; an unlinked staff holder\'s notice goes to their login and is exempt',
  'demo/runtime.ts': 'security: sandbox login links use the demo outbox',
};

// Routes and job callbacks share the boundary above; keep each entry path explicit.
const chargePaths = [
  ['daily membership collection and catch-up', 'areas/billing/runner/runner.collection.test.ts', 'does nothing with billing disabled'],
  ['queued dunning retries', 'areas/billing/runner/runner.collection.test.ts', 'including direct charges and retry callbacks'],
  ['staff invoice and one-off saved-card charges', 'areas/billing/runner/runner.review.test.ts', 'allows an audited staff charge'],
  ['assignment proration and sign-up fees', 'areas/billing/runner/runner.assignment.test.ts', 'collects assignment proration and sign-up fees'],
  ['zero-value settlement', 'areas/billing/runner/runner.review.test.ts', 'zero settlement respects enablement'],
  ['signed pay links: cycle, assignment and one-off Checkout', 'areas/settings/go-live.switches.test.ts', 'paused billing must refuse'],
  ['pay-link customer creation and cycle/assignment card saving', 'areas/billing/customers.links.test.ts', 'saves its card through the webhook'],
  ['card and onboarding setup, customer creation, no charge', 'areas/settings/go-live.switches.test.ts', 'card setup with billing off'],
  ['existing Checkout/PaymentIntent completion while paused', 'areas/billing/runner/runner.reconciliation.test.ts', 'including with billing off'],
  ['restore and unknown-outcome reconciliation, no new charges', 'areas/billing/runner/runner.reconciliation.test.ts', 'keeps unmatched payments paused'],
  ['cash/check accounting and refunds, no new card charges', 'areas/billing/transitions/transitions.test.ts', 'records manual payments idempotently'],
] as const;
const emailPaths = [
  ['owner automatic-update notices', 'areas/health/auto-update.notices.test.ts', 'emails each owner once per attempt'],
  ['member-targeted mail', 'infra/email/member.test.ts', 'reloads changed switches'],
  ['receipt/resend and dunning/SCA messages', 'areas/billing/transitions/transitions.test.ts', 'suppresses disabled/opted-out payer email'],
  ['signed pay, card, waiver and onboarding links', 'areas/links/service.test.ts', 'memberEmailsEnabled: false'],
  ['card expiry and queued delivery', 'areas/billing/alerts/alerts.test.ts', 'revokes an undisclosed link after suppression'],
  ['household membership price change notices', 'areas/billing/memberships.price-notice.test.ts', 'rechecks member mail switch after SMTP preparation'],
  ['staff/security mail and owner disputes', 'infra/email/member.test.ts', 'keeps staff/security mail available'],
  ['public intake notices with staff-only runtime recipients', 'public/pages/pages.test.ts', 'keeps new, existing and enrolled emails indistinguishable without editing existing households'],
  ['announcement preview, send and mid-batch switch-off', 'areas/announcements/send.test.ts', 'skips the remaining recipients when the switch turns off mid-batch'],
  ['class-cancellation notice recheck of the switch', 'areas/announcements/cancellation.test.ts', 'rechecks address groups and the go-live switch after mailer preparation'],
  ['class-restore notice switches and preferences', 'areas/announcements/restored.test.ts', 'suppresses a channel that is switched off or that the member opted out of'],
  ['runtime public intake staff recipients', 'core/runtime.public-pages.test.ts', 'sends public intake notices only to owner/admin staff even with member emails disabled'],
  ['private lesson booking confirmations and instructor notices', 'areas/privates/booking.test.ts', 'confirmation while member emails are off; the instructor is still told'],
] as const;

describe('go-live switch test inventory', () => {
  it('classifies every production charge/customer/Checkout and email send boundary', () => {
    const found = globSync('apps/server/src/**/*.ts', { cwd: root, exclude: ['**/*.test.ts', '**/*.test-helper.ts', '**/infra/payments/**'] })
      .map(file => file.replaceAll('\\', '/').replace('apps/server/src/', ''))
      .filter(file => file !== 'core/registry-infra-contracts.ts')
      .filter(file => /\.(?:createCharge|confirmCharge|createCheckout|createCustomer|sendEmail|sendSms)\s*\(|\bdeliveries\.(?:send|attempt)\s*\(/.test(source(file)));
    expect(found.sort()).toEqual(Object.keys(boundaries).sort());
    expect(Object.values(boundaries).every(reason => reason.length > 20)).toBe(true);
  });
  it.each([...chargePaths, ...emailPaths,
    ['billing receipt, dunning and card-expiry texts', 'areas/billing/transitions/notifications.sms.test.ts', 'sends nothing with neither notices consent nor the member SMS switch'],
    ['member SMS switch and cap', 'areas/settings/go-live.sms.test.ts', 'enforces it through MemberSms'],
    ['demo SMS capture', 'demo/outbox.sms.test.ts', 'without ever contacting a saved provider'],
  ] as const)('tracks %s with executable regression coverage', (_path, file, evidence) => {
    expect(source(file)).toContain(evidence);
  });
});
