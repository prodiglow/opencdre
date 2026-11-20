# OpenCadre (`opencdre`) / `cdre.dev` — v1 Product & Architecture Design Specification

**Version:** v1.1 (Post-Builder Check & Post-EGM Adversarial Review — All 7 P0 Blockers Resolved)  
**Date:** 2026-11-20  
**Status:** Ready for Founder Approval (Gate Before `superpowers:writing-plans`)  
**Canonical Path:** `docs/superpowers/specs/2026-11-20-opencdre-v1-design.md`

---

## 1. Brand Split & Product Identity

- **Open-Source Core (`Apache 2.0`):** **`opencdre`** (`github.com/opencdre/opencdre`, `opencdre.dev`, `npm: opencdre`, CLI binaries `opencdre`, `opencdre-node`, `opencdre-admin`, packages `@opencdre/*`). **[Founder Decision]**
- **Commercial Enterprise Control Plane & Cloud:** **`cdre`** (`cdre.dev`) — built atop the same core protocol/schema, adding multi-tenant cloud hosting, enterprise SSO/SAML/SCIM, sovereign GCC/EU BYOC routing (HUMAIN/Core42/Regional PTUs), and blended squad P&L ledgers post-v1. **[Founder Decision]**

---

## 2. Intent & The Why

Corporate and augmented delivery teams have hit an **Agent Adoption Chasm**:

1. **Separate "AI Mission Control" dashboards fail human adoption.** Tools like Paperclip can run agents, but teams quietly abandon artificial web cockpits and drift back to lightweight personal **Claude automations**.
2. **Individual automations create corporate amnesia.** Even on team plans, isolated Claude/Codex/Antigravity/DeepSeek sessions never build a central corporate brain across channels—and whenever an employee or augmented contractor rotates off, their automations and tacit memory walk out the door.
3. **Compute and runner capacity sit stranded in silos.** Teams own heterogeneous local harness CLIs (`claude`, `codex`, `opencode`, etc.) alongside org API tokens (`OpenRouter`, `Qwen`, `DeepSeek`, `Gemini`, `Anthropic`, `OpenAI`), yet workflows are hard-wired to one model/machine and stall on rate limits or offline devices.

**Core Product Thesis:**
- **Zero new daily cockpit:** Humans talk naturally to an **AI Chief of Staff** inside **Google Chat** and **Microsoft Teams**, and feed meeting decisions from **Google Meet**.
- **Central Corporate Brain (Shared Memory):** Every approved meeting decision, chat revision, brand rule, and run outcome compounds inside one **org/squad-owned Shared Brain** accessible both to dispatched Skill-Agents and to manual Claude/Codex sessions via a **Streamable HTTP MCP Server**.
- **Portable Skill-Agents:** Real work (**`web-dev`** and **`designer`** in v1) is defined as declarative, model-agnostic **Skills** decoupled from any single LLM or CLI.
- **Dual-Mode Execution Fabric ("Pooled Squad Compute"):** Runs any Skill-Agent across **Org API Token Pools** (in isolated ephemeral sandboxes) OR **Enrolled Local Harness CLI Nodes**, governed by hard atomic budget caps, trust tiers, and phase-boundary checkpointing.

---

## 3. Goals, Non-Goals & Hard Anti-Goals

### Goals (v1)
- **G1 — Native Channel Adoption:** Teams trigger, steer, and approve real agent deliverables directly inside **Google Chat** (Phase 1A) and **Microsoft Teams** (Phase 1C) via `@chief`, DMs, and interactive Approve/Revise cards—plus **Google Meet** ingestion (Phase 1B).
- **G2 — Compounding, Trust-Tiered Corporate Brain:** Squad-scoped structured + semantic memory (`PostgreSQL 16 + pgvector`) with strict `trust_level` gating and contractor isolation (`PostgreSQL RLS`), exposed externally via **Streamable HTTP MCP** (`@opencdre/mcp`).
- **G3 — Two Real Production Skill-Agents:**
  - **`web-dev` (Phase 1A):** Executes real repository tasks in isolated branches/sandboxes, runs build/lint/test verification, opens Draft PRs via **GitHub App**, and surfaces CI/preview links in chat.
  - **`designer` (Phase 1B Static / Phase 1C Reels):** Generates brand-locked **static graphics & carousels** (1B) and **15–30s 9:16 social reels with TTS voiceover + timed captions** (1C) backed by an immutable `CreativeManifest` so targeted chat revisions never regenerate already-approved slides.
