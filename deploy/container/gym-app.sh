#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# gym-app <command>: owner recovery, gym creation (multi mode), restore, and the secret files' init.
set -eu
cd /app
# `gym-app init` creates the secret files (deploy/README.md, "Secret files"), so it reads none of them first.
if [ "${1:-}" = init ]; then
  # shellcheck disable=SC2086 # PLAINGYM_NODE_FLAGS is a space-separated option list (deploy/Dockerfile)
  exec node ${PLAINGYM_NODE_FLAGS:-} /app/maintenance.mjs "$@"
fi
# `docker compose exec app gym-app` skips the entrypoint, so the secret files are read here.
# shellcheck source=deploy/container/secret-files.sh
. /app/deploy/secret-files.sh
# shellcheck disable=SC2086 # PLAINGYM_NODE_FLAGS is a space-separated option list (deploy/Dockerfile)
exec node ${PLAINGYM_NODE_FLAGS:-} /app/server.mjs "$@"
