#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
set -eu
umask 077
# The secret files' init runs before the files and the database exist (deploy/README.md, "Secret files").
if [ "${1:-}" = gym-app ] && [ "${2:-}" = init ]; then exec "$@"; fi
# Give the command's node process the image's V8 flags (deploy/Dockerfile) wherever it comes from, including a
# compose.yaml that predates them. PLAINGYM_NODE_FLAGS is a space-separated option list, so it stays unquoted.
if [ "${1:-}" = 'node' ]; then
  shift
  # shellcheck disable=SC2086
  set -- node ${PLAINGYM_NODE_FLAGS:-} "$@"
fi
# Secrets given as <NAME>_FILE, exported for the command below (deploy/README.md, "Secret files").
# shellcheck source=deploy/container/secret-files.sh
. "$(dirname -- "$0")/secret-files.sh"
if [ "${TENANCY:-single}" = multi ]; then
  # Multi-gym mode: the app never holds the maintenance role (BYPASSRLS), so one compromised process
  # can't reach every gym. `database.sh prepare` has already run as its own one-shot step.
  # The server repeats this check at start-up (core/maintenance-credentials.ts) for runs outside this image.
  # The file comes first, so a password given as a file is refused by that name.
  for name in MAINTENANCE_PASSWORD_FILE MAINTENANCE_PASSWORD MAINTENANCE_DATABASE_URL; do
    if [ -n "$(printenv "$name" || true)" ]; then
      echo "$name must not be set when TENANCY=multi; refusing startup" >&2
      exit 1
    fi
  done
  /app/deploy/database.sh wait
  exec "$@"
fi
/app/deploy/database.sh wait
/app/deploy/database.sh roles
# Resume verified restore state before migrations or any request/worker starts.
# shellcheck disable=SC2086
node ${PLAINGYM_NODE_FLAGS:-} /app/maintenance.mjs resume
/app/deploy/database.sh migrate
exec "$@"
