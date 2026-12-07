#!/usr/bin/env bash
# Kalos interactive setup script.
# Run this on a fresh Ubuntu 24.04 droplet after cloning the repo.
# Usage: bash deploy/setup.sh

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
info()  { echo -e "${CYAN}==>${NC} $*"; }
ok()    { echo -e "${GREEN}✓${NC} $*"; }
warn()  { echo -e "${YELLOW}!${NC} $*"; }
die()   { echo -e "${RED}✗ $*${NC}"; exit 1; }
prompt() { local __var=$1 __msg=$2 __default=${3:-};
  echo -en "${CYAN}?${NC} ${__msg}"; [[ -n $__default ]] && echo -en " [${__default}]";
  echo -en ": "; read -r "${__var}";
  [[ -z "${!__var}" && -n $__default ]] && printf -v "$__var" '%s' "$__default"; }
prompt_secret() { local __var=$1 __msg=$2;
  echo -en "${CYAN}?${NC} ${__msg} (hidden): "; read -rs "${__var}"; echo; }

cd "$(dirname "$0")/.."
REPO_ROOT="$(pwd)"

echo ""
echo -e "${CYAN}╔═══════════════════════════════╗"
echo -e "║        Kalos Setup            ║"
echo -e "╚═══════════════════════════════╝${NC}"
echo ""

# ── Docker ──────────────────────────────────────────────────────────────────
if ! command -v docker &>/dev/null; then
  info "Installing Docker..."
  curl -fsSL https://get.docker.com | sh
  usermod -aG docker "$USER"
  ok "Docker installed"
else
  ok "Docker already installed ($(docker --version))"
fi

# ── Swap ────────────────────────────────────────────────────────────────────
if [[ ! -f /swapfile ]]; then
  info "Creating 2 GB swapfile..."
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
  ok "Swap created"
else
  ok "Swap already configured"
fi

# ── PEM file ────────────────────────────────────────────────────────────────
echo ""
info "GitHub App private key"
echo "  Upload your .pem file to this server now if you haven't already:"
echo "  scp ~/Downloads/your-app.pem root@\$(hostname -I | awk '{print \$1}'):${REPO_ROOT}/kalos.pem"
echo ""
read -rp "Press Enter once kalos.pem is in place, or Ctrl-C to abort..."
[[ -f "${REPO_ROOT}/kalos.pem" ]] || die "kalos.pem not found at ${REPO_ROOT}/kalos.pem"
chmod 600 "${REPO_ROOT}/kalos.pem"
ok "kalos.pem found"

# ── AI Provider ─────────────────────────────────────────────────────────────
echo ""
info "Configure AI provider (OpenCode)"
echo "  1. OpenCode / OpenCode Go  (OPENCODE_API_KEY)"
echo "  2. Anthropic               (ANTHROPIC_API_KEY)"
echo "  3. OpenAI                  (OPENAI_API_KEY)"
echo "  4. Google Gemini           (GOOGLE_GENERATIVE_AI_API_KEY)"
echo "  5. OpenRouter              (OPENROUTER_API_KEY)"
echo "  6. OpenCode auth export    (KALOS_OPENCODE_AUTH_FILE)"
echo ""
prompt PROVIDER_CHOICE "Select provider [1-6]" "2"

