# Use the bundled Dockerfile frontend; no separate frontend image is needed.
# Node 24.23.0 LTS (Bookworm); multi-platform index from Docker Official Images.
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --engine-strict --no-audit --no-fund && \
    node -e 'require("meshcentral/package.json"); require("ws"); if (!require("@napi-rs/canvas").createCanvas(1,1).toBuffer("image/png").length) process.exit(1)'
COPY scripts/cache-agents.mjs ./scripts/cache-agents.mjs
RUN node scripts/cache-agents.mjs

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
WORKDIR /app
ENV NODE_ENV=production HOME=/tmp
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json package-lock.json LICENSE LICENSE_SCOPE.md NOTICE THIRD_PARTY.md ./
COPY licenses ./licenses
COPY src ./src
COPY public ./public
COPY scripts/setup.mjs scripts/start.mjs scripts/mesh-entry.mjs scripts/cache-agents.mjs scripts/commercial-profile.mjs scripts/virtual-display.mjs scripts/smoke-mesh.mjs scripts/docker-entrypoint.mjs ./scripts/
COPY --from=dependencies --chown=1000:1000 /app/.local/meshcentral-data/agentbuilds ./.local/meshcentral-data/agentbuilds
RUN chown -R 1000:1000 /app/.local && chmod 0700 /app/.local && ln -s .local/gateway.env .env
USER 1000:1000
EXPOSE 3000/tcp 8443/tcp
ENTRYPOINT ["node", "scripts/docker-entrypoint.mjs"]
