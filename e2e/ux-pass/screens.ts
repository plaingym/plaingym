// SPDX-License-Identifier: AGPL-3.0-only
import { expect, type Locator, type Page } from '@playwright/test';
import type { Client } from '../support.js';
import { settle } from './capture.js';

export interface AdminDialog {
  name: string; button: string | RegExp;
  /** Brings up the part of the screen that has the button. */
  before?: (page: Page) => Promise<void>;
  then?: (dialog: Locator, page: Page) => Promise<void>;
}
export interface AdminScreen {
  name: string; path: string;
  /** Reaches the screen some other way than its menu link (a detail page). */
  open?: (page: Page, origin: string) => Promise<void>;
  /** Capture each tab as well. */
  tabs?: boolean;
  /** Regions of a long screen to capture on their own as well, by their accessible names, for review close up. */
  sections?: { name: string; region: string }[];
  dialogs?: AdminDialog[];
  /** Other states of the screen, each reached from the screen itself. */
  extras?: { name: string; reach: (page: Page, origin: string) => Promise<void> }[];
}

/** Shows one section of the plans page, from its switcher. */
const openSection = (section: string) => async (page: Page) => {
  const button = page.getByRole('navigation', { name: 'Catalog sections', exact: true }).getByRole('button', { name: section, exact: true });
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await settle(page);
};

/** Opens the first record's editor in one section of the plans page, creating one if the demo seed left it empty. */
const editFirst = (section: string, ensure?: () => Promise<void>) => async (page: Page) => {
  await openSection(section)(page);
  const region = page.getByRole('region', { name: section, exact: true });
  const edit = region.getByRole('button', { name: /^Edit / }).first();
  if (!await edit.isVisible() && ensure) {
    await ensure();
    await page.reload();
    await settle(page);
    await openSection(section)(page);
  }
  await expect(edit).toBeVisible({ timeout: 5_000 });
  await edit.click();
  await expect(page.getByRole('dialog').last()).toBeVisible();
  await settle(page);
};

/** Opens the first detail link on a list screen. */
const firstLink = (list: string, prefix: string) => async (page: Page, origin: string) => {
  await page.goto(origin + list);
  await settle(page);
  const link = page.locator(`#main-content a[href^="${prefix}"]`).first();
  await expect(link).toBeVisible();
  await link.click();
  await settle(page);
};

const csv = 'externalId,firstName,lastName,email,householdExternalId,householdName,status\n'
  + 'ux-ana,Ana,Lopez,ana.lopez@example.invalid,ux-family,Lopez family,active\n'
  + 'ux-ben,Ben,Lopez,,ux-family,Lopez family,active\n';

