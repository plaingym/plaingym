#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Exercises installer and bootstrap control flow with a command fixture: input
# and DNS checks before any host change, convergent re-runs, bundle checks, and
# release bootstraps that verify a signed local release before installing it.
set -eu
umask 077
source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
[ "$(id -u)" -eq 0 ] || { echo 'Run this test as root in a disposable environment.' >&2; exit 1; }
[ -x /usr/sbin/sshd ] || { echo 'host.sh reads the SSH port from /usr/sbin/sshd -T.' >&2; exit 1; }
# sshd -T needs the privilege separation directory that a running sshd creates.
install -d -m 0755 /run/sshd
temporary=$(mktemp -d)
cleanup() {
  status=$?
  # On a failed check, show the last installer output instead of exiting silently.
  if [ "$status" -ne 0 ] && [ -f "$temporary/output" ]; then cat "$temporary/output" >&2; fi
  rm -rf -- "$temporary"
}
trap cleanup EXIT
mkdir "$temporary/bin"
export PATH="$temporary/bin:$PATH" CALLS="$temporary/calls" HOSTS="$temporary/hosts" STATE="$temporary/state"
# The update timer's units go here instead of /etc/systemd/system.
export SYSTEMD_UNIT_DIR="$temporary/units"
mkdir "$STATE" "$SYSTEMD_UNIT_DIR"
# 8.8.8.5 is this fixture server; 9.9.9.10 is someone else's.
printf '8.8.8.5 gym.localhost other.localhost\n9.9.9.10 elsewhere.localhost\n127.0.0.1 loopback.invalid\n8.8.8.6 nat.invalid\n2a01:4f8:100::6 nat6.invalid\n2a01:4f8:100::10 elsewhere6.invalid\n' > "$HOSTS"
printf '2a01:4f8:100::20 api64.ipify.org\n2a01:4f8::1 mixed.invalid\n49.12.0.9 mixed.invalid\n2a01:4f8:100::10 mixed-reverse.invalid\n9.9.9.10 mixed-reverse.invalid\n' >> "$HOSTS"
printf '8.8.8.6 multi4.invalid\n9.9.9.10 multi4.invalid\n2a01:4f8:100::6 multi6.invalid\n2a01:4f8:100::10 multi6.invalid\n9.9.9.10 foreign4.invalid\n9.9.9.11 foreign4.invalid\n2a01:4f8:100::10 foreign6.invalid\n2a01:4f8:100::11 foreign6.invalid\n2a01:4f8:100:1:2:3:4:6 full6.invalid\n' >> "$HOSTS"
stub() { printf '#!/bin/sh\n%s\n' "$2" > "$temporary/bin/$1"; chmod 0700 "$temporary/bin/$1"; }
for command in apt-get systemctl ufw fallocate mkswap; do stub "$command" "printf '$command %s\n' \"\$*\" >> \"\$CALLS\""; done
printf '::1 loopback6.invalid\n8.8.8.5 own6.invalid\n2a01:4f8:100::5 own6.invalid\n' >> "$HOSTS"
# Cloudflare proxy addresses (deploy/cloudflare-ranges.txt) for a proxied hostname.
printf '104.16.1.1 proxied.invalid\n2606:4700::1111 proxied.invalid\n' >> "$HOSTS"
stub swapon 'echo /swapfile partition 1G 0B -2'
# The installer's HTTPS retries wait in between; the fixture answers at once.
stub sleep ':'
# The release bootstrap's checks need the real OpenSSL, so only random values are stubbed.
real_openssl=$(command -v openssl)
stub openssl "case \"\$1\" in genpkey|pkey|pkeyutl) exec '$real_openssl' \"\$@\" ;; esac; echo 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
# shellcheck disable=SC2016
stub ip 'echo "1: lo    inet 127.0.0.1/8 scope host lo"; echo "2: eth0    inet 8.8.8.5/24 brd 8.8.8.255 scope global eth0"; echo "2: eth0    inet6 fe80::5/64 scope link"; echo "2: eth0    inet6 fd00::5/64 scope global eth0"; echo "2: eth0    inet6 20::5/64 scope global eth0"; if [ "${GLOBAL6:-false}" = true ]; then echo "2: eth0    inet6 2a01:4f8:100::5/64 scope global eth0"; fi'
# The stub's own variables expand when it runs, not here.
# shellcheck disable=SC2016
stub getent '[ "$1" != -s ] || shift 2; status=0; awk -v name="$2" '"'"'{ for (i = 2; i <= NF; i++) if ($i == name) { print $1 "  STREAM " name; found=1 } } END { if (!found) exit 2 }'"'"' "$HOSTS" || status=$?; exit "${DNS_STATUS:-$status}"'
# Keep the response-code cases independent of which DNS tools the host has installed.
# shellcheck disable=SC2016
stub dig 'code=${DNS_CODE:-NXDOMAIN}; type=A; for argument in "$@"; do [ "$argument" != AAAA ] || { code=${DNS_CODE6:-$code}; type=AAAA; }; done; printf ";; ->>HEADER<<- opcode: QUERY, status: %s, id: 1\n;; flags: qr rd ra; QUERY: 1, ANSWER: %s, AUTHORITY: 0, ADDITIONAL: 0\n" "$code" "${DNS_ANSWERS:-0}"; [ "${DNS_ANSWERS:-0}" = 0 ] || printf "\n;; ANSWER SECTION:\nname.invalid.\t300\tIN\t%s\t%s\n\n" "${DNS_ANSWER_TYPE:-$type}" "${DNS_ANSWER_VALUE:-answer}"'
cat > "$temporary/bin/curl" <<'MOCK'
#!/bin/sh
for argument in "$@"; do last=$argument; done
case "$last" in
  # A release's assets, from the local release directory; -o names the file to write.
  https://github.com/release-test/plaingym/releases/download/*)
    previous=; for argument in "$@"; do [ "$previous" != -o ] || out=$argument; previous=$argument; done
    file="$RELEASES/${last#https://github.com/release-test/plaingym/releases/download/}"
    [ -f "$file" ] || exit 22
    cp "$file" "$out" ;;
  https://api.ipify.org) echo 'public lookup 4' >> "$CALLS"; printf '%s' "${PUBLIC4-8.8.8.6}"; exit "${PUBLIC4_STATUS:-0}" ;;
  https://api6.ipify.org) echo 'public lookup 6' >> "$CALLS"; printf '%s' "${PUBLIC6-2a01:4f8:100::6}"; exit "${PUBLIC6_STATUS:-0}" ;;
  */api/setup) printf '%s' "${SETUP_STATUS:-200}" ;;
  # The openssl stub makes every install's origin value this one; WRONG_ORIGIN is a hostname fronting another server.
  # The installer asks for the body and then the status on its own line; ORIGIN_STATUS is a Cloudflare challenge.
  */.well-known/plaingym-origin)
    printf 'origin %s\n' "$*" >> "$CALLS"
    if [ -n "${ORIGIN_STATUS:-}" ]; then printf 'challenge page\n%s' "$ORIGIN_STATUS"
    elif [ "${WRONG_ORIGIN:-false}" = true ]; then printf 'another-server\n200'
    else printf '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n200'; fi ;;
  */healthz) echo healthz >> "$CALLS"; printf 'ok\n%s' "${HEALTH_STATUS:-200}" ;;
  *) exit 22 ;;
esac
MOCK
cat > "$temporary/bin/docker" <<'MOCK'
#!/bin/sh
printf 'docker %s\n' "$*" >> "$CALLS"
case "$*" in
  'compose version') exit 0 ;;
  # IMAGE_LABEL: the loaded image's version label.
  'image inspect '*'org.opencontainers.image.version'*) [ -f "$STATE/loaded" ] && echo "${IMAGE_LABEL:-}" ;;
  'image inspect '*) [ -f "$STATE/loaded" ] ;;
  'load -i '*) : > "$STATE/loaded" ;;
  *' exec -T app gym-app setup-link') echo 'https://gym.localhost/setup#token=fixture' ;;
esac
MOCK
chmod 0700 "$temporary/bin/curl" "$temporary/bin/docker"
: > "$temporary/image.tar"
root="$temporary/install"
install_gym() { sh "$source_dir/install.sh" --directory "$root" --image plaingym:v0.0.0-local --image-archive "$temporary/image.tar" "$@" > "$temporary/output" 2>&1; }
expect_refusal() {
  : > "$CALLS"
  if install_gym "$@"; then echo "Expected a refusal: $*" >&2; exit 1; fi
  grep -q 'Nothing was changed' "$temporary/output"
  if grep -Eq '^(apt-get|ufw|systemctl|docker load)' "$CALLS"; then echo "Host changed before refusing: $*" >&2; exit 1; fi
}

