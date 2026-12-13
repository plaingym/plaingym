<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Behind Cloudflare's proxy

If your domain is on Cloudflare, put the server behind its proxy (the orange cloud) from
the start. Floods and TLS are then handled at Cloudflare's edge, and the server's address
never appears in public DNS. The installer needs no option for it. Without Cloudflare, use
a DNS-only record: any other proxy fails the installer's DNS check.

## Set it up

1. In Cloudflare, make the DNS record **Proxied** (orange cloud), and under **SSL/TLS**
   choose **Full (strict)**. **Always Use HTTPS** can stay on: the server gets its
   certificate from Let's Encrypt through the proxy, over plain HTTP on
   `/.well-known/acme-challenge/`, and Cloudflare doesn't redirect that path. Don't add a
   redirect or rule of your own for it.
2. [Run the installer](install.md#4-run-the-installer) as usual. Its DNS check recognizes
   Cloudflare's addresses (`deploy/cloudflare-ranges.txt`) and writes
   `TRUST_CLOUDFLARE=true` to `.env`, so the app reads each visitor's address from
   Cloudflare's `CF-Connecting-IP` header, but only on requests that arrive from
   Cloudflare's published ranges. Rate limits and sign-in limits then count real visitors,
   not Cloudflare's edge.
3. **Add a rate-limiting rule in Cloudflare** (Security → WAF → Rate limiting rules; the
   free plan includes one): match your hostname and exclude static assets (expression
   `(http.host eq "gym.example.org" and not starts_with(http.request.uri.path, "/assets/"))`),
   count requests per IP, and block an address that sends more than 50 matching requests
   in 10 seconds, for 10 seconds. Path matching works on the free plan. The proxy alone
   passes a single noisy client on to your server; this rule refuses it at the edge.
   Keep the `/assets/` exclusion: a cold load after an update fetches new hashed files.
   The app answers a request for a static file (a path with an extension, such as
   `/assets/…` or `/icon-192.png`) that carries a query string (`?…`) with 404 without
   reading the file, and counts it toward its own flood limit, so a query string can't be
   used to get past Cloudflare's cache to your server. A few pages the app builds itself,
   such as the website's theme stylesheet, take a version query and are answered by their
   own routes. Files outside `/assets/` keep their names across updates (today the app's
   `index.html`, `links.css`, `links.js` and `timer-screen.js`), so the app serves them `no-cache`:
   Cloudflare asks the server for each one, and the rate-limiting rule above counts those
   requests.
   The current build serves the same HTML for admin, portal and kiosk: each shell loads
   32 declared resources (entry script, preloaded chunks and stylesheet), all under
   `/assets/`. Including the HTML, that is 33 requests, of which this rule counts only
   1, before API calls, route imports, PWA files and browser icons. The web build prints
   these counts and fails if HTML plus declared resources outside `/assets/` reach 25,
   leaving room below the 50-request limit for runtime traffic. This is a shell budget,
   not a measurement of every request made during a visit.
   Members on the gym's Wi-Fi share one address, so if they get
   blocked before a busy class, raise it (100 in 10 seconds, say). A blocked visitor gets
   Cloudflare's plain `error code: 1015` page (HTTP 429) until the block ends; in the app,
   the screen shows its usual error and works again when retried.

Proxy the record before the first install rather than after, so the address never appears
in public DNS.

## If something is wrong

If the certificate isn't issued, check that the record is proxied, SSL/TLS is Full (strict)
and no rule of yours redirects or blocks `/.well-known/acme-challenge/`; then on the server
run `cd /opt/plaingym` and `sudo docker compose logs caddy`. Caddy first tries a TLS check
that Cloudflare's proxy can't pass, so a `Cannot negotiate ALPN protocol "acme-tls/1"` line
in its log is expected.

If the installer says the hostname answered with an HTTP error, a Cloudflare security
setting (Bot Fight Mode, Under Attack mode, a WAF or rate-limiting rule) may be challenging
it: allow `/.well-known/plaingym-origin` and run the installer again with the same options.
The server is installed either way; only the setup link waits for that check.

If `sudo docker compose logs app` shows `csp.violation` lines naming
`https://static.cloudflareinsights.com` (as `blocked` or as `source`), Cloudflare's proxy
is adding its Web Analytics script to the app's pages. The app's security policy blocks it,
and nothing else is affected. To stop the lines, turn off Web Analytics' automatic setup
for this site in Cloudflare's dashboard, or ignore them. A `connect-src` line whose
`blocked` is the install's own address can come from a request that something between the
browser and the server redirected to another site: browsers report a redirected request
under the address it started from. Check the line's `source` and any Cloudflare rule that
redirects or challenges the app's pages.

## If you proxy the record after installing

Run the installer again with the same options, so the app trusts Cloudflare's header; until
then every visitor counts as one of Cloudflare's addresses for rate limits. An install whose
`compose.yaml` and Caddyfile predate proxy support refuses that re-run until you copy both
from the current deployment files. When Cloudflare's published ranges change, a release
updates both pinned lists.

## Require a secret header (optional)

This is **off by default**, and nothing changes unless you turn it on. Read this whole
section first: a mistake locks everyone out of your site, you and your staff included.

### What it protects, and what it doesn't

Cloudflare's addresses are shared by every Cloudflare customer. Someone with a Cloudflare
account of their own (a Worker, for example) can send requests to your server's address
through Cloudflare's network and put any visitor address they like in `CF-Connecting-IP`.
The app then counts each request as a different visitor, which gets around its
per-address limits: sign-in attempts, the join, trial and drop-in forms and the other
public forms. Your server's firewall can't stop this: Docker's published ports bypass
`ufw`.

With the secret header on, a rule in **your** Cloudflare zone adds a header,
`X-Origin-Secret`, holding a long random value, to every request it passes to your
server. Caddy answers `403 Forbidden` to every request without that value, before the
app sees it, then removes the header from the requests it lets through. Requests sent
through other Cloudflare accounts, or straight to your server's address, are refused.

It does **not** protect against:

* **Floods aimed at your server's own address.** Caddy still accepts each connection
  before refusing it, so a flood still uses your server's bandwidth and CPU. Keeping the
  address private, and your hosting provider's firewall, are what help there.
* **Anyone who learns the value.** They can add the header themselves and get through as
  if they were Cloudflare (see "Treat the value like a password" below).
* **Traffic that never goes through Cloudflare's proxy.** The check covers only the
  website on port 443. SSH and any other service on the server are unaffected; port 80
  still answers certificate checks and redirects to HTTPS, as it always has. With the
  record DNS only (grey cloud), nothing adds the header, so the setting can only refuse
  every visitor.

### It can lock you out

With the setting on, every visitor gets a blank 403 page (staff, members, the kiosk,
display screens, and Stripe's notifications of payments, which Stripe then retries)
when any of these happens:

* the Cloudflare rule is missing, paused, deleted, or matches a different hostname;
* the rule's value and `CLOUDFLARE_ORIGIN_SECRET` in `.env` differ (a typo, a missing
  character, a space or quote that crept in);
* the DNS record is switched to **DNS only** (grey cloud), or Cloudflare is paused for
  the site, so requests reach your server without passing through the rule.

Your server keeps running, and the certificate keeps renewing. To get back in, fix the
rule or turn the setting off from the server (below). Test with the steps below before
relying on it, and again after any change in Cloudflare.

### Turn it on

Set up the proxy first (**Set it up** above) and check that the site works through it.

**On a new install**, add `--cloudflare-origin-secret` to the installer command. It is
refused for a hostname that isn't proxied. The installer writes a random
`CLOUDFLARE_ORIGIN_SECRET` to `/opt/plaingym/.env` and prints the Cloudflare rule to
add; it never prints the value. Its checks through your hostname stop with HTTP 403
until the rule is in place: add the rule, then run the same command again, which keeps
the value and prints the setup link once the rule works.

**On a site already in use**, add the rule first, so nobody is refused while you switch:

1. Install files from before this setting need the current `compose.yaml` and
   `Caddyfile` from the release's deployment files, copied into `/opt/plaingym` (the
   installer refuses `--cloudflare-origin-secret` until they are; if you changed either
   file, carry your changes over).
