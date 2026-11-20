-- 002_memory_pgvector.sql
-- Shared Corporate Brain table with pgvector v0.8 HNSW index and fail-closed nullif RLS
-- enforcing org_id, squad_id, and max_visibility isolation.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS memories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  squad_id UUID REFERENCES squads(id) ON DELETE CASCADE,
  scope TEXT NOT NULL DEFAULT 'squad' CHECK (scope IN ('org', 'squad')),
  visibility TEXT NOT NULL DEFAULT 'internal' CHECK (visibility IN ('internal', 'contractor_safe')),
  trust_level TEXT NOT NULL DEFAULT 'ai_distilled_unverified'
    CHECK (trust_level IN ('untrusted_raw', 'ai_distilled_unverified', 'human_confirmed')),
  status TEXT NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed', 'active', 'superseded', 'rejected')),
  kind TEXT NOT NULL DEFAULT 'fact',
  title TEXT,
  content TEXT NOT NULL,
  source_ref TEXT,
  supersedes_id UUID REFERENCES memories(id) ON DELETE SET NULL,
  created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  approved_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  approved_at TIMESTAMPTZ,
  embedding vector(1536),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((scope = 'org' AND squad_id IS NULL) OR (scope = 'squad' AND squad_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_memories_org_squad_status
  ON memories (org_id, squad_id, status, visibility, trust_level);

CREATE INDEX IF NOT EXISTS idx_memories_embedding_hnsw
  ON memories USING hnsw (embedding vector_cosine_ops);

ALTER TABLE memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE memories FORCE ROW LEVEL SECURITY;

CREATE POLICY memories_rls_isolation ON memories
  USING (
    org_id = nullif(current_setting('app.org_id', true), '')::uuid
    AND (
      (scope = 'org' AND squad_id IS NULL)
      OR (scope = 'squad' AND squad_id = nullif(current_setting('app.squad_id', true), '')::uuid)
    )
    AND (
      (visibility = 'contractor_safe' AND current_setting('app.max_visibility', true) IN ('contractor_safe', 'internal'))
      OR (visibility = 'internal' AND current_setting('app.max_visibility', true) = 'internal')
    )
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.org_id', true), '')::uuid
    AND (
      (scope = 'org' AND squad_id IS NULL)
      OR (scope = 'squad' AND squad_id = nullif(current_setting('app.squad_id', true), '')::uuid)
    )
    AND (
      (visibility = 'contractor_safe' AND current_setting('app.max_visibility', true) IN ('contractor_safe', 'internal'))
      OR (visibility = 'internal' AND current_setting('app.max_visibility', true) = 'internal')
    )
  );

REVOKE ALL ON memories FROM PUBLIC, opencdre_proxy;
GRANT SELECT, INSERT, UPDATE, DELETE ON memories TO opencdre_app;