expect_dns_refusal() {
  expect_refusal --hostname "$1" --email owner@example.org
  grep -qF "$2" "$temporary/output"
  grep -qF 'cached answers can remain until their TTL expires, which can take an hour or more' "$temporary/output"
  grep -qF 'retry the installer after that' "$temporary/output"
  [ ! -e "$root" ]
}
expect_dns_refusal does-not-exist.invalid 'Check that its A record points at this server.'
if grep -q AAAA "$temporary/output"; then echo 'A missing record is told of an AAAA record.' >&2; exit 1; fi
expect_dns_refusal missing.localhost 'does not resolve yet'
DNS_CODE=NOERROR expect_dns_refusal does-not-exist.invalid 'does not resolve yet'
# A CNAME without an address record (dangling, or to a name with no A/AAAA) is still a missing record.
DNS_ANSWERS=1 DNS_ANSWER_TYPE=CNAME DNS_ANSWER_VALUE=target.invalid. expect_dns_refusal does-not-exist.invalid 'does not resolve yet'
DNS_CODE=NOERROR DNS_ANSWERS=1 DNS_ANSWER_TYPE=CNAME DNS_ANSWER_VALUE=target.invalid. expect_dns_refusal does-not-exist.invalid 'does not resolve yet'
expect_dns_refusal elsewhere.localhost 'which is not this server'
expect_dns_refusal loopback.invalid 'resolves to a loopback address'
expect_lookup_refusal() {
  expect_refusal --hostname "$1" --email owner@example.org
  grep -qF "$2" "$temporary/output"
  case "$2" in
    *'could not query DNS') grep -qF "Check the server's DNS resolver and network connectivity" "$temporary/output" ;;
    *) if grep -qF 'lookup failed for IPv4' "$temporary/output"; then
        grep -qF 'Check that curl is installed and outbound HTTPS works with no filtering proxy or captive portal in the way' "$temporary/output"
      else grep -qF 'Remove the AAAA record. Then retry the installer.' "$temporary/output"; fi ;;
  esac
  if grep -Eq 'TTL|does not resolve yet|which is not this server' "$temporary/output"; then
    echo 'A failed lookup was reported as a DNS mismatch or told the owner to wait.' >&2
    exit 1
  fi
  [ ! -e "$root" ]
}
# Nonzero getent status must survive, even if it printed an address first.
DNS_STATUS=2 DNS_CODE=NOERROR DNS_ANSWERS=1 expect_lookup_refusal does-not-exist.invalid 'This server could not query DNS'
DNS_STATUS=2 DNS_CODE=NOERROR DNS_ANSWERS=1 expect_lookup_refusal gym.localhost 'This server could not query DNS'
DNS_CODE=SERVFAIL expect_lookup_refusal does-not-exist.invalid 'This server could not query DNS'
DNS_CODE=REFUSED expect_lookup_refusal does-not-exist.invalid 'This server could not query DNS'
DNS_CODE=NOERROR DNS_CODE6=SERVFAIL expect_lookup_refusal does-not-exist.invalid 'This server could not query DNS'
DNS_CODE=unreadable expect_lookup_refusal does-not-exist.invalid 'This server could not query DNS'
DNS_CODE=NOERROR DNS_ANSWERS=1 expect_lookup_refusal does-not-exist.invalid 'This server could not query DNS'
PUBLIC4_STATUS=22 expect_lookup_refusal nat.invalid 'The public-address lookup failed'
GLOBAL6=true PUBLIC6_STATUS=22 expect_lookup_refusal nat6.invalid 'The public-address lookup failed'
PUBLIC6_STATUS=22 expect_lookup_refusal elsewhere6.invalid 'The public-address lookup failed for IPv6'
# For an IPv6 answer the refusal says only to remove the AAAA record, never to get IPv6 working.
expect_aaaa_removal() {
  grep -qF 'Remove the AAAA record.' "$temporary/output"
  if grep -Eq "configure|outbound|Point (it|the record)" "$temporary/output"; then echo 'An AAAA refusal offers more than removing the record.' >&2; exit 1; fi
}
expect_aaaa_removal
expect_dns_refusal loopback6.invalid 'resolves to a loopback address (::1)'
expect_aaaa_removal
# Without an A record, removing the AAAA record alone would leave the name with no address.
add_a_first='First add an A record that points at this server. Remove the AAAA record.'
grep -qF "$add_a_first" "$temporary/output"
expect_dns_refusal mixed-reverse.invalid '2a01:4f8:100::10, which is not this server. Remove the AAAA record.'
PUBLIC4='' expect_lookup_refusal nat.invalid 'The public-address lookup failed'
# HTTP 200 pages from a proxy, malformed or repeated addresses, and the wrong family do not
# confirm a public address or turn a lookup failure into a DNS mismatch.
twice() { printf '%s\n%s' "$1" "$1"; }
for body in '<html>proxy login</html>' '999.0.113.6' '2a01:4f8:100::6' '203.000.113.006' '0.0.0.0' '127.0.0.1' '10.0.0.1' '169.254.1.2' '172.16.1.2' '192.168.1.2' '100.64.0.1' '224.0.0.1' '198.18.0.1' '198.19.255.254' '192.0.0.8' '192.0.2.1' '198.51.100.1' '203.0.113.1' "$(twice 8.8.8.6)"; do
  PUBLIC4="$body" expect_lookup_refusal nat.invalid 'The public-address lookup failed'
done
for body in '<html>proxy login</html>' '2001::db8::6' '8.8.8.6' '2A01:4F8:100::6' '2a01:4f8:100:0:0:0:0:6' '::' '::1' 'fe80::1' 'fd00::1' 'fec0::1' '64:ff9b::808:808' 'ff02::1' '2001:db8::6' '2a01:4f8:100::6%eth0' "$(twice 2a01:4f8:100::6)"; do
  GLOBAL6=true PUBLIC6="$body" expect_lookup_refusal nat6.invalid 'The public-address lookup failed'
done
# Multiple nonlocal answers reuse the same family lookup, including a mismatch
# followed by this server's public address.
expect_dns_refusal multi4.invalid 'which is not this server'
[ "$(cat "$CALLS")" = 'public lookup 4' ]
expect_dns_refusal multi6.invalid 'which is not this server'
[ "$(cat "$CALLS")" = 'public lookup 6' ]
# Two answers that both miss the lookup's result still make one request, and so
# does a failed lookup: neither is retried for the family's next answer.
expect_dns_refusal foreign4.invalid 'which is not this server'
grep -qF '9.9.9.10' "$temporary/output"
grep -qF '9.9.9.11' "$temporary/output"
[ "$(cat "$CALLS")" = 'public lookup 4' ]
PUBLIC4_STATUS=22 expect_lookup_refusal foreign4.invalid 'The public-address lookup failed'
[ "$(cat "$CALLS")" = 'public lookup 4' ]
expect_dns_refusal foreign6.invalid 'which is not this server'
grep -qF '2a01:4f8:100::10' "$temporary/output"
grep -qF '2a01:4f8:100::11' "$temporary/output"
expect_aaaa_removal
[ "$(cat "$CALLS")" = 'public lookup 6' ]
GLOBAL6=true PUBLIC6_STATUS=22 expect_lookup_refusal foreign6.invalid 'The public-address lookup failed'
grep -qF 'lookup failed for IPv6' "$temporary/output"
[ "$(cat "$CALLS")" = 'public lookup 6' ]
# Missing curl has the same diagnostic, without relying on the container's packages.
mkdir "$temporary/no-curl"
for command in getent ip awk sort grep; do ln -s "$(command -v "$command")" "$temporary/no-curl/$command"; done
if PATH="$temporary/no-curl" /bin/sh -c 'set -eu; . "$1"; check_dns nat.invalid' sh "$source_dir/lib.sh" > "$temporary/output" 2>&1; then exit 1; fi
grep -qF 'The public-address lookup failed' "$temporary/output"
grep -qF 'Check that curl is installed and outbound HTTPS works with no filtering proxy or captive portal in the way' "$temporary/output"
grep -qF 'Nothing was changed' "$temporary/output"
# With no response-code tool, the fallback can resolve its probe over IPv6 alone.
if PATH="$temporary/no-curl" /bin/sh -c 'set -eu; . "$1"; check_dns missing.invalid' sh "$source_dir/lib.sh" > "$temporary/output" 2>&1; then exit 1; fi
grep -qF 'does not resolve yet' "$temporary/output"
# resolvectl is used when it is the only response-code tool.
ln -s "$temporary/bin/resolvectl" "$temporary/no-curl/resolvectl"
# A missing name or record belongs to the name itself. An unavailable systemd-resolved uses the getent probe.
for response in "missing.invalid: resolve call failed: 'missing.invalid' not found=does not resolve yet" \
  "missing.invalid: resolve call failed: 'missing.invalid' does not have any RR of the requested type=does not resolve yet" \
  "missing.invalid: resolve call failed: Could not resolve 'missing.invalid', server or network returned error SERVFAIL=could not query DNS" \
  "missing.invalid: resolve call failed: Unit dbus-org.freedesktop.resolve1.service not found.=does not resolve yet" \
  "Failed to connect to bus: No such file or directory=does not resolve yet" \
  "Could not activate remote peer: activation request failed=does not resolve yet"; do
  stub resolvectl "echo \"${response%=*}\" >&2; exit 1"
  if PATH="$temporary/no-curl" /bin/sh -c 'set -eu; . "$1"; check_dns missing.invalid' sh "$source_dir/lib.sh" > "$temporary/output" 2>&1; then exit 1; fi
  grep -qF "${response##*=}" "$temporary/output"
