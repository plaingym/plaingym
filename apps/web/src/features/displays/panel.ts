// SPDX-License-Identifier: AGPL-3.0-only

/** What Settings → Gym displays gives each panel under the display link. */
export interface DisplayPanelProps {
  /** The display link's token, or null while the link is off: panels build their items' URLs and QR codes from it. */
  readonly token: string | null;
  /** The gym's display settings revision, shared by the link and the leaderboard settings. */
  readonly revision: number;
  /** Reports the revision a save produced, so the link's own actions send it next. */
  readonly onRevision: (revision: number) => void;
}
