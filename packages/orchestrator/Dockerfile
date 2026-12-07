FROM node:26-slim

# git + ca-certificates are only used by the orchestrator's startup wizard /
# health checks; nothing in the request path shells out.
RUN apt-get update && \
    apt-get install -y --no-install-recommends git ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/orchestrator/package.json ./packages/orchestrator/
COPY packages/agent/package.json ./packages/agent/
COPY packages/shared/package.json ./packages/shared/

# tsx is a root devDep used as our TS runtime; keep devDependencies so the
# orchestrator can run `src/index.ts` at boot from the locked install.
# --ignore-scripts prevents npm ci from triggering a fallback node-gyp rebuild
# on better-sqlite3's binding.gyp (arborist does not record gypfile:false in
# package-lock.json); better-sqlite3@13 ships N-API prebuilds for linux x64/arm64.
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY packages/orchestrator/tsconfig.json ./packages/orchestrator/
COPY packages/orchestrator/src ./packages/orchestrator/src
COPY packages/shared/src ./packages/shared/src

RUN mkdir -p /app/packages/orchestrator/data && \
    chown -R node:node /app/packages/orchestrator/data

USER node

WORKDIR /app/packages/orchestrator

EXPOSE 3000

CMD ["/app/node_modules/.bin/tsx", "src/index.ts"]