PROVIDER_ENV_LINE=""
case "${PROVIDER_CHOICE}" in
  1)
    prompt_secret OPENCODE_API_KEY "OpenCode API key"
    PROVIDER_ENV_LINE="OPENCODE_API_KEY=${OPENCODE_API_KEY}"
    ;;
  2)
    prompt_secret ANTHROPIC_API_KEY "Anthropic API key (sk-ant-...)"
    PROVIDER_ENV_LINE="ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY}"
    ;;
  3)
    prompt_secret OPENAI_API_KEY "OpenAI API key (sk-...)"
    PROVIDER_ENV_LINE="OPENAI_API_KEY=${OPENAI_API_KEY}"
    ;;
  4)
    prompt_secret GOOGLE_GENERATIVE_AI_API_KEY "Google Gemini API key"
    PROVIDER_ENV_LINE="GOOGLE_GENERATIVE_AI_API_KEY=${GOOGLE_GENERATIVE_AI_API_KEY}"
    ;;
  5)
    prompt_secret OPENROUTER_API_KEY "OpenRouter API key (sk-or-...)"
    PROVIDER_ENV_LINE="OPENROUTER_API_KEY=${OPENROUTER_API_KEY}"
    ;;
  6)
    echo "  Upload your auth export JSON (opencode auth export --standalone > opencode-auth.json):"
    echo "  scp opencode-auth.json root@\$(hostname -I | awk '{print \$1}'):${REPO_ROOT}/opencode-auth.json"
    echo ""
    read -rp "Press Enter once opencode-auth.json is in place, or Ctrl-C to abort..."
    [[ -f "${REPO_ROOT}/opencode-auth.json" ]] || die "opencode-auth.json not found at ${REPO_ROOT}/opencode-auth.json"
    chmod 600 "${REPO_ROOT}/opencode-auth.json"
    ok "opencode-auth.json found (uncomment ./opencode-auth.json volume in deploy/docker-compose.yml)"
    PROVIDER_ENV_LINE="KALOS_OPENCODE_AUTH_FILE=/app/opencode-auth.json"
    ;;
  *)
    die "Invalid provider choice: ${PROVIDER_CHOICE}"
    ;;
esac

# ── Environment ─────────────────────────────────────────────────────────────
echo ""
info "Configure GitHub App and worker settings"

prompt GITHUB_APP_ID           "GitHub App ID"
prompt GITHUB_INSTALLATION_ID  "GitHub Installation ID"
prompt_secret GITHUB_WEBHOOK_SECRET "GitHub Webhook secret"

echo ""
prompt MAX_CONCURRENT_TASKS "Max concurrent agent tasks" "2"
prompt_secret KALOS_API_KEY "Kalos API key (leave blank to auto-generate)"

# Auto-generate the kalos API key if blank. Open-by-default is a footgun on a
# public host, so the orchestrator now refuses to start without one (or an
# explicit KALOS_ALLOW_OPEN=true escape hatch).
if [[ -z "${KALOS_API_KEY:-}" ]]; then
  KALOS_API_KEY="$(openssl rand -hex 32)"
  ok "Generated KALOS_API_KEY (will be printed at the end)"
fi

cat > "${REPO_ROOT}/.env" <<EOF
PORT=3000
EXECUTOR=docker

${PROVIDER_ENV_LINE}

GITHUB_APP_ID=${GITHUB_APP_ID}
GITHUB_APP_PRIVATE_KEY_PATH=/app/kalos.pem
GITHUB_INSTALLATION_ID=${GITHUB_INSTALLATION_ID}
GITHUB_WEBHOOK_SECRET=${GITHUB_WEBHOOK_SECRET}

WORKER_POLL_INTERVAL_MS=2000
MAX_CONCURRENT_TASKS=${MAX_CONCURRENT_TASKS}
TASK_TIMEOUT_MS=600000
CI_FIX_MAX_ATTEMPTS=3

DOCKER_SOCKET=/var/run/docker.sock
AGENT_IMAGE=ghcr.io/georgebuilds/kalos-agent:latest
DATABASE_URL=/app/packages/orchestrator/data/kalos.db
KALOS_API_KEY=${KALOS_API_KEY}
EOF

chmod 600 "${REPO_ROOT}/.env"
ok ".env written"

# ── Pull images & start ──────────────────────────────────────────────────────
echo ""
info "Pulling published images..."
docker pull ghcr.io/georgebuilds/kalos-orchestrator:latest
docker pull ghcr.io/georgebuilds/kalos-agent:latest
ok "Images pulled"

info "Starting Kalos..."
docker compose -f "${REPO_ROOT}/deploy/docker-compose.yml" up -d
ok "Kalos is running"

echo ""
echo -e "${GREEN}All done!${NC}"
echo ""
echo "  Health:  curl http://localhost:3000/health"
echo "  Tasks:   curl -H \"X-Api-Key: ${KALOS_API_KEY}\" http://localhost:3000/tasks"
echo "  Logs:    docker compose -f deploy/docker-compose.yml logs -f"
echo ""
echo -e "  ${YELLOW}KALOS_API_KEY${NC}   ${KALOS_API_KEY}"
echo "  Save this key — it's required for every REST + MCP request."
echo ""
