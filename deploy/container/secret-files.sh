# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=sh
# Sourced by the image's scripts (deploy/README.md, "Secret files"). Each bootstrap secret is given as its variable or
# as a file named by <NAME>_FILE: the file's content without trailing newlines becomes the variable, and a variable
# that is set and differs from it refuses the start. Messages name variables and paths, never a value. The
# maintenance entry applies the same rule to commands that skip these scripts (apps/server/src/core/secret-files.ts).
secret_from_file() { # NAME PATH
  [ -n "$2" ] || return 0
  if ! secret_value=$(cat -- "$2" 2>/dev/null); then
    echo "$1_FILE names a file that can't be read: $2. Refusing to start" >&2
    exit 1
  fi
  if [ -z "$secret_value" ]; then
    echo "$1_FILE names an empty file: $2. Refusing to start" >&2
    exit 1
  fi
  # NAME is one of the fixed names below, never input.
  eval "secret_given=\${$1:-}"
  if [ -n "$secret_given" ] && [ "$secret_given" != "$secret_value" ]; then
    echo "$1 is set and differs from the file $1_FILE names; remove one of the two. Refusing to start" >&2
    exit 1
  fi
  export "$1=$secret_value"
}
secret_from_file POSTGRES_PASSWORD "${POSTGRES_PASSWORD_FILE:-}"
secret_from_file APP_PASSWORD "${APP_PASSWORD_FILE:-}"
secret_from_file MAINTENANCE_PASSWORD "${MAINTENANCE_PASSWORD_FILE:-}"
secret_from_file APP_ENCRYPTION_KEY "${APP_ENCRYPTION_KEY_FILE:-}"
secret_from_file AUTH_SECRET "${AUTH_SECRET_FILE:-}"
secret_from_file SETUP_TOKEN "${SETUP_TOKEN_FILE:-}"
unset secret_value secret_given
# A role's URL, when not given, is built from the password its file holds.
if [ -z "${DATABASE_URL:-}" ] && [ -n "${APP_PASSWORD_FILE:-}" ]; then
  export DATABASE_URL="postgres://app:${APP_PASSWORD}@${PGHOST:-postgres}:${PGPORT:-5432}/${POSTGRES_DB:-plaingym}"
fi
if [ -z "${MAINTENANCE_DATABASE_URL:-}" ] && [ -n "${MAINTENANCE_PASSWORD_FILE:-}" ]; then
  export MAINTENANCE_DATABASE_URL="postgres://maintenance:${MAINTENANCE_PASSWORD}@${PGHOST:-postgres}:${PGPORT:-5432}/${POSTGRES_DB:-plaingym}"
fi