- **G4 — Dual-Mode Execution Fabric:**
  - **Mode B (Phase 1A):** Standalone **`apps/token-proxy`** pooling org API keys (`OpenRouter`, `Qwen`, `DeepSeek`, `Gemini`, `Anthropic`, `OpenAI`) with atomic `cost_micro_usd` budget caps, running `web-dev` inside ephemeral Docker sandboxes.
  - **Mode A (Phase 1B):** **`opencdre-node`** local runner daemon enrolling team/build machines running official structured-JSON headless CLIs (`claude`, `codex`, `opencode`) behind a pluggable `RunnerAdapter` SPI.
- **G5 — Portable Squad Ownership & Zero-Loss Offboarding:** All skills, memories, and artifacts belong to the Org/Squad—revoking a contractor immediately cuts off MCP, Chat, and runner access while 100% of corporate knowledge stays intact.
- **G6 — v2 Rust-Ready Boundary:** `apps/token-proxy` and `@opencdre/protocol` (JSON Schema Draft 2020-12 over WSS JSON-RPC) are cleanly decoupled from Node/ORM/`pg-boss` internals so both the local runner and token proxy can be rewritten in Rust in v2 as drop-in replacements.

### Non-Goals (Out of Scope for v1)
- **NG1:** Slack, Zoom, WhatsApp, email, or GitLab/Bitbucket adapters (interfaces stay adapter-clean for post-v1).
- **NG2:** Passive non-`@mention` eavesdropping across all channel messages (requires heavy Graph RSC / Workspace Admin review; deferred to v1.2).
- **NG3:** Generative AI video B-roll APIs (Veo/Runway/Kling) or Remotion commercial licensing inside OSS/BYOC images.
- **NG4:** Paid third-party live meeting bots (e.g., Recall.ai) joining external calls; live voice speaking inside Google Meet.
- **NG5:** Multi-tenant SaaS hosting (`cdre.dev` Cloud), SAML/SCIM, SOC 2 portal, GCC HUMAIN/Core42 sovereign routing, IKTVA/ICV scorecards, and CFO P&L dashboards (v1 is **single-org self-hosted Docker Compose** with `org_id`, RLS, and `usage_ledger` tables built in from Day 1 for v2).
- **NG6:** Additional Skill-Agents beyond `web-dev` and `designer` (SEO/AEO/GEO, SQL outreach, social auto-publisher arrive in v1.1+ using the exact same Skill-Agent contract).

### Hard Anti-Goals
- **AG1 — Dashboard Creep:** Humans must never need a web dashboard for daily tasking or approvals. The minimal Next.js UI (1C) and `opencdre-admin` CLI (1A) exist strictly for setup, connectors, keys, runner approval, and memory curation.
- **AG2 — Consumer ToS Violations:** Never scrape or pool personal consumer subscription cookies/session tokens across users. Mode A uses explicitly enrolled local CLI nodes under clear trust tiers; Mode B uses org-owned API keys/credits.
- **AG3 — Security Theater (Post-Paperclip `CVE-2026-41679`):** No `local_trusted` unauthenticated loopback mode; no relying on command deny-lists as a security boundary; no auto-executing `skill.yaml` manifests from untrusted repo branches; no injecting unconfirmed raw transcripts into `web-dev` prompts; no running `web-dev` shell tools inside the Control Plane container.
- **AG4 — Auto-Merge / Silent Slop:** Approving a `web-dev` card in chat **never** auto-merges into `main` bypassing GitHub CI/CODEOWNERS (it marks the task accepted and optionally flips Draft PR → Ready for Review). Designer outputs must enforce brand tokens and audio/caption polish (no silent unstyled slideshows).

---

## 4. Architecture Overview & All P0 Engineering Resolutions

