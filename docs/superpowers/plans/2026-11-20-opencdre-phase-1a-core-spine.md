# OpenCadre (`opencdre`) Phase 1A — Core Spine, Token Proxy, Sandboxed `web-dev` & Google Chat Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a working, self-hostable Phase 1A vertical slice of `opencdre` where a team triggers, confirms, and approves real `web-dev` GitHub Draft PRs directly inside Google Chat, backed by PostgreSQL 16 RLS Shared Brain memory, a standalone Rust-ready `apps/token-proxy` with atomic budget caps, and zero-credential ephemeral Docker coding sandboxes.

**Architecture:** A single-org `pnpm` TypeScript monorepo split into isolated deployable services (`apps/control-plane`, `apps/worker`, `apps/token-proxy`, `apps/sandbox-broker`, `apps/admin-cli`) and shared packages (`packages/protocol`, `packages/crypto`, `packages/db`, `packages/brain`, `packages/github`, `packages/sandbox`, `packages/channels`, `packages/orchestrator`). `apps/token-proxy` runs under its own Postgres role (`opencdre_proxy`), holds only `TASK_TOKEN_PUBLIC_KEY_PEM` + `VAULT_MASTER_KEY`, and speaks plain SQL + Ed25519 JWTs (zero coupling to `pg-boss` or Control Plane state) for drop-in v2 Rust extraction; `web-dev` executes inside zero-GitHub-credential ephemeral sandboxes spawned by a secret-less `apps/sandbox-broker` on an `internal: true` Docker network.

**Tech Stack:** Node.js 22 LTS, TypeScript 5.x (`strict`, ESM), `pnpm` workspaces, PostgreSQL 16 (`pgvector/pgvector:0.8-pg16`) + `pg` (raw SQL + advisory-locked migrations) + `pg-boss` v10+, Hono (HTTP), Ajv (JSON Schema Draft 2020-12), `jose` (Ed25519/JWT), Docker Engine API (`dockerode`), MinIO (`@aws-sdk/client-s3`), Vitest, Docker Compose + Caddy/Cloudflare Tunnel.

