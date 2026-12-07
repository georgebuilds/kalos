FROM node:26-slim

ARG OPENCODE_VERSION=v2.4.5
ARG OPENCODE_SHA256_AMD64=51a439e5522d4dd05c2ac8e97cf3cfddeffdc3d4116f644acb901741d940fdff
ARG OPENCODE_SHA256_ARM64=d9728b00903624972871c9c19d5c66a1851f8499d532c93666acf5a465454a5e

# git + curl + ca-certificates support the startup wizard, health checks, and
# fetching the pinned OpenCode release binary used for headless PR reviews.
RUN apt-get update && \
    apt-get install -y --no-install-recommends git curl ca-certificates && \
    rm -rf /var/lib/apt/lists/*

# Install a pinned, checksum-verified OpenCode release binary system-wide for
# headless zero-tool PR reviews (`opencode run --standalone`) and wizard validation.
RUN arch="$(dpkg --print-architecture)" && \
    case "$arch" in \
      amd64) opencode_arch="x64"; expected_sha="${OPENCODE_SHA256_AMD64}" ;; \
      arm64) opencode_arch="arm64"; expected_sha="${OPENCODE_SHA256_ARM64}" ;; \
      *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; \
    esac && \
    curl -fsSL "https://github.com/anomalyco/opencode/releases/download/${OPENCODE_VERSION}/opencode-linux-${opencode_arch}.tar.gz" -o /tmp/opencode.tar.gz && \
    echo "${expected_sha}  /tmp/opencode.tar.gz" | sha256sum -c - && \
    tar -xzf /tmp/opencode.tar.gz -C /tmp opencode && \
    install -m 0755 /tmp/opencode /usr/local/bin/opencode && \
    rm -f /tmp/opencode /tmp/opencode.tar.gz

# Defensive OpenCode headless defaults (also enforced per-run by review.ts).
ENV OPENCODE_DISABLE_AUTOUPDATE=1
ENV OPENCODE_DISABLE_PROJECT_CONFIG=1
ENV OPENCODE_CONFIG_PROJECT_DISABLE=1
ENV OPENCODE_FILEWATCHER_DISABLE=1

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