```mermaid
flowchart TB
    subgraph Channels["Layer 1: Human Surface — AI Chief of Staff (<2s Async ACK)"]
        GC["Google Chat Adapter (Phase 1A: @chief, DMs, Cards v2)"]
        MT["Microsoft Teams Adapter (Phase 1C: Azure Bot, Proactive Adaptive Cards)"]
        GM["Meeting Ingestion (Phase 1B: @chief ingest Text/Whisper + Optional Meet API)"]
        COS["Chief of Staff Service (pg-boss Async Orchestrator + Confirmation Cards)"]
        GC <--> COS
        MT <--> COS
        GM --> COS
    end

    subgraph Brain["Layer 2: Corporate Shared Brain (PostgreSQL 16 + RLS + pgvector v0.8)"]
        MEM["Memory & Identity Service (Canonical Users, Trust Tiers, Proposal/Confirm Flow)"]
        MCP["Streamable HTTP MCP Server (@opencdre/mcp — Per-Call Revocation Check)"]
        PG[("PostgreSQL 16: Identity/RLS, pgvector Memory, pg-boss Queue, Plain SQL Token/Ledger Tables")]
        MEM <--> PG
        MCP <--> MEM
        COS <--> MEM
    end

    subgraph Fabric["Layer 3 & 4: Portable Skill-Agents & Dual-Mode Execution Fabric"]
        SCHED["Fenced Phase Scheduler (lease_epoch + fencing_token + Trust-Tier Matching)"]
        PROXY["apps/token-proxy (Standalone HTTP Service, Ed25519 Task Tokens, Atomic BIGINT micro_usd Caps)"]
        SBX["Mode B: Ephemeral Docker Coding Sandbox (Headless CLI -> token-proxy + GitHub App)"]
        NODE["Mode A: opencdre-node Daemon (WSS JSON Schema 2020-12 -> claude / codex / opencode)"]
        MEDIA["Isolated media-worker (concurrency=1, --shm-size=2gb, Satori/Playwright + FFmpeg + TTS)"]
        OBJ[("S3 / MinIO + Auth Artifact Proxy + Caddy/CF Tunnel Ingress")]
        COS --> SCHED
        SCHED --> SBX
        SCHED --> NODE
        SCHED --> MEDIA
        SBX --> PROXY
        NODE -. "Optional Org-API Mode" .-> PROXY
        PROXY <--> PG
        MEDIA --> OBJ
    end
```

### 4.1 Security, Identity & Trust Boundaries (Resolves P0-1 & P0-3)
1. **Canonical Identity & Contractor Isolation Schema:**
   - `orgs`, `squads`, `users`, `external_identities (provider, external_id, user_id)`
   - `squad_memberships (squad_id, user_id, access_tier: 'internal' | 'contractor', role: 'admin' | 'approver' | 'member', revoked_at)`
   - `channel_bindings (provider, external_channel_id, squad_id, max_visibility: 'internal' | 'contractor_safe')`
   - `runner_nodes (node_id, org_id, owner_user_id, trust_tier: 'org_sandbox' | 'fte_device' | 'contractor_device', allowed_squad_ids[], capabilities[], enrolled_repos[], approved_at, revoked_at)`
