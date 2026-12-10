<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Versions and releases

PlainGym uses [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html),
[Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/), and
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/).
The root `package.json` is the product version. Every workspace package is private
and has that same version; packages are not released separately. The first public
stable release was `1.0.0`. Before it, `main` was published as nightly `v0.Y.Z`
prereleases. Since then the head of `next` is published each night as
`vX.(Y+1).0-nightly.N`, a prerelease of the minor after the newest stable release
`vX.Y.Z` merged into `next`, signed with the prerelease key (`deploy/README.md`,
"Prereleases"). A nightly sorts above every `vX.Y.*` release and below `vX.(Y+1).0`;
the nightlies of one minor sort by `N` as a number.

## Compatibility from 1.0

| Part | Changes | Installation |
| --- | --- | --- |
| Patch (`1.2.Z`) | Fixes only; no migrations and no newly required setting. | Applies nightly, with automatic rollback on a failed health check. |
| Minor (`1.Y.0`) | Features, optional settings, and expand-only migrations. | The owner updates after reading the upgrade notes. |
| Major (`X.0.0`) | Anything requiring owner action: a removed or newly required setting, a PostgreSQL major, or stored data older code cannot read. | Follow the release's manual upgrade and recovery instructions. |

The signed release manifest includes the deployment archive and individual host-file
digests. Updates install those files with the image and retain previous copies for
rollback, including the updater and its systemd units. The release signing key must
stay the current trusted key; replacing that trust key is an explicit host step,
and rollback never reverts it. See the [updating reference](update-reference.md#host-files)
for how host files are recovered and which local files the updater preserves.

The compatibility smoke runs the older image on the migrated schema under both
its original deployment files and the current files. The original-files run keeps
all of that release's assertions. The current-files run keeps application checks
(health, migrations and forced RLS, setup, CLI and Source code link), while leaving
memory caps, mounts, container hardening and proxy TCP settings to the current
release's own production smoke. A timed-out smoke stops its whole process group
before removing the test project's containers, networks and volumes.
The harness supplies explicit sign-in, flood-limit, pool, public-origin and pack
settings so older images can run when current Compose leaves their defaults to
the application.

Before 1.0 there is no compatibility promise. From 1.0, each release's schema and
stored data must run the previous minor's code. Migrations expand first and remove
old shapes only after that compatibility window.

The migration check (`scripts/release/check-migrations.mjs`) keeps existing migration
files byte-for-byte unchanged and the journal append-only. It also checks the full
head journal's `when` timestamps are strictly increasing in entry order, whatever
commit range is checked. Equal or older timestamps fail with both migration tags
and an instruction to regenerate the migration, so existing installs won't skip it.

Adding a value to a `CHECK`-constrained column can leave stored data that the
previous release's reader rejects. Adding a `NOT NULL` column without a default
breaks inserts from that release, which omit the new column. Either change needs
a major release and a rollback floor that excludes incompatible code, unless it
ships with a non-null default for older writes and readers that accept both old
and new values throughout the rollback window. A default alone does not make a
new enum value safe: the previous release must already tolerate it. Stage the
reader change in an earlier release when necessary.

Repo compliance runs `scripts/release/check-rollback.mjs BASE HEAD` against only
SQL migrations added since the branch's merge base with `next` (`main` while
there is no `next`), or, on a push to `main` or `next`, since the branch's
previous head. It flags an
`ALTER TABLE` that adds a `NOT NULL` or `PRIMARY KEY` column without a non-null
`DEFAULT` (including `DEFAULT (NULL)` and a cast `NULL`), or adds a `NOT NULL` or `PRIMARY KEY`
constraint to existing columns. New identity, generated and `serial` columns fill
themselves and are allowed without an explicit default. The lint flags
`DROP IDENTITY`, `ADD GENERATED ... AS IDENTITY`, `SET GENERATED ALWAYS` and
`DROP EXPRESSION` on existing columns because they can reject older inserts or
change the values those inserts receive. It flags `SET EXPRESSION` because it can
change the generated values older readers see. On existing identity columns it
flags `RESTART`, `SET START`, `SET INCREMENT BY`, `SET CYCLE`, `SET MAXVALUE`
and `SET MINVALUE`, and `SET NO` with the last three. It flags `ALTER SEQUENCE`
with `AS` (a type change), `RESTART`, `START`, `INCREMENT`, `CYCLE`, `MAXVALUE`
or `MINVALUE`, including the `NO` variants, and calls to `setval`. It reports a
`setval` call inside a dollar-quoted `DO` or function body as
`setval in a dollar-quoted body`. These changes
can exhaust a sequence or cause it to generate values that conflict with stored
values when older inserts rely on it.
The lint also flags
`SET NOT NULL`, `DROP NOT NULL`, `SET DATA TYPE` (or its `TYPE` shorthand),
a dropped or `NULL` column default,
an added `CHECK`, or a dropped constraint. Relaxing nullability or changing a type
can store values the previous release's readers reject. A dropped constraint's
kind is absent from that SQL, so even a
foreign-key drop needs review. Constraints and required columns
inside a new `CREATE TABLE` are allowed because older code does not use that table.
The lint ignores comments and treats ordinary quoted text as opaque. It scans
dollar-quoted text for `setval` and flags `setval` in a single-quoted `DO`,
function or procedure body as `setval in a single-quoted body`. To name a
sequence from an `E'...'` literal it decodes `\\` and `\'` and drops the
backslash of any other escape. It applies the `ALTER TABLE` and `ALTER SEQUENCE`
rules, including multiple ALTER actions, to statements inside SQL and PL/pgSQL
`DO`, function and procedure bodies, including bodies nested inside other bodies.
The findings report the outer statement's line. The lint reads SQL statically. Review dynamic SQL and confirm reader
compatibility separately.
Keep migration changes declarative and review the data readers as well.

