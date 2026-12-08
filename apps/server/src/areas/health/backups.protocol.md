<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Install backup and restore protocol

The maintenance bundle runs independently of the HTTP server:

```sh
node maintenance.mjs migrate
node maintenance.mjs snapshot
node maintenance.mjs snapshot pre-upgrade
node maintenance.mjs snapshot-check SNAPSHOT_UUID
node maintenance.mjs restore SNAPSHOT_UUID --config /private/restore.json
node maintenance.mjs resume
node maintenance.mjs rotate-key
node maintenance.mjs restore-connect
```

`migrate` then rewrites stored secrets still in `v1` envelopes as `v2` when
`APP_ENCRYPTION_KEY` is set. With `TENANCY=multi` (which `database.sh prepare`
sets), or with `TENANCY` unset on an install holding more than one gym, it opens
no `v1` value: each stays as it is, is counted as unreadable and is logged as
`secrets.v1_refused`; any value of `TENANCY` other than `single` or `multi` stops
it before it migrates. `rotate-key` and restore's re-key read `v1` values in both
modes. `rotate-key` re-encrypts every registered secret
from `APP_ENCRYPTION_KEY` to `NEW_APP_ENCRYPTION_KEY` under the backup lock, with
the app stopped (`deploy/rotate-key.sh` runs it; `deploy/README.md`, "Rotating
the encryption key"). It fences the app out by revoking `CONNECT` from `app` and
`PUBLIC`, and refuses if `app` can still connect. Its exit code tells the host
what may have changed: 0 done, 2 values may already be under the new key, 3 a
refusal that changed nothing in this run, 4 a refusal whose check found no value
under the new key (so no run committed anything), 1 anything else.
`restore-connect` lifts the fence (grants `CONNECT` back to `app`; `PUBLIC` stays
revoked); the host script decides when that is safe.

`snapshot-check` authenticates only the named snapshot's reference list and checks
the sizes of its dump, manifest and upload blobs (without listing the bucket), reporting
whether the named snapshot is complete, without taking a snapshot or migrating.
It uses the app-role pool for configuration. The command exits after 30 seconds,
including database startup, configuration and cleanup; the updater also bounds its
Compose invocation to 40 seconds (with a five-second kill grace). An error means
availability could not be checked.

The bundle reads `MAINTENANCE_DATABASE_URL`, `APP_ENCRYPTION_KEY`, `BACKUP_STAGING_DIR`,
`UPLOADS_DIR`, and the `UPLOADS_S3_*` settings when uploads live in S3: snapshots
read uploads through the same storage resolver as the app. Snapshot creation also reads `DATABASE_URL` and the single gym's
stored backup settings. The encrypted S3 configuration holds `accessKeyId` and
`secretAccessKey`; `backup_destination` holds `bucket`, optional `endpoint`, and
`region` (default `auto`). The gym also stores its native age public recipient,
encrypted 32-byte blob-naming key, and retention byte budget.

A fresh-install restore uses an owner-provided private JSON file with `bucket`,
optional `endpoint`, `region`, `accessKeyId`, `secretAccessKey`, and `identityFile`
(the path to one age private identity, allowing age-keygen comment lines).
Credentials and private identities never belong in command arguments or logs.
Keep that file and staging on the private data volume with permissions 0600/0700.

## Snapshot publication

A dedicated maintenance connection holds the install-wide advisory backup lock.
All snapshot kinds, pruning, upload sweeping, and restore take that same lock.
Each dump finishes into local staging before remote I/O begins. Files are
immutable; files marked deleted since the run began remain included.

Each snapshot has `snapshots/UUID/database.age`, `manifest.age`, and
`references.json`. The age-encrypted manifest contains the source app key,
blob-naming key, plaintext checksums, and complete upload paths and metadata.
Blobs use HMAC-derived names including the upload content and recipient, so a
public-recipient rotation never reuses ciphertext encrypted to the old recipient.

The final reference list authenticates the snapshot ID, timestamp, kind, public
recipient, dump, manifest, and every blob. The recipient is optional when reading
older snapshots; those remain valid for restore and retention but cannot establish
the latest restorable snapshot under the current key. Health checks match the
current recipient in the currently configured destination. Readers verify the MAC
over the complete original payload before stripping unknown payload fields,
including nested object metadata and upload references. Writers reject unknown
fields. Retention and restore act only on the fields the reader knows, so a new
field must never name objects a snapshot needs or change what retention keeps;
every blob a snapshot needs stays in `uploads`. The encrypted manifest remains strict; minor releases cannot extend it
with keys the previous minor does not know (see `docs/versioning.md`).
The list contains only opaque upload identifiers and encrypted
checksums: paths and plaintext content hashes stay inside the encrypted manifest.
Publishing this list commits a snapshot. Multipart failures abort and retry from
the encrypted staging file. Install-level jobs use durable occurrence keys.

Retention shares snapshots between 24 hourly, 7 daily, and 4 weekly buckets,
plus two pre-upgrade snapshots no older than 30 days. An active schema guard's
complete `SCHEMA_SNAPSHOT` is kept in addition, without an age limit, until a later update
replaces or clears it. Its blobs and source uploads stay protected and its bytes
count toward the same budget. A damaged guard snapshot follows normal pre-upgrade
retention instead: the Last backup tile names it, and it no longer stops pruning
once it ages out after 30 days or newer pre-upgrade snapshots displace it.
If the guard still names a snapshot that is absent from both complete and damaged
inventory, the tile reports it as missing and keeps warning, including after pruning.
Pruning first validates all
reference lists and referenced blob sizes. Each run is recorded in `backup_runs`
before anything is uploaded. A run that fails is marked `failed` with its cause
class in `error` (`credentials_rejected`, `access_denied`, `bucket_missing`, `endpoint_unreachable`
or `other`, from the error's HTTP status and code, never its text: a rejected key
(such as `InvalidAccessKeyId` or `SignatureDoesNotMatch`), `Unauthorized` or a bare 401 is
`credentials_rejected`, while `AccessDenied` or a bare 403 is `access_denied`; a bare network
code names `endpoint_unreachable` only when a backup destination call raised it,
other connection failures such as the database are `other`, and an error from
reading or sweeping the uploads storage during a run or prune is `other`, even
when that storage is an S3 bucket), even when
the cleanup of its uncommitted objects fails too. That cleanup deletes the reference
list first and stops at the first refused delete, so a list that may have been
published never outlives the objects it names. Runs hold the backup lock, so a prefix with no
reference list whose run never succeeded is an abandoned publication: pruning
deletes it and the blobs no committed snapshot references. A committed snapshot
with a missing object is an interrupted deletion when the retention policy would
drop it anyway, and pruning finishes it; when the policy would keep it, or when a
reference list is missing for a successful run, invalid, or unexplained, pruning
and sweeping stop. Stopped pruning never stops the next snapshot: it publishes,
deletes nothing, and references already stored blobs as they are instead of
re-encrypting over them. Every retained upload is protected from sweeping.
A budget failure is reported instead of silently dropping the recovery objective;
the default budget is 8 GB with 128 MiB of in-flight reserve.

## Restore activation and recovery

Restore downloads and verifies the manifest, dump, recovery keys, and every blob
before closing admission or changing the current database or uploads. For an
uploads directory it builds a complete LocalUploads tree in staging on the same
filesystem as uploads. When the install keeps uploads in S3, it stages the
verified plaintext files instead; the journal records which target it chose, and
a restart with a different storage configuration refuses to continue.

The restore journal and per-process activity leases live on the data volume,
outside the overwritten database. `RestoreGate.middleware()` wraps requests;
`RestoreGate.activity()` wraps each worker execution. Each process writes one
lease when it first admits work and counts its requests and jobs in memory; an
idle process removes its lease once the journal closes admission. All application
and CLI processes on an install share the container PID namespace and data volume.
Closing the gate waits for admitted work to finish. Linux process-start ticks
allow abandoned leases to be distinguished from reused PIDs after restart.
A lease only marks a running process, so with every process on the data volume
stopped, `restore-activity/` holds no live lease and can be deleted: that is the
way out when one is unreadable (`docs/restore-reference.md`).
The journal counts as written once its rename has landed: if the directory sync
after it fails, the staging it names is kept for `resume`.
If the write and read-back both fail, restore reports that activation is uncertain
and tells the owner to run `resume`. Under the backup lock, a new restore and a
resume with a complete journal sweep abandoned `restore-*` staging folders.
With no journal, startup's `resume` tries that lock without waiting and skips the
sweep if a backup holds it; a later start or restore can clean up the folders.
An unfinished or unreadable journal preserves its verified plaintext.
A service using the gate must never initiate restore from inside its own activity
lease: the setup coordinator calls the service outside the wrapped request.

After activation, the restore resets `public` and `drizzle`, drops any extra schemas
owned by `maintenance`, and resets database-wide defaults and maintenance's global
and database-specific role defaults before transactional pg_restore. Both reset
and pg_restore connections override stored read-only and timeout defaults at
startup, so a refused snapshot's defaults can't block their own reset. Schema drops
also remove dependent objects in other schemas. Other owners' schemas and role defaults are left for administrator
recovery (`docs/restoring.md`); a failed catalog check still keeps admission closed.
It then migrates forward and applies the same security/catalog check as boot,
including refusing app `USAGE` or `CREATE` on `drizzle` and checking its views and functions
as it checks `public`. Settings errors name every setting and its database/role
scope without exposing values.
One short transaction re-encrypts every field in the encrypted-field registry
from the key the snapshot carries to this install's, as `v2` envelopes bound to
their rows (`v1` ones from older snapshots included), preserves QR key
plaintext, turns billing, member emails and member texts off, and writes restore audit events
recording all three switches.
The external journal commits each uploads rename before reopening admission.
With S3 uploads, the switch instead marks every stored file that the snapshot
doesn't contain as deleted (so the next sweep removes it, as the directory restore
discards the old tree), then restores each snapshot file under its key: missing
files are published, stored ones kept, and deletions marked after the snapshot
cleared, so a sweep never removes a file the restored database references. Both
steps are idempotent and repeat from the start after a restart.

