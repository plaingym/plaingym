// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { brandHoldMs, useBrandTheme } from './brand.js';

const bootstrap = vi.hoisted(() => ({ gym: {} as { brand?: { version: number; scheme?: 'light' | 'dark' } } }));
vi.mock('./context.js', () => ({ useBootstrap: () => ({ data: bootstrap }) }));
const sheet = () => document.head.querySelector<HTMLLinkElement>('link[data-brand]');
const sheets = () => [...document.head.querySelectorAll<HTMLLinkElement>('link[data-brand]')];
const root = document.documentElement;
afterEach(() => { cleanup(); root.className = ''; localStorage.clear(); bootstrap.gym = {}; document.head.innerHTML = ''; });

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

  it('applies the scheme class and brand stylesheet before paint', () => {
    bootstrap.gym = { brand: { version: 8, scheme: 'dark' } };
    root.className = 'light';
    let classBeforePaint = '';
    let hrefBeforePaint: string | null = null;
    function Probe() {
      useBrandTheme();
      useLayoutEffect(() => {
        classBeforePaint = root.className;
        hrefBeforePaint = sheet()?.getAttribute('href') ?? null;
      });
      return null;
    }
    render(<Probe />);
    expect(classBeforePaint).toBe('dark');
    expect(hrefBeforePaint).toBe('/public/pages/theme.css?screen=app&v=8');
  });

  it('keeps the old stylesheet until the new version loads, and drops all links on unmount', () => {
    bootstrap.gym = { brand: { version: 7 } };
    const view = renderHook(() => useBrandTheme());
    const first = sheets()[0]!;
    expect(first.getAttribute('href')).toBe('/public/pages/theme.css?screen=app&v=7');
    act(() => { first.dispatchEvent(new Event('load')); });

    bootstrap.gym = { brand: { version: 8 } };
    view.rerender();
    expect(sheets().map((el) => el.getAttribute('href'))).toEqual([
      '/public/pages/theme.css?screen=app&v=7',
      '/public/pages/theme.css?screen=app&v=8',
    ]);

    const second = sheets()[1]!;
    act(() => { second.dispatchEvent(new Event('load')); });
    expect(sheets().map((el) => el.getAttribute('href'))).toEqual([
      '/public/pages/theme.css?screen=app&v=8',
    ]);

    view.unmount();
    expect(sheets()).toEqual([]);
  });

  it('keeps the old stylesheet when the new version fails to load', () => {
    bootstrap.gym = { brand: { version: 7 } };
    const view = renderHook(() => useBrandTheme());
    const first = sheets()[0]!;
    act(() => { first.dispatchEvent(new Event('load')); });

    bootstrap.gym = { brand: { version: 8 } };
    view.rerender();
    const second = sheets()[1]!;
    expect(second.getAttribute('href')).toBe('/public/pages/theme.css?screen=app&v=8');

    act(() => { second.dispatchEvent(new Event('error')); });
    expect(sheets().map((el) => el.getAttribute('href'))).toEqual([
      '/public/pages/theme.css?screen=app&v=7',
    ]);

    bootstrap.gym = {};
    view.rerender();
    expect(sheets()).toEqual([]);
  });

  it('shows a gym without brand tokens at once', () => {
    const view = renderHook(() => useBrandTheme());
    expect(view.result.current).toBe(true);
  });

  it('holds a branded screen until its stylesheet loads, with the look already set', () => {
    bootstrap.gym = { brand: { version: 7, scheme: 'dark' } };
    root.className = 'light';
    const view = renderHook(() => useBrandTheme());
    expect(view.result.current).toBe(false);
    expect(root.className).toBe('dark');
    act(() => { sheets()[0]!.dispatchEvent(new Event('load')); });
    expect(view.result.current).toBe(true);
  });

  it('shows the screen when the stylesheet fails', () => {
    bootstrap.gym = { brand: { version: 7 } };
    const view = renderHook(() => useBrandTheme());
    expect(view.result.current).toBe(false);
    act(() => { sheets()[0]!.dispatchEvent(new Event('error')); });
    expect(view.result.current).toBe(true);
  });

  it('shows the screen after the time limit when the stylesheet never answers', () => {
    vi.useFakeTimers();
    try {
      bootstrap.gym = { brand: { version: 7 } };
      const view = renderHook(() => useBrandTheme());
      expect(view.result.current).toBe(false);
      act(() => { vi.advanceTimersByTime(brandHoldMs - 1); });
      expect(view.result.current).toBe(false);
      act(() => { vi.advanceTimersByTime(1); });
      expect(view.result.current).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('changes the look together with the new stylesheet, and the screen stays shown meanwhile', () => {
    bootstrap.gym = { brand: { version: 7, scheme: 'light' } };
    const view = renderHook(() => useBrandTheme());
    act(() => { sheets()[0]!.dispatchEvent(new Event('load')); });
    expect(root.className).toBe('light');

    bootstrap.gym = { brand: { version: 8, scheme: 'dark' } };
    view.rerender();
    expect(view.result.current).toBe(true);
    expect(root.className).toBe('light');
    act(() => { sheets()[1]!.dispatchEvent(new Event('load')); });
    expect(root.className).toBe('dark');
  });

  it('keeps a shown screen when the brand arrives late', () => {
    const view = renderHook(() => useBrandTheme());
    expect(view.result.current).toBe(true);
    bootstrap.gym = { brand: { version: 7, scheme: 'dark' } };
    view.rerender();
    expect(view.result.current).toBe(true);
  });

  it('follows a returning brand from its own scheme', () => {
    bootstrap.gym = { brand: { version: 7, scheme: 'light' } };
    const view = renderHook(() => useBrandTheme());
    act(() => { sheets()[0]!.dispatchEvent(new Event('load')); });
    bootstrap.gym = {};
    view.rerender();
    bootstrap.gym = { brand: { version: 9, scheme: 'dark' } };
    view.rerender();
    expect(root.className).toBe('dark');
  });

  it('replaces a superseded pending stylesheet without dropping the active one', () => {
    bootstrap.gym = { brand: { version: 7 } };
    const view = renderHook(() => useBrandTheme());
    act(() => { sheets()[0]!.dispatchEvent(new Event('load')); });

    bootstrap.gym = { brand: { version: 8 } };
    view.rerender();
    bootstrap.gym = { brand: { version: 9 } };
    view.rerender();
    expect(sheets().map((el) => el.getAttribute('href'))).toEqual([
      '/public/pages/theme.css?screen=app&v=7',
      '/public/pages/theme.css?screen=app&v=9',
    ]);

    act(() => { sheets()[1]!.dispatchEvent(new Event('load')); });
    expect(sheets().map((el) => el.getAttribute('href'))).toEqual([
      '/public/pages/theme.css?screen=app&v=9',
    ]);
  });
});