2. **PostgreSQL Row-Level Security (RLS) + `pgvector` v0.8 Pre-Filtering:** Every Shared Brain read/write runs inside a transaction setting `SET LOCAL app.org_id`, `app.squad_id`, and `app.max_visibility`. Replies inside a `contractor_safe` channel NEVER recall `internal-only` memory; scheduler NEVER dispatches `internal-only` jobs to `contractor_device` nodes.
3. **Anti-Prompt-Injection Memory Gating:** Every memory entry carries `trust_level: 'untrusted_raw' | 'ai_distilled_unverified' | 'human_confirmed'` and `status: 'proposed' | 'active' | 'superseded' | 'rejected'`. Distilled memories from Meet transcripts, chat threads, or external MCP `record_decision` calls enter as `proposed` and require 1-click confirmation from an authorized `approver` before becoming `active` + `human_confirmed`. **`web-dev` system prompts strictly reject `untrusted_raw` memories**, and all recalled context is injected inside explicit data-only delimiters bounded to a strict token budget (max 4,000 tokens: 2,000 pinned rules + 2,000 top-K semantic hits).
4. **Mandatory Ephemeral Container Sandboxing (No Command Deny-List Theater):**
   - **Mode B (`web-dev`):** Runs inside an ephemeral, single-use sibling Docker container (`--network=restricted-egress`, non-root user, read-only rootfs except `/workspace` & `/tmp`, hard CPU/RAM/timeout caps, ZERO Control Plane DB/vault secrets in env—receives only a short-lived GitHub App installation token and a short-TTL Ed25519 task token for `apps/token-proxy`).
   - **Mode A (`opencdre-node`):** Requires admin-issued, single-use 10-minute enrollment token bound to `(org_id, owner_user_id, allowed_squad_ids, trust_tier)` + explicit out-of-band admin approval before scheduling. Supports executing inside host Docker/devcontainer (recommended default) or explicitly pinned single-owner repos.
   - **Pinned Skill Registry:** `skill.yaml` execution manifests live strictly in the admin-managed Control Plane registry—NEVER auto-executed from arbitrary PR branches.
5. **Webhook & Artifact Security:** Strict JWT signature validation on Google Chat and Teams webhooks. Static image/thumbnail previews are uploaded natively via Chat/Teams media APIs (no rotting external URLs); full-resolution assets, MP4 reels, and run logs are served through an **authenticated Control Plane Artifact Proxy** behind a mandatory Docker Compose **ingress profile** (Caddy auto-TLS for VPS/BYOC OR Cloudflare Tunnel sidecar for local/VPC dogfooding).

### 4.2 Honest Phase-Boundary Execution & Dual-Mode Fabric (Resolves P0-2 & P0-6)
1. **Control Plane Requires ≥1 Mode B Org API Key:** Layer 1 Chief of Staff reasoning, embeddings (`pgvector`), and memory distillation always run reliably on the Control Plane via `apps/token-proxy` (zero latency dependence on teammate laptops).
2. **Phase-Boundary Git-as-Checkpoint + Fencing Tokens (No Impossible Mid-Flight CLI State Surgery):**
   - `Phase 1 — Plan & Context Pack`: Runs via `apps/token-proxy`, persists structured plan in Postgres.
   - `Phase 2 — Implement & Verify`: Leased atomically (`lease_epoch`, monotonic `fencing_token`) to ONE eligible runner (Mode B ephemeral Docker sandbox running headless `claude`/`codex`/`opencode` pointed at `apps/token-proxy`, OR Mode A `opencdre-node` running locally enrolled `claude -p --output-format stream-json` / `codex exec --json` / `opencode`). Runner works on isolated attempt branch `opencdre/<task-id>/attempt-<n>`, executes configured verify commands (`typecheck`/`lint`/`test`/`build`), and pushes attempt branch.
   - `Phase 3 — Fenced PR Publish`: Control Plane validates `lease_epoch == current_epoch` (rejecting stale waking laptops with `409 STALE_LEASE`), promotes the winning attempt to `opencdre/<task-id>`, and opens/updates a **Draft PR via GitHub App** (passively surfacing Vercel/Netlify/Cloudflare PR preview URLs from GitHub Deployment Statuses / PR checks).
   - **Clean Retry on `429` / Disconnect:** If a runner hits rate limits or goes offline during Phase 2, lease expires cleanly, `lease_epoch` increments, and a fresh attempt dispatches to another eligible Mode A node or Mode B sandbox using the persisted Phase 1 Plan + prior failure summary.
