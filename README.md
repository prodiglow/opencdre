# OpenCadre (`opencdre`)

**Open-source multi-agent engineering harness, trust-tiered corporate shared brain, and secret-less execution fabric.**

OpenCadre runs autonomous coding and operational agents directly from team chat (starting with Google Chat) while keeping credentials, git write access, LLM spend, and institutional memory behind strict cryptographic and database boundaries.

> **Status:** Phase 1A core spine implemented and tested (13 TypeScript workspace packages, 16 test suites including a full vertical-slice E2E suite). See [v1 Design Spec](docs/superpowers/specs/2026-11-20-opencdre-v1-design.md) and [Phase 1A Plan](docs/superpowers/plans/2026-11-20-opencdre-phase-1a-core-spine.md) for the full architecture and Phase 1B/1C roadmap.

---

## Why OpenCadre Exists

Teams trying to deploy autonomous agents hit four recurring failure modes:

1. **Dashboard abandonment:** Separate AI mission-control UIs lose daily human adoption; teams fall back to isolated personal CLI sessions.
2. **Corporate amnesia & prompt injection:** Isolated agent runs never compound team knowledge, and blindly stuffing raw transcripts or untrusted chat into coding prompts opens trivial prompt-injection vectors.
3. **Credential blast radius:** Handing coding sandboxes raw GitHub tokens, database URLs, or upstream LLM provider keys turns any hallucinated or compromised tool call into an org-wide leak.
4. **Concurrent agent drift & runaway spend:** Parallel workers race on branches, stale waking runners overwrite newer work, and unguarded loops burn through API quotas.

OpenCadre addresses these at the systems layer rather than with prompt rules or shell command deny-lists.

---

## Core Architecture (Phase 1A Spine)

```text
Google Chat (@chief / DMs / Cards v2, <2s async ACK)
        │
        ▼
apps/control-plane ──► PostgreSQL 16 (RLS tenant/contractor isolation + pgvector + pg-boss)
        │                      ▲
        ▼                      │ (trust-tiered memory: untrusted_raw / ai_distilled / human_confirmed)
apps/worker (packages/orchestrator: Chief of Staff + Fenced Phase Runner + Lease Reaper)
        │
        ├── Phase 1 (Plan & Context Pack) ──► apps/token-proxy (Ed25519 task tokens + atomic micro-USD caps)
        │
        ├── Phase 2 (Sandboxed Execute)   ──► apps/sandbox-broker ──► Ephemeral Docker Sandbox
        │                                       (read-only rootfs, Squid egress proxy blocking RFC1918/IMDS,
        │                                        strict 8-var env allowlist, ZERO GitHub/DB/provider secrets)
        │
        └── Phase 3 (Fenced PR Publish)   ──► packages/github
                                                (inspect git bundle -> forbidden-path check ->
                                                 verify lease_epoch [409 STALE_LEASE on drift] ->
                                                 GitHub App Draft PR + deployment preview URL polling)
```

### Key Engineering Primitives Implemented

- **Secret-Less Coding Sandboxes + Git-Bundle Extraction (`apps/sandbox-broker`, `packages/sandbox`, `packages/github`):** Coding containers never receive GitHub write tokens, DB credentials, or upstream LLM API keys. Containers run with an allowlisted 8-variable environment behind a Squid egress proxy (`docker/egress-proxy/squid.conf`) that explicitly denies loopback, RFC1918, CGNAT, and cloud IMDS (`169.254.169.254`). Completed work is extracted as a `git bundle`, verified for forbidden path modifications by the control plane, and pushed via a short-lived GitHub App installation token.
- **Fenced Phase Execution (`packages/orchestrator`, `packages/github`):** Tasks execute across persisted phase boundaries (`Plan` -> `Execute` -> `Publish`) guarded by monotonic `lease_epoch` / `fencing_token` leases and a background lease reaper. Stale or superseded runners fail closed with `409 STALE_LEASE`.
- **Standalone Multi-Provider Token Proxy (`apps/token-proxy`, `packages/crypto`):** Authenticates callers strictly via Ed25519-signed short-TTL task tokens (`task_id`, `squad_id`, `max_budget_micro_usd`, `allowed_models`). Provider keys are encrypted at rest with AES-256-GCM bound to row-level AAD. Enforces hard spend caps using `BIGINT` micro-USD atomic SQL reservations before upstream calls with post-stream settlement, bidirectional OpenAI/Anthropic wire + SSE translation (`openai`, `anthropic`, `openrouter`, `qwen`/`dashscope`, `deepseek`, `gemini`), and automatic `429`/`5xx` cooldown failover.
- **Trust-Tiered Shared Brain with PostgreSQL RLS (`packages/brain`, `packages/db`):** PostgreSQL 16 Row-Level Security scopes every read/write via `SET LOCAL app.org_id`, `app.squad_id`, and `app.max_visibility` (`internal` vs. `contractor_safe`). Semantic memory (`pgvector`) tracks explicit `trust_level` (`untrusted_raw` | `ai_distilled_unverified` | `human_confirmed`) so untrusted raw inputs are rejected from `web-dev` execution prompts.
- **Language-Agnostic Protocol (`packages/protocol`):** Draft 2020-12 JSON Schemas (`runner-envelope`, `skill-manifest`, `task-plan`, `token-claims`) and conformance fixtures keep `apps/token-proxy` and future local runners decoupled from Node/ORM internals so either component can be swapped to Rust cleanly.
- **Administration CLI (`apps/admin-cli`):** `opencdre-admin` manages DB migrations, org/squad/user/channel bindings, stdin/env-only API key ingestion (refuses bare `--api-key` flags to prevent shell history leaks), pinned skill registration, memory confirmation, and runner node enrollment tokens.

