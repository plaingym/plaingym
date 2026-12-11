# SPDX-License-Identifier: AGPL-3.0-only
# Sourced by the official Postgres entrypoint; keep this file non-executable (0644).
(
set -eu
# Each role password is given as its variable or as a file named by <NAME>_FILE, by the app image's rule
# (deploy/README.md, "Secret files"): the file without trailing newlines, and a set variable that differs refuses.
for name in APP_PASSWORD MAINTENANCE_PASSWORD; do
  eval "path=\${${name}_FILE:-} given=\${$name:-}"
  [ -n "$path" ] || continue
  if ! value=$(cat -- "$path" 2>/dev/null); then echo "${name}_FILE names a file that can't be read: $path. Refusing to start" >&2; exit 1; fi
  if [ -z "$value" ]; then echo "${name}_FILE names an empty file: $path. Refusing to start" >&2; exit 1; fi
  if [ -n "$given" ] && [ "$given" != "$value" ]; then
    echo "$name is set and differs from the file ${name}_FILE names; remove one of the two. Refusing to start" >&2; exit 1
  fi
  export "$name=$value"
done
: "${APP_PASSWORD:?required}" "${MAINTENANCE_PASSWORD:?required}"

psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --no-psqlrc --set ON_ERROR_STOP=1 <<'SQL'
\getenv app_password APP_PASSWORD
\getenv maintenance_password MAINTENANCE_PASSWORD
\getenv database_name POSTGRES_DB
BEGIN;
CREATE ROLE app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'app_password';
CREATE ROLE maintenance LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD :'maintenance_password';
ALTER DATABASE :"database_name" OWNER TO maintenance;
REVOKE ALL ON DATABASE :"database_name" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"database_name" TO app;
ALTER SCHEMA public OWNER TO maintenance;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO app;
ALTER DEFAULT PRIVILEGES FOR ROLE maintenance IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app;
COMMIT;
SQL
)
