# SPDX-License-Identifier: AGPL-3.0-only
# The updater sidecar's image (deploy/README.md, "The updater sidecar"): shell scripts on a small pinned base, with the
# tools the installer's update.sh uses on a host. Build it from the repository's root:
#
#   docker build -f deploy/updater/Dockerfile --build-arg VERSION=1.2.3 --build-arg REVISION=COMMIT .
#
# It holds update.sh, lib.sh and both public signing keys as the release ships them, which plaingym-updater copies into a
# project folder that lacks them; after that each release's own update.sh and lib.sh replace them there, as they do on
# an installer install. Alpine 3.22's Docker CLI (28) and Compose (2.36) still talk to older Docker engines, such as a
# NAS's. Packages come from the pinned release's repository, which takes only security fixes; the build upgrades the
# base image's own packages (BusyBox among them) too, so the image carries the fixes published since the base was cut.
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
ARG VERSION
ARG REVISION
ARG SOURCE_URL=https://github.com/plaingym/plaingym
# dash as sh, GNU tools and mawk, as on the Ubuntu hosts update.sh is written and tested for, beside BusyBox's.
RUN { test -n "$VERSION" && test -n "$REVISION" || { echo 'Supply VERSION and REVISION build arguments.' >&2; exit 1; }; } \
 && apk upgrade --no-cache \
 && apk add --no-cache ca-certificates coreutils curl dash diffutils docker-cli docker-cli-compose findutils flock grep \
      gzip mawk openssl sed tar tzdata \
 && ln -s "$(command -v mawk)" /usr/local/bin/awk \
 && ln -sf "$(command -v dash)" /bin/sh \
 && [ "$(readlink -f /bin/sh)" = "$(readlink -f "$(command -v dash)")" ] \
 && docker compose version >/dev/null
COPY deploy/update.sh deploy/lib.sh deploy/release-signing.pem deploy/prerelease-signing.pem /usr/share/plaingym-updater/
COPY deploy/updater/updater.sh /usr/local/bin/plaingym-updater
COPY deploy/updater/systemctl /usr/local/bin/systemctl
# The release's version in lib.sh (updater_version), as release/deploy-assets.sh stamps the deploy archive's copy.
RUN awk -v stamp="v${VERSION#v}" '$0 == "updater_version=" { print "updater_version=" stamp; found++; next } { print } END { exit found == 1 ? 0 : 1 }' \
      /usr/share/plaingym-updater/lib.sh > /tmp/lib.sh \
 && cat /tmp/lib.sh > /usr/share/plaingym-updater/lib.sh && rm /tmp/lib.sh \
 && chmod 0755 /usr/local/bin/plaingym-updater /usr/local/bin/systemctl \
 && chmod 0700 /usr/share/plaingym-updater/update.sh \
 && chmod 0644 /usr/share/plaingym-updater/lib.sh /usr/share/plaingym-updater/release-signing.pem /usr/share/plaingym-updater/prerelease-signing.pem
# update.sh installs each release's timer units here, where nothing reads them: the sidecar is the timer.
ENV SYSTEMD_UNIT_DIR=/run/plaingym-updater/systemd
LABEL org.opencontainers.image.source="https://github.com/plaingym/plaingym" \
      org.opencontainers.image.url="${SOURCE_URL}" \
      org.opencontainers.image.title="PlainGym updater" \
      org.opencontainers.image.description="Installs PlainGym's nightly patch releases and an owner's Update now on a Compose install" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
ENTRYPOINT ["plaingym-updater"]
CMD ["run"]
