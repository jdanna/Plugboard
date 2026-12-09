# Self-hosted Plugboard: the app Worker in plain workerd, its databases on a volume, its files in an S3 store (Garage
# in docker-compose.yml). workerd needs glibc, so the images are Debian-based, not Alpine.
#
# Targets:
#   runtime (the default, the last stage)  workerd, the bundled Worker and the web app. No Node.
#   node                                   Node, the packages and wrangler: the dev stack (docker-compose.dev.yml)
#                                          and the one-time move of old files (docker/migrate-files.mjs).

# ── build: packages, the web app and the Worker bundle ──
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY app/package.json app/package.json
# The app workspace and the root only. The root's postinstall drops ssh2's native crypto addon, which breaks the bundle.
RUN npm ci --workspace app --include-workspace-root --no-audit --no-fund
COPY web/package.json web/package-lock.json web/
COPY .npmrc web/.npmrc
RUN cd web && npm ci --no-audit --no-fund
COPY . .
# The self-hosted edition of the web app (web/vite.config.ts `edition`): nothing from web/src/saas/ is bundled.
RUN cd web && PLUGBOARD_EDITION=selfhost npm run build && rm -rf node_modules
# The Worker as one module (what `wrangler dev` runs), the workerd config and the list of the web app's files
# (docker/workerd/prepare.mjs), and the workerd binary that wrangler uses (its version supports the compatibility date
# of app/wrangler.selfhost.jsonc).
RUN cd app && npx --no-install wrangler deploy --dry-run --outdir /out/bundle -c wrangler.selfhost.jsonc \
  && mkdir -p /out/workerd \
  && cp /out/bundle/selfhost.js /app/docker/workerd/assets.js /out/workerd/ \
  && node /app/docker/workerd/prepare.mjs /app/app/wrangler.selfhost.jsonc /app/web/dist /out/workerd \
  && cp "$(node -p "require(require.resolve('workerd', { paths: [require('path').dirname(require.resolve('wrangler/package.json'))] })).default")" /out/workerd-bin \
  && /out/workerd-bin --version

# ── node: the image of the dev stack and of the file move ──
FROM node:22-bookworm-slim AS node
# workerd's outgoing HTTPS (integrations, webhooks, OAuth) needs the system's CA certificates.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
# X_LOCAL_EXPLORER and X_LOCAL_OBSERVABILITY turn off wrangler's local tools under /cdn-cgi/ (the Local Explorer reads
# the database and the files of any Worker it runs). CLOUDFLARE_CF_FETCH_ENABLED stops miniflare's request for cf.json
# at start. docker/entrypoint.sh sets the same values again.
ENV NODE_ENV=production WRANGLER_SEND_METRICS=false DATA_DIR=/data \
    X_LOCAL_EXPLORER=false X_LOCAL_OBSERVABILITY=false CLOUDFLARE_CF_FETCH_ENABLED=false
WORKDIR /app
COPY --from=build /app /app
# The user `node` (uid 1000) writes only to the data volume, to wrangler's build folder (app/.wrangler) and to its home
# folder.
RUN chmod +x docker/entrypoint.sh \
  && mkdir -p /data /app/app/.wrangler /app/node_modules/.mf /app/node_modules/.cache \
  && chown -R node:node /data /app/app/.wrangler /app/node_modules/.mf /app/node_modules/.cache
EXPOSE 8787
VOLUME /data
USER node
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"
ENTRYPOINT ["docker/entrypoint.sh"]

# ── runtime: the server ──
FROM debian:bookworm-slim AS runtime
# ca-certificates: outgoing HTTPS (integrations, webhooks, OAuth). curl: the health check. tini: passes signals to
# workerd and reaps processes.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl tini \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 1000 node && useradd --uid 1000 --gid node --create-home --shell /usr/sbin/nologin node
ENV DATA_DIR=/data
WORKDIR /app
COPY --from=build /out/workerd-bin /usr/local/bin/workerd
COPY --from=build /out/workerd /app/workerd
COPY --from=build /app/web/dist /app/web/dist
COPY --chmod=755 docker/entrypoint.sh /app/docker/entrypoint.sh
# The server runs as the user `node` (uid 1000, the owner of the volumes of earlier images). It writes only to the data
# volume and to /tmp. A new volume takes the owner of /data from the image.
RUN mkdir -p /data && chown node:node /data
EXPOSE 8787
VOLUME /data
USER node
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=6 \
  CMD curl -fsS -o /dev/null http://127.0.0.1:8787/api/health || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/app/docker/entrypoint.sh"]