3. **Clear Mode A Auth Split:** Mode A nodes explicitly declare either **`local_quota`** (uses the machine's own locally configured CLI auth for enrolled repos) OR **`org_proxy`** (uses local hardware/repo + `apps/token-proxy` Ed25519 task token). Never mixes the two silently.

### 4.3 Isolated `apps/token-proxy` & v2 Rust-Ready Protocol (Resolves P0-7)
1. **`apps/token-proxy` (Standalone HTTP Service from Day 1):**
   - Authenticates callers strictly via **Ed25519-signed short-TTL task tokens** (`task_id, squad_id, max_budget_micro_usd, allowed_models, exp`).
   - Reads/writes strictly **plain SQL tables** (`provider_keys` encrypted AES-256-GCM, `provider_health`, `budget_reservations`, `usage_ledger`)—zero dependency on `pg-boss` or Control Plane memory.
   - Enforces hard spend caps via **`BIGINT cost_micro_usd`** (1 USD = `1,000,000`) using **atomic SQL `budget_reservations`** before upstream calls and post-stream settlement.
   - Supports OpenRouter, Qwen/DashScope, DeepSeek, Gemini, Anthropic, OpenAI, and OpenAI-compatible/vLLM endpoints with tier routing (`frontier | balanced | fast_bulk`) and automatic `429`/`5xx` provider cooldown failover.
2. **`@opencdre/protocol` (JSON Schema Draft 2020-12):** Authored in strict JSON Schema Draft 2020-12 (tagged discriminated unions, `seq`, `idempotency_key`, `lease_epoch`, ISO-8601 strings, integer money) + language-agnostic conformance test fixtures so a v2 Rust `opencdre-node` and Rust `token-proxy` drop straight in.
3. **No Raw Stdout Writes to Postgres:** Live logs stream via ephemeral in-memory/SSE pub-sub during runs and flush as single compressed blobs to S3/MinIO on attempt completion (protecting Postgres `pg-boss` & `pgvector` autovacuum).

### 4.4 Channel, Meeting & `designer` Architecture (Resolves P0-4 & P0-5)
1. **Async-First `ChannelAdapter` (<2s HTTP ACK):** Every Google Chat and Teams webhook/card callback validates JWT, enqueues onto `pg-boss`, and returns `200` in <2 seconds. Replies post asynchronously (Google Chat REST / Teams Proactive `ConversationReference`).
2. **Honest Chat Media UX:** Static graphics upload natively as inline card previews. Video reels post an **animated GIF/poster thumbnail inside the card + authenticated "Watch Full Reel" viewer link + Approve/Revise buttons** (respecting Google Chat Cards v2's lack of native `<video>` widgets and Teams' 40 KB Adaptive Card limit).
3. **Meeting Ingestion:** Primary path is **`@chief ingest`** (paste transcript text OR upload `.txt`/`.vtt`/`.mp3`/`.m4a` transcribed via pluggable Whisper/Deepgram STT adapter)—universal across client-hosted Google Meets and all Workspace tiers. Optional Enterprise Google Meet Workspace REST API (`conferenceRecords`) sync connector added in Phase 1C for internal Business Standard+ tenants.
4. **Isolated, License-Safe `designer` Pipeline (`media-worker`):**
   - **Zero Remotion in OSS/BYOC default image** (avoids 4+ employee & Automators commercial license risk). Uses MIT/Apache-safe **Satori / Playwright HTML-to-PNG + FFmpeg**.
   - **Dedicated `media-worker` Docker service** (`concurrency=1`, `--shm-size=2gb`, dedicated `media.render` queue, hard RAM cap) so rendering can never OOM Control Plane or `web-dev`.
   - **Immutable `CreativeManifest` JSON:** Every deliverable stores structured slides/shots, text, brand tokens, image asset URIs, TTS audio URI, and caption timestamps—so `"fix headline on slide 2"` re-renders only slide 2 without regenerating approved imagery.
   - Phase 1B ships **brand-locked static graphics & multi-slide carousels**; Phase 1C adds **15–30s 9:16 vertical social reels** (2 opinionated brand templates + generated/brand stills with FFmpeg pan/zoom/kinetic typography + **TTS voiceover + forced-aligned captions + royalty-free music bed**; hard per-task revision & `cost_micro_usd` caps).

---

## 5. Phased Delivery Plan (Independently Shippable & Dogfoodable Milestones)

*(Proposed Call — structured so `superpowers:writing-plans` produces clean, verifiable subsystem plans)*

| Phase | Target | Concrete Shippable Deliverable |
| :--- | :--- | :--- |
| **Phase 1A: Core Spine + Google Chat + Mode B `web-dev`** | Weeks 1–3 | Single-org Docker Compose (Control Plane + Postgres 16 RLS/`pgvector`/`pg-boss` + standalone `apps/token-proxy` + MinIO + Caddy/Cloudflare Tunnel ingress) + **`opencdre-admin` CLI** + **Google Chat Chief of Staff** (<2s async ACK, `@chief`, DMs, Cards v2) + **GitHub App `web-dev`** inside ephemeral Docker sandboxes. *Team ships real PRs from Google Chat at end of Phase 1A.* |
| **Phase 1B: Shared Brain MCP + Meet Ingest + Mode A `opencdre-node` + Static `designer`** | Weeks 4–6 | **Streamable HTTP `@opencdre/mcp`** (per-call RLS/revocation) + memory proposal/confirmation flow (`trust_level`) + **`@chief ingest`** (transcript text + Whisper/Deepgram STT) + **`opencdre-node`** local runner (`claude` / `codex` / `opencode` JSON modes, WSS JSON Schema 2020-12, fencing tokens, trust tiers) + **`designer` v1 (Brand Kit + Static Graphics & Carousels)** via Satori/HTML + 1 image provider + immutable `CreativeManifest`. |
| **Phase 1C: Microsoft Teams + Isolated 9:16 Reels `media-worker` + Thin Admin UI** | Weeks 7–10 | **Microsoft Teams Adapter** (Azure Bot/Entra ID + Proactive Adaptive Cards) + optional **Google Meet Workspace REST API** auto-sync + dedicated **`media-worker` container** (FFmpeg/Playwright + TTS + timed captions + 2 constrained 9:16 templates) + thin **Next.js Setup/Memory Inspector UI** + security regression test suite (`CVE-2026-41679` & prompt-injection harness). |

---

## 6. Summary of Calls Made (Please Verify While Reviewing)

Everything below reflects **our engineering/product calls** folded in from the Builder Check and EGM Adversarial Review—flag any item you want changed before we start `superpowers:writing-plans`:

1. **Phased Build Order:** 1A (Google Chat + Mode B Docker Sandboxes + `token-proxy` + GitHub App `web-dev`) → 1B (Shared Brain MCP + `@chief ingest` + Mode A `opencdre-node` + Static `designer`) → 1C (Microsoft Teams + Isolated FFmpeg Reels `media-worker` + Thin Next.js Admin UI).
2. **`designer` Licensing & Reels Scope:** Replaced Remotion with MIT/Apache-safe Satori/Playwright + FFmpeg in an isolated `media-worker`; static graphics/carousels in 1B, constrained 15–30s reels with TTS voiceover + timed captions (no generative AI video B-roll APIs) in 1C.
3. **Google Meet Strategy:** `@chief ingest` (transcript paste + Whisper/Deepgram audio upload) as primary Day-1 path (works on client-hosted calls); official Google Meet REST API as optional Workspace sync in 1C; no paid 3rd-party live meeting bots (Recall.ai) in v1.
4. **Chat Boundary & Git Host:** Explicit `@chief` mentions, DMs, and interactive card actions (no passive eavesdropping in v1); GitHub-only via GitHub App; clicking Approve flips Draft PR → Ready for Review (never auto-merges into `main`).
5. **v1 Local CLIs & Mode B Requirement:** Mode A v1 ships structured-JSON adapters for `claude`, `codex`, and `opencode` (with `RunnerAdapter` SPI for `antigravity`/`agy` once its headless JSON contract is defined); at least 1 Mode B org API key is required for Layer 1 Chief of Staff & embeddings; single-org self-hosted Docker Compose per deployment (multi-tenant `cdre.dev` Cloud in v2).

---

## 7. Explicitly Left to the Builder (`writing-plans`)

- Internal `pnpm` workspace directory structure (`apps/*`, `packages/*`) and SQL query builder/ORM (`Drizzle` vs. `Kysely` vs. `pg`).
- Exact HTTP server framework (`Fastify` vs. `Hono`) and logging library (`pino`).
- Exact Playwright/Satori visual layout templates for the initial 2 static brand cards and 2 9:16 reel templates.
- Exact UI component kit for the thin Phase 1C Next.js Admin UI.
