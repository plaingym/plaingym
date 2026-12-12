// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { invitationPage } from './profiles.accept.js';

describe('staff invitation footer version label', () => {
  it('uses the page translator for the footer version prefix and keeps English by default', () => {
    const english = invitationPage(createTranslator(locales.en ?? {}), 'Iron Gym', true, 'nonce').toString();
    expect(english).toContain('<span class="sr-only">Version </span>');
    const probe = createTranslator({ ...locales.en, 'shell/shell': { ...locales.en?.['shell/shell'], versionPrefix: 'Probe' } });
    expect(invitationPage(probe, 'Iron Gym', true, 'nonce').toString()).toContain('<span class="sr-only">Probe </span>');
  });
});
describe('staff invitation card', () => {
  it('names the gym under the title, inside the card with the form, and escapes the name', () => {
    const page = invitationPage(createTranslator(locales.en ?? {}), 'Iron <Gym> & Co', false, 'nonce').toString() as string;
    expect(page).toContain('Iron &lt;Gym&gt; &amp; Co');
    const card = page.slice(page.indexOf('<section'), page.indexOf('</section>'));
    for (const part of ['<h1', 'Iron &lt;Gym', '<form id="invite"', 'id="success"']) expect(card).toContain(part);
    expect(card).not.toContain('<footer');
  });
});
