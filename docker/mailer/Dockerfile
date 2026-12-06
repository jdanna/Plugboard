# Self-hosted Plugboard's SMTP relay (server.mjs).
FROM node:22-alpine
WORKDIR /mailer
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.mjs ./
USER node
EXPOSE 8025
HEALTHCHECK --interval=10s --timeout=3s CMD wget -qO- http://127.0.0.1:8025/health >/dev/null || exit 1
CMD ["node", "server.mjs"]
