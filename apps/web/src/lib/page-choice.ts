// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The `?lang=` the page was opened with, captured once as the page starts: a later in-app navigation drops it from the
 * address, but the page still shows that language, so its reads keep asking for it until a sign-in settles the choice.
 */
let held: string | undefined;
export function holdPageChoice(chosen: string | null | undefined) { held = chosen || undefined; }
export const heldPageChoice = () => held;
/** A sign-in lets the saved language win again: the reads after it no longer ask for the page's choice. */
export function forgetPageChoice() { held = undefined; }
