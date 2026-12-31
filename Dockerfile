# syntax=docker/dockerfile:1
# Literacy: one container serves the web app, the API and real-time sync.

# Node 22 is the oldest line all dependencies support (@hocuspocus/server
# needs >=22). Node 20 reached end of life in April 2026.
ARG NODE_VERSION=22

# 1. Build the web app. The output is plain static files, so this stage runs on
#    the build machine's own platform, even when building for another one.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-bookworm-slim AS web
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
# Install scripts are skipped: the web build needs no native modules.
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json vite.config.ts ./
COPY web ./web
# The server revision changes in every git archive. Only the runtime needs it.
COPY --exclude=build-info.txt shared ./shared
RUN npm run build

# 2. Production dependencies only, for the target platform. Nothing is compiled
#    (the PostgreSQL client is plain JavaScript), but tsx's esbuild ships a
#    separate binary for each platform.
FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --no-audit --no-fund

# Use the same PostgreSQL client major as Compose, with its matching libpq.
FROM postgres:17-bookworm AS backup-tools
RUN mkdir /tools && cp -L /usr/lib/*/libpq.so.5 /tools/ \
 && cp /usr/lib/postgresql/17/bin/pg_dump /usr/lib/postgresql/17/bin/pg_restore /tools/
FROM restic/restic:0.18.1 AS restic

# 3. Runtime: Node, production dependencies, server source (with the SQL
#    migrations in server/migrations) and the built web app.
#    The database is PostgreSQL: set DATABASE_URL when you run the container.
#    /data holds uploads, recovery state and local snapshots.
FROM node:${NODE_VERSION}-bookworm-slim
ENV NODE_ENV=production PORT=18370 DATA_DIR=/data LITERACY_CONTAINER=true
COPY --from=backup-tools /tools/pg_dump /tools/pg_restore /usr/local/bin/
COPY --from=backup-tools /tools/libpq.so.5 /usr/local/lib/
COPY --from=restic /usr/bin/restic /usr/local/bin/
# tini forwards stop signals to Node and reaps child processes.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini libpq5 liblz4-1 libzstd1 tar ca-certificates \
 && ldconfig && pg_dump --version && pg_restore --version && restic version \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data && chown node:node /data
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=web /app/dist ./dist
COPY package.json tsconfig.json ./
COPY server ./server
COPY shared ./shared
COPY docs/agents.md ./docs/agents.md
# A restricted checkout can leave nested directories at 0700 even with
# COPY --chmod. Normalize the runtime tree once, keeping it root-owned.
RUN chmod -R u=rwX,go=rX dist server shared docs package.json tsconfig.json
# Only release builds need to override the revision embedded by git archive.
ARG LITERACY_SERVER_COMMIT
ARG LITERACY_SERVER_VERSION
RUN if [ -n "$LITERACY_SERVER_COMMIT" ]; then \
      printf '%s\n%s\n' "$LITERACY_SERVER_COMMIT" "$LITERACY_SERVER_VERSION" > shared/build-info.txt; \
    fi
USER node
# Uploads and backups. Mount a volume here so they survive a new container.
VOLUME /data
EXPOSE 18370
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||18370)+'/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["tini", "--"]
CMD ["node", "--import", "tsx", "server/index.ts"]