An intentional finding needs a comment on its own line immediately before that
statement: `-- rollback-reviewed: <reason>`. State the major boundary and upgrade notes, or
name the default and the previous release's tolerant reader (including when that
reader shipped). For a non-CHECK constraint, state its kind and why the change
preserves rollback. The comment exempts only that statement, not the file; a blank
reason does not exempt it. A review comment inside a `DO`, function or procedure
body has no effect. Put the comment before the outer statement to exempt its whole body.
Reviewers verify the rationale against the release's
rollback floor and application code. Existing migrations remain immutable.

Stored job payloads, inbox events and settings JSON tolerate unknown keys, so the
previous minor reads what a newer one wrote: the gym's address, branding, website
content, pending backup change and backup destination, and its encrypted SMTP and
Google settings. Requests and provider input stay strict, and so does the write path
of a stored value. A save must not lose what it can't read. Where a form's save
replaces a value that only partly came from the form, it keeps the unknown keys
(address, branding, website content); SMTP and Google saves replace the whole value
with what the owner typed. A job with a name the running version doesn't know stays
queued until a version that knows it starts.

Household addresses, member emergency contacts, rank sub-ranks and criterion entries
strip unknown keys on read, while their request schemas still reject them. Portal
contacts project only the fields that release knows. A save that sends one of these
fields replaces it in full, dropping keys the running release doesn't know; a save
that leaves it out keeps the stored JSON intact. The rank editor and the admin and
portal household and member forms send only changed fields, so an unrelated edit
after a rollback keeps stored keys the running release cannot read. Editing one of
these JSON fields still replaces it in full; a minor may add a key there only for
data an older release may drop when that field is edited. Rank update audits record
the stored row before and after the change, including unknown keys. Provider-owned
criterion `config` is validated by the registered provider, so a minor must not add
a configuration key or a provider ID that the previous minor cannot evaluate.

The join flow's stored `public.join.admitted`, `public.join.received`,
`public.join.discounted` and `public.join.invoiced` audit rows strip unknown keys
on replay, including entries in `invoiced.next`; writes remain strict. Signed
backup reference lists also strip unknown payload keys, including object metadata
and upload references, only after verifying the MAC over the complete original
payload. Signing a reference list remains strict. Retention and restore act only
on the fields the running release knows, so a minor must not add a payload field
that names objects a snapshot needs or changes what retention keeps: every blob a
snapshot needs stays in `uploads`. The reference envelope (`payload` and `mac`),
encrypted backup manifest and its nested records remain strict: a minor must not
add keys there.

A major release that cannot preserve this promise declares that in its upgrade
notes and sets its rollback floor to itself, which is what `pnpm release` proposes for
every major; one that keeps the promise passes `--rollback-floor` with the `.0` of the
previous release's minor. A minor can't exclude the previous release. Its default floor
is that same `.0`, so 1.5.0 after 1.2.3 has the floor 1.2.0, and a floor never names a
release that doesn't exist. A patch keeps its minor's floor. The release workflow starts
the previous published minor's image on the database migrated by the new image and
runs that previous release's own production smoke assertions under its deployment files,
and their application checks under the current deployment files, before publication (the
compatibility smoke above). Migration always uses the current files.
With no earlier release, it
prints a notice and skips that check. A declared major boundary also prints a notice.

