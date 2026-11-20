import {
  withScopedContext,
  type PoolClientLike,
  type PoolLike,
  type ScopeContext,
} from '@opencdre/db';
import { embedText, formatPgVector, type EmbedTextOptions } from './embeddings.js';

export type MemoryScope = 'org' | 'squad';
export type MemoryVisibility = 'internal' | 'contractor_safe';
export type MemoryTrustLevel = 'untrusted_raw' | 'ai_distilled_unverified' | 'human_confirmed';
export type MemoryStatus = 'proposed' | 'active' | 'superseded' | 'rejected';

export class ForbiddenError extends Error {
  readonly code = 'FORBIDDEN';

  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenError';
  }
}

export class MemoryNotFoundError extends Error {
  readonly code = 'NOT_FOUND';

  constructor(message: string) {
    super(message);
    this.name = 'MemoryNotFoundError';
  }
}

export class MemoryConflictError extends Error {
  readonly code = 'INVALID_STATE';

  constructor(message: string) {
    super(message);
    this.name = 'MemoryConflictError';
  }
}

export interface MemoryRecord {
  id: string;
  orgId: string;
  squadId: string | null;
  scope: MemoryScope;
  visibility: MemoryVisibility;
  trustLevel: MemoryTrustLevel;
  status: MemoryStatus;
  kind: string;
  title: string | null;
  content: string;
  sourceRef: string | null;
  supersedesId: string | null;
  createdByUserId: string | null;
  approvedByUserId: string | null;
  approvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RawMemoryRow {
  id: string;
  org_id: string;
  squad_id: string | null;
  scope: MemoryScope;
  visibility: MemoryVisibility;
  trust_level: MemoryTrustLevel;
  status: MemoryStatus;
  kind: string;
  title: string | null;
  content: string;
  source_ref: string | null;
  supersedes_id: string | null;
  created_by_user_id: string | null;
  approved_by_user_id: string | null;
  approved_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface ProposeMemoryInput {
  scope?: MemoryScope;
  squadId?: string | null;
  visibility?: MemoryVisibility;
  trustLevel?: 'untrusted_raw' | 'ai_distilled_unverified';
  kind?: string;
  title?: string | null;
  content: string;
  sourceRef?: string | null;
  supersedesId?: string | null;
  createdByUserId?: string | null;
  embedding?: number[];
  embeddingOptions?: EmbedTextOptions;
}

export interface ListMemoriesFilter {
  status?: MemoryStatus;
  visibility?: MemoryVisibility;
  trustLevel?: MemoryTrustLevel;
  kind?: string;
  limit?: number;
}

const MEMORY_SELECT_COLUMNS = `
  id, org_id, squad_id, scope, visibility, trust_level, status, kind, title, content,
  source_ref, supersedes_id, created_by_user_id, approved_by_user_id, approved_at,
  created_at, updated_at
`;

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

export function mapMemoryRow(row: RawMemoryRow): MemoryRecord {
  return {
    id: String(row.id),
    orgId: String(row.org_id),
    squadId: row.squad_id ? String(row.squad_id) : null,
    scope: row.scope,
    visibility: row.visibility,
    trustLevel: row.trust_level,
    status: row.status,
    kind: row.kind,
    title: row.title ?? null,
    content: row.content,
    sourceRef: row.source_ref ?? null,
    supersedesId: row.supersedes_id ?? null,
    createdByUserId: row.created_by_user_id ?? null,
    approvedByUserId: row.approved_by_user_id ?? null,
    approvedAt: row.approved_at ? toDate(row.approved_at) : null,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

async function assertActiveApprover(
  client: PoolClientLike,
  orgId: string,
  squadId: string | undefined,
  approverUserId: string,
): Promise<void> {
  if (!approverUserId) {
    throw new ForbiddenError('approverUserId is required');
  }

  const res = squadId
    ? await client.query<{ role: string }>(
        `SELECT role
         FROM squad_memberships
         WHERE org_id = $1
           AND squad_id = $2
           AND user_id = $3
           AND role IN ('admin', 'approver')
           AND revoked_at IS NULL
         LIMIT 1`,
        [orgId, squadId, approverUserId],
      )
    : await client.query<{ role: string }>(
        `SELECT role
         FROM squad_memberships
         WHERE org_id = $1
           AND user_id = $2
           AND role IN ('admin', 'approver')
           AND revoked_at IS NULL
         LIMIT 1`,
        [orgId, approverUserId],
      );

  if (res.rows.length === 0) {
    throw new ForbiddenError(
      `User ${approverUserId} is not an active admin or approver in the target squad`,
    );
  }
}

/**
 * Proposes a new memory entry (`status = 'proposed'`). Rejects direct `human_confirmed`
 * trust assignment so confirmation must pass through `confirmMemory`.
 */
export async function proposeMemory(
  appPool: PoolLike,
  ctx: ScopeContext,
  input: ProposeMemoryInput,
): Promise<MemoryRecord> {
  if (typeof input.content !== 'string' || input.content.trim().length === 0) {
    throw new Error('Memory content must be a non-empty string');
  }

  const trustLevel = input.trustLevel ?? 'ai_distilled_unverified';
  if (trustLevel !== 'untrusted_raw' && trustLevel !== 'ai_distilled_unverified') {
    throw new Error(
      `proposeMemory only accepts 'untrusted_raw' or 'ai_distilled_unverified' trustLevel, received '${String(trustLevel)}'`,
    );
  }

  const scope: MemoryScope = input.scope ?? (ctx.squadId ? 'squad' : 'org');
  let squadId: string | null = null;
  if (scope === 'squad') {
    squadId = input.squadId ?? ctx.squadId ?? null;
    if (!squadId) {
      throw new Error('squadId is required when proposing a squad-scoped memory');
    }
  } else if (input.squadId !== undefined && input.squadId !== null) {
    throw new Error('squadId must be null or omitted when scope is "org"');
  }

  const visibility: MemoryVisibility = input.visibility ?? ctx.maxVisibility;
  const kind = input.kind && input.kind.trim().length > 0 ? input.kind.trim() : 'fact';

  // Compute embedding before opening DB transaction so HTTP I/O never holds a pool client.
  let vectorLiteral: string | null = null;
  if (input.embedding !== undefined) {
    vectorLiteral = formatPgVector(input.embedding);
  } else if (input.embeddingOptions) {
    const textToEmbed = input.title ? `${input.title}\n\n${input.content}` : input.content;
    const vec = await embedText(textToEmbed, input.embeddingOptions);
    vectorLiteral = formatPgVector(vec);
  }

  return withScopedContext(appPool, ctx, async (client) => {
    const res = await client.query<RawMemoryRow>(
      `INSERT INTO memories (
         org_id, squad_id, scope, visibility, trust_level, status, kind, title, content,
         source_ref, supersedes_id, created_by_user_id, embedding
       ) VALUES (
         $1, $2, $3, $4, $5, 'proposed', $6, $7, $8,
         $9, $10, $11, $12::vector
       )
       RETURNING ${MEMORY_SELECT_COLUMNS}`,
      [
        ctx.orgId,
        squadId,
        scope,
        visibility,
        trustLevel,
        kind,
        input.title ?? null,
        input.content,
        input.sourceRef ?? null,
        input.supersedesId ?? null,
        input.createdByUserId ?? null,
        vectorLiteral,
      ],
    );

    const inserted = res.rows[0];
    if (!inserted) {
      throw new Error('Failed to insert proposed memory');
    }
    return mapMemoryRow(inserted);
  });
}

/**
 * Promotes a `proposed` memory to `active` + `human_confirmed` and atomically marks any
 * `supersedes_id` memory as `superseded`. Requires an active `admin` or `approver`.
 */
export async function confirmMemory(
  appPool: PoolLike,
  ctx: ScopeContext,
  input: { memoryId: string; approverUserId: string },
): Promise<MemoryRecord> {
  return withScopedContext(appPool, ctx, async (client) => {
    await assertActiveApprover(client, ctx.orgId, ctx.squadId, input.approverUserId);

    const existingRes = await client.query<RawMemoryRow>(
      `SELECT ${MEMORY_SELECT_COLUMNS}
       FROM memories
       WHERE id = $1
       FOR UPDATE`,
      [input.memoryId],
    );

    const existing = existingRes.rows[0];
    if (!existing) {
      throw new MemoryNotFoundError(`Memory ${input.memoryId} not found in current scope`);
    }
    if (existing.squad_id && !ctx.squadId) {
      await assertActiveApprover(client, ctx.orgId, existing.squad_id, input.approverUserId);
    }
    if (existing.status !== 'proposed') {
      throw new MemoryConflictError(
        `Cannot confirm memory ${input.memoryId} with status "${existing.status}"`,
      );
    }

    const updatedRes = await client.query<RawMemoryRow>(
      `UPDATE memories
       SET status = 'active',
           trust_level = 'human_confirmed',
           approved_by_user_id = $2,
           approved_at = now(),
           updated_at = now()
       WHERE id = $1
       RETURNING ${MEMORY_SELECT_COLUMNS}`,
      [input.memoryId, input.approverUserId],
    );

    const updated = updatedRes.rows[0];
    if (!updated) {
      throw new MemoryNotFoundError(`Memory ${input.memoryId} could not be updated`);
    }

    if (existing.supersedes_id) {
      await client.query(
        `UPDATE memories
         SET status = 'superseded',
             updated_at = now()
         WHERE id = $1
           AND status <> 'superseded'`,
        [existing.supersedes_id],
      );
    }

    return mapMemoryRow(updated);
  });
}

/**
 * Transitions a `proposed` memory to `rejected`. Requires an active `admin` or `approver`.
 */
export async function rejectMemory(
  appPool: PoolLike,
  ctx: ScopeContext,
  input: { memoryId: string; approverUserId: string },
): Promise<void> {
  await withScopedContext(appPool, ctx, async (client) => {
    await assertActiveApprover(client, ctx.orgId, ctx.squadId, input.approverUserId);

    const existingRes = await client.query<{
      id: string;
      status: MemoryStatus;
      squad_id: string | null;
    }>(
      `SELECT id, status, squad_id
       FROM memories
       WHERE id = $1
       FOR UPDATE`,
      [input.memoryId],
    );

    const existing = existingRes.rows[0];
    if (!existing) {
      throw new MemoryNotFoundError(`Memory ${input.memoryId} not found in current scope`);
    }
    if (existing.squad_id && !ctx.squadId) {
      await assertActiveApprover(client, ctx.orgId, existing.squad_id, input.approverUserId);
    }
    if (existing.status !== 'proposed') {
      throw new MemoryConflictError(
        `Cannot reject memory ${input.memoryId} with status "${existing.status}"`,
      );
    }

    await client.query(
      `UPDATE memories
       SET status = 'rejected',
           updated_at = now()
       WHERE id = $1`,
      [input.memoryId],
    );
  });
}

/**
 * Lists memories visible in the caller's `ScopeContext` with optional filters.
 */
export async function listMemories(
  appPool: PoolLike,
  ctx: ScopeContext,
  filter: ListMemoriesFilter = {},
): Promise<MemoryRecord[]> {
  return withScopedContext(appPool, ctx, async (client) => {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filter.visibility) {
      params.push(filter.visibility);
      clauses.push(`visibility = $${params.length}`);
    }
    if (filter.trustLevel) {
      params.push(filter.trustLevel);
      clauses.push(`trust_level = $${params.length}`);
    }
    if (filter.kind) {
      params.push(filter.kind);
      clauses.push(`kind = $${params.length}`);
    }

    const limit = Math.max(1, Math.min(500, Math.trunc(filter.limit ?? 100)));
    params.push(limit);

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await client.query<RawMemoryRow>(
      `SELECT ${MEMORY_SELECT_COLUMNS}
       FROM memories
       ${whereSql}
       ORDER BY created_at DESC, id ASC
       LIMIT $${params.length}`,
      params,
    );

    return res.rows.map(mapMemoryRow);
  });
}
