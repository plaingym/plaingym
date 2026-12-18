// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QrCheckin } from './qr.js';
import { qrCheckin } from './qr.api.js';
import { KioskAuthError } from './api.js';
import { scanQrCamera } from './qr.scanner.js';
import { breaksAnywhere } from '../../components/ui/wrap.test-helper.js';

vi.mock('../../app/context.js', () => ({ useBootstrap: () => ({ data: { gym: { timezone: 'America/Los_Angeles' } } }) }));
vi.mock('./qr.api.js', () => ({ qrCheckin: vi.fn() }));
vi.mock('./qr.scanner.js', () => ({ scanQrCamera: vi.fn() }));
vi.mock('./feedback.js', () => ({ playTone: vi.fn() }));
const code = 'pgci1_' + 'a'.repeat(43), member = { id: '00000000-0000-7000-8000-000000000001', firstName: 'Dana', lastInitial: 'P', photoUrl: null };
let found: (code: string) => void, stop: ReturnType<typeof vi.fn<() => void>>;
const flow = () => ({ token: 'device', onUnauthorized: vi.fn(), onClose: vi.fn(), onNamePin: vi.fn(), onProgress: vi.fn() });
const setCamera = (value: unknown) => Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value });
beforeEach(() => {
  stop = vi.fn();
  setCamera({ getUserMedia: vi.fn(), enumerateDevices: vi.fn().mockResolvedValue([{ kind: 'videoinput' }]) });
  vi.mocked(scanQrCamera).mockImplementation(async (_video, onCode) => { found = onCode; return { stop }; });
  vi.mocked(qrCheckin).mockResolvedValue({ status: 'select_session', member, sessions: [] });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); setCamera(undefined); });