Before marking the journal complete, restore queues one `billing.runner.restore`
job per restored gym with the manifest's snapshot time and that gym's new
`restore.completed` audit ID. Publication uses a dedicated maintenance connection
and the production Postgres queue, including in the standalone maintenance CLI.
The restore audit ID is the idempotency key: an interruption after enqueue and
before journal completion reuses the existing job. The worker runs after admission
reopens. It never enables billing. The go-live page displays the latest check and
lets a manager rerun it after resolving issues, then explicitly enable billing.
The job and rerun share a per-gym PostgreSQL session lease, outside transactions,
so job retries and manual checks cannot overlap or take over a long check by age.
Both use the runtime's database configuration. A job finding that lease busy
completes successfully and queues one follow-up check a minute later, because the
holder can fail before it records a usable outcome. Under the lease, the follow-up
checks whether billing is back on, its restore has been superseded, or the latest
check is clear for the saved Stripe mode. If any applies, it finishes before
resolving Stripe credentials. Otherwise it resolves the provider, then rechecks
those conditions and the Stripe switch (the latest test-data clear, the latest
Payments save that changed the Stripe mode, or the latest setup Stripe step save
that changed or removed a stored mode) under the same gym row lock used to
enable billing. A switch during resolution stops it, and so do Stripe settings
saved after resolution found none. If a check still needs to run, it records its
start under the lock. With either key mode, a switch seen during the check, after
any Stripe read, before cancelling a payment or before the report, also stops it,
with no report and no further Stripe call. Either way the job completes and queues
one follow-up check a minute later, which uses the current Stripe settings, so a
switch never uses up the job's attempts. The go-live checklist requires a clear result for the
latest check before billing can resume.

A restart resumes without needing to retain the age private identity.
Before the rekey receipt it repeats reset/restore/migrate/rekey from verified
staging; after that receipt it resumes the recorded uploads switch. Completed
journals also finish any interrupted staging/previous-uploads cleanup.

A journal past the rekey receipt can be resumed by a newer release than the one
that started the restore, on the schema that release migrated to, before the newer
release's own migration runs. So the statements after the rekey name only the
columns they set or read: settling interrupted backups leaves the job failure
counter out when the restored `jobs` table lacks it and records the failure time in
`run_at` when it lacks `finished_at`, the reconciliation job insert
names only the columns it sets, and the `billing.runner.restore_requested` audit
is inserted by named columns without reading the row back. Settlement sets
`jobs.acknowledged_at`, so a restored schema without that column (one before
v0.8.0) is refused right after the rekey receipt, before any uploads step this
resume would repeat: the database, the journal, staging, the uploads (wherever the
journal's phase left them) and the closed gate stay as they were. Resume it with
the release that started the restore.
Container startup runs recovery and migrations before starting the HTTP server.

The application entry point must connect the gate and system-job scheduler.
The service factories expose these dependencies so composition and tests use the
same implementation.
