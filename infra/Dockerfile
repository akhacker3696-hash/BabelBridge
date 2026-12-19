# syntax=docker/dockerfile:1
#
# BabelBridge — one deployable: Node serves the API, Socket.IO and the built SPA on the
# same origin (docs/09 §4). Build:
#   docker build -f infra/Dockerfile -t babelbridge .
# Run with APP_ENV=production, APP_ORIGIN, DATABASE_URL, REDIS_URL, JWT_SECRET,
# PROVIDER=deepl and DEEPL_API_KEY from the platform; no .env is copied into the image.
#
# Migrations are a separate step with the same image (working directory /app/apps/server):
#   docker run --rm -e DATABASE_URL=... babelbridge \
#     node node_modules/prisma/build/index.js migrate deploy --schema prisma/schema.prisma

FROM oven/bun:1 AS build
WORKDIR /app

COPY package.json bun.lock ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN bun install --frozen-lockfile

COPY . .
# The oven/bun image has bun but no npm, so build with bun directly and do not
# call the root scripts (they invoke npm --prefix).
RUN (cd packages/shared && bun run build) \
 && (cd apps/server && bun x prisma generate && bun run build) \
 && (cd apps/web && bun run build)

FROM node:20-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    WEB_DIST=/app/web
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Bun 1.4 installs workspace packages under each workspace's own node_modules,
# with entries linked into /app/node_modules/.bun. Keep both levels and run the
# server from /app/apps/server so node resolves the real dependency tree.
COPY --from=build --chown=node:node /app/node_modules /app/node_modules
COPY --from=build --chown=node:node /app/apps/server/node_modules /app/apps/server/node_modules
COPY --from=build --chown=node:node /app/apps/server/dist /app/apps/server/dist
COPY --from=build --chown=node:node /app/apps/server/prisma /app/apps/server/prisma
COPY --from=build --chown=node:node /app/apps/web/dist /app/web
COPY --from=build --chown=node:node /app/packages/shared /app/packages/shared
COPY --chown=node:node infra/start.sh /app/start.sh
RUN chmod +x /app/start.sh

USER node
WORKDIR /app/apps/server
EXPOSE 3001
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s CMD node -e "fetch('http://127.0.0.1:3001/readyz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "dist/index.js"]