done
# If the fallback probe fails too, this is a resolver failure rather than a missing name.
stub resolvectl 'echo "Unit dbus-org.freedesktop.resolve1.service not found." >&2; exit 1'
if DNS_STATUS=2 PATH="$temporary/no-curl" /bin/sh -c 'set -eu; . "$1"; check_dns missing.invalid' sh "$source_dir/lib.sh" > "$temporary/output" 2>&1; then exit 1; fi
grep -qF 'could not query DNS' "$temporary/output"
# A successful second resolver cannot establish a missing record after getent failed.
stub resolvectl 'echo "missing.invalid: 8.8.8.8"'
if PATH="$temporary/no-curl" /bin/sh -c 'set -eu; . "$1"; check_dns missing.invalid' sh "$source_dir/lib.sh" > "$temporary/output" 2>&1; then exit 1; fi
grep -qF 'could not query DNS' "$temporary/output"
rm "$temporary/no-curl/resolvectl"
# A failed lookup in the other address family must not hide a confirmed mismatch.
PUBLIC6_STATUS=22 expect_dns_refusal elsewhere.localhost 'which is not this server'
PUBLIC4_STATUS=22 expect_dns_refusal elsewhere6.invalid 'which is not this server'
# Both answers belong to the same name; the unconfirmed IPv6 answer sorts first.
GLOBAL6=true PUBLIC6_STATUS=22 expect_dns_refusal mixed.invalid '49.12.0.9, which is not this server'
GLOBAL6=true PUBLIC4_STATUS=22 expect_dns_refusal mixed-reverse.invalid '2a01:4f8:100::10, which is not this server'
# With no confirmed mismatch, an unconfirmed address still explains the lookup failure.
GLOBAL6=true PUBLIC4_STATUS=22 PUBLIC6_STATUS=22 expect_lookup_refusal mixed.invalid 'The public-address lookup failed'
# Public addresses behind NAT and local addresses with failed public lookups still pass.
check_dns_only() { sh -c 'set -eu; . "$1"; check_dns "$2"' sh "$source_dir/lib.sh" "$1"; }
: > "$CALLS"
check_dns_only nat.invalid
[ "$(cat "$CALLS")" = 'public lookup 4' ]
: > "$CALLS"
GLOBAL6=true check_dns_only nat6.invalid
[ "$(cat "$CALLS")" = 'public lookup 6' ]
# An uncompressed eight-group address is the usual form on a real server.
PUBLIC6=2a01:4f8:100:1:2:3:4:6 check_dns_only full6.invalid
: > "$CALLS"
PUBLIC4_STATUS=22 PUBLIC6_STATUS=22 check_dns_only gym.localhost
[ ! -s "$CALLS" ]
# An AAAA record at this server's own address, on an interface or behind NAT, passes with a warning to remove it; an A
# record alone, or Cloudflare's own IPv6 addresses, passes with none.
expect_aaaa_warning() {
  check_dns_only "$1" > "$temporary/output" 2>&1
  [ "$(grep -c "^Warning: $1 has an AAAA record that points at this server ($2)\..* Remove the AAAA record" "$temporary/output")" = 1 ]
  [ "$(wc -l < "$temporary/output")" = 1 ]
}
GLOBAL6=true expect_aaaa_warning own6.invalid 2a01:4f8:100::5
if grep -qF 'First add an A record' "$temporary/output"; then echo 'A name with an A record is told to add one.' >&2; exit 1; fi
expect_aaaa_warning nat6.invalid 2a01:4f8:100::6
grep -qF "$add_a_first" "$temporary/output"
for name in nat.invalid gym.localhost; do
  check_dns_only "$name" > "$temporary/output" 2>&1
  [ ! -s "$temporary/output" ]
done
CLOUDFLARE_RANGES="$source_dir/cloudflare-ranges.txt" check_dns_only proxied.invalid > "$temporary/output" 2>&1
[ ! -s "$temporary/output" ]
# The timer's unit names the directory, so odd characters are refused before anything changes.
: > "$CALLS"
if sh "$source_dir/install.sh" --directory "$temporary/with space" --image plaingym:v0.0.0-local --hostname gym.localhost --email owner@example.org > "$temporary/output" 2>&1; then exit 1; fi
grep -q 'Nothing was changed' "$temporary/output"
[ ! -s "$CALLS" ] && [ ! -e "$temporary/with space" ]

# A package command that still fails (a lock held past the wait) stops the install and says to run it again.
: > "$CALLS"
stub apt-get "printf 'apt-get %s\n' \"\$*\" >> \"\$CALLS\"; exit 100"
if sh "$source_dir/install.sh" --directory "$temporary/apt-failed" --image plaingym:v0.0.0-local --image-archive "$temporary/image.tar" --hostname gym.localhost --email owner@example.org > "$temporary/output" 2>&1; then
  echo 'A failed apt-get did not stop the install.' >&2; exit 1
fi
grep -qF 'run the same install command again; running it again is safe' "$temporary/output"
# `apt-get update` may not wait for the package lists' lock itself, so it is tried 60 times, ten seconds apart, then given up.
[ "$(grep -c '^apt-get -o DPkg::Lock::Timeout=600 update$' "$CALLS")" = 60 ] && [ "$(grep -c '^apt-get' "$CALLS")" = 60 ]
if grep -Eq '^(ufw|docker load)' "$CALLS"; then echo 'The install went on after a failed apt-get.' >&2; exit 1; fi
# An update that fails while the lock is held, then succeeds, goes on to install.
: > "$CALLS"
stub apt-get "printf 'apt-get %s\n' \"\$*\" >> \"\$CALLS\"; [ \"\$(grep -c update \"\$CALLS\")\" -gt 2 ] || exit 100"
if ! sh "$source_dir/host.sh" > "$temporary/output" 2>&1; then echo 'host.sh gave up on an update that later succeeded.' >&2; exit 1; fi
[ "$(grep -c ' update$' "$CALLS")" -ge 3 ] && grep -q '^apt-get -o DPkg::Lock::Timeout=600 install' "$CALLS"
stub apt-get "printf 'apt-get %s\n' \"\$*\" >> \"\$CALLS\""

: > "$CALLS"
install_gym --hostname gym.localhost --email owner@example.org
# A first install takes no update lock: nothing else can be updating it yet.
[ ! -e "$root/.update.lock" ]
[ "$(stat -c %a "$root/.env")" = 600 ]
[ "$(stat -c %a "$root/rotate-key.sh")" = 700 ]
grep -qx GYM_HOSTNAME=gym.localhost "$root/.env"
grep -qx RELEASE_REPOSITORY=plaingym/plaingym "$root/.env"
# Backups use the setup wizard's key pair; nothing reads a BACKUP_RECIPIENT line.
if grep -q BACKUP_RECIPIENT "$root/.env"; then echo 'A fresh .env names BACKUP_RECIPIENT.' >&2; exit 1; fi
grep -q '^apt-get -o DPkg::Lock::Timeout=600 install' "$CALLS"
# Every package command waits for a lock held by the server's own first-boot updates.
if grep '^apt-get' "$CALLS" | grep -qv '^apt-get -o DPkg::Lock::Timeout=600 '; then echo 'An apt-get call does not wait for the package lock.' >&2; exit 1; fi
grep -q 'Installing system packages' "$temporary/output"
grep -q '^docker load -i' "$CALLS"
grep -q 'setup#token=fixture' "$temporary/output"
# The bootstrap secrets stay in .env, and the image's init writes them as files before the stack starts; the app then
# reads them through secret-files.yaml (deploy/README.md, "Secret files").
for name in POSTGRES_PASSWORD APP_PASSWORD MAINTENANCE_PASSWORD APP_ENCRYPTION_KEY AUTH_SECRET SETUP_TOKEN; do
  grep -qx "$name=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" "$root/.env"
