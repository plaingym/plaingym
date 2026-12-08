// SPDX-License-Identifier: AGPL-3.0-only
// How a native date or time field must read in the English pictures. product.test.mjs imports this file with Node
// alone, so it keeps to syntax Node can strip.

const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const date = (value: string) => value ? `${value.slice(5, 7)}/${value.slice(8, 10)}/${value.slice(0, 4)}` : 'mm/dd/yyyy';

/** A field shows its seconds when they aren't zero or its step asks for them. */
function times(value: string): string[] {
  if (!value) return ['--:----', '--:--:----'];
  const [hour, minute, second = '00'] = value.split(':');
  const clock = `${String(Number(hour) % 12 || 12).padStart(2, '0')}:${minute}`, half = Number(hour) < 12 ? 'AM' : 'PM';
  return second === '00' ? [clock + half, `${clock}:00${half}`] : [`${clock}:${second}${half}`];
}

/** The US wordings of a field's value, without spaces, by the field's type. */
const wordings: Record<string, (value: string) => string[]> = {
  date: value => [date(value)],
  month: value => [value ? months[Number(value.slice(5, 7)) - 1] + value.slice(0, 4) : '-------------'],
  time: times,
  'datetime-local': value => {
    const [day = '', clock = ''] = value.split('T');
    // A comma may stand before the time.
    return times(clock).flatMap(time => [date(day) + time, `${date(day)},${time}`]);
  },
};

/** The input types a browser words by its own locale. */
export const dateFieldTypes = Object.keys(wordings);

/** Whether a field of this type holding this value shows it the US way. Spaces and invisible direction marks don't count. */
export function readsUs(type: string, value: string, shown: string): boolean {
  return wordings[type]?.(value).includes(shown.replace(/[\s\p{Bidi_Control}]/gu, '')) ?? false;
}

/** An attribute of a debugging protocol node, whose list alternates names and values. */
export function attributeValue(attributes: readonly string[] | undefined, name: string): string {
  const at = attributes?.findIndex((entry, index) => index % 2 === 0 && entry === name) ?? -1;
  return at < 0 ? '' : attributes![at + 1] ?? '';
}
