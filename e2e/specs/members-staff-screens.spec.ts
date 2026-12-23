// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, gymOrigin, password, Client, type Person, type RecordId } from '../support.js';

for (const width of [360, 1280]) {
  test(`member search, profile tabs and staff person links at ${width}px`, async ({ page, context, install }, info) => {
    await page.setViewportSize({ width, height: 800 });
    const owner = install.clients.owner;
    const home = (await owner.json<{ data: RecordId }>('/api/households', 'POST', { name: 'Search profile ' + width })).data;
    const member = (await owner.json<{ data: Person }>('/api/members', 'POST', { householdId: home.id, firstName: 'Quinn', lastName: 'Lookup' + width })).data;
    await owner.browser(context);
    await page.goto(gymOrigin + '/admin/members');
    await page.getByLabel('Search members', { exact: true }).fill('Quinn Lookup' + width);
    const link = page.getByRole('link', { name: 'Quinn Lookup' + width });
    await expect(link).toBeVisible(); await link.click();
    const tabs = page.getByRole('tablist');
    await expect(page.getByRole('tab', { name: 'Profile', exact: true })).toHaveAttribute('aria-selected', 'true');
    expect((await tabs.boundingBox())!.y).toBeLessThan((await page.getByLabel('First name', { exact: true }).boundingBox())!.y);
    const danger = page.getByRole('region', { name: 'Erase or delete member data' });
    const deleteMember = danger.getByRole('button', { name: 'Delete member', exact: true });
    await expect(deleteMember).toBeAttached();
    expect(await danger.evaluate(element => element.parentElement?.lastElementChild === element)).toBe(true);
    await info.attach('member-profile-' + width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    await deleteMember.click();
    const deleteDialog = page.getByRole('dialog', { name: 'Delete this member?' });
    await expect(deleteDialog.getByRole('textbox')).toBeVisible();
    expect(await deleteDialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await info.attach('delete-member-' + width, { body: await deleteDialog.screenshot(), contentType: 'image/png' });
    await deleteDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(deleteDialog).toHaveCount(0);

    let standingReads = 0;
    await page.route('**/api/kiosk/standing/*', route => {
      standingReads++;
      return route.fulfill({ json: { data: { memberId: member.id, status: standingReads === 1 ? 'front_desk' : 'ok',
        reasons: standingReads === 1 ? ['no_credits'] : [] } } });
    });
    // A hash-only deep link switches the mounted profile; returning after a credit change reloads standing.
    await page.evaluate(() => { window.location.hash = 'memberTabs.kiosk-standing'; });
    await expect(page.getByRole('tab', { name: 'Kiosk check-in', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('The member needs an unexpired class credit or an active or trial membership.')).toBeVisible();
    await page.getByRole('tab', { name: 'Profile', exact: true }).click();
    await page.getByRole('tab', { name: 'Kiosk check-in', exact: true }).click();
    await expect(page.getByText('This member can check in at the kiosk.')).toBeVisible();
    expect(standingReads).toBe(2);
    await info.attach('standing-refreshed-' + width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    await page.goto(gymOrigin + '/admin/staff');
    await expect(page.getByRole('heading', { name: 'QA Owner Owner', exact: true })).toBeVisible();
    const grant = page.getByRole('button', { name: 'Grant role', exact: true });
    await expect(grant).toBeDisabled();
    await page.getByLabel('Find an account by name or email').fill('owner@example.invalid');
    await page.getByRole('button', { name: 'QA Owner owner@example.invalid', exact: true }).click();
    await expect(grant).toBeEnabled();
    await info.attach('staff-access-' + width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    await page.getByRole('button', { name: 'Add profile', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Display name', { exact: true }).fill('Search Coach ' + width);
    await dialog.getByLabel('Find a member to link (optional)').fill('Lookup' + width + ' Quinn');
    await dialog.getByRole('button', { name: 'Quinn Lookup' + width, exact: true }).click();
    await dialog.getByLabel('Find an account by name or email').fill('owner@example.invalid');
    await dialog.getByRole('button', { name: 'QA Owner owner@example.invalid', exact: true }).click();
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await info.attach('staff-profile-links-' + width, { body: await dialog.screenshot(), contentType: 'image/png' });
    // Keep the owner without a presentation profile so the next viewport still exercises the fallback name.
    await dialog.getByRole('button', { name: 'Clear selection', exact: true }).last().click();
    await dialog.getByRole('button', { name: 'Save profile', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const saved = (await owner.json<{ data: { memberId: string | null; userId: string | null }[] }>('/api/staff/profiles?search=' + encodeURIComponent('Search Coach ' + width))).data;
    expect(saved).toHaveLength(1); expect(saved[0]?.memberId).toBe(member.id); expect(saved[0]?.userId).toBeNull();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
  test(`erasing a parent whose payer login names nobody tells staff it may remain, at ${width}px`, async ({ page, context, install }, info) => {
    await page.setViewportSize({ width, height: 800 });
    const owner = install.clients.owner, guest = new Client(gymOrigin), email = `erased-parent-${width}-${Date.now()}@example.invalid`;
    const home = (await owner.json<{ data: RecordId }>('/api/households', 'POST', { name: 'Erased parent ' + width })).data;
    const join = async (firstName: string) => (await owner.json<{ data: Person }>('/api/members', 'POST', { householdId: home.id, firstName, lastName: 'Leftover' + width })).data;
    const parent = await join('Dana');
    await join('Sam');
    // A payer login made without choosing its user names no member, like one from joining online.
    const invitation = await owner.json<{ data: { invitationUrl: string } }>(`/api/households/${home.id}/portal-invitations`, 'POST', { email, scope: 'payer', delivery: 'print' });
    await guest.json('/api/portal/invitations/accept', 'POST', { token: new URL(invitation.data.invitationUrl).hash.slice(1), password });
    await owner.browser(context);
    await page.goto(gymOrigin + '/admin/members/' + parent.id);
    await page.getByRole('checkbox', { name: /permanently erases/ }).check();
    await page.getByRole('button', { name: 'Erase personal data', exact: true }).click();
    const notice = page.getByText(/payer login with nobody chosen as its user/);
    // Erasing is at the foot of the profile: the notice is brought into view.
    await expect(notice).toBeInViewport();
    await info.attach('erased-login-notice-' + width, { body: await page.screenshot(), contentType: 'image/png' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    const link = page.getByRole('link', { name: 'Open Portal access', exact: true });
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await link.click();
    await expect(page.getByRole('tab', { name: 'Portal access', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText(email, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Revoke access', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Revoke access', exact: true }).click();
    await expect(notice).toHaveCount(0);
    await info.attach('erased-login-revoked-' + width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  });
  test(`unlinking a coach asks which shared credentials move, and asks again when they changed, at ${width}px`, async ({ page, context, install }, info) => {
    await page.setViewportSize({ width, height: 800 });
    const owner = install.clients.owner, name = `Moving Coach ${width}`;
    const home = (await owner.json<{ data: RecordId }>('/api/households', 'POST', { name: 'Shared credentials ' + width })).data;
    const member = (await owner.json<{ data: Person }>('/api/members', 'POST', { householdId: home.id, firstName: 'Robin', lastName: 'Shared' + width })).data;
    const typeName = `Emergency first aid at sport ${width}`;
    const type = (await owner.json<{ data: RecordId & { revision: number } }>('/api/credentials/types', 'POST',
      { name: typeName, holders: 'both', hasNumber: false, expires: true, validityMonths: 36, restricted: false })).data;
    const record = async (issuedOn: string, expiresOn: string) => (await owner.json<{ data: RecordId }>('/api/credentials/records', 'POST',
      { typeId: type.id, memberId: member.id, issuedOn, expiresOn })).data.id;
    const lapsed = await record('2020-01-10', '2023-01-09'), current = await record('2023-01-10', '2099-01-09');
    const profile = (await owner.json<{ data: RecordId }>('/api/staff/profiles', 'POST', { displayName: name, memberId: member.id })).data;
    await owner.browser(context);
    await page.goto(gymOrigin + '/admin/staff');
    await page.getByLabel('Search profiles', { exact: true }).fill(name);
    await page.getByRole('button', { name: 'Edit ' + name, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit staff profile' }), list = dialog.getByRole('group', { name: 'Credentials to move to this profile' });
    await expect(list).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Clear selection', exact: true }).click();
    await expect(list.getByRole('checkbox')).toHaveCount(2);
    const kept = list.getByRole('checkbox', { name: /Expired/ });
    await kept.uncheck();
    await list.scrollIntoViewIfNeeded();
    for (const row of await list.locator('label').all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await info.attach('staff-credential-moves-' + width, { body: await page.screenshot(), contentType: 'image/png' });
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    // One added meanwhile: nothing is saved, and the form shows the list with it, keeping what was picked.
    const added = await record('2024-01-10', '2099-06-09'), save = dialog.getByRole('button', { name: 'Save profile', exact: true });
    await save.click();
    await expect(dialog.getByRole('alert')).toContainText("The member's credentials changed while you were editing, so nothing was saved.");
    await expect(list.getByRole('checkbox')).toHaveCount(3);
    await expect(kept).not.toBeChecked();
    await info.attach('staff-credential-moves-again-' + width, { body: await page.screenshot(), contentType: 'image/png' });
    await save.click();
    await expect(dialog).toHaveCount(0);
    const held = async (path: string) => (await owner.json<{ data: { credentials: { type: RecordId; history: RecordId[] }[] } }>(path)).data.credentials
      .find((row) => row.type.id === type.id)!.history.map((row) => row.id).sort();
    expect(await held('/api/credentials/members/' + member.id)).toEqual([lapsed]);
    expect(await held('/api/credentials/staff/' + profile.id)).toEqual([current, added].sort());
    // The install is shared with the specs after this one, which show no such type.
    await owner.json(`/api/credentials/types/${type.id}/archive`, 'POST', { revision: type.revision });
  });
  test(`a staff invitation to an address whose login has a portal password says why at ${width}px`, async ({ page, context, install }, info) => {
    await page.setViewportSize({ width, height: 800 });
    const owner = install.clients.owner, guest = new Client(gymOrigin), email = `portal-login-${width}-${Date.now()}@example.invalid`;
    const home = (await owner.json<{ data: RecordId }>('/api/households', 'POST', { name: 'Existing login ' + width })).data;
    await owner.json('/api/members', 'POST', { householdId: home.id, firstName: 'Pat', lastName: 'Portal' + width });
    const invitation = await owner.json<{ data: { invitationUrl: string } }>(`/api/households/${home.id}/portal-invitations`, 'POST', { email, scope: 'payer', delivery: 'print' });
    await guest.json('/api/portal/invitations/accept', 'POST', { token: new URL(invitation.data.invitationUrl).hash.slice(1), password });
    await owner.browser(context);
    await page.goto(gymOrigin + '/admin/staff');
    await page.getByLabel('Email address', { exact: true }).fill(email);
    await page.getByRole('button', { name: 'Invite staff', exact: true }).click();
    await expect(page.getByText("This address already has a login here, so it can't be invited as staff. Use another address.", { exact: true })).toBeVisible();
    await expect(page.getByLabel('Invitation link', { exact: true })).toHaveCount(0);
    await info.attach('staff-existing-login-' + width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
}