done
init_call=$(grep -n -- "-f $root/.secret-files.next --profile init run --rm --no-deps -T init$" "$CALLS" | cut -d: -f1)
[ -n "$init_call" ] && [ "$init_call" -lt "$(grep -n ' up -d ' "$CALLS" | head -n 1 | cut -d: -f1)" ]
grep -qx '      APP_ENCRYPTION_KEY_FILE: /run/secrets/plaingym/app_encryption_key' "$root/secret-files.yaml"
grep -qx '  init:' "$root/secret-files.yaml"
grep -qx '    entrypoint:' "$root/secret-files.yaml"
if grep -q -e '^    image:' -e '^volumes:' "$root/secret-files.yaml"; then echo "secret-files.yaml repeats compose.yaml's init." >&2; exit 1; fi
grep -q -- "-f $root/secret-files.yaml up -d " "$CALLS"
if grep '^docker' "$CALLS" | grep -q 0123456789abcdef; then echo 'A bootstrap secret reached a command line.' >&2; exit 1; fi
# The nightly patch update timer runs this install's update.sh.
grep -qx "ExecStart=/bin/sh $root/update.sh --patch" "$SYSTEMD_UNIT_DIR/plaingym-update.service"
grep -qx "ConditionPathExists=$root/.env" "$SYSTEMD_UNIT_DIR/plaingym-update.service"
grep -qx 'OnCalendar=hourly' "$SYSTEMD_UNIT_DIR/plaingym-update.timer"
if grep -q '@ROOT@' "$SYSTEMD_UNIT_DIR"/*; then echo 'A unit kept its placeholder.' >&2; exit 1; fi
[ "$(stat -c %a "$SYSTEMD_UNIT_DIR/plaingym-update.timer")" = 644 ]
[ "$(grep -n '^systemctl daemon-reload' "$CALLS" | cut -d: -f1)" -lt "$(grep -n '^systemctl enable --now plaingym-update.timer' "$CALLS" | cut -d: -f1)" ]
grep -q 'Patch releases install automatically each night' "$temporary/output"
# The source's release signing key goes beside update.sh, readable by all; a re-run leaves it alone.
cmp "$source_dir/release-signing.pem" "$root/release-signing.pem"
[ "$(stat -c %a "$root/release-signing.pem")" = 644 ]
hashes() { sha256sum "$root/.env" "$root/compose.yaml" "$root/Caddyfile" "$root/update.sh" "$root/release-signing.pem"; }
expect_refusal --hostname gym.localhost --email owner@example.org --repository another/repo
grep -qF 'different release repository' "$temporary/output"
expect_refusal --hostname gym.localhost --email owner@example.org --repository ../repo
grep -qF 'Use --repository OWNER/REPO' "$temporary/output"
before=$(hashes)

# A re-run waits for an update, key rotation or installer run holding the update lock, and gives up without changing
# anything.
files() { find "$root" -type f ! -name .update.lock -exec sha256sum {} + | sort; }
files_before=$(files)
: > "$CALLS"
if flock "$root/.update.lock" env INSTALL_LOCK_WAIT=1 sh "$source_dir/install.sh" --directory "$root" --image plaingym:v0.0.0-local \
  --image-archive "$temporary/image.tar" --hostname gym.localhost --email owner@example.org > "$temporary/output" 2>&1; then
  echo 'A re-run went ahead while an update held the lock.' >&2; exit 1
fi
grep -qx 'An update, key rotation or installer run is running. Try again in a few minutes. Nothing was changed.' "$temporary/output"
if grep -Eq '^(docker|apt-get|ufw|systemctl)' "$CALLS"; then echo 'A re-run changed the host while an update held the lock.' >&2; exit 1; fi
[ "$files_before" = "$(files)" ]
# The re-run checks the install only once it holds the lock: an update that changes the pin while the re-run waits
# makes it stop as for a different image.
cp "$root/.env" "$temporary/env_saved"
rm -f "$temporary/lock_held"
: > "$CALLS"
# shellcheck disable=SC2016
flock "$root/.update.lock" sh -c ': > "$2"; /usr/bin/sleep 2
  grep -v "^APP_IMAGE=" "$1/.env" > "$1/.env.holder"; printf "APP_IMAGE=plaingym:v0.0.1-local\n" >> "$1/.env.holder"; mv "$1/.env.holder" "$1/.env"' \
  sh "$root" "$temporary/lock_held" &
holder=$!
waited=0
while [ ! -e "$temporary/lock_held" ]; do
  waited=$((waited + 1)); [ "$waited" -le 100 ] || { echo 'The lock holder never took the lock.' >&2; exit 1; }
  /usr/bin/sleep 0.1
done
if install_gym --hostname gym.localhost --email owner@example.org; then echo 'A re-run went on with checks against the old pin.' >&2; exit 1; fi
wait "$holder"
grep -qx 'This installation runs plaingym:v0.0.1-local; use update.sh to change the image. Nothing was changed.' "$temporary/output"
if grep -Eq '^(docker|apt-get|ufw|systemctl)' "$CALLS"; then echo 'A re-run changed the host after the pin moved.' >&2; exit 1; fi
cp "$temporary/env_saved" "$root/.env"
[ "$files_before" = "$(files)" ]

: > "$CALLS"
install_gym --hostname gym.localhost --email owner@example.org
[ "$before" = "$(hashes)" ]
if grep -q '^public lookup' "$CALLS"; then echo 'A local-address re-run queried a public-address service.' >&2; exit 1; fi
if grep -q '^docker load' "$CALLS"; then echo 'A re-run replaced the loaded image.' >&2; exit 1; fi
grep -q 'setup#token=fixture' "$temporary/output"
# With an AAAA record at the server's own address as well, a re-run warns and goes on as before.
cp "$HOSTS" "$temporary/hosts_saved"
printf '2a01:4f8:100::5 gym.localhost\n' >> "$HOSTS"
GLOBAL6=true install_gym --hostname gym.localhost --email owner@example.org
grep -qF 'Warning: gym.localhost has an AAAA record that points at this server (2a01:4f8:100::5).' "$temporary/output"
grep -q 'setup#token=fixture' "$temporary/output"
[ "$before" = "$(hashes)" ]
cp "$temporary/hosts_saved" "$HOSTS"
SETUP_STATUS=404 install_gym --hostname gym.localhost --email owner@example.org
grep -q 'Setup is complete. Sign in at https://gym.localhost/login' "$temporary/output"
if grep -q 'token=' "$temporary/output"; then echo 'Printed a setup link after setup.' >&2; exit 1; fi

expect_refusal --hostname other.localhost --email owner@example.org
expect_refusal --hostname gym.localhost --email someone@example.org
: > "$CALLS"
if sh "$source_dir/install.sh" --directory "$root" --hostname gym.localhost --email owner@example.org --image plaingym:v1.0.0 > "$temporary/output" 2>&1; then exit 1; fi
grep -q 'use update.sh' "$temporary/output"
[ "$before" = "$(hashes)" ]

# Cloudflare's proxy: the range check (mawk-safe), automatic detection, and the origin check before the setup link.
ranges="$source_dir/cloudflare-ranges.txt"
in_ranges() { sh -c 'set -eu; . "$1"; in_cloudflare_ranges "$2" "$3"' sh "$source_dir/lib.sh" "$1" "$ranges"; }
for address in 173.245.48.1 173.245.63.255 104.16.0.0 104.23.255.255 2606:4700::1 2a06:98c7:ffff::1 2c0f:f248::; do in_ranges "$address"; done
for address in 173.245.64.0 104.32.0.0 192.0.2.1 8.8.8.5 2a06:98c8::1 2a01:4f8:100::1 not-an-address 2606:4700::zz 2606:4700::12345 ::ffff:104.16.0.1 104.16.0.256; do
  if in_ranges "$address"; then echo "In Cloudflare's ranges by mistake: $address" >&2; exit 1; fi
done
# A DNS-only install carries its origin value and doesn't trust Cloudflare.
grep -q '^PLAINGYM_ORIGIN_NONCE=.' "$root/.env"
if grep -q TRUST_CLOUDFLARE "$root/.env"; then echo 'A DNS-only install trusts Cloudflare.' >&2; exit 1; fi
# The secret header is only for a proxied hostname: a DNS-only one refuses it before any host change.
expect_refusal --hostname gym.localhost --email owner@example.org --cloudflare-origin-secret
grep -qF "only for a hostname behind Cloudflare's proxy" "$temporary/output"
if grep -q CLOUDFLARE_ORIGIN_SECRET "$root/.env"; then echo 'A refused run wrote the origin secret.' >&2; exit 1; fi
proxied="$temporary/proxied"
install_proxied() { sh "$source_dir/install.sh" --directory "$proxied" --image plaingym:v0.0.0-local --image-archive "$temporary/image.tar" --hostname proxied.invalid --email owner@example.org > "$temporary/output" 2>&1; }
: > "$CALLS"
CLOUDFLARE_RANGES="$ranges" check_dns_only proxied.invalid
if grep -q '^public lookup' "$CALLS"; then echo 'A Cloudflare address queried a public-address service.' >&2; exit 1; fi
# A proxied hostname installs with no flag, trusts the proxy, and passes the origin check through it.
: > "$CALLS"
install_proxied
grep -qx TRUST_CLOUDFLARE=true "$proxied/.env"
grep -q 'setup#token=fixture' "$temporary/output"
# The secret header stays off unless asked for; the installer only mentions it.
if grep -q CLOUDFLARE_ORIGIN_SECRET "$proxied/.env"; then echo 'A proxied install turned on the origin secret by itself.' >&2; exit 1; fi
grep -qF 'Optional: Caddy can refuse requests that do not come through your Cloudflare zone' "$temporary/output"
# The origin check connects to the address public DNS gives, not whatever /etc/hosts says.
grep -q '^origin .*--resolve proxied.invalid:443:104.16.1.1 ' "$CALLS"
grep -qx 'ufw allow 80/tcp' "$CALLS"
grep -qx 'ufw allow 443/tcp' "$CALLS"
proxied_env=$(cat "$proxied/.env")
install_proxied
[ "$(cat "$proxied/.env")" = "$proxied_env" ]
# A hostname that answers from another server gets no setup link.
: > "$CALLS"
if WRONG_ORIGIN=true sh "$source_dir/install.sh" --directory "$temporary/elsewhere" --image plaingym:v0.0.0-local --image-archive "$temporary/image.tar" --hostname proxied.invalid --email owner@example.org > "$temporary/output" 2>&1; then
  echo 'Printed a setup link for a hostname that reaches another server.' >&2; exit 1
fi
grep -qF 'answers, but not from this server, so the private setup link was not printed' "$temporary/output"
if grep -q 'token=' "$temporary/output"; then echo 'Printed a setup link after a failed origin check.' >&2; exit 1; fi
# The install is complete (its update timer is in place); only the link was withheld.
grep -qx "ExecStart=/bin/sh $temporary/elsewhere/update.sh --patch" "$SYSTEMD_UNIT_DIR/plaingym-update.service"
# A Cloudflare challenge on the check names the likely setting, not a wrong server.
if ORIGIN_STATUS=403 sh "$source_dir/install.sh" --directory "$temporary/challenged" --image plaingym:v0.0.0-local --image-archive "$temporary/image.tar" --hostname proxied.invalid --email owner@example.org > "$temporary/output" 2>&1; then exit 1; fi
grep -qF 'The private setup link was not printed' "$temporary/output"
grep -qF 'It answered HTTP 403' "$temporary/output"
grep -qF 'Bot Fight Mode' "$temporary/output"
if grep -q 'token=\|not from this server' "$temporary/output"; then echo 'A challenge was reported as another server, or printed the link.' >&2; exit 1; fi
# A challenge on /healthz fails after the update timer is in place, naming the likely setting.
if HEALTH_STATUS=503 sh "$source_dir/install.sh" --directory "$temporary/unhealthy" --image plaingym:v0.0.0-local --image-archive "$temporary/image.tar" --hostname proxied.invalid --email owner@example.org > "$temporary/output" 2>&1; then exit 1; fi
grep -qF 'the update timer is installed, but https://proxied.invalid/healthz failed' "$temporary/output"
grep -qF 'It answered HTTP 503' "$temporary/output"
grep -qx "ExecStart=/bin/sh $temporary/unhealthy/update.sh --patch" "$SYSTEMD_UNIT_DIR/plaingym-update.service"
# An empty origin value is replaced on a re-run, never compared.
printf 'PLAINGYM_ORIGIN_NONCE=\n' >> "$proxied/.env"
install_proxied
[ -n "$(sh -c '. "$1"; ROOT=$2; read_env PLAINGYM_ORIGIN_NONCE' sh "$source_dir/lib.sh" "$proxied")" ]
# An owner's own TRUST_CLOUDFLARE value stays on a proxied re-run.
sed 's/^TRUST_CLOUDFLARE=true$/TRUST_CLOUDFLARE=false/' "$proxied/.env" > "$proxied/.env.next"; mv "$proxied/.env.next" "$proxied/.env"; chmod 0600 "$proxied/.env"
install_proxied
[ "$(grep -c '^TRUST_CLOUDFLARE=' "$proxied/.env")" -eq 1 ] && grep -qx TRUST_CLOUDFLARE=false "$proxied/.env"
# --cloudflare-origin-secret: a new install writes a random value and prints the Cloudflare rule, never the value.
# Until the rule adds the header, Caddy answers 403, and the installer stops at once and names the rule.
fixed_value=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
install_secret() { sh "$source_dir/install.sh" --directory "$1" --image plaingym:v0.0.0-local --image-archive "$temporary/image.tar" --hostname proxied.invalid --email owner@example.org --cloudflare-origin-secret > "$temporary/output" 2>&1; }
: > "$CALLS"
if HEALTH_STATUS=403 install_secret "$temporary/secret"; then echo 'Installed past a refused health check.' >&2; exit 1; fi
grep -qx "CLOUDFLARE_ORIGIN_SECRET=$fixed_value" "$temporary/secret/.env"
grep -qF 'Request Header Transform Rule' "$temporary/output"
grep -qF 'header name X-Origin-Secret' "$temporary/output"
grep -qF 'was refused (HTTP 403)' "$temporary/output"
grep -qF 'add or fix the Cloudflare rule above' "$temporary/output"
[ "$(grep -cx healthz "$CALLS")" -eq 1 ]
if grep -q "$fixed_value\|token=" "$temporary/output"; then echo 'Printed the origin secret or a setup link.' >&2; exit 1; fi
grep -qx "ExecStart=/bin/sh $temporary/secret/update.sh --patch" "$SYSTEMD_UNIT_DIR/plaingym-update.service"
# With the rule in place the same re-run finishes, keeps the value, and doesn't offer the setting again.
install_secret "$temporary/secret"
grep -q 'setup#token=fixture' "$temporary/output"
[ "$(grep -c '^CLOUDFLARE_ORIGIN_SECRET=' "$temporary/secret/.env")" -eq 1 ]
if grep -q "$fixed_value\|Optional: Caddy can refuse" "$temporary/output"; then echo 'Printed the origin secret, or offered it when set.' >&2; exit 1; fi
# A re-run with the option adds the value to an install without one, and keeps an owner's own (two values) as it is.
install_secret "$proxied"
grep -qx "CLOUDFLARE_ORIGIN_SECRET=$fixed_value" "$proxied/.env"
sed "s/^CLOUDFLARE_ORIGIN_SECRET=.*/CLOUDFLARE_ORIGIN_SECRET=old,new/" "$proxied/.env" > "$proxied/.env.next"; mv "$proxied/.env.next" "$proxied/.env"; chmod 0600 "$proxied/.env"
install_secret "$proxied"
[ "$(grep -c '^CLOUDFLARE_ORIGIN_SECRET=' "$proxied/.env")" -eq 1 ] && grep -qx CLOUDFLARE_ORIGIN_SECRET=old,new "$proxied/.env"
# An install whose files predate the secret header refuses the option before any host change.
grep -v CLOUDFLARE_ORIGIN_SECRET "$proxied/compose.yaml" > "$proxied/compose.yaml.old"; cp "$proxied/compose.yaml" "$proxied/compose.yaml.current"; mv "$proxied/compose.yaml.old" "$proxied/compose.yaml"
: > "$CALLS"
if install_secret "$proxied"; then echo 'Took the origin secret on files without support for it.' >&2; exit 1; fi
grep -qF 'predate the secret header' "$temporary/output"
grep -qF 'Nothing was changed' "$temporary/output"
if grep -Eq '^(apt-get|ufw|systemctl|docker)' "$CALLS"; then echo 'Host changed before refusing old files.' >&2; exit 1; fi
# Without the option, a value Caddy never receives is reported as unchecked, never as on.
install_proxied
grep -qF 'so Caddy checks nothing' "$temporary/output"
if grep -qF 'CLOUDFLARE_ORIGIN_SECRET is set: Caddy refuses' "$temporary/output"; then echo 'Reported the origin secret as on without compose.yaml passing it.' >&2; exit 1; fi
mv "$proxied/compose.yaml.current" "$proxied/compose.yaml"
# The same refusal when only the Caddyfile predates it.
grep -v CLOUDFLARE_ORIGIN_SECRET "$proxied/Caddyfile" > "$proxied/Caddyfile.old"; cp "$proxied/Caddyfile" "$proxied/Caddyfile.current"; mv "$proxied/Caddyfile.old" "$proxied/Caddyfile"
: > "$CALLS"
if install_secret "$proxied"; then echo 'Took the origin secret on a Caddyfile without support for it.' >&2; exit 1; fi
grep -qF 'predate the secret header' "$temporary/output"
if grep -Eq '^(apt-get|ufw|systemctl|docker)' "$CALLS"; then echo 'Host changed before refusing an old Caddyfile.' >&2; exit 1; fi
mv "$proxied/Caddyfile.current" "$proxied/Caddyfile"
# A proxied re-run of an install whose files predate Cloudflare support is refused before any host change.
grep -v plaingym-origin "$proxied/Caddyfile" > "$proxied/Caddyfile.old"; cp "$proxied/Caddyfile" "$proxied/Caddyfile.current"; mv "$proxied/Caddyfile.old" "$proxied/Caddyfile"
: > "$CALLS"
if install_proxied; then echo 'Re-ran a proxied install on files without Cloudflare support.' >&2; exit 1; fi
grep -qF 'predate support for it' "$temporary/output"
if grep -Eq '^(apt-get|ufw|systemctl|docker)' "$CALLS"; then echo 'Host changed before refusing old files.' >&2; exit 1; fi
mv "$proxied/Caddyfile.current" "$proxied/Caddyfile"
# An install from before the origin value gains it, and only it, on a re-run.
grep -v '^PLAINGYM_ORIGIN_NONCE=' "$root/.env" > "$root/.env.next"; mv "$root/.env.next" "$root/.env"; chmod 0600 "$root/.env"
env_before=$(cat "$root/.env")
# A rewrite cut short (a full disk; this awk keeps only the first line and exits 0) never replaces .env.
cp "$root/.env" "$temporary/env_saved"
real_awk=$(command -v awk)
# shellcheck disable=SC2016
stub awk 'for argument do case "$argument" in "{ print } END { print line }") '"'$real_awk'"' "$@" | head -n 1; exit 0 ;; esac; done; exec '"'$real_awk'"' "$@"'
if install_gym --hostname gym.localhost --email owner@example.org; then echo 'Installed a .env cut short.' >&2; exit 1; fi
rm "$temporary/bin/awk"
grep -qx 'Could not rewrite .env (is the disk full?). Free some space and run install.sh again.' "$temporary/output"
cmp "$root/.env" "$temporary/env_saved"
[ ! -e "$root/.env.next" ]
# Nor does one cut short in the added line (every other line kept), or an awk that reports its failed write.
# shellcheck disable=SC2016
stub awk 'for argument do case "$argument" in "{ print } END { print line }") '"'$real_awk'"' "$@" | head -c -5; exit 0 ;; esac; done; exec '"'$real_awk'"' "$@"'
if install_gym --hostname gym.localhost --email owner@example.org; then echo 'Installed a cut-short added line.' >&2; exit 1; fi
grep -qx 'Could not rewrite .env (is the disk full?). Free some space and run install.sh again.' "$temporary/output"
cmp "$root/.env" "$temporary/env_saved"
[ ! -e "$root/.env.next" ]
# shellcheck disable=SC2016
stub awk 'for argument do case "$argument" in "{ print } END { print line }") '"'$real_awk'"' "$@"; exit 2 ;; esac; done; exec '"'$real_awk'"' "$@"'
if install_gym --hostname gym.localhost --email owner@example.org; then echo 'Installed after awk failed.' >&2; exit 1; fi
rm "$temporary/bin/awk"
grep -qx 'Could not rewrite .env (is the disk full?). Free some space and run install.sh again.' "$temporary/output"
cmp "$root/.env" "$temporary/env_saved"
[ ! -e "$root/.env.next" ]
install_gym --hostname gym.localhost --email owner@example.org
[ "$(grep -v '^PLAINGYM_ORIGIN_NONCE=' "$root/.env")" = "$env_before" ]
grep -q '^PLAINGYM_ORIGIN_NONCE=.' "$root/.env"
[ "$(stat -c %a "$root/.env")" = 600 ]