The same test doesn't wait for a release. When a commit changes the migrations, Image
checks builds the newest release's code (before the first release, the code the
branch started from) and runs that code's own production smoke checks on the schema the commit
migrated. It prints a notice and skips when no migration changed, when the rollback
floor declares a boundary above that release, or when that code predates this promise.
In compatibility runs, the smoke test accepts additional public tables from newer
migrations; ordinary image smoke runs still require the exact expected count.
Both checks identify the smoke script's source revision and the image being tested,
including in failures. The previous tag's shallow fetch has a 120-second limit and
is tested against a scratch repository during dry runs too. Each compatibility smoke
has a 900-second hard limit. Its caller removes the unique project's containers,
networks and volumes before removing the temporary worktree, even after a timeout.
Resource removal has a 120-second limit; failure or timeout warns without replacing
the check's result, and subsequent cleanup still runs.

Older code starts on a newer schema because its startup catalog check accepts a table
it doesn't declare when the table has the security shape every table has: owner
`maintenance`, row-level security enabled and forced, exactly the gym policy or one
system access kind's policies, for the `app` role only, and no privilege beyond
select, insert, update and delete. Any other unknown table stops the start, and so
does a missing table or any change to a table that release declares. A view outside
`app`'s reach passes whatever its invoker option. When `app`
holds any privilege on a view, it must be owned by `maintenance` with
`security_invoker` set and no unexpected privileges. Column grants and privileges
through `PUBLIC` count too. A materialized view or foreign table is accepted only
when `app` has no privileges on it and cannot act as its owner. For each of these
three relation kinds, startup also refuses an owner role `app` is a member of, with
any options (inherit, `SET ROLE` or `ADMIN OPTION`). A `SECURITY DEFINER` function
passes only when the `app` role can't run it and no trigger uses it. A minor can
therefore add a table, a column or such a view, but tightening a table the previous minor declares
(a new policy, a revoked privilege) breaks the promise and needs a major.

## Build identity

`scripts/release/version.mjs` reads Git before building. A clean release tag yields
`1.2.0`; fourteen commits later it yields `1.2.0+14.gabc1234`. Local changes append
`.dirty`. With no reachable release tag, including a clone without tags, it yields
`<package version>+0.g<sha>`. The `v0.Y.Z` prerelease tags from before 1.0 are release
tags too: a commit three after `v0.5.1` yields `0.5.1+3.gabc1234`. The nightly
`vX.Y.0-nightly.N` tags (`deploy/README.md`, "Prereleases") are not: a nightly's image
gets its version from the Prerelease workflow (`APP_BUILD_VERSION=1.2.0-nightly.4`, or
`1.2.0-nightly.4+0.gabc1234` for a dry run). Outside a Git repository, such as a source archive, it
yields `<package version>+unknown` with the commit `unknown`; setting only one of
`APP_BUILD_VERSION` and `APP_BUILD_REVISION` is an error. CI checkouts calculating
this identity fetch full history and tags. Server and browser bundles embed the same
version and full commit. An empty `APP_VERSION` or `APP_REVISION` at runtime falls
back to the embedded value.

Image builds use `node scripts/release/build-image.mjs IMAGE` to supply that same
identity to Docker's `VERSION` and `REVISION` arguments, labels and runtime
environment. This also supports archives with the paired `+unknown` version and
`unknown` revision. A direct Docker build missing either argument fails early.

`/healthz` returns `status`, `version`, and `commit` without caching. The health page
and Settings → Updates show the version and short commit; OpenAPI's `info.version`
contains the same version. The shared browser navigation guard covers admin, portal,
and kiosk: a successful check holds for a minute, a check waits at most a second, and on a changed
version or commit loads the destination of the navigation instead of the page being
left. Preloads and the development server don't check, and a failed or timed-out check leaves
navigation alone and waits ten seconds before another navigation can check again.
Kiosk requests share this throttle, which measures both intervals in elapsed time.
For ten seconds of elapsed time after scheduling a reload,
the guard skips navigation checks and holds kiosk credentials. If the same page
is still open at the deadline, the next navigation or kiosk request checks again.
If the reload leaves an older bundle running, the kiosk keeps check-in available
and asks staff to reload the tablet. It drops answer fields its bundle doesn't
know and still checks the fields it reads against the shared response schema.
The portal service worker does not cache application pages or API responses.

Versions with `+` build metadata are development builds. The release checker and
nightly updater never offer them updates. Docker tags cannot contain `+`; local
image tags replace that character, while the image label and app retain the full
version. Use `node scripts/release/build-image.mjs [IMAGE]` for a local image.

## Maintainer release command

Run `pnpm release` for a proposed version, or `pnpm release 1.0.0` for the first
public release. A breaking commit proposes a major, a feature or migration proposes
at least a minor, and other changes propose a patch. An explicit version cannot be
lower than that proposal, and a patch cannot include migrations. With nothing new,
the command does nothing.

