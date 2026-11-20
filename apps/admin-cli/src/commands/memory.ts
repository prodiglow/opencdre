import {
  confirmMemory,
  listMemories,
  rejectMemory,
  type ListMemoriesFilter,
  type MemoryRecord,
  type MemoryStatus,
  type MemoryTrustLevel,
  type MemoryVisibility,
} from '@opencdre/brain';
import type { Visibility } from '@opencdre/db';
import {
  AdminCliUsageError,
  assertEnum,
  assertNonEmptyString,
  assertOrgExists,
  assertUuid,
  parseFlagArgs,
  resolveUserIdInOrg,
  type AdminCliDeps,
} from '../context.js';

const ALLOWED_STATUSES: readonly MemoryStatus[] = ['proposed', 'active', 'superseded', 'rejected'];
const ALLOWED_VISIBILITIES: readonly MemoryVisibility[] = ['internal', 'contractor_safe'];
const ALLOWED_TRUST_LEVELS: readonly MemoryTrustLevel[] = [
  'untrusted_raw',
  'ai_distilled_unverified',
  'human_confirmed',
];

async function resolveMemorySquadId(
  deps: AdminCliDeps,
  orgId: string,
  memoryId: string,
  explicitSquadId?: string,
): Promise<string | undefined> {
  if (explicitSquadId !== undefined) {
    return assertUuid(explicitSquadId, '--squad');
  }

  const res = await deps.adminPool.query<{ squad_id: string | null }>(
    'SELECT squad_id FROM memories WHERE id = $1 AND org_id = $2 LIMIT 1',
    [memoryId, orgId],
  );
  const rawSquad = res.rows[0]?.squad_id;
  return rawSquad ? String(rawSquad) : undefined;
}

/**
 * Lists memories under RLS via `@opencdre/brain`'s `listMemories` (`opencdre-admin memory list`).
 */
export async function memoryList(
  deps: AdminCliDeps,
  input: {
    orgId: string;
    squadId?: string;
    maxVisibility?: Visibility;
    filter?: ListMemoriesFilter;
  },
): Promise<MemoryRecord[]> {
  const orgId = assertUuid(input.orgId, '--org');
  const maxVisibility: Visibility = input.maxVisibility ?? 'internal';
  const memoryPool = deps.appPool ?? deps.adminPool;
  const filter = input.filter ?? {};

  await assertOrgExists(deps.adminPool, orgId);

  if (input.squadId !== undefined) {
    const squadId = assertUuid(input.squadId, '--squad');
    return await listMemories(memoryPool, { orgId, squadId, maxVisibility }, filter);
  }

  const orgRows = await listMemories(memoryPool, { orgId, maxVisibility }, filter);
  const squadsRes = await deps.adminPool.query<{ id: string }>(
    'SELECT id FROM squads WHERE org_id = $1 ORDER BY created_at ASC',
    [orgId],
  );

  const byId = new Map<string, MemoryRecord>();
  for (const row of orgRows) {
    byId.set(row.id, row);
  }
  for (const sq of squadsRes.rows) {
    const squadRows = await listMemories(
      memoryPool,
      { orgId, squadId: String(sq.id), maxVisibility },
      filter,
    );
    for (const row of squadRows) {
      byId.set(row.id, row);
    }
  }

  const limit = Math.max(1, Math.min(500, Math.trunc(filter.limit ?? 100)));
  return Array.from(byId.values())
    .sort((a, b) => {
      const diff = b.createdAt.getTime() - a.createdAt.getTime();
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    })
    .slice(0, limit);
}

async function resolveMemoryActionTarget(
  deps: AdminCliDeps,
  input: { orgId: string; memoryId: string; approver: string; squadId?: string },
) {
  const orgId = assertUuid(input.orgId, '--org');
  const memoryId = assertUuid(input.memoryId, '--id');
  const approverUserId = await resolveUserIdInOrg(deps.adminPool, orgId, input.approver);
  const squadId = await resolveMemorySquadId(deps, orgId, memoryId, input.squadId);
  return {
    memoryPool: deps.appPool ?? deps.adminPool,
    ctx: { orgId, ...(squadId ? { squadId } : {}), maxVisibility: 'internal' as const },
    memoryId,
    approverUserId,
  };
}

