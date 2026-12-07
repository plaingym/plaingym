// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A message of Gym displays or one of its panels. `opening` marks the failure of the read a panel makes as it appears:
 * nobody asked for it, so it is announced but leaves focus and the page where they are. Other errors take focus.
 * `retry` marks a failed read that the message offers to repeat; its text (`loadFailed`) tells only of the read, as the
 * change before it may have been saved, and leaves "Try again" to the button.
 */
export interface DisplayMessage { readonly error: boolean; readonly text: string; readonly opening?: boolean; readonly retry?: boolean }

/** What Settings → Gym displays gives each panel under the display link. */
export interface DisplayPanelProps {
  /** The display link's token, or null while the link is off: panels build their items' URLs and QR codes from it. */
  readonly token: string | null;
  /** The gym's display settings revision, shared by the link and the leaderboard settings. */
  readonly revision: number;
  /** Reports the revision a save produced, so the link's own actions send it next. */
  readonly onRevision: (revision: number) => void;
}
