// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import { useBrandTheme } from './brand.js';

const bootstrap = vi.hoisted(() => ({ gym: {} as { brand?: { version: number; scheme?: 'light' | 'dark' } } }));
vi.mock('./context.js', () => ({ useBootstrap: () => ({ data: bootstrap }) }));
const sheet = () => document.head.querySelector<HTMLLinkElement>('link[data-brand]');
const root = document.documentElement;
afterEach(() => { cleanup(); root.className = ''; localStorage.clear(); bootstrap.gym = {}; });

describe('the portal and kiosk brand', () => {
  it('changes nothing for a gym without brand tokens', () => {
    root.className = 'theme-system';
    renderHook(() => useBrandTheme());
    expect(sheet()).toBeNull();
    expect(root.className).toBe('theme-system');
  });

  it('loads the gym\'s stylesheet while the screen is open, keeping the device\'s light or dark look', () => {
    bootstrap.gym = { brand: { version: 7 } };
    root.className = 'theme-system';
    const view = renderHook(() => useBrandTheme());
    expect(sheet()?.getAttribute('href')).toBe('/public/pages/theme.css?screen=app&v=7');
    expect(root.className).toBe('theme-system');
    view.unmount();
    expect(sheet()).toBeNull();
  });

  it('holds the look the gym\'s colors set over the stored choice, and gives the choice back on leaving', async () => {
    bootstrap.gym = { brand: { version: 8, scheme: 'dark' } };
    localStorage.setItem('plaingym.theme', 'light');
    root.className = 'light';
    const view = renderHook(() => useBrandTheme());
    expect(root.className).toBe('dark');
    root.className = 'theme-system';
    await vi.waitFor(() => expect(root.className).toBe('dark'));
    view.unmount();
    expect(root.className).toBe('light');
  });
});
