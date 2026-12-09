// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Disclosure } from './disclosure.js';

afterEach(cleanup);

it('is closed by default and its summary toggles it', async () => {
  const user = userEvent.setup();
  const { container } = render(<Disclosure summary="How refunds work">Refunds go back to the card that paid.</Disclosure>);
  const details = container.querySelector('details')!, summary = screen.getByText('How refunds work');
  expect(details.open).toBe(false);
  expect(summary.tagName).toBe('SUMMARY');
  await user.click(summary);
  expect(details.open).toBe(true);
  await user.click(summary);
  expect(details.open).toBe(false);
});

it('keeps a 44 px summary and passes other details props through', () => {
  const { container } = render(<Disclosure summary="More" className="mt-2" id="more">Body</Disclosure>);
  expect(screen.getByText('More').className).toContain('min-h-11');
  expect(container.querySelector('details')!.id).toBe('more');
  expect(container.querySelector('details')!.className).toContain('mt-2');
});
