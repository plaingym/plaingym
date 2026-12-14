# SPDX-License-Identifier: AGPL-3.0-only
ARG NODE_IMAGE=node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
FROM ${NODE_IMAGE} AS identity
ARG VERSION
ARG REVISION
# A SOURCE_URL the app refuses at start would give the runtime stage a broken source link, and credentials in it would
# be baked into the image, so the image's own node checks it here as the app does: a URL that parses, http: or https:,
# with no user name or password. The text itself must start with http:// or https://, since the image keeps it as
# given rather than as the parser repairs it (http:/x would become http://x/), and for the same reason it may hold no
# whitespace or control characters, which the parser would drop, trim or percent-encode. The constant marker keeps the
# value out of the build layers' cache keys. The default matches the runtime stage's.
ARG SOURCE_URL=https://github.com/plaingym/plaingym
RUN node -e 'const value = process.env.SOURCE_URL ?? ""; const url = URL.canParse(value) ? new URL(value) : undefined; if (!url || !/^https?:[/][/]/i.test(value) || !["http:", "https:"].includes(url.protocol) || url.username || url.password || /[\s\x00-\x1f\x7f-\x9f]/.test(value)) { console.error("SOURCE_URL must be an http:// or https:// URL without a user name or password. Leave it unset or empty for scripts/release/build-image.mjs, or omit the build argument, to link to the project repository."); process.exit(1); }'
# Identity is mandatory for both labels and runtime schema compatibility. The helper also handles source archives.
RUN { test -n "$VERSION" && test -n "$REVISION" || { echo 'Supply VERSION and REVISION build arguments, or use node scripts/release/build-image.mjs IMAGE.' >&2; exit 1; }; } && touch /identity-valid

FROM ${NODE_IMAGE} AS build
WORKDIR /build
# The constant marker checks arguments first without putting the changing revision in dependency layers' cache keys.
COPY --from=identity /identity-valid /identity-valid
ENV CI=true
RUN npm install --global pnpm@10.34.7
# Dependencies install from the manifests alone, so a source-only change reuses this layer. The store is a
# BuildKit cache mount: it never becomes a layer, and a changed manifest or lockfile only fetches what the store
# lacks. Every workspace in pnpm-workspace.yaml needs its package.json in this list.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=plaingym-pnpm-store,target=/pnpm/store npm_config_store_dir=/pnpm/store pnpm install --frozen-lockfile
COPY . .
ARG VERSION
ARG REVISION
RUN APP_BUILD_VERSION="$VERSION" APP_BUILD_REVISION="$REVISION" pnpm build

FROM ${NODE_IMAGE} AS runtime
COPY deploy/pgdg.asc /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
# Exact package pins from a fixed snapshot.debian.org timestamp and the PGDG archive (deploy/README.md).
COPY deploy/apt-runtime.sh deploy/apt-runtime-pins.txt /tmp/apt/
RUN sh /tmp/apt/apt-runtime.sh install /tmp/apt/apt-runtime-pins.txt \
 && dpkg-query -W > /usr/local/share/system-packages.tsv \
 && rm -rf /tmp/apt \
 # The app runs on node alone; the base image's package managers only add unused code to scan and patch.
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 NODE_OPTIONS=--max-old-space-size=256
# Keep large freed buffers out of glibc's heap: otherwise it raises its mmap threshold after the first large free.
# 64 KiB also maps the 64 KiB chunks file streams read, so slow downloads can't leave the heap fragmented and held.
# These allocator defaults apply to every process in the app image.
ENV MALLOC_MMAP_THRESHOLD_=65536 MALLOC_ARENA_MAX=2
# V8 flags for every node process the image's scripts start. They are not in NODE_OPTIONS, which compose overrides and
# which installs keep from their own compose.yaml. A smaller young generation collects sooner, which keeps the waiver
# PDF renderer's peak well under its test cap. The waiver memory test reads this line; docs/configuration.md lists it.
ENV PLAINGYM_NODE_FLAGS=--max-semi-space-size=4
WORKDIR /app
COPY --from=build /build/apps/server/dist/ ./
COPY --from=build /build/apps/web/dist/ ./public/
COPY --from=build /build/packs/ ./packs/
# migrateDatabase resolves ./migrations/ beside server.mjs.
COPY --from=build /build/packages/db/src/migrations/ ./migrations/
# Dependency and font notices are generated and verified by pnpm compliance.
COPY --from=build /build/LICENSE /build/THIRD_PARTY_LICENSES ./licenses/
COPY deploy/container/ ./deploy/
# Add the Node.js runtime and Debian package notices to the application notices.
RUN chmod 0555 /app/deploy/*.sh \
 && ln -s /app/deploy/gym-app.sh /usr/local/bin/gym-app \
 && mkdir -p /var/lib/plaingym/uploads /var/lib/plaingym/staging \
 && chown -R node:node /var/lib/plaingym \
 && { cat /app/licenses/LICENSE; cat /usr/local/LICENSE; \
      find /usr/share/doc -name copyright -type f -exec cat {} \;; \
      cat /app/licenses/THIRD_PARTY_LICENSES; } > /app/THIRD_PARTY_LICENSES
ARG SOURCE_URL=https://github.com/plaingym/plaingym
ENV SOURCE_URL=${SOURCE_URL}
# A second name keeps the baked link when Compose passes an empty SOURCE_URL.
ENV IMAGE_SOURCE_URL=${SOURCE_URL}
ARG VERSION
ENV APP_VERSION=${VERSION}
ARG REVISION
ENV APP_REVISION=${REVISION}
LABEL org.opencontainers.image.source="https://github.com/plaingym/plaingym" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.url="${SOURCE_URL}"
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=6 CMD ["node", "/app/deploy/healthcheck.mjs"]
ENTRYPOINT ["/app/deploy/entrypoint.sh"]
CMD ["node", "server.mjs"]