# The bootstrap verifies the bundle before extracting or installing anything.
bundle="$temporary/bundle"
mkdir -p "$bundle/deploy/postgres" "$bundle/deploy/images" "$bundle/deploy/systemd"
for file in compose.yaml Caddyfile lib.sh host.sh install.sh update.sh rotate-key.sh restore.sh cloudflare-ranges.txt postgres/01-roles.sh systemd/plaingym-update.service systemd/plaingym-update.timer; do cp "$source_dir/$file" "$bundle/deploy/$file"; done
# A bundle carries the release signing key; the installer puts it beside update.sh.
printf 'fixture public key\n' > "$bundle/deploy/release-signing.pem"
: > "$bundle/deploy/images/app.tar"
printf 'APP_IMAGE=plaingym:v0.0.0-local\nBUNDLE_ARCHITECTURE=%s\n' "$(dpkg --print-architecture)" > "$bundle/deploy/images.env"
tar -cf "$temporary/bundle.tar" -C "$bundle" deploy
sum=$(sha256sum "$temporary/bundle.tar" | cut -d' ' -f1)
rm -f "$STATE/loaded"
: > "$CALLS"
if sh "$source_dir/bootstrap.sh" --bundle-file "$temporary/bundle.tar" --sha256 "$(printf '%064d' 0)" -- --hostname gym.localhost --email owner@example.org --directory "$temporary/bootstrapped" > "$temporary/output" 2>&1; then exit 1; fi
grep -q 'does not match its SHA256' "$temporary/output"
[ ! -s "$CALLS" ] && [ ! -e "$temporary/bootstrapped" ]
sh "$source_dir/bootstrap.sh" --bundle-file "$temporary/bundle.tar" --sha256 "$sum" -- --hostname gym.localhost --email owner@example.org --directory "$temporary/bootstrapped" > "$temporary/output" 2>&1
grep -qx APP_IMAGE=plaingym:v0.0.0-local "$temporary/bootstrapped/.env"
grep -q 'setup#token=fixture' "$temporary/output"
grep -qx 'fixture public key' "$temporary/bootstrapped/release-signing.pem"
grep -qx "ExecStart=/bin/sh $temporary/bootstrapped/update.sh --patch" "$SYSTEMD_UNIT_DIR/plaingym-update.service"
case "$(dpkg --print-architecture)" in amd64) other=arm64 ;; *) other=amd64 ;; esac
printf 'APP_IMAGE=plaingym:v0.0.0-local\nBUNDLE_ARCHITECTURE=%s\n' "$other" > "$bundle/deploy/images.env"
tar -cf "$temporary/foreign.tar" -C "$bundle" deploy
: > "$CALLS"
if sh "$source_dir/bootstrap.sh" --bundle-file "$temporary/foreign.tar" --sha256 "$(sha256sum "$temporary/foreign.tar" | cut -d' ' -f1)" -- --hostname gym.localhost --email owner@example.org --directory "$temporary/foreign" > "$temporary/output" 2>&1; then exit 1; fi
[ ! -s "$CALLS" ] && [ ! -e "$temporary/foreign" ]
if sh "$source_dir/bootstrap.sh" --bundle-url http://example.org/bundle.tar --sha256 "$sum" > /dev/null 2>&1; then exit 1; fi

