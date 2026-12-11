// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AdminShell } from '../app/admin-shell.js';
import type { ShellBootstrap } from '../app/services.js';
import { PortalLayout } from '../features/portal/shell/shell.js';
import { TestInstallBanner } from './test-install-banner.js';

const base: ShellBootstrap = { gym: { id: 'gym-a', name: 'Training Academy', timezone: 'UTC', currency: 'USD', enabledModules: [] },
  session: { userId: 'owner', displayName: 'Dana', roles: ['owner'], member: false }, login: { password: true, magicLink: false } };
const widths = [360, 1280] as const;

function atWidth(width: number) {
  const before = window.innerWidth;
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  return () => { Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: before }); };
}
async function show(element: ReactNode) {
  const root = createRootRoute({ component: () => element });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  render(<QueryClientProvider client={new QueryClient()}><RouterProvider router={router} /></QueryClientProvider>);
  await screen.findByText('Child content');
}
const banner = () => screen.queryByTestId('test-install-banner');
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('the test install banner', () => {
  it('says the install is for testing and what comes before payments and members', () => {
    render(<TestInstallBanner shown />);
    expect(banner()?.textContent).toBe('Test install: for trying the app on your network. Set up a Cloudflare Tunnel or router ports before taking payments or inviting members.');
    expect(banner()?.getAttribute('role')).toBe('note');
  });
  it('is nothing with the flag off', () => {
    const { container } = render(<><TestInstallBanner shown={false} /><TestInstallBanner shown={undefined} /></>);
    expect(container.innerHTML).toBe('');
  });
  // Wraps at any width: no fixed width, no nowrap, so a 360 px phone never scrolls sideways.
  it('fits a phone', () => {
    render(<TestInstallBanner shown />);
    expect(banner()!.className).not.toMatch(/\b(w-\[|min-w-|whitespace-nowrap|truncate)/);
  });
});

describe.each(widths)('at %i px', (width) => {
  it('shows above every admin page, under the header', async () => {
    const restore = atWidth(width);
    try {
      await show(<AdminShell state={{ ...base, session: base.session!, testInstall: true }} entries={[]} onSignOut={vi.fn()}><p>Child content</p></AdminShell>);
      const shown = banner()!;
      expect(shown).not.toBeNull();
      expect(screen.getByRole('banner').compareDocumentPosition(shown) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(shown.compareDocumentPosition(screen.getByRole('main')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    } finally { restore(); }
  });
  it('shows above every portal page, under the header', async () => {
    const restore = atWidth(width);
    try {
      await show(<PortalLayout name="Training Academy" person="Dana" entries={[]} onSignOut={vi.fn()} testInstall><p>Child content</p></PortalLayout>);
      const shown = banner()!;
      expect(shown).not.toBeNull();
      expect(shown.compareDocumentPosition(screen.getByRole('main')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    } finally { restore(); }
  });
  it('shows nothing in either shell with the flag off', async () => {
    const restore = atWidth(width);
    try {
      await show(<AdminShell state={{ ...base, session: base.session! }} entries={[]} onSignOut={vi.fn()}><p>Child content</p></AdminShell>);
      expect(banner()).toBeNull();
      cleanup();
      await show(<PortalLayout name="Training Academy" person="Dana" entries={[]} onSignOut={vi.fn()}><p>Child content</p></PortalLayout>);
      expect(banner()).toBeNull();
    } finally { restore(); }
  });
});