/** Every admin screen in the menu, with the dialogs its main actions open. The populated walk adds detail pages. */
export function adminScreens({ populated, owner }: { populated: boolean; owner?: Client }): AdminScreen[] {
  const screens: AdminScreen[] = [
    { name: 'dashboard', path: '/admin' },
    { name: 'members', path: '/admin/members', dialogs: [{ name: 'add-member', button: 'Add member' }, { name: 'create-tag', button: 'Create tag' }],
      extras: [{ name: 'search-no-match', reach: async (page) => {
        await page.getByLabel('Search members', { exact: true }).fill('Zz no such person');
        await settle(page);
      } }] },
    { name: 'leads', path: '/admin/leads', tabs: true,
      extras: [{ name: 'search-no-match', reach: async (page) => {
        await page.getByLabel('Search leads', { exact: true }).fill('Zz no such person');
        await expect(page.getByText('No matching leads in this stage').first()).toBeVisible({ timeout: 5_000 });
        await settle(page);
      } }, ...(populated ? [{ name: 'row-menu', reach: async (page: Page) => {
        // A fresh gym has no leads, so only the populated walk has a card whose menu can open.
        // The previous extra (search-no-match) leaves its query in the box when adminGo reuses the same route.
        await page.getByLabel('Search leads', { exact: true }).fill('');
        await page.getByRole('button', { name: /^More actions for / }).first().click();
        await expect(page.getByRole('menu')).toBeVisible();
        await settle(page);
      } }] : [])] },
    { name: 'schedule', path: '/admin/schedule', dialogs: [{ name: 'new-weekly-class', button: 'New weekly class' }, { name: 'new-session', button: 'New one-off session' }] },
    { name: 'ranks', path: '/admin/ranks', dialogs: [{ name: 'add-rank', button: 'Add rank' }, { name: 'edit-rank', button: /^Edit / }] },
    { name: 'staff', path: '/admin/staff', dialogs: [{ name: 'invite', button: 'Invite staff' }, { name: 'add-profile', button: 'Add profile' }] },
    { name: 'invoices', path: '/admin/billing/invoices', dialogs: [{ name: 'one-off', button: 'Add one-off charge' }] },
    { name: 'plans', path: '/admin/billing/plans',
      dialogs: [{ name: 'new-plan', button: /^(New plan|Add plan|Add Plans)$/, before: openSection('Plans') },
        { name: 'new-pack', button: 'Add class pack', before: openSection('Class packs') },
        { name: 'new-discount', button: 'Add discount', before: openSection('Discounts') }],
      // The page's sections are pressed buttons, not tabs, so each is named here. A fresh gym has no plans, packs or
      // discounts, so only the populated walk has records to edit.
      extras: [
        ...[['class-packs', 'Class packs'], ['discounts', 'Discounts'], ['tax-rates', 'Tax rates'], ['charge-types', 'Charge types']]
          .map(([name, section]) => ({ name: 'tab-' + name, reach: openSection(section!) })),
        ...(populated ? [
        { name: 'dialog-edit-plan', reach: editFirst('Plans') },
        { name: 'dialog-edit-pack', reach: editFirst('Class packs', async () => {
          const { data: settings } = await owner!.json<{ data: { currency: string } }>('/api/settings');
          const { data: packs } = await owner!.json<{ data: unknown[] }>('/api/billing/class-packs?active=true&limit=1');
          if (!packs.length) await owner!.json('/api/billing/class-packs', 'POST', { name: '10-class pack', amountCents: 15000, currency: settings.currency, credits: 10 });
        }) },
        { name: 'dialog-edit-discount', reach: editFirst('Discounts', async () => {
          const { data: settings } = await owner!.json<{ data: { currency: string } }>('/api/settings');
          const { data: discounts } = await owner!.json<{ data: unknown[] }>('/api/billing/discounts?active=true&limit=1');
          // Not the demo seed's name or code: a turned-off discount still holds both.
          if (!discounts.length) await owner!.json('/api/billing/discounts', 'POST', { name: 'Screen capture', code: 'CAPTURE10', percentBasisPoints: 1000, currency: settings.currency, duration: 'forever' });
        }) },
        ] : []),
      ] },
    { name: 'waivers', path: '/admin/waivers', dialogs: [{ name: 'new-template', button: 'New template' }] },
    { name: 'announcements', path: '/admin/announcements', dialogs: [{ name: 'compose', button: 'New announcement' }] },
    { name: 'campaigns', path: '/admin/campaigns', dialogs: [{ name: 'new', button: /^(New|New campaign|Create campaign)$/ }] },
    { name: 'imports', path: '/admin/imports', extras: [{ name: 'preview', reach: async (page) => {
      const upload = page.getByLabel('CSV file (UTF-8, up to 20 MB)', { exact: true });
      if (await upload.isDisabled()) {
        await expect(page.getByText('CSV uploads are disabled in this demo. You can export the sample data to explore the file format.', { exact: true })).toBeVisible();
        return;
      }
      await upload.setInputFiles({ name: 'ux-people.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
      await page.getByRole('button', { name: 'Preview', exact: true }).click();
      await expect(page.getByRole('cell', { name: /Ana/ })).toBeVisible();
    } }] },
    { name: 'reports', path: '/admin/reports', tabs: true },
    { name: 'settings', path: '/admin/settings',
      sections: [{ name: 'gym-displays', region: 'Gym displays' }, { name: 'round-timers', region: 'Timers' }],
      dialogs: [{ name: 'register-device', button: 'Register device', then: async (_dialog, page) => {
      await page.getByLabel('Device name', { exact: true }).fill('UX pass tablet');
      await page.getByRole('button', { name: 'Register device', exact: true }).click();
      await page.getByRole('button', { name: 'Show token', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Hide token', exact: true })).toBeVisible();
    } }] },
    { name: 'privates', path: '/admin/privates' },
    { name: 'health', path: '/admin/health' },
    { name: 'account', path: '/admin/account' },
    // After the other screens, so a form that leaves the page unusable cannot hide a later screen. A missing button (the section is off) is a recorded gap.
    { name: 'settings-forms', path: '/admin/settings', dialogs: [{ name: 'new-lesson-type', button: 'New lesson type' },
      { name: 'new-private-pack', button: 'Create private lesson pack' }, { name: 'add-document', button: 'Add a document' }] },
  ];
  // On a fresh gym private lessons are off, and a form that fails to open there leaves the next screen unreachable: only the populated walk opens these.
  const forms = screens.pop()!;
  if (!populated) return screens;
  return [...screens,
    // Private lessons are off on a fresh gym, where these two show an error page, so only the populated walk has them.
    { name: 'privates-availability', path: '/admin/privates/availability',
      dialogs: [{ name: 'add-window', button: 'Add window' }, { name: 'add-time-off', button: 'Add time off' }] },
    { name: 'privates-book', path: '/admin/privates/book' },
    { name: 'outbox', path: '/admin/outbox' },
    { name: 'member-profile', path: '', open: firstLink('/admin/members', '/admin/members/'), tabs: true },
    { name: 'lead-detail', path: '', open: firstLink('/admin/leads', '/admin/leads/') },
    // An unpaid invoice (open or past due) not on review hold, so its payment actions show; the held one has its own screen.
    { name: 'invoice-detail', path: '', open: async (page, origin) => {
      const invoices = (await owner!.json<{ data: { id: string; needsReview: boolean; status: string }[] }>('/api/billing/invoices?limit=100')).data;
      const unpaid = invoices.find((invoice) => !invoice.needsReview && ['open', 'past_due'].includes(invoice.status));
      if (!unpaid) throw new Error('The demo seed has no unpaid invoice');
      await page.goto(origin + '/admin/billing/invoices/' + unpaid.id);
      await settle(page);
    },
      dialogs: [{ name: 'record-payment', button: 'Record cash or check' }, { name: 'pay-link', button: 'Send or share pay link' }] },
    { name: 'invoice-review-hold', path: '', open: async (page, origin) => {
      const invoices = (await owner!.json<{ data: { id: string; needsReview: boolean; status: string }[] }>('/api/billing/invoices?limit=100')).data;
      const held = invoices.find((invoice) => invoice.needsReview && invoice.status === 'open');
      if (!held) throw new Error('The demo seed has no open invoice on review hold');
      await page.goto(origin + '/admin/billing/invoices/' + held.id);
      await settle(page);
    }, dialogs: [{ name: 'release', button: 'Release review hold' }] },
    forms,
    // Last: its dialog stays open, which blocks the menu.
    { name: 'session', path: '', open: async (page, origin) => {
      const [response] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === '/api/schedule/sessions' && response.ok()),
        page.goto(origin + '/admin/schedule'),
      ]);
      const { data: sessions } = await response.json() as { data: { name: string }[] };
      const session = sessions[0];
      if (!session) throw new Error('The demo seed has no session in the displayed week');
      await settle(page);
      await page.locator('#main-content').getByRole('button').filter({ has: page.getByText(session.name, { exact: true }) }).first().click();
      await expect(page.getByRole('dialog').getByRole('heading', { name: session.name, exact: true })).toBeVisible();
    } },
  ];
}

/** What the release check can answer while the banner shows, worded as the server words it. */
export function updateStates() {
  const checkedAt = new Date().toISOString();
  const tile = (message: string, latestVersion: string, releaseUrl: string | null) => ({ id: 'update_available', status: 'warning', checkedAt, message,
    details: { currentVersion: '1.2.3', latestVersion, available: true, releaseUrl } });
  return {
    minor: tile('Version 1.3.0 is available. This install runs 1.2.3. Run the updater on the server to install it.', '1.3.0',
      'https://github.com/plaingym/plaingym/releases/tag/v1.3.0'),
    'patch-held': tile('Version 1.2.4, a patch release, has not installed by itself; this install runs 1.2.3. Automatic updates are off; you can turn them on in Settings → Updates. To install it now, update by hand as the updating guide describes.',
      '1.2.4', 'https://github.com/plaingym/plaingym/releases/tag/v1.2.4'),
    'bad-repository': tile('Patch releases can\'t install: the release repository setting isn\'t valid. Fix it as the updating guide describes.',
      'unknown', null),
  };
}
