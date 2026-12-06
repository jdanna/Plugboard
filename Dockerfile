# Self-hosted Plugboard: the app Worker in `wrangler dev` (workerd), its data on a volume (docker-compose.yml).
# workerd needs glibc, so the image is Debian-based, not Alpine.

# ── build: packages and the web app ──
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

# ── run ──
FROM node:22-bookworm-slim
# workerd's outgoing HTTPS (integrations, webhooks, OAuth) needs the system's CA certificates.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production WRANGLER_SEND_METRICS=false DATA_DIR=/data
WORKDIR /app
COPY --from=build /app /app
RUN chmod +x docker/entrypoint.sh
EXPOSE 8787
VOLUME /data
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/v1/meta').then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))"
ENTRYPOINT ["docker/entrypoint.sh"]
