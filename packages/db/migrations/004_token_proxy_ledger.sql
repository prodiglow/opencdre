-- 004_token_proxy_ledger.sql
-- Plain SQL tables for standalone apps/token-proxy (accessible strictly by opencdre_proxy
-- and admin/superuser paths; zero privileges granted to opencdre_app).

CREATE TABLE IF NOT EXISTS provider_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  provider TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('frontier', 'balanced', 'fast_bulk', 'embeddings')),
  model TEXT,
  base_url TEXT,
  key_id TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  aad TEXT NOT NULL,
  priority INT NOT NULL DEFAULT 100,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_provider_keys_org_tier
  ON provider_keys (org_id, tier, enabled, priority);

CREATE TABLE IF NOT EXISTS provider_health (
  org_id UUID NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '*',
  cooldown_until TIMESTAMPTZ,
  consecutive_failures INT NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  last_status_code INT,
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, provider, model)
);

CREATE TABLE IF NOT EXISTS budgets (
  budget_key TEXT PRIMARY KEY,
  org_id UUID NOT NULL,
  max_budget_micro_usd BIGINT NOT NULL CHECK (max_budget_micro_usd >= 0),
  spent_micro_usd BIGINT NOT NULL DEFAULT 0 CHECK (spent_micro_usd >= 0),
  reserved_micro_usd BIGINT NOT NULL DEFAULT 0 CHECK (reserved_micro_usd >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_budgets_org_id ON budgets (org_id);

CREATE TABLE IF NOT EXISTS budget_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  budget_key TEXT NOT NULL REFERENCES budgets(budget_key) ON DELETE CASCADE,
  org_id UUID NOT NULL,
  task_id UUID,
  reserved_micro_usd BIGINT NOT NULL CHECK (reserved_micro_usd >= 0),
  settled_micro_usd BIGINT CHECK (settled_micro_usd >= 0),
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'settled', 'released', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_budget_reservations_open_expires
  ON budget_reservations (status, expires_at)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS idx_budget_reservations_budget_key
  ON budget_reservations (budget_key);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  squad_id UUID,
  task_id UUID,
  budget_key TEXT NOT NULL REFERENCES budgets(budget_key) ON DELETE CASCADE,
  reservation_id UUID REFERENCES budget_reservations(id) ON DELETE SET NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  tier TEXT NOT NULL,
  purpose TEXT,
  input_tokens INT NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INT NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cost_micro_usd BIGINT NOT NULL CHECK (cost_micro_usd >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_usage_ledger_org_created
  ON usage_ledger (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_usage_ledger_budget_key
  ON usage_ledger (budget_key);

REVOKE ALL ON
  provider_keys,
  provider_health,
  budgets,
  budget_reservations,
  usage_ledger
FROM PUBLIC, opencdre_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  provider_keys,
  provider_health,
  budgets,
  budget_reservations,
  usage_ledger
TO opencdre_proxy;
