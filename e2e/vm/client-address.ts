// SPDX-License-Identifier: AGPL-3.0-only

/**
 * What client-address.sh printed, checked against what docs/install.md tells owners: the app sees an IPv4 visitor's own
 * address, and an IPv6 visitor as the gateway of Caddy's Docker network, which is why a gym gets an A record only.
 */
export function clientAddressFindings(output: string): string[] {
  const seen = Object.fromEntries(output.trim().split('\n').map((line) => line.trim().split(/=(.*)/s)).map(([name, value]) => [name, value]));
  if(!seen.gateway || !seen.ipv4 || !seen.ipv6) throw new Error('The client address check printed no result');
  const findings: string[] = [];
  if(seen.ipv4 !== '198.51.100.2') findings.push('CLIENT-ADDRESS: the app saw an IPv4 visitor as ' + seen.ipv4 + ' instead of its own address');
  if(seen.ipv6 !== 'off' && seen.ipv6 !== seen.gateway)
    findings.push('CLIENT-ADDRESS: the app saw an IPv6 visitor as ' + seen.ipv6 + ', not as the Docker gateway; docs/install.md says to leave out AAAA records because of it');
  return findings;
}