---

## Repository Map

| Path | Role |
| :--- | :--- |
| `apps/control-plane` | Hono HTTP server for Google Chat Workspace Add-on webhooks (<2s async ACK) and signed artifact viewer proxy |
| `apps/worker` | `pg-boss` async job runtime driving Chief of Staff orchestration, phase execution, and preview polling |
| `apps/token-proxy` | Standalone Ed25519-authenticated LLM proxy with atomic `cost_micro_usd` budget ledger and protocol translation |
| `apps/sandbox-broker` | Isolated Docker execution broker enforcing secret-less container specs and restricted egress |
| `apps/admin-cli` | `opencdre-admin` CLI for migrations, encrypted key vault, memory curation, and node governance |
| `packages/orchestrator` | Chief of Staff dispatcher, 3-phase runner, lease reaper, and queue definitions |
| `packages/github` | GitHub App JWT/installation auth, git-bundle inspection & push, fenced Draft PR publisher |
| `packages/brain` | Context-pack assembly, `pgvector` embeddings, and proposal/confirmation memory service |
| `packages/db` | PostgreSQL 16 migrations (`001`–`004`), scoped RLS transaction helpers, and pool management |
| `packages/crypto` | Ed25519 task tokens and AES-256-GCM AAD-bound secret vault |
| `packages/protocol` | JSON Schema Draft 2020-12 contracts and conformance test fixtures |
| `packages/sandbox` | Sandbox broker client, strict container spec builder, security tests, and S3/MinIO log store |
| `packages/channels` | Google Chat JWT verification and Cards v2 adapter |
| `docker/` | Hardened sandbox image, Squid egress proxy rules, Postgres role bootstrap, and Caddy config |
| `tests/e2e/` | Full Phase 1A vertical-slice E2E test suite |

---

## Getting Started

### Prerequisites

- Node.js `>= 22.0.0`
- pnpm `>= 9.0.0`
- Docker & Docker Compose (for PostgreSQL 16 + `pgvector`, MinIO, Squid egress proxy, and coding sandboxes)

### Install, Build & Test

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

### Build the Coding Sandbox Image & Start Stack

```bash
pnpm docker:build:sandbox
docker compose --profile caddy up -d
# or use --profile cloudflared for local/VPC Cloudflare Tunnel ingress
```

Run migrations and inspect CLI commands:

```bash
pnpm db:migrate
node apps/admin-cli/dist/index.js --help
```

---

## Roadmap

- **Phase 1A (Implemented):** Core spine, Postgres 16 RLS/`pgvector`, standalone `token-proxy`, secret-less `sandbox-broker` + Squid egress proxy, fenced GitHub App PR publisher, Google Chat adapter, `opencdre-admin` CLI, and vertical-slice E2E suite.
- **Phase 1B (Planned):** Streamable HTTP MCP server (`@opencdre/mcp`) with per-call RLS/revocation, `@chief ingest` meeting ingestion, `opencdre-node` enrolled local CLI runner daemon (`claude` / `codex` / `opencode`), and brand-locked static `designer` skill.
- **Phase 1C (Planned):** Microsoft Teams adapter, isolated FFmpeg/Satori `media-worker`, and thin setup/memory admin UI.

---

## License

Licensed under the [Apache License 2.0](LICENSE).
