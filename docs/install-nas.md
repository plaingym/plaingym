<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Install PlainGym on a NAS

**Before you start: a small server is usually the better home.** A NAS at home or in the
gym depends on that building's power and internet connection. When either goes down, so do
the member portal, the kiosk, bookings and payments. For a gym that takes payments, a small
virtual private server with the [one-command installer](install.md) is easier to set up and
more reliable, and it installs fixes by itself each night.

This page runs PlainGym as one Docker Compose project made from a single file,
`compose.yaml`, on a NAS that runs Docker containers. The steps name the screens of
Container Manager, the Docker app of a Synology NAS. Any other machine with Docker Compose
takes the same file. It ends with the private link to the setup wizard.

## What you need first

* **A NAS with an amd64 (Intel or AMD) or arm64 processor** that runs Docker containers
  (on a Synology NAS, the **Container Manager** package), with **about 1 GB of memory
  free** for the gym and room on its storage for the gym's data.
* **A domain name** you control, and the login to the company that manages its DNS. The
  gym will live at a name under it, such as `gym.example.org`.
* **A public IPv4 address on your internet connection** and access to your router's port
  forwarding settings. The certificate authority and your members reach the gym through it.
* **An email address** for the certificate authority (Let's Encrypt) to warn you before a
  certificate expires.
* **Later, in the setup wizard:** an email sending service, a Stripe account and an
  S3-compatible storage bucket for backups. All are listed under
  [what you need](self-hosting.md#what-you-need). Backups matter even more on a NAS: they
  are what you restore from when its disks or the building let you down.

## Steps

1. **Point a name at your connection.** In your domain's DNS settings, add an **A record**:
   the name is `gym` (or whatever comes before your domain), and the value is your internet
   connection's public IPv4 address. Leave out AAAA records. If your internet provider
   changes your address from time to time, keep the record up to date, for example with
   your router's or NAS's dynamic DNS feature.
2. **Forward ports 80 and 443 to the NAS.** In your router, forward TCP ports **80** and
   **443** to the NAS's address on your local network. The certificate authority checks
   the name on them, and members use them.
3. **Download `compose.yaml`** from the newest release:
   `https://github.com/plaingym/plaingym/releases/latest/download/compose.yaml`. This one
   file is the whole install: it names every image by its exact digest and carries the
   configuration files written inside it.
4. **Fill in two values.** Open the file in a text editor. Near the top are two lines:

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

   Change nothing else, except the ports in step 5 if you need to. Save the file.
5. **Only if the NAS already uses ports 80 and 443 itself** (the project then fails to start
   with a message that a port is already in use): give the gym two other ports on the NAS.
   In the file, change `"${HTTP_PORT:-80}:80"` to `"${HTTP_PORT:-8080}:80"` and
   `"${HTTPS_PORT:-443}:443"` to `"${HTTPS_PORT:-8443}:443"`. Then, in the router, forward
   port 80 to the NAS's port 8080 and port 443 to its port 8443. The ports the internet
   sees stay 80 and 443.
6. **Create the project.** In Container Manager, open **Project** and choose **Create**.
   Name it `plaingym`, choose a new empty folder on the NAS as its path, and give it the
   `compose.yaml` you filled in (upload it, or paste its contents). Don't add a web portal:
   the project serves the gym itself. Finish, and Container Manager downloads the images
   and starts the project. The first start takes a few minutes. On another machine, put
   the file in an empty folder and run `docker compose up -d` there.
7. **Copy the setup link.** The project first runs a short-lived container called `init`.
   The first time, it makes the gym's secrets (its encryption key and database passwords);
   on every later start it keeps them. Then it prints the setup link and stops. In
   Container Manager, open **Container**, select the project's `init` container (named like
   `plaingym-init-1`) and open its log. The last line is the link:

   ```text
   Setup link: https://gym.example.org/setup#token=…
   ```

   **Copy that whole link somewhere safe.** It is private: whoever has it can create the
   owner account. Each start of the project prints it again. On another machine,
   `docker compose logs init` shows it.
8. **Open the setup link** in a browser. The certificate can take a minute after the first
   start. The [setup wizard](self-hosting.md#setup-wizard) takes you through the owner
   account, the gym's details, email, payments and backups. **When it shows the backup
   private key, download it and keep it somewhere off the NAS** (a password manager is a
   good place). It is shown once, and without it nobody can open your backups.

## Backups

Set up backups in the wizard, to an S3-compatible bucket somewhere other than the NAS
([backups](self-hosting.md#backups)). The gym's secrets live in the project's `secrets`
volume on the NAS, not in a file you copy. Each backup carries the encryption key, readable
only with the backup private key, so a backup and that key are enough to
[restore the gym](restoring.md) on a new install.

Never delete the project's volumes, `secrets` and `pgdata` above all. New secrets can't
open the old database or the payment and email settings stored in it.

## Updating

This install doesn't update itself. The admin still tells you when a new release is out,
but in words written for the one-command install: here a patch release doesn't apply by
itself, and there is no updater on the NAS to run. About two days after you install it,
the **System health** page also warns that no nightly update check has run. To update:

1. On **System health → Last backup**, choose **Back up now** and wait until it finishes.
2. Download the new release's `compose.yaml` and fill in the same two values (and the same
   ports, if you changed them).
3. In Container Manager, stop the `plaingym` project, replace its `compose.yaml` with the
   new one, and start it again. The `init` container keeps the secrets.

Don't go back to an older release's file once a newer one has started: the newer release
may have changed the database. If an update goes wrong, [restore](restoring.md) from the
backup you took.

## If Container Manager refuses the file

The single file writes its two configuration files inside itself, which needs Docker
Compose 2.23.1 or later. An older Compose refuses it, with an error that names `configs`
or `content`. Use the release's `compose-files.zip` instead
(`https://github.com/plaingym/plaingym/releases/latest/download/compose-files.zip`): it
holds the same `compose.yaml`, which reads `Caddyfile` and `postgres/01-roles.sh` from
beside it. Unpack it into the project's folder on the NAS, fill in the two values in that
`compose.yaml` (step 4), and create the project with that folder as its path, using the
`compose.yaml` already in it.

## If something goes wrong

| What you see | What to do |
| :--- | :--- |
| The project doesn't start, saying `GYM_HOSTNAME` or `ACME_EMAIL` "is missing a value" | Fill in the line it names (step 4) and start the project again. |
| A port is already in use | The NAS uses ports 80 and 443 itself: see step 5. |
| The browser can't reach the name, or the certificate isn't issued | Check the A record (step 1) and the port forwarding (step 2), then read the log of the project's `caddy` container. Don't delete the volumes to retry. |
| The `init` container's log ends with an error instead of the link | Read the message: it names the secret or setting at fault. Fix it and start the project again; the `init` keeps every secret it already made. |

## How it compares

The project runs the same containers as the [one-command install](install.md) (Caddy, the
app and PostgreSQL, with the same settings and memory limits, apart from two network buffer
settings for Caddy that some NAS systems refuse, and a larger memory limit for Caddy in their
place), plus the `init`. What it
lacks is the installer's host setup: its DNS check, firewall, swap and the nightly update
timer. The technical details, and how the release builds the file, are in
[the deploy README](../deploy/README.md#the-one-file-compose-install).
