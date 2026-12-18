// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CountrySearch } from '../country-search.js';
import { Autocomplete } from './autocomplete.js';
import { Input } from './input.js';
import { Select } from './select.js';

afterEach(cleanup);

it.each([
  ['Input', <Input key="i" aria-label="Name" disabled />],
  ['Select', <Select key="s" aria-label="Name" disabled><option>One</option></Select>],
])('a disabled %s shows the muted fill and readable text, not half opacity', (_name, control) => {
  render(control);
  const className = screen.getByLabelText('Name').className;
  expect(className).toContain('disabled:bg-muted');
  expect(className).toContain('disabled:text-muted-foreground');
  expect(className).not.toContain('opacity');
});

const noop = () => undefined;
it('the default validation message names no kind of item, and a caller can name one', () => {
  const view = render(<Autocomplete label="Thing" query="x" value="" options={[]} onQueryChange={noop} onChange={noop} required />);
  const message = (screen.getByRole('combobox') as HTMLInputElement).validationMessage;
  expect(message).not.toBe('');
  expect(message.toLowerCase()).not.toContain('household');
  view.rerender(<Autocomplete label="Thing" query="x" value="" options={[]} onQueryChange={noop} onChange={noop} required selectMessage="Select a thing." />);
  expect((screen.getByRole('combobox') as HTMLInputElement).validationMessage).toBe('Select a thing.');
});

it('a country field says to select a country, not a household', async () => {
  render(<CountrySearch label="Country" value="" onChange={noop} />);
  await userEvent.type(screen.getByRole('combobox'), 'Bra');
  const message = (screen.getByRole('combobox') as HTMLInputElement).validationMessage;
  expect(message.toLowerCase()).toContain('country');
  expect(message.toLowerCase()).not.toContain('household');
});
