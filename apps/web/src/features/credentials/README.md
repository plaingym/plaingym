<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Credentials screens

* `settings.tsx`: **Settings → Credentials** (`settings.manage`): the gym's types with their core fields, archived
  ones on request, add, edit, archive, restore and delete (a type with records is archived instead).
  `type-editor.tsx` is the type dialog; restricted is offered only when a type is added.
* `member-tab.tsx`: the member profile's **Credentials** tab (`credentials.read`) and a staff profile's section in
  the staff page's profile dialog. `useCredentialTypesListed` keeps both out until the gym has a type the person may
  see; the tab registers it as its `listed` hook.
* `holder-panel.tsx`: one holder's credentials with their state badges (`state-badge.tsx`), record details and
  history, and add, renew, edit and revoke for `credentials.manage` (`record-dialog.tsx`). A staff profile linked to a
  member shows the member's records.
* `api.ts`: the client and react-query keys; every read sits under `['credentials', gymId]`.

## Option slots

`options.ts` gathers panels from two globs, so a later option adds one file and touches nothing else here:

* `options/<name>.type.tsx` default-exports a panel shown in an existing type's editor, below the core fields, with
  `{ type, client, saved }`.
* `options/<name>.gym.tsx` default-exports a panel shown under the type list, with `{ settings, types, client, saved }`;
  the section reads `/api/credentials/settings` only when such a panel exists.

A file may also export `order` (lower first, then by file name). Call `saved()` after saving to reload the types.