# A release's bootstrap.sh installs from the release on GitHub, served here by the curl fixture from a local release
# built from this commit with a throwaway key: the deploy archive and bootstrap from deploy-assets.sh, and a manifest
# that lists the archive's SHA-256, signed as publish.sh signs it.
export RELEASES="$temporary/releases"
release="$RELEASES/v1.2.3"
mkdir -p "$release"
repository_dir=$(CDPATH='' cd -- "$source_dir/.." && pwd)
revision=$(git -c safe.directory="$repository_dir" -C "$repository_dir" rev-parse HEAD)
"$real_openssl" genpkey -algorithm ed25519 -out "$temporary/release-key.pem" 2>/dev/null
"$real_openssl" pkey -in "$temporary/release-key.pem" -pubout -out "$temporary/release-public.pem"
"$real_openssl" genpkey -algorithm ed25519 -out "$temporary/other-key.pem" 2>/dev/null
"$real_openssl" pkey -in "$temporary/other-key.pem" -pubout -out "$temporary/other-public.pem"
assets() { sh "$source_dir/release/deploy-assets.sh" --revision "$revision" --version v1.2.3 --repository release-test/plaingym --public-key "$1" --out "$2"; }
assets "$temporary/release-public.pem" "$release"
# The same assets with another key: its bootstrap.sh holds the wrong key, and its archive carries it.
assets "$temporary/other-public.pem" "$temporary/other-assets"
archive="$release/plaingym-deploy-v1.2.3.tar.gz"
digest=sha256:$(printf '%064d' 1)
sign_release() { # ARCHIVE_SHA256 [KEY]: write and sign the release's manifest
  {
    printf 'format=plaingym-release-manifest/2\nversion=v1.2.3\nimage=ghcr.io/release-test/app\ndigest=%s\nrollback_floor=v1.1.0\n' "$digest"
    printf 'digest.linux/amd64=sha256:%064d\ndigest.linux/arm64=sha256:%064d\n' 2 3
    printf 'deploy_archive=plaingym-deploy-v1.2.3.tar.gz\ndeploy_archive_sha256=sha256:%s\n' "$1"
    printf 'revision=%s\nmigrations=sha256:%064d\nreleased=2026-11-12T00:00:00Z\n' "$revision" 4
  } > "$release/release-manifest.txt"
  "$real_openssl" pkeyutl -sign -inkey "${2:-$temporary/release-key.pem}" -rawin -in "$release/release-manifest.txt" -out "$release/release-manifest.txt.sig"
}
archive_sum=$(sha256sum "$archive" | cut -d' ' -f1)
sign_release "$archive_sum"
# update.sh's own checks (lib.sh) accept the manifest a bootstrap installs from.
# shellcheck source=deploy/lib.sh
(. "$source_dir/lib.sh"; manifest_verify "$temporary/release-public.pem" "$release/release-manifest.txt" "$release/release-manifest.txt.sig" && manifest_check "$release/release-manifest.txt" v1.2.3)
# bootstrap_release BOOTSTRAP DIRECTORY [ARGS]: the one command an owner runs, with this fixture's install directory.
bootstrap_release() { script=$1; directory=$2; shift 2; sh "$script" --hostname gym.localhost --email owner@example.org --directory "$directory" "$@" > "$temporary/output" 2>&1; }
expect_bootstrap_refusal() { # MESSAGE BOOTSTRAP [ARGS]
  message=$1; script=$2; shift 2
  : > "$CALLS"
  if bootstrap_release "$script" "$temporary/refused" "$@"; then echo "Bootstrap accepted, expected: $message" >&2; exit 1; fi
  grep -qF "$message" "$temporary/output" || { echo "Expected \"$message\"" >&2; exit 1; }
  grep -qF 'Nothing was changed' "$temporary/output"
  if [ -e "$temporary/refused" ] || grep -Eq '^(apt-get|ufw|systemctl|docker)' "$CALLS"; then echo "Host changed before refusing: $message" >&2; exit 1; fi
}
# A copy that isn't a release's has no key to check with; a release's copy refuses an image of the owner's choosing.
expect_bootstrap_refusal 'is not a release' "$source_dir/bootstrap.sh"
grep -qF 'docs/install-reference.md' "$temporary/output"
grep -qF 'docs/cloudflare.md' "$source_dir/.env.example"
expect_bootstrap_refusal 'leave out --image' "$release/bootstrap.sh" --image plaingym:v0.0.0-local
expect_bootstrap_refusal 'leave out --repository' "$release/bootstrap.sh" --repository another/repo
# Another key than the one that signed the release.
expect_bootstrap_refusal 'does not verify' "$temporary/other-assets/bootstrap.sh"
# A tampered manifest.
cp "$release/release-manifest.txt" "$temporary/manifest.good"
sed 's#^image=.*#image=ghcr.io/attacker/app#' "$temporary/manifest.good" > "$release/release-manifest.txt"
expect_bootstrap_refusal 'does not verify' "$release/bootstrap.sh"
cp "$temporary/manifest.good" "$release/release-manifest.txt"
# Correctly signed manifests must pass the archive's full updater validation, including fields the bootstrap
# doesn't need to locate the archive. Repeated unknown keys and malformed lines are invalid too.
for mutation in floor revision migrations duplicate line; do
  case "$mutation" in
    floor) sed 's/^rollback_floor=.*/rollback_floor=v2.0.0/' "$temporary/manifest.good" > "$release/release-manifest.txt" ;;
    revision) sed 's/^revision=.*/revision=bad/' "$temporary/manifest.good" > "$release/release-manifest.txt" ;;
    migrations) sed 's/^migrations=.*/migrations=bad/' "$temporary/manifest.good" > "$release/release-manifest.txt" ;;
    duplicate) cp "$temporary/manifest.good" "$release/release-manifest.txt"; printf 'extra=a\nextra=b\n' >> "$release/release-manifest.txt" ;;
    line) cp "$temporary/manifest.good" "$release/release-manifest.txt"; printf 'not a field\n' >> "$release/release-manifest.txt" ;;
  esac
  "$real_openssl" pkeyutl -sign -inkey "$temporary/release-key.pem" -rawin -in "$release/release-manifest.txt" -out "$release/release-manifest.txt.sig"
  expect_bootstrap_refusal 'signed release manifest is malformed' "$release/bootstrap.sh"
