-- 001_identity_rls.sql
-- Non-superuser role split, pgboss schema ownership, identity/membership/channel/runner tables,
-- fail-closed nullif RLS, and pre-tenant resolve_channel_context() SECURITY DEFINER function.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opencdre_app') THEN
    CREATE ROLE opencdre_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opencdre_proxy') THEN
    CREATE ROLE opencdre_proxy LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM opencdre_app, opencdre_proxy;
GRANT USAGE ON SCHEMA public TO opencdre_app, opencdre_proxy;

DO $$
BEGIN
  EXECUTE format(
    'REVOKE CREATE ON DATABASE %I FROM PUBLIC, opencdre_app, opencdre_proxy',
    current_database()
  );
END
$$;

CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION opencdre_app;
GRANT ALL ON SCHEMA pgboss TO opencdre_app;
REVOKE ALL ON SCHEMA pgboss FROM PUBLIC, opencdre_proxy;

CREATE TABLE IF NOT EXISTS orgs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS squads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_squads_org_id ON squads (org_id);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  display_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS external_identities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, provider, external_id)
);

CREATE INDEX IF NOT EXISTS idx_external_identities_lookup
  ON external_identities (provider, external_id);

CREATE TABLE IF NOT EXISTS squad_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  squad_id UUID NOT NULL REFERENCES squads(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access_tier TEXT NOT NULL CHECK (access_tier IN ('internal', 'contractor')),
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'approver', 'member')),
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (squad_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_squad_memberships_active
  ON squad_memberships (org_id, user_id, squad_id)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS channel_bindings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  squad_id UUID NOT NULL REFERENCES squads(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_channel_id TEXT NOT NULL,
  max_visibility TEXT NOT NULL CHECK (max_visibility IN ('internal', 'contractor_safe')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, external_channel_id)
);

CREATE TABLE IF NOT EXISTS runner_nodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  node_id TEXT NOT NULL UNIQUE DEFAULT gen_random_uuid()::text,
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trust_tier TEXT NOT NULL CHECK (trust_tier IN ('org_sandbox', 'fte_device', 'contractor_device')),
  allowed_squad_ids UUID[] NOT NULL DEFAULT '{}',
  capabilities TEXT[] NOT NULL DEFAULT '{}',
  enrolled_repos TEXT[] NOT NULL DEFAULT '{}',
  auth_mode TEXT CHECK (auth_mode IN ('local_quota', 'org_proxy')),
  approved_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_runner_nodes_org_id ON runner_nodes (org_id);

CREATE TABLE IF NOT EXISTS runner_enrollment_tokens (
  token_hash TEXT PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  allowed_squad_ids UUID[] NOT NULL DEFAULT '{}',
  trust_tier TEXT NOT NULL CHECK (trust_tier IN ('org_sandbox', 'fte_device', 'contractor_device')),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_runner_enrollment_tokens_org_id
  ON runner_enrollment_tokens (org_id);

-- Enable & force fail-closed RLS across all identity tables
ALTER TABLE orgs ENABLE ROW LEVEL SECURITY;
ALTER TABLE orgs FORCE ROW LEVEL SECURITY;
CREATE POLICY orgs_rls_isolation ON orgs
  USING (id = nullif(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (id = nullif(current_setting('app.org_id', true), '')::uuid);

ALTER TABLE squads ENABLE ROW LEVEL SECURITY;
ALTER TABLE squads FORCE ROW LEVEL SECURITY;
CREATE POLICY squads_rls_isolation ON squads
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY users_rls_isolation ON users
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

ALTER TABLE external_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_identities FORCE ROW LEVEL SECURITY;
CREATE POLICY external_identities_rls_isolation ON external_identities
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

ALTER TABLE squad_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE squad_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY squad_memberships_rls_isolation ON squad_memberships
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

ALTER TABLE channel_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE channel_bindings FORCE ROW LEVEL SECURITY;
CREATE POLICY channel_bindings_rls_isolation ON channel_bindings
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

ALTER TABLE runner_nodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE runner_nodes FORCE ROW LEVEL SECURITY;
CREATE POLICY runner_nodes_rls_isolation ON runner_nodes
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

ALTER TABLE runner_enrollment_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE runner_enrollment_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY runner_enrollment_tokens_rls_isolation ON runner_enrollment_tokens
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);

-- Grant DML on identity tables exclusively to opencdre_app (protected by FORCE RLS)
REVOKE ALL ON
  orgs,
  squads,
  users,
  external_identities,
  squad_memberships,
  channel_bindings,
  runner_nodes,
  runner_enrollment_tokens
FROM PUBLIC, opencdre_proxy;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  orgs,
  squads,
  users,
  external_identities,
  squad_memberships,
  channel_bindings,
  runner_nodes,
  runner_enrollment_tokens
TO opencdre_app;

-- Pre-tenant channel context resolver (supports bound spaces AND 1:1 DMs; enforces revocation and access_tier cap)
CREATE OR REPLACE FUNCTION resolve_channel_context(
  p_provider TEXT,
  p_external_channel_id TEXT,
  p_external_user_id TEXT,
  p_is_dm BOOLEAN DEFAULT false
)
RETURNS TABLE (
  org_id UUID,
  squad_id UUID,
  user_id UUID,
  access_tier TEXT,
  role TEXT,
  max_visibility TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_is_dm THEN
    RETURN QUERY
    SELECT
      sm.org_id,
      sm.squad_id,
      sm.user_id,
      sm.access_tier,
      sm.role,
      CASE
        WHEN sm.access_tier = 'contractor' THEN 'contractor_safe'::text
        WHEN cb.max_visibility = 'contractor_safe' THEN 'contractor_safe'::text
        ELSE 'internal'::text
      END AS max_visibility
    FROM external_identities ei
    JOIN squad_memberships sm
      ON sm.org_id = ei.org_id
     AND sm.user_id = ei.user_id
     AND sm.revoked_at IS NULL
    LEFT JOIN channel_bindings cb
      ON cb.org_id = sm.org_id
     AND cb.squad_id = sm.squad_id
     AND cb.provider = p_provider
     AND cb.external_channel_id = p_external_channel_id
    WHERE ei.provider = p_provider
      AND ei.external_id = p_external_user_id
    ORDER BY (cb.id IS NOT NULL) DESC, sm.created_at ASC
    LIMIT 1;
  ELSE
    RETURN QUERY
    SELECT
      cb.org_id,
      cb.squad_id,
      sm.user_id,
      sm.access_tier,
      sm.role,
      CASE
        WHEN sm.access_tier = 'contractor' OR cb.max_visibility = 'contractor_safe'
          THEN 'contractor_safe'::text
        ELSE 'internal'::text
      END AS max_visibility
    FROM channel_bindings cb
    JOIN external_identities ei
      ON ei.org_id = cb.org_id
     AND ei.provider = p_provider
     AND ei.external_id = p_external_user_id
    JOIN squad_memberships sm
      ON sm.org_id = cb.org_id
     AND sm.squad_id = cb.squad_id
     AND sm.user_id = ei.user_id
     AND sm.revoked_at IS NULL
    WHERE cb.provider = p_provider
      AND cb.external_channel_id = p_external_channel_id
    LIMIT 1;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION resolve_channel_context(TEXT, TEXT, TEXT, BOOLEAN) FROM PUBLIC, opencdre_proxy;
GRANT EXECUTE ON FUNCTION resolve_channel_context(TEXT, TEXT, TEXT, BOOLEAN) TO opencdre_app;
