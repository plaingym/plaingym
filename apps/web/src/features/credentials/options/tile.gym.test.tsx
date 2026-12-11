// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CredentialSettings } from '@plaingym/shared/contracts';
import { createCredentialClient } from '../api.js';
import CredentialTileOption from './tile.gym.js';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const settings = (dashboardTile: boolean, revision: number): CredentialSettings => ({ dashboardTile, staffDigest: false, revision });
function mount(value: CredentialSettings, response: Response) {
  const fetch = vi.fn(async () => response), saved = vi.fn();
  vi.stubGlobal('fetch', fetch);
  render(<CredentialTileOption settings={value} types={[]} client={createCredentialClient()} saved={saved} />);
  return { fetch, saved };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('the dashboard tile option', () => {
  it('is off until turned on, and saves the switch against the options revision', async () => {
    const { fetch, saved } = mount(settings(false, 0), json(200, { data: settings(true, 1) }));
    const box = screen.getByRole('checkbox', { name: 'Show a credentials tile on the dashboard' });
    expect(box).toHaveProperty('checked', false);
    await userEvent.click(box);
    expect(fetch).toHaveBeenCalledWith('/api/credentials/settings/dashboard-tile', expect.objectContaining({ method: 'PUT',
      body: JSON.stringify({ enabled: true, revision: 0 }) }));
    expect(await screen.findByText('Saved.')).toBeDefined();
    expect(saved).toHaveBeenCalledTimes(1);
  });
  it('says when the options changed meanwhile, and reloads them', async () => {
    const { saved } = mount(settings(true, 3), json(409, { error: { code: 'conflict', message: 'Changed', details: { reason: ['revision_conflict'] } } }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Show a credentials tile on the dashboard' }));
    expect((await screen.findByRole('alert')).textContent).toContain('changed since you opened them');
    expect(saved).toHaveBeenCalledTimes(1);
  });
});
