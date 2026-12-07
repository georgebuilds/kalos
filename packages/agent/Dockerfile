FROM node:26-slim

ARG MISE_VERSION=v2026.12.5
ARG MISE_SHA256_AMD64=144e9d71401f86e975375a1b466e8ee419f2e0c3f7a5d5d217e436545e1cc624
ARG MISE_SHA256_ARM64=6a229559d0f862ab0d336bea6878fe969b4833c3ee334506fb1c9b20c65365c6
ARG CLAUDE_CODE_VERSION=2.1.337

# Build deps cover everything mise might need to compile (PHP especially —
# mise's php plugin builds from source). git/curl/ca-certificates are runtime
# deps used by the agent itself.
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      git curl ca-certificates \
      build-essential pkg-config autoconf bison \
      libssl-dev libreadline-dev libsqlite3-dev libxml2-dev \
      libonig-dev libcurl4-openssl-dev libzip-dev libffi-dev \
      zlib1g-dev libbz2-dev && \
    rm -rf /var/lib/apt/lists/*

# Install a pinned, checksum-verified mise release binary system-wide.
RUN arch="$(dpkg --print-architecture)" && \
    case "$arch" in \
      amd64) mise_arch="x64"; expected_sha="${MISE_SHA256_AMD64}" ;; \
      arm64) mise_arch="arm64"; expected_sha="${MISE_SHA256_ARM64}" ;; \
      *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; \
    esac && \
    curl -fsSL "https://github.com/jdx/mise/releases/download/${MISE_VERSION}/mise-${MISE_VERSION}-linux-${mise_arch}" -o /tmp/mise && \
    echo "${expected_sha}  /tmp/mise" | sha256sum -c - && \
    install -m 0755 /tmp/mise /usr/local/bin/mise && \
    rm -f /tmp/mise

# Claude Code is the agent loop. The agent process spawns `claude -p ...` in
# headless mode for every task. node 26 in the base image runs it.
RUN npm install -g --no-audit --no-fund "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"

# /cache/mise is the shared data root. At runtime the orchestrator mounts the
# named volume read-only so tasks cannot poison shared shims. The volume's
# first-mount init copies the contents we seed below into the volume.
ENV MISE_DATA_DIR=/cache/mise
ENV PATH=/cache/mise/shims:${PATH}

# Pre-seed the cheap, fast-to-fetch runtimes. PHP is intentionally not seeded
# — its plugin compiles from source (~5–10 min per minor) and most projects
# don't need it. When a task needs an unseeded runtime while /cache/mise is
# mounted read-only, runtime.ts installs it into a per-task ephemeral dir.
RUN mkdir -p /cache/mise && \
    mise install \
      node@26 node@24 node@22 \
      go@1.26 && \
    mise reshim && \
    chown -R node:node /cache/mise

WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/agent/package.json ./packages/agent/
COPY packages/orchestrator/package.json ./packages/orchestrator/
COPY packages/shared/package.json ./packages/shared/

# Install agent + shared workspace dependencies reproducibly from lockfile.
# tsx is a root devDep used as our TS runtime so the agent can run `src/index.ts`.
RUN npm ci --workspace=@kalos/agent --workspace=@kalos/shared --include-workspace-root --no-audit --no-fund

COPY packages/agent/tsconfig.json ./packages/agent/
COPY packages/agent/src ./packages/agent/src
COPY packages/shared/src ./packages/shared/src

RUN mkdir -p /workspace /run/secrets && \
    chown -R node:node /workspace /run/secrets

USER node

WORKDIR /app/packages/agent

ENTRYPOINT ["/app/node_modules/.bin/tsx", "src/index.ts"]