2. On the server, make a value: `openssl rand -hex 32`.
3. Add the Cloudflare rule below with that value. Nothing changes yet: while the setting
   is off, Caddy just removes the header.
4. Add `CLOUDFLARE_ORIGIN_SECRET=` followed by the value to `/opt/plaingym/.env`
   (`sudo nano /opt/plaingym/.env`), then run `cd /opt/plaingym` and
   `sudo docker compose up -d`, which restarts Caddy with the check on.
5. Test it (below).

**The Cloudflare rule.** In the Cloudflare dashboard, open your domain, go to
**Rules** > **Overview**, and select **Create rule** > **Request Header Transform Rule**.
Name it (for example "Gym origin header"). Under **When incoming requests match**, choose
a custom filter expression with **Hostname** equals your gym's hostname (or all incoming
requests, if the domain serves nothing else). Under **Modify request header**, choose
**Set static**, enter `X-Origin-Secret` as the **Header name** and the value as the
**Value**, then select **Deploy**. Set static replaces any value a visitor sends
themselves. To see the value on the server, run
`sudo grep '^CLOUDFLARE_ORIGIN_SECRET=' /opt/plaingym/.env` (the part after `=`; with two
values, either one). Cloudflare's own page on these rules:
[request header modification](https://developers.cloudflare.com/rules/transform/request-header-modification/create-dashboard/).

### Test it before relying on it

From your own computer, not the server:

1. Open the site in a private browser window and sign in. It should work as before.
2. `curl -sI https://gym.example.org/healthz` (your hostname) answers `HTTP/2 200`:
   the request went through Cloudflare, which added the header.
3. `curl -sI --resolve gym.example.org:443:SERVER_ADDRESS https://gym.example.org/healthz`,
   with your server's own public address, answers `403`: a request that skips your rule
   is refused.

Running the installer again with the same options checks the same way: its requests go
through Cloudflare, and it stops with an explanation if they get 403.

### Turn it off

From the server, even when the site refuses everyone: open `/opt/plaingym/.env`
(`sudo nano /opt/plaingym/.env`), delete the `CLOUDFLARE_ORIGIN_SECRET=` line (or leave
nothing after the `=`), save, then run `cd /opt/plaingym` and `sudo docker compose up -d`.
Caddy restarts within seconds and stops checking. Re-running the installer doesn't turn
it back on unless you add `--cloudflare-origin-secret` again. Leave that option out of
the command from now on: with it, the installer writes a **new** value, which your
Cloudflare rule doesn't have, so every visitor is refused until you update the rule. You
can then delete the Cloudflare rule, or leave it: Caddy removes the header either way.

### Treat the value like a password

Anyone who can read `/opt/plaingym/.env` on the server, or open the rule in your
Cloudflare account, can read the value. Don't paste it into chats, support requests or
screenshots. Caddy's logs never keep it. Change it when someone with that access leaves,
or if it may have been seen.

To change it without refusing anyone, use two values for a moment:

1. Make a new value: `openssl rand -hex 32`.
2. In `.env`, set `CLOUDFLARE_ORIGIN_SECRET=OLD,NEW`: the old value, a comma, the new
   value, no spaces. Run `sudo docker compose up -d`. Caddy now accepts either one.
3. In Cloudflare, edit the rule's **Value** to the new value and select **Save**.
4. Test it (above).
5. Set `CLOUDFLARE_ORIGIN_SECRET=NEW` in `.env` and run `sudo docker compose up -d`
   again. The old value no longer works.

Each `docker compose up -d` that changes the setting restarts Caddy, which drops open
connections for a moment; browsers and the apps reconnect on their own.

### Stronger options

The secret header is the simple option. If you want more, Cloudflare offers two, which
the installer doesn't set up and which need changes of your own to the server:

* **Authenticated Origin Pulls with a certificate of your own** (zone-level or
  per-hostname): Cloudflare presents your client certificate on every connection, and
  Caddy is set to require it. Never rely on the global certificate Cloudflare shares
  with every customer: Cloudflare's own documentation says it only proves a request came
  from Cloudflare's network, not from your account, which is the problem this section is
  about. See Cloudflare's
  [Authenticated Origin Pulls](https://developers.cloudflare.com/ssl/origin-configuration/authenticated-origin-pull/).
* **Cloudflare Tunnel** (`cloudflared`): a program on your server opens outgoing
  connections to Cloudflare, so the server needs no open web ports at all. Requests then
  reach Caddy from the tunnel instead of Cloudflare's addresses, so the app's
  `TRUST_CLOUDFLARE` handling no longer applies as written. See
  [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/).

## Through a Cloudflare Tunnel

The one-file Compose install for a NAS ([install on a NAS](install-nas.md#through-a-cloudflare-tunnel))
can reach Cloudflare through a tunnel instead: a `tunnel` container runs Cloudflare's
`cloudflared` with the tunnel's token, connects out to Cloudflare, and Cloudflare sends the
gym's visitors back through it to Caddy, at `http://caddy:8081`. You give the tunnel that
address as a published application (also called a public hostname) once it has connected
([the steps](install-nas.md#through-a-cloudflare-tunnel)). Adding it makes the proxied DNS
record, Cloudflare's edge holds the certificate, and nothing on the NAS is open to the
internet. The **rate-limiting rule** of [Set it up](#set-it-up)
(step 3) applies the same way; the rest of that list is for the installer.

Nothing outside the project reaches Caddy's port 8081 (it isn't published; Caddy and the
tunnel share a network of their own, and only the project's app and setup-link containers
share Caddy's other one), and Cloudflare writes `CF-Connecting-IP` itself,
replacing any a visitor sends, so there Caddy gives the app the visitor's address from that
header alone. `TRUST_CLOUDFLARE` stays empty in this route: Caddy's forwarded address there
is the visitor's, never one in Cloudflare's ranges. `CLOUDFLARE_ORIGIN_SECRET` isn't needed
either, since nothing reaches the gym around the tunnel. Turn on **Always Use HTTPS** under
**SSL/TLS → Edge Certificates**: the tunnel would also carry a plain HTTP request.

## Limits

The installer's server also accepts connections that don't come through the proxy, so
someone who learns its address can reach it directly, around Cloudflare's protections (a
[tunnel](#through-a-cloudflare-tunnel) has no such way around it). Cloudflare's
ranges are shared by every Cloudflare customer, so traffic sent from inside Cloudflare's
network can set `CF-Connecting-IP` itself and get around per-address limits (not sign-in
itself, and not the per-account sign-in limit). Keep the server's address private. The
optional [secret header](#require-a-secret-header-optional) refuses both kinds of request,
within the limits that section lists.