done
cp "$temporary/manifest.good" "$release/release-manifest.txt"
printf 'padding=%05000d\n' 0 >> "$release/release-manifest.txt"
"$real_openssl" pkeyutl -sign -inkey "$temporary/release-key.pem" -rawin -in "$release/release-manifest.txt" -out "$release/release-manifest.txt.sig"
expect_bootstrap_refusal 'manifest is too large' "$release/bootstrap.sh"
sign_release "$archive_sum"
# A tampered archive.
cp "$archive" "$temporary/archive.good"
printf 'x' >> "$archive"
expect_bootstrap_refusal 'does not match the SHA-256' "$release/bootstrap.sh"
cp "$temporary/archive.good" "$archive"
# A signed manifest whose archive carries another key than the one checking it.
cp "$temporary/other-assets/plaingym-deploy-v1.2.3.tar.gz" "$archive"
sign_release "$(sha256sum "$archive" | cut -d' ' -f1)"
expect_bootstrap_refusal 'carries another release signing key' "$release/bootstrap.sh"
cp "$temporary/archive.good" "$archive"
sign_release "$archive_sum"
# A missing asset.
mv "$release/release-manifest.txt.sig" "$temporary/signature.good"
expect_bootstrap_refusal 'Could not download' "$release/bootstrap.sh"
mv "$temporary/signature.good" "$release/release-manifest.txt.sig"
# The verified release installs the manifest's image by digest, with the archive's key beside update.sh, and prints the
# setup link. It runs piped into sh, as the guide runs it, and a second run converges on the same install.
for _ in 1 2; do
  sh -s -- --hostname gym.localhost --email owner@example.org --directory "$temporary/released" < "$release/bootstrap.sh" > "$temporary/output" 2>&1
  grep -qx "APP_IMAGE=ghcr.io/release-test/app:v1.2.3@$digest" "$temporary/released/.env"
  grep -qx 'RELEASE_REPOSITORY=release-test/plaingym' "$temporary/released/.env"
  grep -q 'setup#token=fixture' "$temporary/output"
done
cmp -s "$temporary/release-public.pem" "$temporary/released/release-signing.pem"
# Execute the cloud-init script's content, replacing only the documented inputs and a disposable install path.
# Its bootstrap must take the same release path and preserve the fork's repository, without an image input.
awk '/^      #!\/bin\/sh/ { body=1 } /^runcmd:/ { body=0 } body { sub(/^      /, ""); print }' "$source_dir/cloud-init.yaml" > "$temporary/cloud-init-placeholder.sh"
: > "$CALLS"
if sh "$temporary/cloud-init-placeholder.sh" > "$temporary/output" 2>&1; then echo 'Cloud-init accepted an unset version.' >&2; exit 1; fi
grep -qF 'Set a release version' "$temporary/output"
[ ! -s "$CALLS" ]
sed -e 's/version=VERSION/version=v1.2.3/' -e 's/HOSTNAME/gym.localhost/g' \
    -e "s|--email EMAIL|--email owner@example.org --directory $temporary/cloud-init|" \
    -e 's#https://github.com/plaingym/plaingym/#https://github.com/release-test/plaingym/#' "$temporary/cloud-init-placeholder.sh" > "$temporary/cloud-init.sh"
sh "$temporary/cloud-init.sh" > "$temporary/output" 2>&1
grep -qx "APP_IMAGE=ghcr.io/release-test/app:v1.2.3@$digest" "$temporary/cloud-init/.env"
grep -qx 'RELEASE_REPOSITORY=release-test/plaingym' "$temporary/cloud-init/.env"

