// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { demoFlavoursResponse } from '@plaingym/shared/contracts';
import { flavourLabel, SwitchGymType, useDemoRanks, useFlavourLink } from './flavours.js';

type DemoFlavours = ReturnType<typeof demoFlavoursResponse.parse>['data'];
const context = vi.hoisted(() => ({ sandbox: true }));
vi.mock('./notice.js', async (original) => ({ ...await original<typeof import('./notice.js')>(), useDemoSandbox: () => context.sandbox }));

const judo = 'https://showcase-judo.demo.example.test/demo#kioskToken=judo';
const answer = (data: DemoFlavours) => vi.fn(async () => new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } }));
function withClient(children: ReactNode) {
  return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); context.sandbox = true; window.history.replaceState(null, '', '/'); });

it('offers each other flavour the install runs, a starting one without a link, and asks once', async () => {
  const fetch = answer({ flavour: 'bjj', ranks: true, flavours: [{ id: 'bjj', showcase: 'https://showcase.demo.example.test/demo#kioskToken=a' },
    { id: 'judo', showcase: judo }, { id: 'karate', showcase: null }] });
  vi.stubGlobal('fetch', fetch);
  render(withClient(<SwitchGymType headingId="switch" headingClassName="font-semibold" />));
  const section = await screen.findByRole('region', { name: 'Switch gym type' });
  expect(within(section).getByRole('link', { name: /Judo club/ }).getAttribute('href')).toBe(judo);
  expect(within(section).queryByRole('link', { name: /Jiu-jitsu/ })).toBeNull();
  expect(within(section).queryByRole('link', { name: /Karate/ })).toBeNull();
  expect(within(section).getByText('Karate dojo: still starting, try again in a minute')).toBeDefined();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(String((fetch.mock.calls[0] as unknown[])[0])).toContain('/api/demo/flavours');
});
it('shows nothing when the install runs one flavour, and asks nothing outside a sandbox', async () => {
  const fetch = answer({ flavour: 'bjj', ranks: true, flavours: [{ id: 'bjj', showcase: null }] });
  vi.stubGlobal('fetch', fetch);
  const { container } = render(withClient(<SwitchGymType headingId="switch" headingClassName="font-semibold" />));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(container.textContent).toBe('');
  cleanup(); fetch.mockClear(); context.sandbox = false;
  render(withClient(<SwitchGymType headingId="switch" headingClassName="font-semibold" />));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(fetch).not.toHaveBeenCalled();
});
it('reads whether the gym has ranks, as having them until it knows', async () => {
  vi.stubGlobal('fetch', answer({ flavour: 'fixture', ranks: false, flavours: [{ id: 'fixture', showcase: null }] }));
  const seen: boolean[] = [];
  function Probe() { seen.push(useDemoRanks()); return null; }
  render(withClient(<Probe />));
  await waitFor(() => expect(seen.at(-1)).toBe(false));
  expect(seen[0]).toBe(true);
});
it('opens the showcase that ?flavour= names when it is ready, and stays for one that is starting, unknown or this one', async () => {
  const data: DemoFlavours = { flavour: 'bjj', ranks: true, flavours: [{ id: 'bjj', showcase: null }, { id: 'judo', showcase: judo }, { id: 'karate', showcase: null }] };
  for (const [search, expected] of [['?flavour=judo', [judo]], ['?flavour=karate', []], ['?flavour=curling', []], ['?flavour=bjj', []]] as const) {
    vi.stubGlobal('fetch', answer(data));
    window.history.replaceState(null, '', '/demo' + search);
    const navigate = vi.fn();
    function Probe() { useFlavourLink(true, navigate); return null; }
    render(withClient(<Probe />));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(navigate.mock.calls.map(call => call[0])).toEqual(expected);
    cleanup();
  }
});
it('asks nothing without ?flavour= or in a private copy', async () => {
  const fetch = answer({ flavour: 'bjj', ranks: true, flavours: [] });
  vi.stubGlobal('fetch', fetch);
  const navigate = vi.fn();
  function Probe({ showcase }: { showcase: boolean }) { useFlavourLink(showcase, navigate); return null; }
  render(withClient(<Probe showcase />));
  window.history.replaceState(null, '', '/demo?flavour=judo');
  render(withClient(<Probe showcase={false} />));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(fetch).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});
it('names a flavour no message names by its id', () => {
  expect(flavourLabel('judo')).toBe('Judo club');
  expect(flavourLabel('fixture')).toBe('fixture');
});
it('takes no malformed flavours answer, an address that is not https among them', async () => {
  for (const data of [null, { flavour: 'Judo', ranks: true, flavours: [] }, { flavour: 'bjj', ranks: 'yes', flavours: [] },
    { flavour: 'bjj', ranks: true, flavours: [{ id: 'judo', showcase: 'javascript:alert(1)' }] }, { flavour: 'bjj', ranks: true, flavours: [null] }])
    expect(demoFlavoursResponse.safeParse({ data }).success, JSON.stringify(data)).toBe(false);
  // The component reads its answer through the same contract: a refused one offers nothing.
  const fetch = answer({ flavour: 'bjj', ranks: true, flavours: [{ id: 'bjj', showcase: null }, { id: 'judo', showcase: 'http://showcase-judo.demo.example.test/demo' }] });
  vi.stubGlobal('fetch', fetch);
  const { container } = render(withClient(<SwitchGymType headingId="switch" headingClassName="font-semibold" />));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(container.textContent).toBe('');
});