Before editing files it requires a clean tree, `next` for a minor/major or
`release/X.Y` for a patch, equality with origin after fetching, successful **CI**,
**Repo compliance**, and **Image checks** runs for that exact commit, and configured
tag signing (`user.signingkey`, or SSH signing with `gpg.format=ssh`). A workflow whose
path filters skipped the commit (**CI** skips a Markdown-only one) counts from the
nearest earlier commit it ran on, since the previous release, when it would have
skipped every commit in between too. GitHub queries name the repository explicitly.
A fork can set `git config plaingym.repository OWNER/REPO`. It also refuses a
version that has reached a removal date in `scripts/release/removal-deadlines.json`
while the file named there still holds that code.

A minor or major release is made on `next`: push `next`, promote it to `main` once
every check passed on that commit, then push the tag (the Release workflow builds
a minor only from a commit on `main`), and sign and publish its draft
([below](#signing-and-publishing-the-release)). A patch's changelog section is committed on
`next` and reaches `main` with the next promotion.

For a patch, first get that exact commit checked on an `integration/**` branch,
then fast-forward and push `release/X.Y` to it. The CI workflows run on integration
branches, `next` and `main`; pushing a release branch alone does not run those checks.

The command opens release notes in Git's configured editor. Review the summary,
migrations, rollback floor and manual host-file steps. The first release needs a
short summary written by the maintainer; an empty summary is refused. For an
existing notes file, use `--notes-file FILE`; `--rollback-floor X.Y.Z` explicitly
sets a compatible boundary. Anything written under **Unreleased** starts the notes
(a notes file that doesn't already contain it gets it added), because the release
leaves that section empty. The exception is an `### Upgrade notes` section written
there: its lines go into the release's own **Upgrade notes**, after the generated
migration, rollback floor and manual-step lines, so the notes open with the change
lists and have one such section. Notes become a dated section of `CHANGELOG.md` under
**Unreleased**, ordered by version.

The command bumps all five manifests in `chore(release): vX.Y.Z`, creates a signed
annotated tag with `git tag -s`, and never pushes. The signer runs with the terminal
attached, so it can ask for the signing key's passphrase. The command then reads the
tag back: when it carries no SSH, OpenPGP or X.509 signature (Git can exit successfully with an
unsigned tag when the signer couldn't run), it deletes the tag and the release commit
and stops, so fix the signing setup and run it again. A patch also adds the same section
to `next` in `docs: changelog for vX.Y.Z`, without changing `next`'s package versions.
It needs `origin/next` (a clone whose fetch settings leave `next` out gets it with
`git fetch origin '+refs/heads/next:refs/remotes/origin/next'`) and a local `next` branch
(create one from `origin/next` if the clone has none), and its `next` checkout must be clean and level with origin too. Review both branches and
the tag, then push the refs printed by the command. The Release workflow takes its
GitHub release notes from that exact changelog section.

If signing and cleanup both fail, the original signing error is preserved with
the cleanup errors attached.

### Signing and publishing the release

The pushed tag's Release run builds and tests the images, pushes them, and leaves a
**draft** GitHub release with the unsigned release manifest, the deploy archive and
`bootstrap.sh`. The release signing key is never in CI, so nothing is published until
the maintainer signs the manifest on their own machine. Once that run has finished,
from a clone of the repository (with `git`, an authenticated `gh` and Node.js):

```sh
pnpm release:sign vX.Y.Z
```

1. It checks the tag (origin's must be the clone's, annotated, verified by GitHub, on
   its branch and at the package version) and that the draft's manifest, deploy archive
   and `bootstrap.sh` are exactly what the tagged commit gives, then prints the image
   digests and the Release run that pushed them. Compare them with that run, and type
   `yes`.
2. At the hidden prompt, paste the release signing key: its PEM, or the one base64 line
   inside it. Nothing is shown, and the key is never written anywhere.
3. It refuses a key that isn't `deploy/release-signing.pem`'s, signs the manifest,
   checks the signature as installs do, uploads `release-manifest.txt.sig`, and publishes
   the release. A backport below a newer stable release is published with GitHub's latest
   release left on the newest stable version.

Any other answer, Ctrl+C or a refusal leaves the draft as it was; run the command
again. A draft that doesn't match its tag is never signed: delete it and re-run all jobs
of the tag's Release run. [deploy/README.md](../deploy/README.md#signing-a-release) lists
every check.

See [update by hand](update-by-hand.md) and [what happens each night](updating.md) for owner updates and rollback, and
[deploy/README.md](../deploy/README.md#releases) for manifests and release infrastructure.