it('shows the QR class picker in the gym zone when the device is a day ahead', async () => {
  vi.stubEnv('TZ', 'Asia/Tokyo');
  vi.mocked(qrCheckin).mockResolvedValue({ status: 'select_session', member,
    sessions: [{ id: '00000000-0000-7000-8000-000000000003', name: 'Evening class', startsAt: '2026-11-02T00:30:00Z', endsAt: '2026-11-02T01:30:00Z' }] });
  render(<QrCheckin {...flow()}/>); await start(); await scan();
  expect(screen.getByRole('button', { name: 'Evening class · 4:30 PM' })).toBeDefined();
  vi.unstubAllEnvs();
});
/** The page mounts the flow already open, so the camera starts without a tap. */
async function start() { await act(async () => { await Promise.resolve(); }); }
async function scan() { await act(async () => { found(code); }); }
it('retries camera access directly after permission is allowed', async () => {
  vi.mocked(scanQrCamera).mockRejectedValueOnce(new Error('permission denied'));
  render(<QrCheckin {...flow()}/>); await start();
  expect(screen.getByText(/Allow camera access/)).toBeDefined();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  expect(scanQrCamera).toHaveBeenCalledTimes(2);
  await scan();
  expect(screen.getByText('Dana P.')).toBeDefined();
});
it('offers a working retry when device enumeration fails', async () => {
  setCamera({ getUserMedia: vi.fn(), enumerateDevices: vi.fn().mockRejectedValue(new Error('unavailable')) });
  render(<QrCheckin {...flow()}/>); await start();
  expect(screen.getByText(/Allow camera access/)).toBeDefined();
  expect(screen.getByRole('button', { name: 'Use name and PIN' })).toBeDefined();
  setCamera({ getUserMedia: vi.fn(), enumerateDevices: vi.fn().mockResolvedValue([{ kind: 'videoinput' }]) });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  expect(scanQrCamera).toHaveBeenCalledOnce();
});
it('scans, prompts for a class or open mat, then clears the person and code', async () => {
  const props = flow();
  render(<QrCheckin {...props}/>);
  await start(); await scan();
  expect(qrCheckin).toHaveBeenCalledWith('device', code, undefined);
  expect(screen.getByText('Dana P.')).toBeDefined();
  vi.mocked(qrCheckin).mockResolvedValue({ status: 'checked_in', member });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open training' })); });
  expect(qrCheckin).toHaveBeenLastCalledWith('device', code, null);
  expect(screen.getByText('Checked in')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Start over' }));
  expect(screen.queryByText('Dana P.')).toBeNull(); expect(stop).toHaveBeenCalled();
  expect(props.onClose).toHaveBeenCalledOnce();
});
it('wraps a class name with no break opportunity inside its button and keeps the other labels whole', async () => {
  const long = 'Fundamentals'.padEnd(56, 'x');
  vi.mocked(qrCheckin).mockResolvedValue({ status: 'select_session', member,
    sessions: [{ id: '00000000-0000-7000-8000-000000000003', name: long, startsAt: '2026-10-22T18:00:00Z', endsAt: '2026-10-22T19:00:00Z' }] });
  render(<QrCheckin {...flow()}/>); await start(); await scan();
  expect(breaksAnywhere(screen.getByRole('button', { name: new RegExp(long) }))).toBe(true);
  expect(breaksAnywhere(screen.getByRole('button', { name: 'Open training' }))).toBe(false);
});
it('shows only the neutral message for a revoked code or standing failure', async () => {
  vi.mocked(qrCheckin).mockResolvedValue({ status: 'see_front_desk' });
  render(<QrCheckin {...flow()}/>); await start(); await scan();
  expect(screen.getByText('Please see the front desk')).toBeDefined();
  expect(document.body.textContent).not.toMatch(/balance|amount|waiver|billing|Dana/);
});
it('reports scan and response progress to the page that owns the idle timer', async () => {
  const props = flow();
  const result = { status: 'checked_in' as const, member };
  vi.mocked(qrCheckin).mockResolvedValue(result);
  render(<QrCheckin {...props}/>); await start(); await scan();
  expect(props.onProgress.mock.calls).toEqual([[], [result]]);
});
it('offers name and PIN after camera denial and returns to setup for a revoked device', async () => {
  vi.mocked(scanQrCamera).mockRejectedValueOnce(new Error('permission denied'));
  const props = flow(); render(<QrCheckin {...props}/>); await start();
  expect(screen.getByText(/Allow camera access/)).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Use name and PIN' }));
  expect(props.onNamePin).toHaveBeenCalledOnce();
  cleanup();
  const revoked = flow(); render(<QrCheckin {...revoked}/>); await start();
  vi.mocked(qrCheckin).mockRejectedValueOnce(new KioskAuthError()); await scan();
  expect(revoked.onUnauthorized).toHaveBeenCalledTimes(1);
});
it.each([false, true])('offers a fresh scan after a request error (class selection: %s)', async (selecting) => {
  render(<QrCheckin {...flow()}/>); await start();
  if (selecting) await scan();
  vi.mocked(qrCheckin).mockRejectedValueOnce(new Error('offline'));
  if (selecting) await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open training' })); });
  else await scan();
  expect(stop).toHaveBeenCalled();
  expect(screen.queryByText('Dana P.')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Open training' })).toBeNull();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  expect(scanQrCamera).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('Dana P.')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Open training' })).toBeNull();
  vi.mocked(qrCheckin).mockResolvedValueOnce({ status: 'checked_in', member });
  await scan();
  expect(screen.getByText('Checked in')).toBeDefined();
  expect(qrCheckin).toHaveBeenLastCalledWith('device', code, undefined);
});
it('does not start scanning when enumeration finds only audio devices', async () => {
  setCamera({ getUserMedia: vi.fn(), enumerateDevices: vi.fn().mockResolvedValue([{ kind: 'audioinput' }]) });
  render(<QrCheckin {...flow()}/>); await start();
  expect(scanQrCamera).not.toHaveBeenCalled();
  expect(screen.getByText(/can't scan a QR code/)).toBeDefined();
  expect(screen.getByRole('button', { name: 'Use name and PIN' })).toBeDefined();
});
it('handles failed enumeration and ignores enumeration after unmount', async () => {
  setCamera({ getUserMedia: vi.fn(), enumerateDevices: vi.fn().mockRejectedValue(new Error('denied')) });
  const view = render(<QrCheckin {...flow()}/>); await start();
  expect(screen.getByText(/Allow camera access/)).toBeDefined();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeDefined();
  expect(scanQrCamera).not.toHaveBeenCalled(); view.unmount();
  let finish!: (value: { kind: string }[]) => void;
  setCamera({ getUserMedia: vi.fn(), enumerateDevices: () => new Promise((resolve) => { finish = resolve; }) });
  const late = render(<QrCheckin {...flow()}/>); late.unmount();
  await act(async () => { finish([{ kind: 'videoinput' }]); });
  expect(scanQrCamera).not.toHaveBeenCalled();
});
it('says so and offers name and PIN where the device has no camera', async () => {
  setCamera(undefined);
  const props = flow(); render(<QrCheckin {...props}/>); await start();
  expect(scanQrCamera).not.toHaveBeenCalled();
  expect(screen.getByText(/can't scan a QR code/)).toBeDefined();
  const usePin = screen.getByRole('button', { name: 'Use name and PIN' });
  expect(usePin.classList.contains('bg-primary')).toBe(true);
  expect(screen.getByRole('button', { name: 'Start over' }).classList.contains('border')).toBe(true);
  fireEvent.click(usePin);
  expect(props.onNamePin).toHaveBeenCalledOnce();
});
it('keeps Try again as the filled primary action on camera and request errors', async () => {
  vi.mocked(scanQrCamera).mockRejectedValueOnce(new Error('permission denied'));
  render(<QrCheckin {...flow()}/>); await start();
  expect(screen.getByRole('button', { name: 'Try again' }).classList.contains('bg-primary')).toBe(true);
  expect(screen.getByRole('button', { name: 'Use name and PIN' }).classList.contains('border')).toBe(true);
  cleanup();
  render(<QrCheckin {...flow()}/>); await start();
  vi.mocked(qrCheckin).mockRejectedValueOnce(new Error('offline'));
  await scan();
  expect(screen.getByRole('button', { name: 'Try again' }).classList.contains('bg-primary')).toBe(true);
  expect(screen.getByRole('button', { name: 'Use name and PIN' }).classList.contains('border')).toBe(true);
});
it('fills Start over for a result that needs no class choice and keeps it outlined otherwise', async () => {
  const filled = () => screen.getByRole('button', { name: 'Start over' }).classList.contains('bg-primary');
  for (const status of ['checked_in', 'already_checked_in'] as const) {
    vi.mocked(qrCheckin).mockResolvedValue({ status, member } as never);
    render(<QrCheckin {...flow()}/>); await start(); await scan();
    expect(filled()).toBe(true);
    cleanup();
  }
  vi.mocked(qrCheckin).mockResolvedValue({ status: 'see_front_desk' });
  render(<QrCheckin {...flow()}/>); await start(); await scan();
  expect(filled()).toBe(true);
  cleanup();
  render(<QrCheckin {...flow()}/>); await start();
  expect(filled()).toBe(false);
  vi.mocked(qrCheckin).mockResolvedValue({ status: 'select_session', member, sessions: [] });
  await scan();
  expect(filled()).toBe(false);
  cleanup();
  vi.mocked(qrCheckin).mockRejectedValue(new Error('offline'));
  render(<QrCheckin {...flow()}/>); await start(); await scan();
  expect(filled()).toBe(false);
});
it('ignores a request that finishes after Start over and stops a late camera grant after unmount', async () => {
  let finish!: (value: { status: 'checked_in'; member: typeof member }) => void;
  vi.mocked(qrCheckin).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const view = render(<QrCheckin {...flow()}/>); await start(); await scan();
  fireEvent.click(screen.getByRole('button', { name: 'Start over' }));
  await act(async () => { finish({ status: 'checked_in', member }); });
  expect(screen.queryByText('Dana P.')).toBeNull();
  view.unmount();
  let grant!: (value: { stop: typeof stop }) => void;
  vi.mocked(scanQrCamera).mockImplementationOnce(() => new Promise((resolve) => { grant = resolve; }));
  const late = render(<QrCheckin {...flow()}/>); await start(); late.unmount(); await act(async () => { grant({ stop }); }); expect(stop).toHaveBeenCalled();
});
