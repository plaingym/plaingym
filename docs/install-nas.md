<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Install PlainGym on a NAS

**Before you start: a small server is usually the better home.** A NAS at home or in the
gym depends on that building's power and internet connection. When either goes down, so do
the member portal, the kiosk, bookings and payments. For a gym that takes payments, a small
virtual private server with the [one-command installer](install.md) is easier to set up and
more reliable.

This page runs PlainGym as one Docker Compose project made from a single file,
`compose.yaml`, on a NAS that runs Docker containers. The steps name the screens of
Container Manager, the Docker app of a Synology NAS, and of its operating system, DSM. Any
other machine with Docker Compose takes the same file. It ends with the private link to the
setup wizard.

There are two ways to install. On a Synology NAS, the easiest is
[the install script](#install-with-the-script): you fill in a few values at its top and run
it once from DSM's Task Scheduler, and it does the rest. Or you
[install by hand](#install-by-hand) in Container Manager with the release's `compose.yaml`.
Both make the same project.

## Choose how visitors reach the gym

Members open the gym at an HTTPS address, such as `https://gym.example.org`. The file has
four ways to get there, and you pick one with a line in it ([HTTPS](#https)):

1. **Through a Cloudflare Tunnel (recommended).** The NAS connects out to Cloudflare, and
   Cloudflare sends your members' requests back through that connection. Nothing changes on
   your router, no port on the NAS is open to the internet, and it works even where your
   internet provider gives you no public address of your own. It needs your domain's DNS on
   a Cloudflare account; the free plan is enough. If someone else runs your domain's DNS,
   such as your organization's IT, they move it to Cloudflare first, or you take the next
   way.
2. **Behind the NAS's own reverse proxy.** When the NAS already answers HTTPS on port 443
   with its own certificate (DSM's reverse proxy and a Let's Encrypt certificate from DSM),
   it passes the gym's address on to the gym. Your router forwards port 443 to the NAS.
3. **With the gym's own certificate.** Your router forwards ports 80 and 443 to the NAS,
   and the gym gets its certificate from Let's Encrypt itself. Take this way when the NAS
   doesn't use those ports for anything else.
4. **Local test mode,** to try the app before it has a public address. It runs only on your
   own network, at the NAS's address, and every screen says it's a test: it takes no real
   payment and sends members no email or text. You can leave it later and keep everything
   you set up ([leaving local test mode](#leaving-local-test-mode)).

## What you need first

* **A NAS with an amd64 (Intel or AMD) or arm64 processor** that runs Docker containers
  (on a Synology NAS, the **Container Manager** package), with **about 1.1 GB of memory
  free** for the gym (1.5 GB leaves room to spare) and room on its storage for the gym's
  data. That is the peak of the app, PostgreSQL and Caddy: up to 750 MiB for the three
  together (the most the memory check allows), plus the network buffers Caddy holds when
  many visitors on slow connections load pages at once, measured at up to about 280 MiB
  ([memory check](../deploy/test/memory/README.md#the-nas-compose)). The project's
  `setup-link` container adds up to about 65 MiB (measured) until your gym's address
  reaches the install, and then stops. The `updater` container, and with the tunnel its
  `tunnel` container, use memory on top of that, which the memory check doesn't measure;
  the 1.5 GB leaves room for them. The
  [one-command install](install.md) gets by on a server with 1 GB in all because its host
  setup keeps those buffers small and adds swap, and nothing else runs there; a NAS install
  has neither, and shares the NAS with its other packages. The install script stops on a
  NAS with less than 900 MiB free. Between that and 1.1 GB the gym runs, but a busy moment
  can leave the NAS short of memory: it then slows down while it uses its own swap, if it
  has any, or stops a process to free memory, the gym's or one of the NAS's own. Docker
  starts a gym service again when its container stops, but not when only a process inside
  it was stopped (a backup then fails, or the gym shows errors for a moment).
* **A domain name** you control, for every way but local test mode. The gym will live at a
  name under it, such as `gym.example.org`.
* **For the tunnel:** a Cloudflare account with your domain on it (Cloudflare runs the
  domain's DNS).
* **For the NAS's proxy or the gym's own certificate:** the login to the company that runs
  your domain's DNS, a public IPv4 address on your internet connection, and access to your
  router's port forwarding settings.
* **An email address** for the certificate authority (Let's Encrypt) to warn you before a
  certificate expires. The file asks for one in every way.
* **Later, in the setup wizard:** an email sending service, a Stripe account and an
  S3-compatible storage bucket for backups. All are listed under
  [what you need](self-hosting.md#what-you-need). Backups matter even more on a NAS: they
  are what you restore from when its disks or the building let you down.

## Install with the script

The release's `synology-install.sh` is a script you run once as a task in DSM's **Task
Scheduler**, the usual way to run a script on a Synology NAS. It needs no SSH or terminal.

1. **Download `synology-install.sh`** from the newest release:
   `https://github.com/plaingym/plaingym/releases/latest/download/synology-install.sh`.
2. **Fill in the values at its top.** Open the file in a text editor. Near the top, between
   the quotes:

   ```sh
   GYM_HOSTNAME=""
   ACME_EMAIL=""
   HTTPS_ROUTE="local"
   TUNNEL_TOKEN=""
   PROJECT_FOLDER="/volume1/docker/plaingym"
   RELEASE=""
   ```

   * `ACME_EMAIL`: your email address. Fill it in for every way in.
   * `HTTPS_ROUTE`: the [way in](#choose-how-visitors-reach-the-gym): `local`, `tunnel`,
     `proxy` or `certificate`. It starts as `local`, to try the app on your own network
     first ([local test mode](#local-test-mode)); you can leave local test mode later and
     keep everything you set up.
   * `GYM_HOSTNAME`: your gym's address, such as `gym.example.org`. In local test mode,
     leave it empty: the script uses the NAS's own address on your network (or fill in that
     address, such as `192.168.1.20`).
   * `TUNNEL_TOKEN`: with the tunnel only, the token from
     [the tunnel's steps](#through-a-cloudflare-tunnel). Keep the file private once it holds
     the token. With another way in, the script leaves whatever is here out of the project.
   * `PROJECT_FOLDER`: where the project lives, inside a shared folder. Container Manager
     makes the `docker` shared folder, so the default works on most NAS models; on a second
     volume, change `volume1`. Keep its last part `plaingym`: the project is named after it,
     and this guide's steps (Container Manager's project, updating) name the project
     `plaingym`.
   * `RELEASE`: leave it empty for the newest release. Testers can put a nightly
     prerelease's version here, such as `v1.2.0-nightly.3`; it is checked the same way. The
     script then writes `UPDATE_CHANNEL=nightly` to a file named `.env` in the project
     folder before the first start, so the gym takes newer nightlies too.

   Change nothing below those lines, and save the file with Unix line endings (LF): DSM's
   **Text Editor** package does, and so does a text editor on your computer set to Unix (LF)
   line endings. A file saved with Windows line endings (CRLF) doesn't run: the script stops
   at once with `Stopped: this script was saved with Windows line endings` and changes
   nothing. Download it again and fill it in with one of those editors.
3. **Set up your way in** first, as its section under [HTTPS](#https) says, except for
   editing `compose.yaml`: the script fills in the file for you. Local test mode needs
   nothing. With the tunnel, you give it its address after step 6, once the script has
   started the project ([the tunnel's steps](#through-a-cloudflare-tunnel)).
4. **Put the script on the NAS.** In **File Station**, upload it to the `docker` shared
   folder.
5. **Create the task.** In DSM, open **Control Panel → Task Scheduler** and choose
   **Create → Triggered Task → User-defined script**. On **General**, name it
   `PlainGym install`, choose the user **root**, the event **Boot-up**, and clear
   **Enabled**, so it runs only when you run it. On **Task Settings**, type this in the
   **User-defined script** box (with your volume if it isn't `volume1`), and choose **OK**:

   ```sh
   sh /volume1/docker/synology-install.sh
   ```

   In Task Scheduler's **Settings**, turn on **Save output results** and choose a folder, so
   you can read what the script said if it stops early.
6. **Run it.** Select the task and choose **Run**. The first run downloads the release and
   its images and takes a few minutes.
7. **Open the text file.** In File Station, open the project folder (`docker/plaingym`) and
   the file `plaingym-setup.txt`. It holds the setup link, the next steps, how the gym
   updates, and what the script found on the NAS. **Keep the link private**: until you have
   created the owner account, whoever has it can create that account, or restore a backup,
   in your place. Everyone who can read the `docker` shared folder can open this file, so
   open the link soon. Then go on with [step 7 below](#install-by-hand): open the link and
   run the setup wizard.
8. **Tidy up.** Once setup is complete, run the task again: it writes the text file without
   the link. With the tunnel, also clear `TUNNEL_TOKEN` at the top of the script on the NAS
   (or delete the script), since everyone who can read that shared folder can read the token
   there; the installed `compose.yaml` keeps its own copy. If you turned on **Save output
   results**, delete the saved results too: the first run's holds the link.

What the script does, in order: it checks that it runs as root, the NAS's processor (amd64
or arm64), that at least 900 MiB of memory is free (see
[what you need first](#what-you-need-first) for how much the gym uses), and the versions of Docker and Docker
Compose. It downloads the release's signed manifest and checks its signature with the
release key written in the script (a prerelease's with the prerelease key), the same check
the server installer makes. Then it downloads the release's `compose.yaml`, or
`compose-files.zip` when Container Manager's Compose is older than 2.23.1
([If Container Manager refuses the file](#if-container-manager-refuses-the-file)), and
checks it against the SHA-256 the signed manifest lists. Each download has a size limit: the
script stops reading a download at its limit, so a larger one never fills the NAS's system
partition, and stops with a line saying the download went past it. If any check fails, it stops and changes nothing: no folder,
no container. Only then does it create the project folder, fill in your values the way the
steps below do, start the project (named after the folder, `plaingym`), wait for the setup
link and write the text file. It writes the files to a `.install-staging` folder in the
project folder first and moves them into place once all are written, so a first run
stopped partway (the task stopped, the volume full) leaves no half-written project: run the
task again, and it removes that folder and installs. Where the NAS's own OpenSSL is
too old to check the signature, the check runs in a throwaway container of the app's own
Node.js image, pinned in the script, with no network; the script removes that image again.

The script makes `compose.yaml`, which can hold the tunnel's token, and `.env` readable by
root only. So File Station may refuse to open them: edit `compose.yaml` on the project's page
in Container Manager, and on another machine run Docker Compose there with `sudo`.

The text file holds no secret but the setup link, and not even that once setup is complete.
After the next steps it says how the gym
updates: once backups are set up, nightly patches install themselves, and **Settings →
Updates** offers newer releases ([Updates](#updates)). Its part under "What this script found"
(the release, the install file, the way in, the processor, kernel, model and DSM version,
the Docker and Compose versions, each container's state and whether Caddy started) holds no
secret, so you can paste that part when you ask for help.

**Run it again** at any time: with a `compose.yaml` in the project folder, it downloads
nothing and changes no file's content and no secret. If an earlier version of the script left
`compose.yaml` or `.env` readable by others, it makes them readable by their owner only, and
says so. It starts the project only if it isn't running, and writes what it found to the
text file again, with the setup link once the gym's address works, or where to sign in once
setup is complete. If that start fails, the task ends with an error (exit status 1), as a
first run's does, and the text file says so. The one thing it removes is an empty `.install-staging`
folder a first run stopped at its very end left behind. When it starts the project, the link it writes is the one this start prints, never
an earlier start's. To change the way in later, follow [leaving local test mode](#leaving-local-test-mode)
and edit the `compose.yaml` in the project folder: the script never changes an installed
file, and tells you when the values at its top differ from it. Nor does it update the gym,
and a second run says so: once backups are set up, the project's `updater` container
installs nightly patches itself, and **Settings → Updates** offers newer releases
([Updates](#updates)). The script's own SHA-256 is in the release's signed manifest, as
`nas.synology-install.sh`. On another machine with Docker Compose 2, run it with
`sudo sh synology-install.sh`.

The script starts the project with Docker Compose, so its containers (`plaingym-app-1` and
the others) show on Container Manager's **Container** page. If the project doesn't show on
its **Project** page, create it there to manage it: **Project → Create**, the name
`plaingym` (the project folder's name, if you changed it), and the project folder as its
path, using the `compose.yaml` already in it. Under another name, Container Manager would
start a second, empty gym beside the first.

## Install by hand

1. **Download `compose.yaml`** from the newest release:
   `https://github.com/plaingym/plaingym/releases/latest/download/compose.yaml`. This one
   file is the whole install: it names every image by its exact digest and carries the
   configuration files written inside it.
2. **Fill in two values.** Open the file in a text editor. Near the top are two lines:

   ```yaml
   x-gym-hostname: &gym_hostname "${GYM_HOSTNAME:?Fill in your gym's address on the x-gym-hostname line of compose.yaml}"
   x-acme-email: &acme_email "${ACME_EMAIL:?Fill in your email on the x-acme-email line of compose.yaml}"
   ```

   Replace what is between the quotes with your gym's name and your email, keeping the
   quotes:

   ```yaml
   x-gym-hostname: &gym_hostname "gym.example.org"
   x-acme-email: &acme_email "owner@example.org"
   ```

   In local test mode the name is the NAS's own address followed by `:8443`, such as
   `"192.168.1.20:8443"` ([local test mode](#local-test-mode)).
3. **Choose the way in.** Below those two lines are four lines that start with `x-https:`.
   The one in use is the one without a `#` in front; at first that is the gym's own
   certificate. To choose another, put a `#` in front of that line and remove the `#` from
   the one you want, keeping everything else on both lines as it is. For the tunnel, use
   the line with `tunnel`; for the NAS's proxy, `proxy`; for local test mode, `local`.
   Change nothing else, except what your way's section below says. Save the file.
4. **Set up your way in,** as its section under [HTTPS](#https) says. With the tunnel, you
   give it its address after step 5, once the project runs.
5. **Create the project.** In Container Manager, open **Project** and choose **Create**.
   Name it `plaingym`, choose a new empty folder on the NAS as its path, and give it the
   `compose.yaml` you filled in (upload it, or paste its contents). Don't add a web portal:
   the project serves the gym itself. Finish, and Container Manager downloads the images
   and starts the project. The first start takes a few minutes. On another machine, put
   the file in an empty folder and run `docker compose up -d` there.

   **Installing a nightly prerelease** (testers only, with that prerelease's
   `compose.yaml`)? The project needs a file named `.env` holding the line
   `UPDATE_CHANNEL=nightly` beside `compose.yaml` before its first start, and Container
   Manager starts it at **Finish**. So before this step, make the project's folder (in
   **File Station**), save that `.env` in it, and choose this folder as the path in place
   of an empty one. On another machine, save the `.env` beside the file before
   `docker compose up -d`. Without it the gym stays on the stable channel and takes no newer
   nightly ([following nightly prereleases](../deploy/README.md#following-nightly-prereleases)).
6. **Copy the setup link.** The project first runs a short-lived container called `init`.
   The first time, it makes the gym's secrets (its encryption key and database passwords);
   on every later start it keeps them. It checks the way in you chose and stops. Then a
   container called `setup-link` checks that your gym's address really reaches this NAS,
   the way a member's browser would, and only then prints the setup link. In Container
   Manager, open **Container**, select the project's `setup-link` container (named like
   `plaingym-setup-link-1`) and open its log. Until the address works, it says what to fix,
   on lines that start with `Not yet:`, and checks again (every ten seconds at first, then
   each minute). Once it works, the last line is the link:

   ```text
   Setup link: https://gym.example.org/setup#token=…
   ```

   **Copy that whole link, and keep it private.** Until the owner account exists, whoever has
   it can create that account, or restore a backup, in your place. It has no expiry date: it
   works until setup is complete, and opens nothing afterwards. The container's log keeps it,
   and each start of the project prints it there again until then, so anyone who can read the
   containers' logs can read the link: open it soon. On another machine,
   `docker compose logs -f setup-link`, run in the project's folder, shows those lines as
   they come, ending with the link. The command keeps following after the container has
   finished, so press **Ctrl+C** once the link shows.
7. **Open the setup link** in a browser. The
   [setup wizard](self-hosting.md#setup-wizard) takes you through the owner account, the
   gym's details, email, payments and backups. **When it shows the backup private key,
   download it and keep it somewhere off the NAS** (a password manager is a good place). It
   is shown once, and without it nobody can open your backups.

## HTTPS

### Through a Cloudflare Tunnel

The tunnel is a container in the project, `tunnel`, which runs Cloudflare's `cloudflared`
with your tunnel's token. Your domain's DNS must be on Cloudflare: add the domain to a
Cloudflare account (the free plan is enough) and change its nameservers at the company you
bought it from, as Cloudflare shows you. If someone else runs the domain's DNS and can't
move it, use the [NAS's proxy](#behind-the-nass-reverse-proxy) instead.

Cloudflare lets you give a new tunnel its address only once the tunnel has connected, so the
steps go in this order: the token, then the project, then the address.

1. In the Cloudflare dashboard, in the sidebar under **Protect & connect**, open
   **Networking → Tunnels** and create a tunnel (of type **Cloudflared**, if it asks). Give
   it a name, such as `plaingym`.
2. When Cloudflare asks what the tunnel will run on, choose **Docker**. It shows a command
   with a long token after `--token`. Copy only that token, and don't run the command: the
   project runs the tunnel itself. Leave the page open; you can't continue on it until the
   tunnel connects.
3. Put the token in your install. With the script, in its `TUNNEL_TOKEN` value. By hand, in
   the file, use the `x-https` line with `tunnel`
   ([install by hand](#install-by-hand), step 3) and put the token between the quotes of the
   `x-tunnel-token` line:

   ```yaml
   x-tunnel-token: &tunnel_token "eyJhIjoi…"
   ```

4. Start the project. With the script, go on with [its steps](#install-with-the-script) from
   step 4 and come back here once the task is running. By hand, go on with
   [install by hand](#install-by-hand) up to step 5 and come back here once the project is
   created. Within a few minutes the tunnel connects, and Cloudflare's page lets you choose
   **Continue**.
5. Give the tunnel its address: add a **published application** (also called a **public
   hostname**) with the subdomain (`gym`), your domain, and the **Service URL**
   **`http://caddy:8081`**. Cloudflare makes the DNS record for the name itself; don't add
   one. If you closed the page, open the tunnel again under **Networking → Tunnels** and, on
   its **Routes** tab, choose **Add route → Published application**. The `setup-link`
   container then finds the gym at that address and prints the setup link
   ([install by hand](#install-by-hand), step 6). With the script, if the task had already
   ended and `plaingym-setup.txt` says the link isn't ready yet, run the task again.
6. In Cloudflare, under your domain's **SSL/TLS → Edge Certificates**, turn on **Always
   Use HTTPS**, so a member who types the address without `https://` gets the secure
   page.

**Keep the token private:** anyone who has it can run your tunnel. The file now holds it,
so don't share the file. No port forwarding is needed, and the NAS's address stays out of
public DNS. Cloudflare passes each visitor's own address to the gym, so the app's limits
count each visitor apart ([Cloudflare](cloudflare.md#through-a-cloudflare-tunnel)).

### Behind the NAS's reverse proxy

In this way the gym answers plain HTTP on port 8080 of the NAS itself (only programs on
the NAS reach it), and DSM's reverse proxy serves HTTPS on port 443 with its certificate.

1. **Point a name at your connection.** In your domain's DNS settings, add an **A record**:
   the name is `gym` (or whatever comes before your domain), and the value is your internet
   connection's public IPv4 address. If your internet provider changes your address from
   time to time, keep the record up to date, for example with DSM's dynamic DNS feature.
2. **Forward port 443** (and port 80, for the certificate) in your router to the NAS, if
   they aren't already.
3. **Get a certificate for the name.** In DSM, open **Control Panel → Security →
   Certificate**, choose **Add**, and get a certificate from Let's Encrypt for
   `gym.example.org`.
4. **Add the reverse proxy rule.** In **Control Panel → Login Portal → Advanced → Reverse
   Proxy**, choose **Create**. Source: protocol **HTTPS**, hostname `gym.example.org`, port
   **443**. Destination: protocol **HTTP**, hostname **`localhost`**, port **8080**. Save.
   Then, back in **Certificate → Settings**, choose the new certificate for that rule.
5. With the script, set `HTTPS_ROUTE="proxy"`. By hand, in the file, use the `x-https` line
   with `proxy` (step 3).
6. **Turn on HTTP/2.** Update DSM first: without Synology's fix for a critical flaw in its
   web server, a NAS can be attacked while HTTP/2 is on. Synology's advisory
   [SA-26:20](https://www.synology.com/en-global/security/advisory/Synology_SA_26_20) lists
   the fixed versions; if your NAS doesn't have one, leave HTTP/2 off. Then, in DSM, open
   **Control Panel → Network → Connectivity**, tick **Enable HTTP/2** and choose **Apply**.

The rule must add each visitor's address to the `X-Forwarded-For` header, as DSM's does.
The gym takes the visitor's address from the last entry the proxy added, so its limits
count each visitor apart. If port 8080 on the NAS is taken, change
`127.0.0.1:${PROXY_PORT:-8080}:8080` on that line to another port before the colon in the
middle, such as `127.0.0.1:${PROXY_PORT:-8090}:8080`, and use that port in the rule.

With another NAS's proxy, offer visitors HTTP/2 too, with the NAS's software up to date;
its own documentation says how. Over HTTP/1.1, a browser may never show why an upload of
more than 1 MiB was ended as too slow, and may send the whole file again and again
([security model](security-model.md), **Body limits**). With the gym's own certificate, the
gym's web server (Caddy) already offers HTTP/2.

### With the gym's own certificate

1. **Point a name at your connection.** In your domain's DNS settings, add an **A record**:
   the name is `gym` (or whatever comes before your domain), and the value is your internet
   connection's public IPv4 address. Leave out AAAA records (IPv6): the app can't tell
   visitors who arrive over IPv6 apart, so they would all share one sign-in limit. If your
   internet provider changes your address from time to time, keep the record up to date, for
   example with your router's or NAS's dynamic DNS feature, set to update IPv4 only.
2. **Forward ports 80 and 443 to the NAS.** In your router, forward TCP ports **80** and
   **443** to the NAS's address on your local network. The certificate authority checks
   the name on them, and members use them.
3. **Only if the NAS already uses ports 80 and 443 itself** (the project then fails to start
   with a message that a port is already in use), give the gym two other ports on the NAS:
   on the `x-https` line in use, change `"${HTTP_PORT:-80}:80"` to `"${HTTP_PORT:-8080}:80"`
   and `"${HTTPS_PORT:-443}:443"` to `"${HTTPS_PORT:-8443}:443"`. Then, in the router,
   forward port 80 to the NAS's port 8080 and port 443 to its port 8443. The ports the
   internet sees stay 80 and 443. If the NAS's own web pages use 80 and 443, the
   [NAS's proxy](#behind-the-nass-reverse-proxy) is often the simpler way.

The certificate can take a minute after the first start; the `setup-link` container waits
for it.

### Local test mode

To try the app before the gym has a public address. It runs on your own network only:

1. On the `x-gym-hostname` line, put the NAS's own address on your network (the one you
   open DSM with) followed by `:8443`, such as `"192.168.1.20:8443"`. The init refuses a
   name or a public address here: local test mode never has a public address.
2. Use the `x-https` line with `local` (step 3).

With the script, `HTTPS_ROUTE="local"` (its first value) does both, and an empty
`GYM_HOSTNAME` takes the NAS's own address.

Open the setup link from a computer on the same network. The browser warns once that it
doesn't know the certificate: the init made it for the NAS's address, and no public
authority can sign one for an address on your own network. Accept it for this address.
Every screen then says this is a test install. While it is one, the gym takes only Stripe's
test-mode keys, and billing, member emails and member texts stay off
([configuration](configuration.md#address-and-network)).

### Leaving local test mode

Everything you set up stays: the owner account, the gym's settings, members and classes.

1. Choose your public way in, and do its steps above, except for editing the file. With the
   tunnel, that is [its steps](#through-a-cloudflare-tunnel) 1 and 2 for now.
2. In Container Manager, stop the `plaingym` project.
3. In its `compose.yaml` (on the project's page in Container Manager), put your gym's name
   on the `x-gym-hostname` line in place of the NAS's address, put a `#` in front of the
   `x-https` line with `local`, and remove the `#` from the line of your way in (for the
   tunnel, fill in the token too). Save it.
4. Start the project again (with the tunnel, then do [its steps](#through-a-cloudflare-tunnel)
   5 and 6). The `setup-link` container's log says when the new address
   reaches the gym; then sign in at the new address. Links the gym sent before the change
   (sign-in and invitation emails) still name the old address, so send new ones.

Change from one public way to another in the same steps. Always stop the project before
you change the file: a container the new line no longer uses (the tunnel's, for example)
otherwise keeps running.

## Backups

Set up backups in the wizard, to an S3-compatible bucket somewhere other than the NAS
([backups](self-hosting.md#backups)). The gym's secrets live in the project's `secrets`
volume on the NAS, not in a file you copy. Each backup carries the encryption key, readable
only with the backup private key, so a backup and that key are enough to
[restore the gym](restoring.md) on a new install.

**Where the backup key is:** the backup private key (a block of text beginning
`AGE-SECRET-KEY-`, or the file you downloaded) is only where you kept it when the setup
wizard showed it, such as your password manager. The NAS holds only its public half, so it
can make backups but not open them. If you lost the key, replace it under
**Settings → Integrations → Backups** while the gym still runs: the new key opens only the
backups taken after it, and the backups taken before stay readable only with the old key
([replacing the backup key](self-hosting.md#after-setup)).

Never delete the project's volumes, `secrets` and `pgdata` above all. New secrets can't
open the old database or the payment and email settings stored in it. (The `origin` volume
holds only the address check's value and local test mode's certificate; the init makes new
ones if it goes. That value also tells the init that this install had its secrets already,
so leave it too.)

**If the whole `secrets` volume was lost or emptied,** the `init` container refuses to start
the project, and its log says `Every secret file is gone, though an earlier start made them`.
Nothing was replaced. Put the volume's files back if you have a copy. Otherwise
[restore the gym](restoring.md) from its latest backup, with the backup private key, on a new
install: stop this project, and install again under another project name in a new, empty
folder (with the script, change `PROJECT_FOLDER`). Keep the old project's volumes until the
restored gym works. (If the `origin` volume was lost as well, the init can't tell that the gym
exists, and makes new secrets: the app then can't connect to the database. Restore in the
same way.) `INIT_REGENERATE` with every name the log gives (see below) makes new secrets all
the same. Use it only when nothing in the gym is worth keeping: PostgreSQL then needs its new
passwords as below, and the payment, email and other settings stored in it stay unreadable.
Remove the line once the project has started, or the init makes new secrets without a word
the next time the volume is lost.

**If you deleted `secrets` and `pgdata` yourself** to set up a new, empty gym under the same
project name, the init refuses in the same way until the `origin` volume is gone too. In the
project's folder, run `docker compose down` and then `docker volume rm plaingym_origin` (with
`sudo` on a NAS; the name starts with your project's name), and start the project again.

**Never delete a file in the `secrets` volume either**, not even one that looks unused, and
don't empty it from a shell or another container. While other files are there, the `init`
container refuses to make a new value for a missing one: its log names the file, and the
project doesn't start. Put a missing file back if you have a copy. Otherwise it depends on the
file:

* **A database password** (`postgres_password`, `app_password` or `maintenance_password`):
  PostgreSQL still has the old password, and you can give it a new one with nothing lost.
  Add `INIT_REGENERATE: <NAME>` (the name the log gives, such as `APP_PASSWORD`; separate
  several with commas) to the `init` service's `environment:` in `compose.yaml`, and start
  the project. The new file doesn't match PostgreSQL yet: for `app_password` or
  `maintenance_password` the app can't connect (the `app` container keeps restarting, and
  the `postgres` container's log says `password authentication failed`); the app never uses
  `postgres_password`, so a new one shows no sign. Don't restore: give PostgreSQL the
  files' passwords. In Container Manager, select the project's `postgres` container, choose
  **Action → Open terminal**, and run this line (on another machine, run
  `docker compose exec postgres sh` in the project folder first):

  ```sh
  for role in postgres app maintenance; do echo "ALTER ROLE $role PASSWORD :'password';" | psql -X -q -v ON_ERROR_STOP=1 -U postgres -d "$POSTGRES_DB" -v password="$(cat "/run/secrets/plaingym/${role}_password")" && echo "$role: password set from its file"; done
  ```

  It sets each of the three roles' passwords to its file's value (one that already matched
  stays the same) and prints a line for each. Then stop the project, remove the
  `INIT_REGENERATE` line, and start it again (Container Manager's **Project** page,
  **Action → Stop**, then **Action → Start**; on another machine, `docker compose stop` and
  `docker compose up -d`): the gym is back as it was.
* **The encryption key** (`app_encryption_key`): a new key can't open the payment, email
  and other settings stored with the old one. Only a [restore](restoring.md) from a backup,
  with the backup private key, gets the gym back from there.
* **Any other file**: only a [restore](restoring.md) from a backup, with the backup private
  key, gets the gym back.

A first start that stopped while the `init` container made the files (a full volume, say)
needs nothing of this: start the project again, and it makes the rest. If a file was deleted
before the setup page ever opened, nothing uses the values yet: add `INIT_REGENERATE` with
the names the log gives (for any of the files) for one start, then remove it.

## Updates

The project's `updater` container, the updater sidecar, keeps the gym up to date:

* **Fixes install by themselves at night.** A patch release (1.2.3 to 1.2.4, say) installs
  in the nightly window you pick in **Settings → Updates**, where you can also turn this
  off. The updater takes a backup snapshot first, and if the new version doesn't start
  healthy it goes back to the one before; **System health** shows how each night went, and
  warns when the `updater` container hasn't checked in for a day.
* **Newer releases install when you ask.** When a newer minor or major release is out,
  **Settings → Updates** names it, links to its release notes and offers **Update now**.
  Once you confirm, the updater installs it within a few minutes, with the same snapshot,
  checks and rollback, and the page shows how it went. Read the release notes first. A
  request the updater couldn't act on within 24 hours (its container was stopped, say)
  lapses: nothing installs, **System health** says so, and you can ask again.

The updater installs only a release whose signed release manifest names it, checked with
the release key its own image holds. Its scripts are its image's own too. It reads which
version you asked for from the app but checks that version itself, and the app never holds
the Docker socket. The updater publishes no port.

### Who can change the project folder

Let only administrators of the NAS write to the project folder. Its `compose.yaml` and
`.env` decide which containers the NAS runs and what they may reach, so whoever can change
either can do anything on the NAS: treat both files like the administrator (root) password.
`.env` and `compose.yaml` can also hold secrets, such as a tunnel token, so others shouldn't
read them either.

A Compose file you added yourself (`compose.override.yaml`, or one `.env`'s `COMPOSE_FILE`
lists) is as sensitive.

The updater checks the folder, `compose.yaml`, `.env` and the other Compose files in the
folder (your own, and those updates keep there, such as `infrastructure-images.yaml`) at
every run. When their permissions let the group or everyone write, it says so in its
container's log, which names the folder or file, and **System health → Automatic updates**
shows a warning. Updates go on meanwhile. To put it right (if the log then names another
file, add that file to the first line below):

* **On a Synology NAS**: in File Station, right-click the project folder, choose
  **Properties → Permission**, and leave write access to administrators only, for this
  folder and everything in it. If the warning stays, the folder's Linux permissions are
  still open: run the two lines below, over SSH or as a Task Scheduler script run by `root`.
* **On another machine**, or over SSH, with the project folder's own path:

  ```sh
  sudo chmod go-w /volume1/docker/plaingym /volume1/docker/plaingym/compose.yaml
  sudo chmod 600 /volume1/docker/plaingym/.env
  ```

  On a Synology NAS these replace the permissions File Station set: afterwards only the
  folder's owner can change it. After the install script that is `root`, so to keep editing
  `compose.yaml` in File Station, first give both to your own administrator account:
  `sudo chown ACCOUNT /volume1/docker/plaingym /volume1/docker/plaingym/compose.yaml`.

The warning goes at the updater's next check, within about five minutes. Don't share the
folder with other people or sync it to a computer others use.

### How updates are kept

**The updater moves with each release.** Each release names its own updater image in its
signed release manifest. When an update installs a newer release, the updater also writes
that image, by its exact digest, as the `UPDATER_IMAGE` line of `.env`, and once the update
has finished it replaces its own container with one on the new image, so the updater's own
fixes reach the NAS too. If the new updater doesn't keep running, the updater puts the line
back and keeps running on the image it had until the next release. If the new image couldn't
be downloaded or checked, the next nightly check tries again, while automatic updates are on.
**System health → Automatic updates** says when the updater is older than the gym's version,
also when a Compose file of your own names the updater's image and so holds it there. An
update that went back to the version before changes neither line.

**Where the installed version is kept.** On its first start the updater writes the app's
image, by its exact digest, as the `APP_IMAGE` line of a file named `.env` in the project
folder, beside `compose.yaml`, and each update changes that line. `compose.yaml` takes the
app's image from it (`${APP_IMAGE:-…}`, with the release's own image only where `.env`
has none), so stopping and starting the project, restarting the NAS, or rebuilding the
project in Container Manager keeps the installed version. Leave `.env` and the state files
the updater keeps beside it in the folder. On a machine where you run `docker compose`
yourself, the updater gives `.env` back to the owner of `compose.yaml`, so you can run it
without `sudo`.

An install first made with an older release may also have `update.sh`, `lib.sh` and
`release-signing.pem` (and `prerelease-signing.pem`) in the folder, from when the updater
used them there. Once an update has moved the updater to its new release, it neither runs
nor reads them, and you can delete them.

**Update by hand.** For a release Update now doesn't offer (Update now refuses a release
whose rollback floor is above the running version, which then needs one in between first),
or to take a newer release's `compose.yaml`:

1. On **System health → Last backup**, choose **Back up now** and wait until it finishes.
2. Download that release's `compose.yaml` and fill in the same two values, and choose the
   same `x-https` line (with the same token or ports, if you set them).
3. In Container Manager, stop the `plaingym` project and replace its `compose.yaml` with
   the new one. To install that release's version, also delete the `APP_IMAGE=` and
   `UPDATER_IMAGE=` lines from `.env` in the project folder; without that the project keeps
   the version and the updater it runs. If an earlier update moved PostgreSQL, Caddy or the
   tunnel, `infrastructure-images.yaml` (listed in `.env`'s `COMPOSE_FILE`) keeps them on
   the images `.env`'s `POSTGRES_IMAGE=`, `CADDY_IMAGE=` and `TUNNEL_IMAGE=` lines name (and
   its fallback from the older `compose.yaml` for any of the three not yet in `.env`), even
   after `compose.yaml` is replaced. To take the new `compose.yaml`'s images for them too,
   delete any `POSTGRES_IMAGE=`, `CADDY_IMAGE=` and `TUNNEL_IMAGE=` lines from `.env`,
   remove `infrastructure-images.yaml` from `.env`'s `COMPOSE_FILE=` line (or delete that
   line if only `compose.yaml` would remain), and delete `infrastructure-images.yaml` from
   the project folder; otherwise leave `infrastructure-images.yaml` and those lines alone
   to keep their current images until a later update moves them. Start the project again.
   The `init` container keeps the secrets, and the updater writes the new version into
   `.env`.

If the install script set it up from `compose-files.zip` (its text file says so under
"Install file"), unpack the new release's `compose-files.zip` over the project folder's
files instead, and fill in that `compose.yaml`. Running the script again doesn't update: it
never replaces an installed file.

**The tunnel's image.** Updates move the `cloudflared` image the `tunnel` container runs to
the one each release names, as they move PostgreSQL's and Caddy's
([PostgreSQL and Caddy images](update-reference.md#postgresql-and-caddy-images)), so a
security fix in it reaches the NAS with the next update. The updater writes it as the
`TUNNEL_IMAGE` line of `.env` whichever way in you chose, so the tunnel route starts the new
image when you switch to it, and recreates the `tunnel` container only while it runs. From
then on `.env` decides that image, not `compose.yaml`'s line. An updater from before this
leaves the image `compose.yaml` names for the update it runs (`.env` then has no
`TUNNEL_IMAGE` line); that update installs the new updater, and the next update to a newer
release moves the image. To take a newer one before then, replace `compose.yaml` as above.

Don't go back to an older release once a newer one has started: the newer release may have
changed the database. There is no command to roll this install back by hand: when an update
fails before it changed the database, the updater puts the version before it back itself.
When it had changed the database, recover forward
([Forward recovery](update-reference.md#forward-recovery)), or [restore](restoring.md) from
the backup you took, the only way back.

## If Container Manager refuses the file

The single file writes its two configuration files inside itself, which needs Docker
Compose 2.23.1 or later. An older Compose refuses it, with an error that names `configs`
or `content`. Use the release's `compose-files.zip` instead
(`https://github.com/plaingym/plaingym/releases/latest/download/compose-files.zip`): it
holds the same `compose.yaml`, which reads `Caddyfile` and `postgres/01-roles.sh` from
beside it. Unpack it into the project's folder on the NAS, fill in that `compose.yaml`
(steps 2 and 3), and create the project with that folder as its path, using the
`compose.yaml` already in it.

## If something goes wrong

| What you see | What to do |
| :--- | :--- |
| The install script's result (Task Scheduler's **Action → View Result**, with **Save output results** on) ends with a line that starts with `Stopped:` | It says what to fix: a value at the script's top, the NAS's memory (at least 900 MiB free; about 1.1 GB is recommended), Container Manager's version, or a download or signature that didn't check out. A download that went past its size limit is not the release's file: run the task again later, and ask for help if it stops there again. It changed nothing; fix it and run the task again. |
| A later run of the install script ends with an error, and `plaingym-setup.txt` starts `PlainGym on this NAS: already installed, but the project did not start` | The project was stopped and the script couldn't start it again. The result shows Docker's last lines, and the text file lists each container's state: read the `init` container's log in Container Manager, fix what it names, and run the task again. It keeps every file and secret. |
| The result says `Stopped: this script was saved with Windows line endings` | The editor saved the script with Windows line endings (CRLF). Download it again, fill in its values in DSM's **Text Editor** or an editor set to Unix (LF) line endings ([step 2](#install-with-the-script)), and run the task again. |
| There's no `plaingym-setup.txt` in the project folder | The script stopped before it made the folder, or before it started the project: read its result as above. |
| The project folder holds only a `.install-staging` folder, or a `Caddyfile`, a `postgres` folder or an `.env` but no `compose.yaml` | A first run stopped partway (the task stopped, or the volume was full). Free space if needed and run the task again: when its `.install-staging` folder is there (File Station or your computer may hide a name starting with a dot), the script removes it and those files and installs. If it stops saying the folder holds files of another install, they aren't its own: choose an empty folder. An empty `.install-staging` folder beside a `compose.yaml` is left by a first run stopped at its very end; the next run removes it. |
| The `app` container keeps restarting, and the `postgres` container's log says `password authentication failed` | First find out whether the whole `secrets` volume was lost or emptied (by hand, or when the project was rebuilt) and made anew: the `init` container's log then says `generated`, not `kept`, for every secret on a start after the first. If so, the encryption key is new too, and giving PostgreSQL the new passwords would start an app that can't open its stored settings. Don't do that: [restore the gym](#backups) from a backup. Only when a database password file alone was made anew (with `INIT_REGENERATE`, say), give PostgreSQL the files' passwords as [Backups](#backups) shows, then stop the project and start it again. |
| The `init` container's log says `Every secret file is gone, though an earlier start made them` | The `secrets` volume was lost or emptied, and the init changed nothing. Put its files back from a copy, or restore the gym from a backup: see [Backups](#backups). Don't add `INIT_REGENERATE` unless nothing in the gym is worth keeping. |
| `plaingym-setup.txt` says the setup link is not ready yet | Fix what its `Not yet:` line says for your way in, then run the task again; it keeps everything and writes the link once the address works. |
| The project doesn't start, saying `GYM_HOSTNAME` or `ACME_EMAIL` "is missing a value" | Fill in the line it names (step 2) and start the project again. |
| A port is already in use | With the gym's own certificate, the NAS uses ports 80 and 443 itself: see [its step 3](#with-the-gyms-own-certificate), or take the [NAS's proxy](#behind-the-nass-reverse-proxy). In local test mode, port 8443 is taken: stop what uses it. |
| The `init` container's log ends with an error | Read the message: it names the line or the secret at fault (the address that doesn't suit the way in, for example). Fix it and start the project again; the `init` keeps every secret it already made. |
| The `setup-link` container's log keeps saying `Not yet:` | Each line says what to fix, for the way you chose: the DNS record, the port forwarding, the proxy rule or the tunnel's published application (public hostname). Fix it; the container checks again (every ten seconds at first, then each minute) and prints the link once the address works. Don't delete the volumes to retry. |
| `Not yet: Nothing answered`, though the gym opens on a phone using mobile data | Your router doesn't let the NAS reach its own public address (it lacks "NAT loopback"); members are fine. Get the link from the app instead: in Container Manager, select the project's `app` container, choose **Action → Open terminal**, and run `gym-app setup-link` (on another machine, `docker compose exec app gym-app setup-link`). |
| The tunnel container's log says the token is wrong | Copy the token again (step 2 of [the tunnel](#through-a-cloudflare-tunnel)) onto the `x-tunnel-token` line, and start the project again. |
| The browser can't reach the name, or the certificate isn't issued | Read the `setup-link` container's log first. With the gym's own certificate, the `caddy` container's log says why the certificate authority couldn't check the name. |
| An update didn't install, or Update now ended as failed | **System health → Automatic updates** names the reason, and the log of the project's `updater` container has the details. Fix what it names (backups not set up, say), then ask again from **Settings → Updates**. |
| **Automatic updates** says accounts other than administrators may be able to change the project folder | Let only administrators write to it: [Who can change the project folder](#who-can-change-the-project-folder). |

## How it compares

The project runs the same containers as the [one-command install](install.md) (Caddy, the
app and PostgreSQL, with the same settings and memory limits, apart from two network buffer
settings for Caddy that some NAS systems refuse, a larger memory limit for Caddy in their
place, and the way in you choose), plus the `init`, the `setup-link` container, the
`updater`, which takes the place of the installer's nightly update timer, and with the
tunnel the `tunnel` container. What it lacks is the installer's host setup: its firewall
and swap. The technical details, and how the release builds the file, are in
[the deploy README](../deploy/README.md#the-one-file-compose-install).
