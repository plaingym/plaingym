<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Documentation

| Document | For | What it covers |
| :--- | :--- | :--- |
| [install.md](install.md) | Gym owners | Install PlainGym on a new server: DNS, SSH, one command, the setup link. |
| [install-nas.md](install-nas.md) | Gym owners | Install PlainGym on a NAS with the Synology install script (run once from Task Scheduler) or from one Compose file: why a server is usually better, the values to fill in, how visitors reach it (a Cloudflare Tunnel, the NAS's reverse proxy, router ports, or local test mode and leaving it), where the setup link appears, backups and updating by hand. |
| [updating.md](updating.md) | Gym owners | What happens each night: the automatic patch update, where to see its result, and what to do when it fails. |
| [update-by-hand.md](update-by-hand.md) | Gym owners | Update to a minor or major release by hand, and roll back to the previous version. |
| [restoring.md](restoring.md) | Gym owners | Restore after losing a server: from the setup wizard or the command line, and what to check afterwards. |
| [self-hosting.md](self-hosting.md) | Gym owners and operators | The overview: requirements, the setup wizard, Stripe, sign-in, backups, updates, day-to-day operation, rotating the encryption key. |
| [install-reference.md](install-reference.md) | Operators | The installer's checks and steps, the DNS check, cloud-init, Docker Compose by hand, and the update timer on a hand-made install. |
| [cloudflare.md](cloudflare.md) | Gym owners and operators | Putting the server behind Cloudflare's proxy: settings, the rate-limit rule, the NAS install's Cloudflare Tunnel, the optional secret header, and what can go wrong. |
| [update-reference.md](update-reference.md) | Operators | The updater's details: banner rules, kept images, host files, the signing key, rollback floors and forward recovery. |
| [restore-reference.md](restore-reference.md) | Operators | Backup keys, payment reconciliation after a restore, every restore error, and resuming an interrupted restore. |
| [versioning.md](versioning.md) | Owners and maintainers | Version meanings, compatibility, build identity, and preparing a signed release. |
| [importing.md](importing.md) | Gym owners | Importing members, memberships, ranks and attendance from another system with CSV files. |
| [card-recollection.md](card-recollection.md) | Gym owners | Collecting cards again after an import, with campaign links. |
| [member-portal.md](member-portal.md) | Gym owners and staff | Class and booking rules, inviting members to the portal, and what members see. |
| [private-lessons.md](private-lessons.md) | Gym owners, staff and contributors | Private lessons: the gym's rules, when an instructor's time is open, the rules a booking keeps, and how they stay apart from memberships and class packs. |
| [credentials.md](credentials.md) | Gym owners, staff and contributors | Credentials: the types a gym keeps on record, records with their history and states, restricted types such as a background check, credentials holders send in and staff review, warnings where staff act, the check-in requirement with its grace period and staff override, promotion and coaching requirements with their overrides and the lapsed coach badge, expiry reminders, the weekly staff digest, who sees what, and erasure. |
| [website-design.md](website-design.md) | Gym owners | Giving the gym website its own look: the design kit, asking an AI assistant for the stylesheet, uploading, your own HTML and pages, warnings and refusals, previewing and publishing, and using an uploaded font on the other screens. |
| [gym-displays.md](gym-displays.md) | Gym owners and staff | The display link for the gym's tablet or TV, its hub, the weekly check-in leaderboard and hiding a member from it, gym documents (text, PDF, image), and round timers. |
| [going-live.md](going-live.md) | Gym owners | Turning on billing and member emails: readiness checklist, switching over, first billing cycle. |
| [demo.md](demo.md) | Gym owners and evaluators | Running a sandbox demo on your computer or a server. |
| [configuration.md](configuration.md) | Operators | Every environment variable, with its default and meaning. |
| [operator-api.md](operator-api.md) | Operators of multi-gym installs | The operator API: turning it on, its token and failed-attempt limit, its OpenAPI document, gym statuses, each action with its `gym-app gyms` command, and what to do after restoring the install's database. |
| [development.md](development.md) | Contributors | Running PlainGym from a checkout, the sandbox demo over local HTTPS, builds, and the tests and checks a branch passes. |
| [ui-guidelines.md](ui-guidelines.md) | Contributors and reviewers | How screens look, read and behave: page anatomy, actions, text density and help popovers, copy, states, forms, tables, dialogs, the three screen sizes, theme and color, and each surface. |
| [architecture.md](architecture.md) | Contributors | How the server, web app, database and jobs fit together, and where each part lives. |
| [security-model.md](security-model.md) | Contributors, reviewers, operators | Gym and household isolation, roles and capabilities, sign-in, request protections, secrets and personal data. |

A gym owner who starts from nothing reads the guides in this order: [install](install.md),
the setup wizard in [self-hosting.md](self-hosting.md#setup-wizard),
[importing](importing.md), [card re-collection](card-recollection.md), the
[member portal](member-portal.md), then [going live](going-live.md); [what happens each night](updating.md),
[updating by hand](update-by-hand.md) and [restoring](restoring.md) are for later. Each of these
task pages links to a reference page (the operator's detail) for what it leaves out.

These pages are overviews. The details live next to the code, in the READMEs they
link to (`packages/db/README.md`, `apps/server/src/infra/*/README.md`, each area's
README, `deploy/README.md`, `e2e/README.md`). The root [`README.md`](../README.md) is the
project's front page; see [development](development.md) for local development, [`CONTRIBUTING.md`](../CONTRIBUTING.md)
for contributing, and [`SECURITY.md`](../SECURITY.md) to report a vulnerability.

## Keeping them current

The documentation describes the code on `main`, as it is. A change that alters
what a page says (a new setting, route surface, permission, setup step, deploy
step or security rule) updates that page in the same commit. Two tests keep the
tables honest: `configuration.docs.test.ts` fails when the server reads an
environment variable [configuration.md](configuration.md) doesn't list, and
`permissions.docs.test.ts` fails when the capability tables in
[security-model.md](security-model.md) differ from
`packages/shared/src/permissions.ts`.
