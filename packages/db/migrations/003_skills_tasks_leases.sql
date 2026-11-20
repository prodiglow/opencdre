-- 003_skills_tasks_leases.sql
-- Pinned Skill Registry, tasks, fenced task_attempts, RLS-exempt webhook_dedupe,
-- and SECURITY DEFINER claim_expired_task_leases() reaper function.

CREATE TABLE IF NOT EXISTS skills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  manifest_json JSONB NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  squad_id UUID NOT NULL REFERENCES squads(id) ON DELETE CASCADE,
  skill_name TEXT NOT NULL DEFAULT 'web-dev',
  requested_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  title TEXT,
  prompt TEXT NOT NULL,
  repo TEXT,
  base_branch TEXT DEFAULT 'main',
  status TEXT NOT NULL DEFAULT 'awaiting_confirmation',
  current_lease_epoch INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 2 CHECK (max_attempts >= 1),
  max_budget_micro_usd BIGINT NOT NULL DEFAULT 0 CHECK (max_budget_micro_usd >= 0),
  plan_json JSONB,
  pr_url TEXT,
  pr_number INT,
  channel_ref JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tasks_org_squad_status
  ON tasks (org_id, squad_id, status);

CREATE TABLE IF NOT EXISTS task_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  squad_id UUID NOT NULL REFERENCES squads(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_no INT NOT NULL CHECK (attempt_no >= 1),
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'succeeded', 'failed', 'expired')),
  lease_epoch INT NOT NULL,
  lease_expires_at TIMESTAMPTZ NOT NULL,
  fencing_token BIGSERIAL NOT NULL,
  runner_mode TEXT CHECK (runner_mode IN ('mode_a_local', 'mode_b_sandbox')),
  runner_node_id TEXT,
  branch_name TEXT,
  commit_sha TEXT,
  log_object_key TEXT,
  error_summary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (task_id, attempt_no)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_task_attempts_single_running
  ON task_attempts (task_id)
  WHERE status = 'running';

CREATE INDEX IF NOT EXISTS idx_task_attempts_running_expires
  ON task_attempts (lease_expires_at)
  WHERE status = 'running';

-- Pre-tenant deterministic webhook deduplication table (explicitly RLS-exempt)
CREATE TABLE IF NOT EXISTS webhook_dedupe (
  provider TEXT NOT NULL,
  dedupe_key TEXT PRIMARY KEY,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_dedupe_received_at
  ON webhook_dedupe (received_at);

-- Force RLS on tenant-scoped task & skill tables
ALTER TABLE skills ENABLE ROW LEVEL SECURITY;
ALTER TABLE skills FORCE ROW LEVEL SECURITY;
CREATE POLICY skills_rls_isolation ON skills
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY tasks_rls_isolation ON tasks
  USING (
    org_id = nullif(current_setting('app.org_id', true), '')::uuid
    AND (
      nullif(current_setting('app.squad_id', true), '')::uuid IS NULL
      OR squad_id = nullif(current_setting('app.squad_id', true), '')::uuid
    )
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.org_id', true), '')::uuid
    AND (
      nullif(current_setting('app.squad_id', true), '')::uuid IS NULL
      OR squad_id = nullif(current_setting('app.squad_id', true), '')::uuid
    )
  );

ALTER TABLE task_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY task_attempts_rls_isolation ON task_attempts
  USING (
    org_id = nullif(current_setting('app.org_id', true), '')::uuid
    AND (
      nullif(current_setting('app.squad_id', true), '')::uuid IS NULL
      OR squad_id = nullif(current_setting('app.squad_id', true), '')::uuid
    )
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.org_id', true), '')::uuid
    AND (
      nullif(current_setting('app.squad_id', true), '')::uuid IS NULL
      OR squad_id = nullif(current_setting('app.squad_id', true), '')::uuid
    )
  );

REVOKE ALL ON skills, tasks, task_attempts, webhook_dedupe FROM PUBLIC, opencdre_proxy;
GRANT SELECT, INSERT, UPDATE, DELETE ON skills, tasks, task_attempts TO opencdre_app;
GRANT SELECT, INSERT, DELETE ON webhook_dedupe TO opencdre_app;
GRANT USAGE, SELECT ON SEQUENCE task_attempts_fencing_token_seq TO opencdre_app;

-- Atomically claims expired running leases across squads using SKIP LOCKED,
-- transitions them to 'expired', and increments tasks.current_lease_epoch.
CREATE OR REPLACE FUNCTION claim_expired_task_leases()
RETURNS TABLE (
  org_id UUID,
  squad_id UUID,
  task_id UUID,
  expired_attempt_no INT,
  expired_lease_epoch INT,
  next_lease_epoch INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH expired_candidates AS (
    SELECT ta.id, ta.org_id, ta.squad_id, ta.task_id, ta.attempt_no, ta.lease_epoch
    FROM tasks t
    JOIN task_attempts ta
      ON ta.task_id = t.id
     AND ta.lease_epoch = t.current_lease_epoch
    WHERE ta.status = 'running'
      AND ta.lease_expires_at < now()
    ORDER BY ta.lease_expires_at ASC
    FOR UPDATE OF t, ta SKIP LOCKED
  ),
  marked_attempts AS (
    UPDATE task_attempts ta
    SET status = 'expired',
        updated_at = now()
    FROM expired_candidates ec
    WHERE ta.id = ec.id
    RETURNING ec.org_id, ec.squad_id, ec.task_id, ec.attempt_no, ec.lease_epoch
  ),
  bumped_tasks AS (
    UPDATE tasks t
    SET current_lease_epoch = t.current_lease_epoch + 1,
        updated_at = now()
    FROM marked_attempts ma
    WHERE t.id = ma.task_id
      AND t.current_lease_epoch = ma.lease_epoch
    RETURNING
      ma.org_id,
      ma.squad_id,
      ma.task_id,
      ma.attempt_no AS expired_attempt_no,
      ma.lease_epoch AS expired_lease_epoch,
      t.current_lease_epoch AS next_lease_epoch
  )
  SELECT
    bt.org_id,
    bt.squad_id,
    bt.task_id,
    bt.expired_attempt_no,
    bt.expired_lease_epoch,
    bt.next_lease_epoch
  FROM bumped_tasks bt;
END;
$$;

REVOKE ALL ON FUNCTION claim_expired_task_leases() FROM PUBLIC, opencdre_proxy;
GRANT EXECUTE ON FUNCTION claim_expired_task_leases() TO opencdre_app;