**Spec:** [2026-11-20-opencdre-v1-design.md](file:///c:/Users/hp/Documents/cloudstaffed/docs/superpowers/specs/2026-11-20-opencdre-v1-design.md) *(Covers Phase 1A; passed EGM Final Sign-Off Review at 9.5/10 — all 9 initial P0s, 6 P1s, and 6 final runtime patches resolved. Phases 1B and 1C are separate follow-on plans.)*

## Global Constraints

- Open-source package/CLI naming: `opencdre`, `@opencdre/*`, `opencdre-admin` (zero `hive` or `scrl` naming anywhere).
- Node.js 22 LTS, TypeScript 5.x `strict: true`, ESM (`"type": "module"`), `pnpm` workspaces.
- PostgreSQL image pinned to `pgvector/pgvector:0.8-pg16`. Separate non-superuser DB roles: `opencdre_app` (`NOBYPASSRLS`, DML on app tables + owner of schema `pgboss` only) and `opencdre_proxy` (`NOBYPASSRLS`, DML strictly on the 5 token-proxy ledger tables). Every RLS UUID cast MUST use `nullif(current_setting(...), '')::uuid`.
- All currency values stored and settled strictly as integer `BIGINT cost_micro_usd` (1 USD = `1_000_000`); zero floating-point money math in budget enforcement.
- Strict key separation across services: `apps/token-proxy` holds ONLY `TASK_TOKEN_PUBLIC_KEY_PEM` + `VAULT_MASTER_KEYRING` (zero `TASK_TOKEN_PRIVATE_KEY_PEM`, zero `pg-boss`/orchestrator imports); `control-plane`/`worker` hold `TASK_TOKEN_PRIVATE_KEY_PEM` (zero `VAULT_MASTER_KEYRING`, zero `/var/run/docker.sock`); `apps/sandbox-broker` owns `/var/run/docker.sock` (zero DB/GitHub/vault secrets) and requires `Authorization: Bearer ${SANDBOX_BROKER_SECRET}` verified via `crypto.timingSafeEqual` on all non-`/healthz` routes.
- `@opencdre/protocol` contracts MUST be authored in strict JSON Schema Draft 2020-12 (tagged discriminated unions, ISO-8601 strings, `BIGINT`-safe integers) with language-agnostic conformance fixtures.
- Inbound Google Chat webhooks MUST validate Bearer JWTs (`workspace_addon` and `legacy_chat_app` modes), deduplicate deterministically, and return HTTP `200` within `<2000ms` (all LLM/Git work runs asynchronously via `pg-boss`; Cards v2 revision dialog responds synchronously in `<50ms`).
- Clicking **Approve** on a `web-dev` PR card MUST NEVER auto-merge into `main`—it marks the task accepted and converts Draft PR → Ready for Review.
- Mode B `web-dev` sandboxes MUST NEVER receive write/PR `GITHUB_TOKEN`, `DATABASE_URL`, or vault secrets, and MUST execute on an `internal: true` network reaching ONLY `apps/token-proxy` and an allowlisting `egress-proxy` (blocking host gateway, RFC1918 LAN, and `169.254.169.254`).
- Zero raw CLI stdout chunk writes to PostgreSQL; live logs stream via ephemeral pub-sub and flush as compressed blobs to S3/MinIO on attempt completion.
- Admin-pinned Skill Registry only: `skill.yaml` manifests are NEVER loaded from target repository branches, and sandbox git bundles MUST be extracted via `dockerode.getArchive()` and rejected if modifying unauthorized `.github/workflows/*`.

## Review Focus

- **Pooled Postgres RLS empty-string GUC crash:** Reusing a pooled connection (`max: 1`) after a prior `withScopedContext` call without setting `app.org_id` (or omitting optional `squadId`) must fail closed returning `0` rows—never crashing with `ERROR 22P02: invalid input syntax for type uuid: ""` (pinned in Task 2).
- **Concurrent streaming budget race & disconnect leak:** 10 parallel requests to `apps/token-proxy` against a cap allowing 3 must allow 3 and return `402 BUDGET_EXCEEDED` on 7; mid-stream client disconnect and stale `expires_at` reservations must cleanly release `reserved_micro_usd` without double-settling (pinned in Task 3).
- **Split-brain stale worker & prompt-injected `main` push:** A stale Phase 2 runner waking up with an old `lease_epoch` must fail with `409 STALE_LEASE`, and a hostile sandbox attempting to read secrets, touch `.github/workflows/*`, or push to `main` must be blocked because write `GITHUB_TOKEN` never enters the container (pinned in Tasks 5 & 6).
- **Mixed-audience contractor & untrusted memory leakage:** A recall executed under `max_visibility = 'contractor_safe'` or `purpose = 'web-dev'` must never return `internal` rows (Postgres RLS) nor `untrusted_raw` rows (pinned in Tasks 2 & 4).
- **Real Google Chat Workspace Add-on duplicate delivery & Cards v2 dialog:** Replaying a Workspace Add-on nested `MESSAGE` or `CARD_CLICKED` payload must deduplicate via `message.name` / composite key (no fake `eventId`), allow 1:1 DMs, ignore non-`@mention` space chatter, and handle synchronous Cards v2 revision `DIALOG` submission cleanly (pinned in Task 7).

---

## File Structure Map

```text
opencdre/
├── package.json                                 # Root pnpm scripts (test, typecheck, build)
├── pnpm-workspace.yaml                          # packages/*, apps/*
├── tsconfig.base.json                           # Strict TS 5.x ESM config
├── vitest.config.ts                             # Workspace test runner
├── docker-compose.yml                           # pgvector:0.8-pg16, minio, egress-proxy, token-proxy, sandbox-broker, control-plane, worker, caddy/cloudflared profiles
├── docker/
│   ├── caddy/Caddyfile                          # Auto-TLS BYOC ingress
│   ├── postgres/00-init-roles.sh                # Initializes opencdre_app & opencdre_proxy roles with env passwords
│   ├── egress-proxy/squid.conf                  # Allowlist forward proxy (github.com, registry.npmjs.org, pypi.org; deny RFC1918/IMDS)
│   └── sandbox/{Dockerfile,entrypoint.sh}       # Non-root UID 1000 sandbox (git, node 22, pnpm, claude/opencode + proxy env mapper + auto-commit bundle)
├── packages/
│   ├── protocol/
│   │   ├── schemas/                             # JSON Schema Draft 2020-12: token-claims, task-plan, runner-envelope, skill-manifest
│   │   ├── fixtures/conformance.json            # Language-agnostic valid/invalid fixtures (v2 Rust parity)
│   │   └── src/{index.ts,validator.ts,types.ts,channel-types.ts} # Validator + ChannelAdapter & NormalizedChannelEvent contracts
│   ├── crypto/
│   │   └── src/{index.ts,task-token.ts,vault.ts} # Ed25519 sign/verify + AES-256-GCM AAD keyring encrypt/decrypt
│   ├── db/
│   │   ├── migrations/
│   │   │   ├── 001_identity_rls.sql             # Roles opencdre_app & opencdre_proxy, schema pgboss, identity/membership/channel/node tables, RLS, resolve_channel_context()
│   │   │   ├── 002_memory_pgvector.sql          # memories (pgvector 1536, trust_level, status, supersedes_id, nullif RLS)
│   │   │   ├── 003_skills_tasks_leases.sql      # skills, tasks, task_attempts (lease_epoch, lease_expires_at, fencing_token), webhook_dedupe
│   │   │   └── 004_token_proxy_ledger.sql       # Plain SQL (owned/accessible by opencdre_proxy): provider_keys, provider_health, budgets, budget_reservations, usage_ledger
│   │   └── src/{index.ts,migrate.ts,scoped.ts}  # Pools, pg_advisory_lock migration runner, withScopedContext()
│   ├── brain/
│   │   └── src/{index.ts,memory-service.ts,context-pack.ts,embeddings.ts}
│   ├── github/
│   │   └── src/{index.ts,app-auth.ts,bundle-publisher.ts,pr-publisher.ts}
│   ├── sandbox/
│   │   └── src/{index.ts,container-spec.ts,broker-client.ts,log-store.ts}
│   ├── orchestrator/
│   │   └── src/{index.ts,queues.ts,chief-of-staff.ts,phase-runner.ts,lease-reaper.ts}
│   └── channels/
│       └── src/{index.ts,google-chat-jwt.ts,google-chat-adapter.ts}
├── apps/
│   ├── token-proxy/
│   │   └── src/{index.ts,server.ts,budget.ts,router.ts,anthropic-adapter.ts}
│   ├── sandbox-broker/
│   │   └── src/{index.ts,server.ts,docker-exec.ts}
│   ├── control-plane/
│   │   └── src/{index.ts,server.ts,artifact-token.ts,routes/google-chat.ts,routes/artifacts.ts}
│   ├── worker/
│   │   └── src/{index.ts,main.ts}
│   └── admin-cli/
│       └── src/{index.ts,commands/{org.ts,squad.ts,user.ts,channel.ts,key.ts,skill.ts,memory.ts,node.ts}}
└── tests/
    └── e2e/phase-1a-e2e.test.ts                 # Full Phase 1A vertical-slice E2E test
```

---

### Task 1: Monorepo Foundation, `@opencdre/protocol`, `@opencdre/crypto` & Hardened Docker Compose

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.config.ts`
- Create: `docker-compose.yml`, `docker/caddy/Caddyfile`, `docker/postgres/00-init-roles.sh`, `docker/egress-proxy/squid.conf`, `docker/sandbox/Dockerfile`, `docker/sandbox/entrypoint.sh`
- Create: `packages/protocol/package.json`, `packages/protocol/schemas/{token-claims,task-plan,runner-envelope,skill-manifest}.schema.json`, `packages/protocol/fixtures/conformance.json`, `packages/protocol/src/{types.ts,channel-types.ts,validator.ts,index.ts}`
- Create: `packages/crypto/package.json`, `packages/crypto/src/{task-token.ts,vault.ts,index.ts}`
- Test: `packages/protocol/test/conformance.test.ts`, `packages/crypto/test/crypto.test.ts`

**Interfaces:**
- Consumes: None (root packages)
- Produces (`@opencdre/protocol`):
  - `validateSchema<T>(schemaId: SchemaId, payload: unknown): { ok: true; data: T } | { ok: false; errors: string[] }`
  - `type SchemaId = 'token-claims' | 'task-plan' | 'runner-envelope' | 'skill-manifest'`
  - Types: `TaskTokenClaims` (incl. `org_id`, `budget_key`, `max_budget_micro_usd`, `allowed_models`), `TaskPlan`, `RunnerEnvelope`, `SkillManifest` (incl. `allow_workflow_edits: boolean`), `ChannelAdapter`, `NormalizedChannelEvent`
- Produces (`@opencdre/crypto`):
  - `signTaskToken(privateKeyPem: string, claims: TaskTokenClaims): Promise<string>`
  - `verifyTaskToken(publicKeyPem: string, token: string): Promise<TaskTokenClaims>`
  - `encryptSecret(keyring: Record<string, string>, activeKeyId: string, aad: string, plaintext: string): EncryptedSecret`
  - `decryptSecret(keyring: Record<string, string>, aad: string, blob: EncryptedSecret): string`

- [ ] **Step 1: Initialize root workspace configs and hardened Docker Compose stack**

Create `package.json` (including a `docker:build:sandbox` script building `opencdre-sandbox:latest`), `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.config.ts`, `docker/caddy/Caddyfile`, `docker/postgres/00-init-roles.sh` (mounted into `/docker-entrypoint-initdb.d/` to create/set SCRAM passwords for `opencdre_app` and `opencdre_proxy` from `OPENCDRE_APP_DB_PASSWORD` / `OPENCDRE_PROXY_DB_PASSWORD`), `docker/egress-proxy/squid.conf` (allowing HTTPS `CONNECT` to `github.com`, `api.github.com`, `registry.npmjs.org`, `pypi.org`; explicitly denying RFC1918, loopback, link-local/`169.254.169.254`), `docker/sandbox/Dockerfile` (`FROM node:22-bookworm-slim`, installs `git`, `pnpm`, `claude`/`opencode`, `mkdir -p /workspace /home/sandbox && chown 1000:1000 /workspace /home/sandbox`, `USER 1000:1000`), `docker/sandbox/entrypoint.sh` (maps `TOKEN_PROXY_URL` + `OPENCDRE_TASK_TOKEN` → `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN` and `OPENAI_BASE_URL`/`OPENAI_API_KEY`, exports `GIT_AUTHOR_NAME`/`EMAIL` + `GIT_COMMITTER_NAME`/`EMAIL`, runs `git config --global --add safe.directory /workspace`, auto-commits dirty working-tree edits via `git -c core.hooksPath=/dev/null add -A && commit` before `git bundle create /workspace/.opencdre-attempt.bundle "${BASE_SHA}..HEAD"`), and `docker-compose.yml`:
- Pin Postgres to `pgvector/pgvector:0.8-pg16` with `docker/postgres/00-init-roles.sh` mounted; bind dev ports strictly to `127.0.0.1:5432` and `127.0.0.1:9000`.
- Define two explicit networks: `opencdre-internal` and `opencdre-sandbox-egress` (`name: opencdre-sandbox-egress`, `internal: true`).
- Dual-home ONLY `token-proxy` and `egress-proxy` onto `opencdre-sandbox-egress`.
- Ensure `apps/worker` image includes `git` (for pre-clone + bundle inspection); isolate `/var/run/docker.sock` strictly inside `sandbox-broker` (zero DB/vault/GitHub env vars; shares `SANDBOX_BROKER_SECRET` strictly with `worker`).
- Pass `TASK_TOKEN_PUBLIC_KEY_PEM` + `VAULT_MASTER_KEYRING` to `token-proxy` ONLY; pass `TASK_TOKEN_PRIVATE_KEY_PEM` (and `GOOGLE_CHAT_SA_JSON`) to `control-plane`/`worker` ONLY.

- [ ] **Step 2: Write failing protocol conformance & crypto tests**

Create `packages/protocol/test/conformance.test.ts` validating all valid/invalid fixtures in `fixtures/conformance.json` (integer `max_budget_micro_usd`, `budget_key`, `seq`/`idempotency_key`/`lease_epoch`, `allow_workflow_edits`).
Create `packages/crypto/test/crypto.test.ts` testing:
1. Ed25519 `signTaskToken` / `verifyTaskToken` roundtrip + rejection of expired, tampered, or invalid-schema tokens.
2. AES-256-GCM `encryptSecret` / `decryptSecret` roundtrip across a 2-key rotation keyring, plus rejection when `aad` (`${orgId}:${provider}:${keyId}`) mismatches (prevents cross-row ciphertext swap!) or auth tag is flipped.

- [ ] **Step 3: Run tests to verify they fail**

Run: `pnpm --filter @opencdre/protocol test && pnpm --filter @opencdre/crypto test`
Expected: FAIL with missing module exports.

- [ ] **Step 4: Implement `@opencdre/protocol` (Draft 2020-12 Ajv + shared `ChannelAdapter` types) and `@opencdre/crypto`**

Author the 4 Draft 2020-12 JSON Schemas with `"additionalProperties": false`, compile via `ajv/dist/2020` + `ajv-formats`, export `ChannelAdapter` & `NormalizedChannelEvent` from `packages/protocol/src/channel-types.ts`, and implement `jose` EdDSA (`task-token.ts`) and Node `crypto` AES-256-GCM with `setAAD` + keyring lookup (`vault.ts`).

- [ ] **Step 5: Run tests and typecheck to verify pass**

Run: `pnpm --filter @opencdre/protocol test && pnpm --filter @opencdre/crypto test && pnpm --filter @opencdre/protocol typecheck && pnpm --filter @opencdre/crypto typecheck`
Expected: PASS (0 TS errors).

- [ ] **Step 6: Commit**

```bash
git add package.json pnpm-workspace.yaml tsconfig.base.json vitest.config.ts docker-compose.yml docker/ packages/protocol/ packages/crypto/
git commit -m "feat(protocol,crypto): initialize monorepo, hardened docker compose, Draft 2020-12 schemas, and Ed25519/AES-GCM crypto"
```

---

### Task 2: PostgreSQL 16 Schema, Role Split, Fail-Closed `nullif` RLS & Migrations (`packages/db`)

**Files:**
- Create: `packages/db/package.json`
- Create: `packages/db/migrations/001_identity_rls.sql`
- Create: `packages/db/migrations/002_memory_pgvector.sql`
- Create: `packages/db/migrations/003_skills_tasks_leases.sql`
- Create: `packages/db/migrations/004_token_proxy_ledger.sql`
- Create: `packages/db/src/{migrate.ts,scoped.ts,index.ts}`
- Test: `packages/db/test/rls-isolation.test.ts`

**Interfaces:**
- Consumes: `pg`
- Produces (`@opencdre/db`):
  - `runMigrations(adminPool: Pool): Promise<string[]>` *(uses `pg_advisory_lock` + `schema_migrations(filename, checksum, applied_at)`)*
  - `createPools(config: { adminUrl?: string; appUrl?: string; proxyUrl?: string }): { adminPool?: Pool; appPool?: Pool; proxyPool?: Pool }`
  - `withScopedContext<T>(appPool: Pool, ctx: ScopeContext, fn: (client: PoolClient) => Promise<T>): Promise<T>`
  - `resolveChannelContext(appPool: Pool, input: { provider: string; externalChannelId: string; externalUserId: string; isDm?: boolean }): Promise<ResolvedChannelContext | null>`
  - `claimExpiredTaskLeases(appPool: Pool): Promise<ExpiredLeaseClaim[]>`
  - `interface ScopeContext { orgId: string; squadId?: string; maxVisibility: 'internal' | 'contractor_safe' }`

- [ ] **Step 1: Write failing RLS, pooled empty-GUC & role-isolation tests (Review Focus #1 & #4)**

Create `packages/db/test/rls-isolation.test.ts` against Docker `pgvector/pgvector:0.8-pg16`:
1. `test_migrations_idempotent_under_concurrent_advisory_lock`: Two concurrent `runMigrations(adminPool)` calls succeed without conflict and record checksums in `schema_migrations`.
2. `test_contractor_safe_context_hides_internal_memories_and_other_squads`: Squad A has `internal` + `contractor_safe` memories; `withScopedContext(appPool, { orgId, squadId: squadA, maxVisibility: 'contractor_safe' })` returns ONLY `contractor_safe`; Squad B context returns 0 rows.
3. `test_pooled_connection_reuse_without_org_id_or_squad_id_returns_zero_rows_not_22P02` *(Review Focus #1)*: Create an `appPool` with **`max: 1`**. First run `withScopedContext` with a valid `orgId` + `squadId`; next run a raw `SELECT id FROM memories` on the **same** pooled connection (where Postgres reset `SET LOCAL` to `''`), AND run an org-scoped `withScopedContext` with `squadId: undefined`. Assert BOTH succeed cleanly without throwing `22P02`, and the unscoped query returns `0` rows.
4. `test_resolve_channel_context_works_pre_tenant_and_blocks_revoked_users`: `resolveChannelContext(appPool, ...)` resolves active user/squad without needing `app.org_id`, and returns `null` immediately once `squad_memberships.revoked_at` is set.
5. `test_role_isolation_between_app_and_proxy`: `opencdre_app` receives `permission denied` querying `provider_keys` (and CAN create tables in schema `pgboss`, NOT `public`); `opencdre_proxy` receives `permission denied` querying `memories` or `tasks`.

- [ ] **Step 2: Run test to verify it fails**

Run: `docker compose up -d postgres && pnpm --filter @opencdre/db test`
Expected: FAIL with missing modules.

- [ ] **Step 3: Author migrations `001`–`004` and implement `migrate.ts` & `scoped.ts`**

- `001_identity_rls.sql`: Idempotently create non-superuser roles `opencdre_app` and `opencdre_proxy` (`IF NOT EXISTS`, `NOBYPASSRLS`); `CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION opencdre_app;`; create `orgs`, `squads`, `users`, `external_identities`, `squad_memberships`, `channel_bindings`, `runner_nodes`, `runner_enrollment_tokens (token_hash PRIMARY KEY, org_id, owner_user_id, allowed_squad_ids, trust_tier, expires_at, consumed_at)` with `FORCE ROW LEVEL SECURITY` using `nullif(current_setting('app.org_id', true), '')::uuid` in BOTH `USING` and `WITH CHECK`; create `SECURITY DEFINER SET search_path = public, pg_temp` function `resolve_channel_context(p_provider text, p_external_channel_id text, p_external_user_id text, p_is_dm boolean DEFAULT false)` (supports both bound spaces AND 1:1 DMs via `external_identities` + active `squad_memberships`, capping `max_visibility` strictly to `access_tier`, checking `revoked_at IS NULL`) and `GRANT EXECUTE` to `opencdre_app`.
- `002_memory_pgvector.sql`: `CREATE EXTENSION IF NOT EXISTS vector;`; table `memories` (`scope`, `visibility`, `trust_level`, `status`, `kind`, `content`, `source_ref`, `supersedes_id`, `embedding vector(1536)`), HNSW cosine index, `FORCE ROW LEVEL SECURITY` using `nullif(..., '')::uuid` on `app.org_id` and `app.squad_id` plus visibility check.
- `003_skills_tasks_leases.sql`: Tables `skills`, `tasks` (`current_lease_epoch INT DEFAULT 0`, `status`, `max_budget_micro_usd BIGINT`, `plan_json JSONB`, `pr_url`, `pr_number`, `channel_ref JSONB`), `task_attempts` (`UNIQUE (task_id, attempt_no)`, `status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed','expired'))`, `lease_epoch`, `lease_expires_at TIMESTAMPTZ`, `fencing_token BIGSERIAL`, `branch_name`, `log_object_key`, `error_summary`), RLS-exempt `webhook_dedupe (provider, dedupe_key PRIMARY KEY, received_at)`, and `SECURITY DEFINER SET search_path = public, pg_temp` function `claim_expired_task_leases()` (selects expired `status = 'running'` attempts via `FOR UPDATE SKIP LOCKED`, marks them `'expired'`, bumps `tasks.current_lease_epoch`, returns `(org_id, squad_id, task_id, expired_attempt_no, expired_lease_epoch, next_lease_epoch)`, `GRANT EXECUTE` to `opencdre_app`).
- `004_token_proxy_ledger.sql`: Plain SQL tables (`provider_keys` with `provider`, `tier`, `key_id`, `ciphertext`, `iv`, `tag`, `aad`; `provider_health`; `budgets (budget_key PRIMARY KEY, org_id, max_budget_micro_usd BIGINT, spent_micro_usd BIGINT, reserved_micro_usd BIGINT)`; `budget_reservations (id, budget_key, reserved_micro_usd BIGINT, status CHECK IN ('open','settled','released','expired'), expires_at TIMESTAMPTZ)`; `usage_ledger (cost_micro_usd BIGINT)`). Grant DML on ONLY these 5 tables to `opencdre_proxy` (and zero privileges on them to `opencdre_app`, except an admin-only write path via `adminPool` in `admin-cli`).
- `scoped.ts`: Runs inside `BEGIN`/`COMMIT`, explicitly sets all three GUCs via `set_config` (`app.org_id`, `app.squad_id` -> `ctx.squadId ?? ''`, `app.max_visibility` -> `ctx.maxVisibility ?? 'contractor_safe'`).

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @opencdre/db test`
Expected: PASS (all 5 tests including `max: 1` pool reuse green).

- [ ] **Step 5: Commit**

```bash
git add packages/db/
git commit -m "feat(db): add Postgres 16 RLS with nullif guards, app/proxy role split, and pgvector 0.8 schema"
```

---

### Task 3: Standalone `apps/token-proxy` (OpenAI + Anthropic `/v1/messages` + Embeddings, Atomic Streaming Caps & Reaper)

**Files:**
- Create: `apps/token-proxy/package.json`
- Create: `apps/token-proxy/src/{budget.ts,router.ts,anthropic-adapter.ts,server.ts,index.ts}`
- Test: `apps/token-proxy/test/token-proxy.test.ts`

**Interfaces:**
- Consumes: `@opencdre/protocol`, `@opencdre/crypto` (`verifyTaskToken`, `decryptSecret`), `pg` (`opencdre_proxy` role ONLY; zero `pg-boss` / `@opencdre/orchestrator` imports)
- Produces (`apps/token-proxy` HTTP service):
  - `POST /v1/chat/completions` (OpenAI-compatible, forces `stream_options: { include_usage: true }` when streaming)
  - `POST /v1/messages` (Anthropic Messages API passthrough/translation for `claude -p`, tracking SSE `message_start`/`message_delta` usage)
  - `POST /v1/embeddings` (routes to `embeddings`-capable provider, enforces `dimensions: 1536`, asserts vector length === `1536`)
  - `GET /healthz`
  - `reapExpiredReservations(proxyPool: Pool): Promise<number>`

- [ ] **Step 1: Write failing tests (Review Focus #2 — Concurrency, Disconnect Release, Reaping, `/v1/messages` & Pricing Delta)**

Create `apps/token-proxy/test/token-proxy.test.ts`:
1. `test_auth_rejects_expired_tampered_or_disallowed_model`: Expired token → `401`; requesting a model absent from `claims.allowed_models` → `403`.
2. `test_concurrent_budget_cap_never_overshoots` *(Review Focus #2)*: Seed `budgets` (`budget_key = 'task:t1'`, `max_budget_micro_usd = 300_000`). Fire `Promise.all` of **10 concurrent** `POST /v1/chat/completions` requests (each clamping `max_tokens` so worst-case reservation is `100_000`). Assert exactly `3` return `200`, `7` return `402 BUDGET_EXCEEDED`, and `spent_micro_usd + reserved_micro_usd <= 300_000`.
3. `test_mid_stream_disconnect_and_expired_reservation_release_idempotently` *(Review Focus #2)*: Abort a streaming request mid-SSE and assert `budget_reservations.status` transitions cleanly to `'released'` (zero leaked `reserved_micro_usd`), calling settlement twice is a no-op, and `reapExpiredReservations` clears an artificially expired `open` row.
4. `test_anthropic_v1_messages_and_embeddings_1536_work`: Verify `POST /v1/messages` streams Anthropic SSE events and settles exact `cost_micro_usd` from `message_start`/`message_delta`, and `POST /v1/embeddings` asserts returned vector length === `1536`.
5. `test_provider_429_failover_respects_max_candidate_pricing_and_isolation`: Primary cheap provider returns `429` → cooldown recorded → fails over to pricier secondary without overshooting cap; static check verifies `apps/token-proxy/package.json` has zero `pg-boss` or `@opencdre/orchestrator` dependency.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @opencdre/token-proxy test`
Expected: FAIL with missing modules.

- [ ] **Step 3: Implement `budget.ts`, `router.ts`, `anthropic-adapter.ts`, and `server.ts`**

- `budget.ts`: Inside a Postgres transaction, first upsert `INSERT INTO budgets (budget_key, org_id, max_budget_micro_usd, spent_micro_usd, reserved_micro_usd) VALUES ($1, $2, $3, 0, 0) ON CONFLICT (budget_key) DO NOTHING;` (using `claims.org_id` and `claims.max_budget_micro_usd` so brand-new `task:<id>` and daily `squad_ops:<squad>:<date>` buckets auto-initialize cleanly!), then `SELECT ... FROM budgets WHERE budget_key = $1 FOR UPDATE`, enforce `effectiveMax = LEAST(budgets.max_budget_micro_usd, claims.max_budget_micro_usd)`, reap expired `open` reservations (`expires_at < now()`), compute worst-case `reserveMicroUsd` across eligible failover candidate rates in the requested tier (clamping `max_tokens` to remaining headroom!), insert `budget_reservations (status='open', expires_at=now()+interval '5 minutes')`, increment `reserved_micro_usd`. Settlement runs `UPDATE budget_reservations SET status = 'settled' WHERE id = $1 AND status = 'open' RETURNING reserved_micro_usd` (strictly idempotent!), adjusts `budgets`, and writes `usage_ledger`. Start a 30s background reaper interval.
- `router.ts` & `anthropic-adapter.ts`: Decrypt provider keys using `decryptSecret(keyring, `${orgId}:${provider}:${keyId}`, blob)`; route OpenRouter, Qwen/DashScope, DeepSeek, Gemini, Anthropic, OpenAI; support both `/v1/chat/completions` (forcing `stream_options: { include_usage: true }`) and `/v1/messages`; wire `AbortController` to client disconnect and upstream timeouts (30s headers / 5m body).

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @opencdre/token-proxy test`
Expected: PASS (all 5 tests green).

- [ ] **Step 5: Commit**

```bash
git add apps/token-proxy/
git commit -m "feat(token-proxy): add standalone OpenAI+Anthropic+embeddings proxy with atomic streaming budget caps"
```

---

### Task 4: Corporate Shared Brain Service & Bounded Context Pack Assembler (`packages/brain`)

**Files:**
- Create: `packages/brain/package.json`
- Create: `packages/brain/src/{embeddings.ts,memory-service.ts,context-pack.ts,index.ts}`
- Test: `packages/brain/test/brain.test.ts`

**Interfaces:**
- Consumes: `@opencdre/db` (`withScopedContext`), `@opencdre/crypto` (`signTaskToken`), `apps/token-proxy` (`/v1/embeddings` under `budget_key = squad_ops:<squadId>:<YYYY-MM-DD>`)
- Produces (`@opencdre/brain`):
  - `proposeMemory(appPool: Pool, ctx: ScopeContext, input: ProposeMemoryInput): Promise<MemoryRecord>`
  - `confirmMemory(appPool: Pool, ctx: ScopeContext, input: { memoryId: string; approverUserId: string }): Promise<MemoryRecord>`
  - `rejectMemory(appPool: Pool, ctx: ScopeContext, input: { memoryId: string; approverUserId: string }): Promise<void>`
  - `assembleContextPack(appPool: Pool, ctx: ScopeContext, req: ContextPackRequest): Promise<ContextPack>`

- [ ] **Step 1: Write failing tests (including Review Focus #4 — Untrusted & Contractor Isolation)**

Create `packages/brain/test/brain.test.ts`:
1. `test_confirm_memory_requires_active_approver_and_supersedes_prior`: Non-approver `member` or revoked `approver` throws `FORBIDDEN`; valid `approver` promotes `proposed` → `active` + `human_confirmed` and atomically marks `supersedes_id` as `superseded`.
2. `test_web_dev_context_pack_excludes_untrusted_raw_and_internal_for_contractors` *(Review Focus #4)*: Seed `internal + human_confirmed`, `contractor_safe + untrusted_raw`, and `contractor_safe + human_confirmed`. `assembleContextPack` with `maxVisibility: 'contractor_safe'` and `purpose: 'web-dev'` returns ONLY the third row inside `<corp_memory_data trust="human_confirmed">...</corp_memory_data>`.
3. `test_context_pack_enforces_4000_token_cap_with_iterative_scan`: Seed 30 large confirmed memories; assert `estimatedTokens <= 4000` (≤2,000 pinned rules + ≤2,000 `pgvector` v0.8 `hnsw.iterative_scan = relaxed_order` hits).

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @opencdre/brain test`
Expected: FAIL with missing modules.

- [ ] **Step 3: Implement `embeddings.ts`, `memory-service.ts`, and `context-pack.ts`**

- `embeddings.ts`: Mints short-TTL Ed25519 operational token (`budget_key = squad_ops:${squadId}:${utcDate}`), calls `/v1/embeddings` (`dimensions: 1536`), verifies returned length === `1536`.
- `memory-service.ts` & `context-pack.ts`: Execute strictly inside `withScopedContext(appPool, ctx, ...)` with `SET LOCAL hnsw.iterative_scan = relaxed_order`, enforcing `status = 'active'` and (for `web-dev`) `trust_level = 'human_confirmed'`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @opencdre/brain test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/brain/
git commit -m "feat(brain): add trust-tiered shared memory service and RLS-enforced Context Pack assembler"
```

---

### Task 5: Zero-Write-Token Sandboxed `web-dev`, `apps/sandbox-broker` & Fenced GitHub App Publisher (`packages/github`, `packages/sandbox`, `apps/sandbox-broker`)

**Files:**
- Create: `packages/github/package.json`, `packages/github/src/{app-auth.ts,bundle-publisher.ts,pr-publisher.ts,index.ts}`
- Create: `packages/sandbox/package.json`, `packages/sandbox/src/{container-spec.ts,broker-client.ts,log-store.ts,index.ts}`
- Create: `apps/sandbox-broker/package.json`, `apps/sandbox-broker/src/{docker-exec.ts,server.ts,index.ts}`
- Test: `packages/github/test/pr-publisher.test.ts`, `packages/sandbox/test/sandbox-security.test.ts`

**Interfaces:**
- Consumes: `@opencdre/db`, `@opencdre/protocol`
- Produces (`@opencdre/github`):
  - `getReadOnlyCloneToken(config: GitHubAppConfig, repo: string): Promise<{ token: string; expiresAt: string }>` *(permissions: `{ contents: 'read' }` ONLY)*
  - `getPublishToken(config: GitHubAppConfig, repo: string): Promise<{ token: string; expiresAt: string }>` *(held strictly by `apps/worker`)*
  - `inspectAndPushBundle(input: PushBundleInput): Promise<{ attemptBranch: string; commitSha: string }>` *(extracts bundle in clean repo with `git -c core.hooksPath=/dev/null`, rejects `.github/workflows/*` unless `allowWorkflowEdits === true`, pushes strictly `refs/heads/opencdre/<task-id>/attempt-<n>`)*
  - `promoteAndOpenDraftPr(appPool: Pool, ctx: ScopeContext, gh: GitHubClient, input: FencedPublishInput): Promise<{ prNumber: number; prUrl: string }>`
  - `getPrPreviewUrls(gh: GitHubClient, input: { repo: string; sha: string }): Promise<string[]>`
  - `markPrReadyForReview(gh: GitHubClient, input: { repo: string; prNumber: number }): Promise<void>` *(NEVER merges!)*
- Produces (`@opencdre/sandbox` + `apps/sandbox-broker`):
  - `buildSandboxContainerConfig(input: SandboxJobInput): ContainerCreateOptions`
  - `runSandboxedWebDev(broker: SandboxBrokerClient, s3: S3Client, job: SandboxJobInput): Promise<{ bundleBytes: Buffer; logKey: string; exitCode: number }>`
  - `killExpiredContainers(broker: SandboxBrokerClient, taskId: string, maxLeaseEpoch: number): Promise<number>`

- [ ] **Step 1: Write failing security, bundle-inspection & fencing tests (Review Focus #3)**

Create `packages/github/test/pr-publisher.test.ts`:
1. `test_stale_lease_epoch_rejected_with_409` *(Review Focus #3)*: Task has `current_lease_epoch = 2`; `promoteAndOpenDraftPr` with `leaseEpoch: 1` throws `StaleLeaseError(409, 'STALE_LEASE')` with zero GitHub API calls.
2. `test_bundle_publisher_rejects_unauthorized_workflow_edits`: A git bundle modifying `.github/workflows/ci.yml` when `allowWorkflowEdits: false` is rejected before push with `FORBIDDEN_PATH_MODIFICATION`.
3. `test_approve_flips_draft_to_ready_and_never_merges`: `markPrReadyForReview` calls GraphQL `markPullRequestReadyForReview` and NEVER invokes GitHub's merge API.

Create `packages/sandbox/test/sandbox-security.test.ts`:
4. `test_container_spec_hard_isolation_tmpfs_and_zero_github_or_db_secrets` *(Review Focus #3)*: Calls `buildSandboxContainerConfig` when host process env has `DATABASE_URL`, `VAULT_MASTER_KEYRING`, and `GITHUB_TOKEN`. Asserts: `ReadonlyRootfs === true`, `CapDrop` includes `'ALL'`, `SecurityOpt` includes `'no-new-privileges:true'`, `User === '1000:1000'`, `NetworkMode === 'opencdre-sandbox-egress'`, `MemorySwap === Memory`, `NanoCpus > 0`, `PidsLimit > 0`, `Labels` include `opencdre.managed=true`, `opencdre.task_id`, `opencdre.lease_epoch`, `Tmpfs` maps writable `/tmp` and `/home/sandbox` (`rw,noexec,nosuid,nodev,uid=1000,gid=1000`), `Volumes` mounts `/workspace` as an anonymous volume (`{ '/workspace': {} }`, NOT `Tmpfs`—so `putArchive`/`getArchive` work!), and `Env` contains ONLY `HOME=/home/sandbox`, `TOKEN_PROXY_URL`, `OPENCDRE_TASK_TOKEN`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY=token-proxy,localhost,127.0.0.1`, `no_proxy=token-proxy,localhost,127.0.0.1`, `BASE_SHA` (**zero `GITHUB_TOKEN`, zero `DATABASE_URL`, zero vault secrets!**). Also test that `apps/sandbox-broker` rejects requests without valid `Authorization: Bearer ${SANDBOX_BROKER_SECRET}` (verified via `crypto.timingSafeEqual`) with HTTP `401`.
5. `test_log_store_gzips_to_s3`: Verifies compressed log upload without Postgres writes.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @opencdre/github test && pnpm --filter @opencdre/sandbox test`
Expected: FAIL with missing modules.

- [ ] **Step 3: Implement `packages/github`, `packages/sandbox`, and `apps/sandbox-broker`**

- `apps/sandbox-broker`: Small Hono service on `opencdre-internal` that owns `/var/run/docker.sock` (zero DB/GitHub/vault secrets), authenticates every non-`/healthz` request with `Authorization: Bearer ${SANDBOX_BROKER_SECRET}` (`crypto.timingSafeEqual`), hardcodes the pinned `opencdre-sandbox` image + security flags from `buildSandboxContainerConfig`, normalizes pre-cloned repo tar entries to `uid=1000, gid=1000` before `putArchive` into the `/workspace` anonymous volume, runs the headless coding CLI + admin-pinned `verification_gates` commands, extracts ONLY `/workspace/.opencdre-attempt.bundle` via `dockerode.getArchive()` (verifying a single regular file `entry.type === 'file'` and rejecting symlinks!), streams ephemeral stdout/stderr via SSE, and guarantees `container.remove({ force: true, v: true })` in `finally`. Exposes `DELETE /containers?taskId=...&maxLeaseEpoch=...` for orphan reaping.
- `packages/github`: `apps/worker` pre-clones `baseSha` via `getReadOnlyCloneToken` (stripping `.git/config` auth) → sends clean tar to `sandbox-broker` → receives bundle → `inspectAndPushBundle` verifies diff paths inside a clean `git -c core.hooksPath=/dev/null` repo and pushes strictly `refs/heads/opencdre/<task-id>/attempt-<n>` using `getPublishToken`. Phase 3 `promoteAndOpenDraftPr` checks `tasks.current_lease_epoch === leaseEpoch` under `FOR UPDATE`, promotes branch, and creates Draft PR (`draft: true`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @opencdre/github test && pnpm --filter @opencdre/sandbox test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/github/ packages/sandbox/ apps/sandbox-broker/
git commit -m "feat(github,sandbox,sandbox-broker): add secret-less sandbox broker, git-bundle push, and fenced PR publisher"
```

---

### Task 6: Async Chief of Staff Orchestrator, Fenced Phase Scheduler & Orphan Lease Reaper (`packages/orchestrator`)

**Files:**
- Create: `packages/orchestrator/package.json`
- Create: `packages/orchestrator/src/{queues.ts,chief-of-staff.ts,phase-runner.ts,lease-reaper.ts,index.ts}`
- Test: `packages/orchestrator/test/orchestrator.test.ts`

**Interfaces:**
- Consumes: `@opencdre/protocol` (`ChannelAdapter`, `NormalizedChannelEvent`, `validateSchema`), `@opencdre/crypto` (`signTaskToken`), `@opencdre/db`, `@opencdre/brain`, `@opencdre/github`, `@opencdre/sandbox`
- Produces (`@opencdre/orchestrator`):
  - `QUEUE_NAMES = { COS_INBOUND: 'cos.inbound', PHASE1_PLAN: 'task.phase1.plan', PHASE2_EXEC: 'task.phase2.execute', PHASE3_PUBLISH: 'task.phase3.publish', PREVIEW_POLL: 'task.preview.poll' }`
  - `initQueues(boss: PgBoss): Promise<void>` *(explicitly calls `boss.createQueue()` for `pg-boss` v10+; sets `retryLimit: 0` on `task.phase2.execute`)*
  - `handleInboundEvent(deps: OrchestratorDeps, evt: NormalizedChannelEvent): Promise<void>`
  - `runTaskPhase1Plan`, `runTaskPhase2Execute`, `runTaskPhase3Publish`, `pollPrPreviews`
  - `reapExpiredLeases(deps: OrchestratorDeps): Promise<number>`

- [ ] **Step 1: Write failing orchestrator, CAS-dispatch & orphan-reaper tests**

Create `packages/orchestrator/test/orchestrator.test.ts`:
1. `test_approve_dispatch_atomic_cas_blocks_concurrent_double_click`: Two concurrent `approve_dispatch` clicks on the same `awaiting_confirmation` task result in **exactly 1** transition to `planning`, `current_lease_epoch === 1`, and **1** `task.phase1.plan` enqueue.
2. `test_full_three_phase_flow_and_delayed_preview_poll`: Phase 1 validates `task-plan` via `token-proxy` → Phase 2 runs sandboxed `web-dev` → Phase 3 opens Draft PR card immediately and schedules `task.preview.poll` (`startAfter: 60` seconds) to patch card with preview URLs via `updateCardStatus`.
3. `test_expired_phase2_lease_reaped_kills_container_increments_epoch_and_retries`: Simulate a crashed worker leaving an expired Phase 2 attempt (`lease_epoch = 1`, `lease_expires_at < now()`). `reapExpiredLeases` calls `killExpiredContainers`, atomically bumps `current_lease_epoch` (`1 -> 2`), and enqueues `attemptNo: 2, leaseEpoch: 2` (never colliding on `UNIQUE (task_id, attempt_no)`, capped at `max_attempts = 2`).
4. `test_revision_dialog_records_proposed_memory_and_queues_retry`: `submit_revision_dialog` with feedback text `"use dark emerald CTA"` calls `proposeMemory` (`trust_level = 'ai_distilled_unverified'`), posts a 1-click Confirm Memory card, and enqueues a new revision attempt.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @opencdre/orchestrator test`
Expected: FAIL with missing modules.

- [ ] **Step 3: Implement `queues.ts`, `chief-of-staff.ts`, `phase-runner.ts`, and `lease-reaper.ts`**

- `queues.ts`: Calls `await boss.createQueue(name, options)` for all 5 queues on boot (`retryLimit: 0` on `task.phase2.execute`).
- `chief-of-staff.ts`: Resolves context via `resolveChannelContext` (blocks revoked users cleanly); guards `approve_dispatch` via atomic CAS `UPDATE tasks SET status = 'planning', current_lease_epoch = current_lease_epoch + 1 WHERE id = $1 AND status = 'awaiting_confirmation' RETURNING *`; guards `approve_pr` and `confirm_memory` with `role IN ('admin','approver')`; handles `submit_revision_dialog` feedback text.
- `phase-runner.ts` & `lease-reaper.ts`: Before starting Phase 2, verifies `tasks.current_lease_epoch === job.leaseEpoch` under `FOR UPDATE`, records `lease_expires_at = now() + interval '15 minutes'` with `status = 'running'` (updating to `'succeeded'`/`'failed'` on exit), mints scoped Ed25519 task token via `@opencdre/crypto` (with `org_id` + `budget_key = task:${taskId}`), runs `runSandboxedWebDev` + `inspectAndPushBundle`, and enqueues Phase 3. `reapExpiredLeases` calls `claimExpiredTaskLeases(appPool)` (`SECURITY DEFINER`) on worker startup and every 60s, kills expired containers via `sandbox-broker`, and enqueues retries cleanly.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @opencdre/orchestrator test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/orchestrator/
git commit -m "feat(orchestrator): add pg-boss v10 queues, CAS confirmation, fenced 3-phase runner, and lease reaper"
```

---

### Task 7: Google Chat Adapter (Workspace Add-on + Cards v2 Dialog), Control Plane & Worker (`packages/channels`, `apps/control-plane`, `apps/worker`)

**Files:**
- Create: `packages/channels/package.json`, `packages/channels/src/{google-chat-jwt.ts,google-chat-adapter.ts,index.ts}`
- Create: `apps/control-plane/package.json`, `apps/control-plane/src/{artifact-token.ts,routes/google-chat.ts,routes/artifacts.ts,server.ts,index.ts}`
- Create: `apps/worker/package.json`, `apps/worker/src/{main.ts,index.ts}`
- Test: `packages/channels/test/google-chat-adapter.test.ts`, `apps/control-plane/test/webhooks-and-artifacts.test.ts`

**Interfaces:**
- Consumes: `@opencdre/protocol` (`ChannelAdapter`, `NormalizedChannelEvent`), `@opencdre/crypto`, `@opencdre/db`, `@opencdre/orchestrator`, `pg-boss`, `@aws-sdk/client-s3`
- Produces (`@opencdre/channels`):
  - `verifyGoogleChatJwt(authHeader: string | undefined, config: GoogleChatAuthConfig, jwks?: JWKS): Promise<boolean>` *(supports `workspace_addon` AND `legacy_chat_app`)*
  - `normalizeGoogleChatEvent(raw: unknown): { event: NormalizedChannelEvent; dedupeKey: string } | null`
  - `createGoogleChatAdapter(config: { serviceAccountJson: string }): ChannelAdapter`
- Produces (`apps/control-plane`):
  - `POST /webhooks/google-chat` (JWT verify, sync Cards v2 `DIALOG` open/submit, `webhook_dedupe`, `<2s` ACK)
  - `GET /artifacts/*` (wildcard S3 key support, rejects `..`/leading `/`, verifies viewer token + RLS active membership)
  - `GET /healthz`

- [ ] **Step 1: Write failing tests (Review Focus #5 — Workspace Add-on JWT, Deterministic Dedupe, DMs, Cards v2 Dialog & Slash Artifact Keys)**

Create `apps/control-plane/test/webhooks-and-artifacts.test.ts`:
1. `test_jwt_verifies_workspace_addon_and_rejects_wrong_email_or_aud`: Verifies `GOOGLE_CHAT_AUTH_MODE=workspace_addon` (`iss: https://accounts.google.com`, `email: service-<proj>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`, `email_verified: true`, matching `aud`) and rejects unsigned/forged tokens with `401`.
2. `test_workspace_addon_mention_and_dm_dedupe_without_eventId` *(Review Focus #5)*: Replay a nested Workspace Add-on `event.chat.messagePayload` (`space.type: 'SPACE'` with `@mention`, NO `eventId`) twice → both ACK `200` in `<200ms`, `webhook_dedupe` stores `msg:${message.name}`, and `pg-boss` receives **exactly 1** job. Also test a 1:1 DM (`space.singleUserBotDm: true`, zero `@mention` annotation) is accepted, while a non-`@mention` space message is ignored.
3. `test_cards_v2_revision_dialog_open_and_submit` *(Review Focus #5)*: `open_revision_dialog` synchronously returns Cards v2 `DIALOG` JSON containing `textInput` (`name: 'revision_feedback'`) in `<50ms` (0 queued jobs); `submit_revision_dialog` extracts `commonEventObject.formInputs.revision_feedback.stringInputs.value[0]`, dedupes, enqueues `cos.inbound`, and synchronously returns `DIALOG` `actionStatus: OK`.
4. `test_artifact_wildcard_route_handles_slashes_blocks_traversal_and_revoked_users`: `GET /artifacts/logs/org1/task1/attempt-1.log.gz?token=...` streams with `Cache-Control: private, no-store`; `..` traversal or revoked `squad_memberships` returns `403`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @opencdre/channels test && pnpm --filter @opencdre/control-plane test`
Expected: FAIL with missing modules.

- [ ] **Step 3: Implement `packages/channels`, `apps/control-plane`, and `apps/worker`**

- `google-chat-jwt.ts` & `google-chat-adapter.ts`: Support both `workspace_addon` and `legacy_chat_app` JWT validation; normalize both nested `event.chat.*` + `commonEventObject` and legacy flat payloads; compute `dedupeKey` from `msg:${message.name}` or `card:${message.name}:${user.name}:${invokedFunction}:${eventTime}`; authenticate outbound REST calls via `GOOGLE_CHAT_SA_JSON` (`https://www.googleapis.com/auth/chat.bot` scope).
- `routes/google-chat.ts`: Calls `await initQueues(boss)` on `control-plane` startup (preventing `pg-boss` v10 boot race with `worker`); branches sync dialog response envelopes cleanly on `GOOGLE_CHAT_AUTH_MODE` (`renderActions.action.navigations` for `workspace_addon` vs `actionResponse.dialogAction` for `legacy_chat_app`); deduplicates via `INSERT INTO webhook_dedupe ... ON CONFLICT DO NOTHING`; enqueues `cos.inbound` and ACKs `<200ms`.
- `routes/artifacts.ts`: Use Hono wildcard `GET /artifacts/*`, validate exact `token.objectKey === requestedKey`, block `..`/leading `/`, verify `squad_memberships.revoked_at IS NULL` inside `withScopedContext(appPool, ...)`, and stream from MinIO/S3.
- `apps/worker/src/main.ts`: Starts `pg-boss`, calls `initQueues(boss)`, registers all 5 queue workers, and starts the `reapExpiredLeases` startup + 60s timer.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @opencdre/channels test && pnpm --filter @opencdre/control-plane test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/channels/ apps/control-plane/ apps/worker/
git commit -m "feat(channels,control-plane,worker): add Workspace Add-on Google Chat adapter, Cards v2 dialog, and wildcard artifact proxy"
```

---

### Task 8: `opencdre-admin` CLI & Full Phase 1A Vertical-Slice E2E Test (`apps/admin-cli`, `tests/e2e`)

**Files:**
- Create: `apps/admin-cli/package.json`
- Create: `apps/admin-cli/src/index.ts`
- Create: `apps/admin-cli/src/commands/{org.ts,squad.ts,user.ts,channel.ts,key.ts,skill.ts,memory.ts,node.ts}`
- Create: `tests/e2e/phase-1a-e2e.test.ts`

**Interfaces:**
- Consumes: `@opencdre/db`, `@opencdre/protocol`, `@opencdre/crypto` (`encryptSecret`), `@opencdre/brain` *(zero imports from `apps/token-proxy` or `apps/control-plane`!)*
- Produces (`opencdre-admin` CLI):
  - `opencdre-admin org init --name <name>`
  - `opencdre-admin squad create --org <id> --name <name>`
  - `opencdre-admin user bind --squad <id> --email <email> --provider google_chat --external-id <id> --tier <internal|contractor> --role <admin|approver|member>`
  - `opencdre-admin channel bind --squad <id> --provider google_chat --channel-id <space> --max-visibility <internal|contractor_safe>`
  - `opencdre-admin key add --org <id> --provider <openrouter|qwen|deepseek|anthropic|openai|gemini> --tier <frontier|balanced|fast_bulk|embeddings> (--api-key-stdin | --api-key-env <VAR>)` *(never echoes plaintext; encrypts with AAD `${orgId}:${provider}:${keyId}`)*
  - `opencdre-admin skill register --org <id> --file <skill.yaml>`
  - `opencdre-admin memory list|confirm|reject`
  - `opencdre-admin node mint-token|approve|revoke` *(single-use 10m hashed enrollment tokens ready for Phase 1B)*

- [ ] **Step 1: Write the failing full Phase 1A vertical-slice E2E test**

Create `tests/e2e/phase-1a-e2e.test.ts` exercising the entire Phase 1A stack end-to-end (live Postgres 16 RLS + live Hono `apps/token-proxy` + live Hono `apps/control-plane` + mocked upstream LLM/GitHub/sandbox-broker):
1. Bootstrap org, squad, approver, contractor, `contractor_safe` Google Chat space, encrypted OpenRouter + embeddings keys (via `--api-key-env`), pinned `web-dev` skill manifest, and 2 memories (`internal` + `contractor_safe` confirmed) via `opencdre-admin`.
2. POST signed Workspace Add-on `@chief` message twice → assert `<200ms` ACK & single enqueue → run `cos.inbound` → assert confirmation card posted.
3. POST signed `approve_dispatch` click (twice concurrently to test CAS!) → run Phase 1 (`token-proxy` plan) → run Phase 2 (verifying hardened zero-`GITHUB_TOKEN` sandbox config + `contractor_safe` Context Pack omitting `internal` memory + clean bundle extraction) → run Phase 3 (Draft PR opened + delayed preview-poll job updates card).
4. POST signed `approve_pr` click as `approver` → assert Draft PR flipped to Ready for Review (NEVER merged!), task marked `completed`, and `usage_ledger` records integer `cost_micro_usd > 0` with `budget_reservations` settled to `0`.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/e2e/phase-1a-e2e.test.ts`
Expected: FAIL with missing `admin-cli` command handlers.

- [ ] **Step 3: Implement `apps/admin-cli`**

Implement `apps/admin-cli` commands using Node's built-in `util.parseArgs` backed strictly by `@opencdre/{db,protocol,crypto,brain}`. Read API keys strictly via stdin or `--api-key-env` (refuse/warn on bare CLI args so secrets never hit shell history or `ps aux`).

- [ ] **Step 4: Run full workspace test suite & typecheck**

Run: `pnpm test && pnpm typecheck`
Expected: PASS across every package, app, and `tests/e2e/phase-1a-e2e.test.ts`.

- [ ] **Step 5: Commit**

```bash
git add apps/admin-cli/ tests/e2e/
git commit -m "feat(admin-cli,e2e): add opencdre-admin CLI and Phase 1A vertical-slice E2E test"
```

---

## Self-Review Check (Post-EGM Adversarial Plan Review)

1. **All 9 P0 EGM Plan Bugs Closed:**
   - P0-1 (`nullif` RLS + `max: 1` pool reuse test) → Task 2
   - P0-2 (`pgvector:0.8-pg16`, `opencdre_app` vs `opencdre_proxy` role split, `pgboss` schema ownership + v10 `createQueue()`, `resolve_channel_context` `SECURITY DEFINER`) → Tasks 1, 2, 6
   - P0-3 (`apps/sandbox-broker` socket isolation, `internal: true` sandbox network + `egress-proxy` allowlist, UID 1000 writable `Tmpfs` + `exec` `/workspace`) → Tasks 1, 5
   - P0-4 (`POST /v1/messages` Anthropic Messages API + sandbox entrypoint env mapper + `embeddings` 1536-dim contract) → Tasks 1, 3, 4, 5
   - P0-5 (`budget_reservations` `status`/`expires_at`/reaper, worst-case `max_tokens` clamp, `stream_options.include_usage`, `AbortController`, idempotent settle, `budget_key` for pre-task `squad_ops`) → Tasks 2, 3, 4
   - P0-6 (Zero write `GITHUB_TOKEN` inside sandbox; read-only worker pre-clone → `getArchive` single git bundle → `core.hooksPath=/dev/null` + `.github/workflows/*` guard → worker push) → Task 5
   - P0-7 (`retryLimit: 0` on Phase 2 + `lease_expires_at` + container labels + `reapExpiredLeases` + atomic `approve_dispatch` CAS) → Tasks 2, 5, 6
   - P0-8 (`workspace_addon` + `legacy_chat_app` JWT verify, nested payload & 1:1 DM support, deterministic `message.name`/composite dedupe without fake `eventId`, sync Cards v2 revision `DIALOG`) → Task 7
   - P0-9 (Shared `packages/crypto`, `ChannelAdapter` types in `@opencdre/protocol`, root `tests/e2e`, strict private/public key & `VAULT_MASTER_KEYRING` env separation) → Tasks 1, 3, 6, 7, 8
2. **All 6 P1 Tightening Fixes Closed:** Wildcard `GET /artifacts/*` with traversal guard, delayed `task.preview.poll` (`startAfter: 60`), `--api-key-stdin`/`--api-key-env`, AES-GCM AAD + keyring rotation, max-candidate failover pricing reserve, `GOOGLE_CHAT_SA_JSON`, `pg_advisory_lock` + `schema_migrations`, unused `drizzle-orm` dropped.
3. **Spec Coverage & Dependency DAG:** Strictly acyclic build order (`protocol` + `crypto` → `db` → `token-proxy` → `brain` → `github` + `sandbox` + `sandbox-broker` → `orchestrator` → `channels` + `control-plane` + `worker` → `admin-cli` + `tests/e2e`).
