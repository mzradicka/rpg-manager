# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Stage 1: builder — install every workspace dependency and compile
# `shared`, `server` and the Vite/React `client` into their `dist/` folders.
# ---------------------------------------------------------------------------
FROM node:26-slim AS builder

WORKDIR /app

# Copy only the manifests first so `npm ci` is cached until dependencies change.
COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json ./shared/package.json
COPY server/package.json ./server/package.json
COPY client/package.json ./client/package.json

RUN npm ci

# Source trees (node_modules / dist are excluded via .dockerignore).
COPY shared ./shared
COPY server ./server
COPY client ./client

# shared -> server -> client, each emitting a `dist/` directory.
RUN npm run build

# ---------------------------------------------------------------------------
# Stage 2: runtime — production-only dependencies plus the compiled output.
# ---------------------------------------------------------------------------
FROM node:26-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    CLIENT_DIST_DIR=/app/client/dist

# Manifests are required again so npm can create the workspace symlinks
# (`node_modules/@rpg-manager/shared` -> `/app/shared`) and install only the
# runtime dependencies of the shared + server workspaces.
COPY package.json package-lock.json ./
COPY shared/package.json ./shared/package.json
COPY server/package.json ./server/package.json
COPY client/package.json ./client/package.json

RUN npm ci --omit=dev --workspace=shared --workspace=server \
    && npm cache clean --force

# Compiled server, shared library and SPA. The client bundle is served by the
# Fastify static plugin from CLIENT_DIST_DIR.
COPY --from=builder /app/shared/dist ./shared/dist
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/client/dist ./client/dist

# Bundled Cyberpunk RED demo campaign (issue #19). The first-GM auto-seed and
# POST /api/campaigns/seed-demo read server/bundled/cyberpunk-red-starter.zip
# (BUNDLED_DEMO_PATH resolves here because repoRoot() is /app). It must land
# BEFORE the chown below so the `node` runtime user can read it.
COPY --from=builder /app/server/bundled ./server/bundled

# Persistent volume: SQLite database, uploads and the auto-generated session
# secret all live under DATA_DIR. The runtime runs as the `node` user, so it
# must own the app tree (workspace symlinks) and the data directory.
RUN mkdir -p /data && chown -R node:node /app /data && chmod 0775 /data

USER node

EXPOSE 3000

STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/dist/index.js"]