/**
 * Confirms a proposed memory via `@opencdre/brain`'s `confirmMemory` (`opencdre-admin memory confirm`).
 */
export async function memoryConfirm(
  deps: AdminCliDeps,
  input: { orgId: string; memoryId: string; approver: string; squadId?: string },
): Promise<MemoryRecord> {
  const target = await resolveMemoryActionTarget(deps, input);
  return await confirmMemory(target.memoryPool, target.ctx, {
    memoryId: target.memoryId,
    approverUserId: target.approverUserId,
  });
}

/**
 * Rejects a proposed memory via `@opencdre/brain`'s `rejectMemory` (`opencdre-admin memory reject`).
 */
export async function memoryReject(
  deps: AdminCliDeps,
  input: { orgId: string; memoryId: string; approver: string; squadId?: string },
): Promise<{ memoryId: string; status: 'rejected'; rejectedByUserId: string }> {
  const target = await resolveMemoryActionTarget(deps, input);
  await rejectMemory(target.memoryPool, target.ctx, {
    memoryId: target.memoryId,
    approverUserId: target.approverUserId,
  });

  return {
    memoryId: target.memoryId,
    status: 'rejected',
    rejectedByUserId: target.approverUserId,
  };
}

export async function handleMemoryCommand(
  subcommand: string | undefined,
  argv: string[],
  deps: AdminCliDeps,
): Promise<unknown> {
  if (subcommand === 'list') {
    const values = parseFlagArgs(argv, {
      org: { type: 'string' },
      squad: { type: 'string' },
      status: { type: 'string' },
      visibility: { type: 'string' },
      'max-visibility': { type: 'string' },
      'trust-level': { type: 'string' },
      kind: { type: 'string' },
      limit: { type: 'string' },
    });

    let limit: number | undefined;
    if (values.limit !== undefined) {
      if (!/^\d+$/.test(values.limit.trim())) {
        throw new AdminCliUsageError('--limit must be a positive integer');
      }
      limit = Number.parseInt(values.limit.trim(), 10);
    }

    const filter: ListMemoriesFilter = {
      ...(values.status !== undefined
        ? { status: assertEnum(values.status, ALLOWED_STATUSES, '--status') }
        : {}),
      ...(values.visibility !== undefined
        ? { visibility: assertEnum(values.visibility, ALLOWED_VISIBILITIES, '--visibility') }
        : {}),
      ...(values['trust-level'] !== undefined
        ? { trustLevel: assertEnum(values['trust-level'], ALLOWED_TRUST_LEVELS, '--trust-level') }
        : {}),
      ...(values.kind !== undefined ? { kind: assertNonEmptyString(values.kind, '--kind') } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };

    return await memoryList(deps, {
      orgId: assertUuid(values.org, '--org'),
      ...(values.squad !== undefined ? { squadId: assertUuid(values.squad, '--squad') } : {}),
      ...(values['max-visibility'] !== undefined
        ? {
            maxVisibility: assertEnum(
              values['max-visibility'],
              ALLOWED_VISIBILITIES,
              '--max-visibility',
            ),
          }
        : {}),
      filter,
    });
  }

  if (subcommand === 'confirm' || subcommand === 'reject') {
    const values = parseFlagArgs(argv, {
      org: { type: 'string' },
      id: { type: 'string' },
      'memory-id': { type: 'string' },
      approver: { type: 'string' },
      squad: { type: 'string' },
    });

    const orgId = assertUuid(values.org, '--org');
    const memoryId = assertUuid(values.id ?? values['memory-id'], '--id');
    const approver = assertNonEmptyString(values.approver, '--approver');
    const squadId = values.squad !== undefined ? assertUuid(values.squad, '--squad') : undefined;

    if (subcommand === 'confirm') {
      return await memoryConfirm(deps, { orgId, memoryId, approver, squadId });
    }
    return await memoryReject(deps, { orgId, memoryId, approver, squadId });
  }

  throw new AdminCliUsageError(
    `Unknown memory subcommand "${subcommand ?? ''}". Usage: opencdre-admin memory <list|confirm|reject> ...`,
  );
}