# --- Update channels (--channel) ---------------------------------------------------------------------------------
# The fixture's random values are all one value, so a whole .env can be compared. Without --channel it is the .env
# installs have always had; --channel nightly adds UPDATE_CHANNEL=nightly and installs the prerelease key beside the
# release key.
fixed=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
expected_env() { # IMAGE [CHANNEL]
  printf 'COMPOSE_PROJECT_NAME=plaingym\nAPP_IMAGE=%s\nGYM_HOSTNAME=gym.localhost\nACME_EMAIL=owner@example.org\nPOSTGRES_DB=plaingym\nRELEASE_REPOSITORY=plaingym/plaingym\n' "$1"
  [ -z "${2:-}" ] || printf 'UPDATE_CHANNEL=%s\n' "$2"
  for key in POSTGRES_PASSWORD APP_PASSWORD MAINTENANCE_PASSWORD APP_ENCRYPTION_KEY AUTH_SECRET SETUP_TOKEN PLAINGYM_ORIGIN_NONCE; do printf '%s=%s\n' "$key" "$fixed"; done
}
channel_install() { # DIRECTORY ARGS...: a fresh install from this checkout's deployment files
  directory=$1; shift
  rm -f "$STATE/loaded"
  sh "$source_dir/install.sh" --directory "$directory" --image-archive "$temporary/image.tar" --hostname gym.localhost --email owner@example.org "$@" > "$temporary/output" 2>&1
}
channel_refusal() { # MESSAGE DIRECTORY ARGS...: refused before any host change
  message=$1; shift
  : > "$CALLS"
  if channel_install "$@"; then echo "Expected a refusal: $*" >&2; exit 1; fi
  grep -qF "$message" "$temporary/output" || { echo "Expected \"$message\" for: $*" >&2; exit 1; }
  grep -q 'Nothing was changed' "$temporary/output"
  if grep -Eq '^(apt-get|ufw|systemctl|docker load)' "$CALLS"; then echo "Host changed before refusing: $*" >&2; exit 1; fi
}
stable_dir="$temporary/channel-stable" nightly_dir="$temporary/channel-nightly"
channel_install "$stable_dir" --image plaingym:v1.2.3
expected_env plaingym:v1.2.3 | cmp - "$stable_dir/.env"
cmp "$source_dir/release-signing.pem" "$stable_dir/release-signing.pem"
[ ! -e "$stable_dir/prerelease-signing.pem" ]
grep -q 'Patch releases install automatically each night' "$temporary/output"
channel_install "$stable_dir" --image plaingym:v1.2.3 --channel stable
expected_env plaingym:v1.2.3 | cmp - "$stable_dir/.env"
channel_install "$nightly_dir" --image plaingym:v1.2.0-nightly.1 --channel nightly
expected_env plaingym:v1.2.0-nightly.1 nightly | cmp - "$nightly_dir/.env"
cmp "$source_dir/release-signing.pem" "$nightly_dir/release-signing.pem"
cmp "$source_dir/prerelease-signing.pem" "$nightly_dir/prerelease-signing.pem"
[ "$(stat -c %a "$nightly_dir/prerelease-signing.pem")" = 644 ]
grep -q 'This install follows nightly prereleases (UPDATE_CHANNEL=nightly), which are not for a gym' "$temporary/output"
# A re-run converges on the same channel and refuses another one; switching is the owner's own step.
nightly_files() { sha256sum "$nightly_dir/.env" "$nightly_dir/release-signing.pem" "$nightly_dir/prerelease-signing.pem"; }
nightly_before=$(nightly_files)
channel_install "$nightly_dir" --image plaingym:v1.2.0-nightly.1 --channel nightly
[ "$nightly_before" = "$(nightly_files)" ]
release_dir="$temporary/channel-nightly-release"
channel_install "$release_dir" --image plaingym:v1.2.3 --channel nightly
expected_env plaingym:v1.2.3 nightly | cmp - "$release_dir/.env"
channel_refusal 'This installation follows nightly prereleases (UPDATE_CHANNEL=nightly); re-run with --channel nightly.' "$release_dir" --image plaingym:v1.2.3
channel_refusal 'To follow nightly prereleases, set UPDATE_CHANNEL=nightly in .env' "$stable_dir" --image plaingym:v1.2.3 --channel nightly
expected_env plaingym:v1.2.3 nightly | cmp - "$release_dir/.env"
expected_env plaingym:v1.2.3 | cmp - "$stable_dir/.env"
[ ! -e "$stable_dir/prerelease-signing.pem" ]
# Another channel, a nightly's tag without --channel nightly, and an image labelled as one are refused.
channel_refusal 'Use --channel stable or --channel nightly.' "$temporary/channel-weekly" --image plaingym:v1.2.3 --channel weekly
[ ! -e "$temporary/channel-weekly" ]
channel_refusal 'Nightly prereleases need --channel nightly' "$temporary/channel-tag" --image plaingym:v1.2.0-nightly.1
[ ! -e "$temporary/channel-tag" ]
: > "$CALLS"
export IMAGE_LABEL=1.2.0-nightly.1
if channel_install "$temporary/channel-label" --image "plaingym@sha256:$(printf '%064d' 5)"; then
  echo 'Installed a nightly-labelled image on the stable channel.' >&2; exit 1
fi
unset IMAGE_LABEL
grep -qF 'is a nightly prerelease, which needs --channel nightly' "$temporary/output"
if grep -q ' up -d' "$CALLS"; then echo 'Started a nightly-labelled image on the stable channel.' >&2; exit 1; fi
# A nightly prerelease's own deployment files carry the prerelease key in release-signing.pem's place and no release
# key, so they never install one. A dry run's nightly archive, signed with a throwaway key, installs on the channel.
nightly_assets() { # PUBLIC_KEY DIRECTORY: a nightly's deploy archive from this commit, extracted
  sh "$source_dir/release/deploy-assets.sh" --revision "$revision" --version v1.3.0-nightly.1 --repository release-test/plaingym --public-key "$1" --out "$2/assets"
  mkdir -p "$2/files"; tar -xzf "$2/assets/plaingym-deploy-v1.3.0-nightly.1.tar.gz" -C "$2/files"
}
nightly_assets "$source_dir/prerelease-signing.pem" "$temporary/nightly-files"
: > "$CALLS"
if sh "$temporary/nightly-files/files/deploy/install.sh" --directory "$temporary/channel-own-files" --image-archive "$temporary/image.tar" \
  --hostname gym.localhost --email owner@example.org --image plaingym:v1.3.0-nightly.1 --channel nightly > "$temporary/output" 2>&1; then
  echo "Installed from a nightly's own deployment files without a release key." >&2; exit 1
fi
grep -qF 'carry no release signing key' "$temporary/output" && grep -q 'Nothing was changed' "$temporary/output"
[ ! -e "$temporary/channel-own-files" ] && ! grep -Eq '^(apt-get|ufw|systemctl|docker load)' "$CALLS"
nightly_assets "$temporary/release-public.pem" "$temporary/nightly-dry"
rm -f "$STATE/loaded"
sh "$temporary/nightly-dry/files/deploy/install.sh" --directory "$temporary/channel-dry" --image-archive "$temporary/image.tar" \
  --hostname gym.localhost --email owner@example.org --image plaingym:v1.3.0-nightly.1 --channel nightly > "$temporary/output" 2>&1
grep -qx UPDATE_CHANNEL=nightly "$temporary/channel-dry/.env"
cmp "$temporary/nightly-dry/files/deploy/prerelease-signing.pem" "$temporary/channel-dry/prerelease-signing.pem"
# The release bootstrap passes --channel nightly on: the release installs on the channel, with both keys.
bootstrap_release "$release/bootstrap.sh" "$temporary/released-nightly" --channel nightly
grep -qx "APP_IMAGE=ghcr.io/release-test/app:v1.2.3@$digest" "$temporary/released-nightly/.env"
grep -qx UPDATE_CHANNEL=nightly "$temporary/released-nightly/.env"
cmp -s "$temporary/release-public.pem" "$temporary/released-nightly/release-signing.pem"
tar -xzOf "$archive" deploy/prerelease-signing.pem | cmp - "$temporary/released-nightly/prerelease-signing.pem"
if grep -q UPDATE_CHANNEL "$temporary/released/.env"; then echo 'A release bootstrap without --channel wrote a channel.' >&2; exit 1; fi
[ ! -e "$temporary/released/prerelease-signing.pem" ]
expect_bootstrap_refusal 'Use --channel stable or --channel nightly.' "$release/bootstrap.sh" --channel weekly
echo 'PASS: input and DNS checks before host changes, convergent re-runs, refused mismatches, Cloudflare proxy detection and the origin check, the optional origin secret, verified bundles, verified releases, and update channels.'
