#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Run as root on a host with an installer install, after its owner exists: which address does the app see for a visitor
# over IPv4 and over IPv6? The visitor is a network namespace joined to the host by a virtual cable, with documentation
# addresses (RFC 5737, RFC 3849), so its requests arrive at the published ports from outside the Docker networks. It
# sends one refused sign-in each way, and the app's sign-in limit records the address it counted. Prints the Docker
# gateway and the two recorded addresses; ipv6=off on a host without IPv6. It leaves nothing behind.
set -eu
host=$1 root=${2:-/opt/plaingym}
cd "$root"
cleanup() {
  ip netns del plaingym-visitor 2>/dev/null || true
  ip link del pg-visitor 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
cleanup
ip netns add plaingym-visitor
ip link add pg-visitor type veth peer name eth0 netns plaingym-visitor
visitor() { ip netns exec plaingym-visitor "$@"; }
ip addr add 198.51.100.1/24 dev pg-visitor
visitor ip addr add 198.51.100.2/24 dev eth0
ip link set pg-visitor up
visitor ip link set eth0 up
ipv6=off
if [ -e /proc/net/if_inet6 ] && [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6)" = 0 ]; then
  ipv6=on
  ip addr add 2001:db8:51::1/64 dev pg-visitor nodad
  visitor ip addr add 2001:db8:51::2/64 dev eth0 nodad
fi
# seen ADDRESS: the address the app recorded for a sign-in sent to the host's ADDRESS.
seen() {
  status=$(visitor curl --silent --insecure --output /dev/null --write-out '%{http_code}' --max-time 30 --retry 5 --retry-connrefused \
    --resolve "$host:443:$1" --header "Origin: https://$host" --header 'Content-Type: application/json' \
    --data '{"email":"nobody@example.invalid","password":"not-a-real-password"}' "https://$host/api/auth/sign-in/email") || status=000
  [ "$status" = 401 ] || { echo "The sign-in sent to $1 answered $status instead of 401." >&2; return 1; }
  docker compose exec -T postgres psql -X -U postgres -d plaingym -v ON_ERROR_STOP=1 -Atc \
    "SELECT split_part(key, '|', 1) FROM auth_rate_limit WHERE key LIKE '%|/sign-in/email' ORDER BY last_request DESC LIMIT 1" < /dev/null
}
caddy=$(docker compose ps -q caddy)
gateway=$(docker inspect "$caddy" --format '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}')
ipv4_seen=$(seen 198.51.100.1)
if [ "$ipv6" = on ]; then ipv6=$(seen '[2001:db8:51::1]'); fi
printf 'gateway=%s\nipv4=%s\nipv6=%s\n' "$gateway" "$ipv4_seen" "$ipv6"
