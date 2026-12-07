FROM node:26-slim

ARG MISE_VERSION=v2026.12.5
ARG MISE_SHA256_AMD64=144e9d71401f86e975375a1b466e8ee419f2e0c3f7a5d5d217e436545e1cc624
ARG MISE_SHA256_ARM64=6a229559d0f862ab0d336bea6878fe969b4833c3ee334506fb1c9b20c65365c6
ARG OPENCODE_VERSION=v2.4.5
ARG OPENCODE_SHA256_AMD64=51a439e5522d4dd05c2ac8e97cf3cfddeffdc3d4116f644acb901741d940fdff
ARG OPENCODE_SHA256_ARM64=d9728b00903624972871c9c19d5c66a1851f8499d532c93666acf5a465454a5e

# Build deps cover everything mise might need to compile (PHP especially:
# mise's php plugin builds from source). git/curl/ca-certificates/ripgrep are
# runtime deps used by the agent and OpenCode directly.
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      git curl ca-certificates ripgrep \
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

# Install a pinned, checksum-verified OpenCode release binary system-wide.
# OpenCode is a self-contained native ELF executable, so mise Node shims on
# PATH do not interfere with the agent runtime.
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

# Defensive OpenCode headless defaults (also enforced per-run by opencode.ts).
ENV OPENCODE_DISABLE_AUTOUPDATE=1
ENV OPENCODE_DISABLE_PROJECT_CONFIG=1
ENV OPENCODE_CONFIG_PROJECT_DISABLE=1
ENV OPENCODE_FILEWATCHER_DISABLE=1

# /cache/mise is the shared data root. At runtime the orchestrator mounts the
# named volume read-only so tasks cannot poison shared shims. The volume's
# first-mount init copies the contents we seed below into the volume.
ENV MISE_DATA_DIR=/cache/mise
ENV PATH=/cache/mise/shims:${PATH}

# Pre-seed the cheap, fast-to-fetch runtimes. PHP is intentionally not seeded:
# its plugin compiles from source (~5-10 min per minor) and most projects do
# not need it. When a task needs an unseeded runtime while /cache/mise is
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
