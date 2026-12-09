.PHONY: up down build logs agent-image typecheck test cleanup deploy logs-prod

# The orchestrator container runs as USER node and needs the host Docker
# socket's numeric group to access the mounted socket. Override DOCKER_GID
# explicitly if the socket lives somewhere unusual.
DOCKER_GID ?= $(shell stat -c '%g' /var/run/docker.sock 2>/dev/null || stat -f '%g' /var/run/docker.sock 2>/dev/null || echo 0)
DEPLOY_COMPOSE = docker compose --project-directory . --project-name deploy -f deploy/docker-compose.yml $(if $(wildcard deploy/docker-compose.auth.yml),-f deploy/docker-compose.auth.yml,)

export DOCKER_GID

up:
	docker compose up --build -d

down:
	docker compose down

build:
	docker compose build

agent-image:
	docker build -t kalos-agent:latest -f packages/agent/Dockerfile .

logs:
	docker compose logs -f orchestrator

deploy:
	$(DEPLOY_COMPOSE) up -d

logs-prod:
	$(DEPLOY_COMPOSE) logs -f

typecheck:
	npm run typecheck

test:
	npm test

# Prune log rows + completed task rows older than 30 days. Same retention the
# orchestrator runs at boot via cleanupOldData(); this target is for ops folks
# who want to invoke it manually outside of a restart.
cleanup:
	DATABASE_URL=$${DATABASE_URL:-kalos.db} npx tsx -e " \
	  import('./packages/orchestrator/src/db/index.ts').then(({ cleanupOldData }) => cleanupOldData()); \
	"
