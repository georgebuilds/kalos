---
okf_version: "0.3"
title: "kalos Knowledge Bundle"
description: "Architecture, security boundaries, REST and MCP interfaces, and self-hosting operations for kalos."
x-knopher:
  require_version: "0.3"
  require_root_fields: [title, description]
  require_fields: [title, tags, generated.at]
  require_extension_prefix: true
  check_orphans: true
  check_index_coverage: true
  fail_on_unresolved: true
---

# kalos Knowledge Bundle

Authoritative repository documentation for `kalos`, a self-hosted coding-agent orchestrator built on Node 26, Hono, SQLite (`better-sqlite3`), and headless Claude Code.

- [Activity Log](log.md)

## Concepts

- [Architecture](architecture.md)
- [Security](security.md)
- [MCP and API](mcp-and-api.md)
- [Operations](operations.md)
