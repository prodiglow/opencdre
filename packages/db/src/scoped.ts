import type {
  AccessTier,
  ExpiredLeaseClaim,
  PoolClientLike,
  PoolLike,
  ResolvedChannelContext,
  ScopeContext,
  SquadRole,
  SqlQueryable,
  Visibility,
} from './types.js';

/**
 * Runs a callback inside an explicit transaction with transaction-local RLS GUCs
 * (`app.org_id`, `app.squad_id`, `app.max_visibility`) set via `set_config(..., true)`.
 */
export async function withScopedContext<T>(
  appPool: PoolLike,
  ctx: ScopeContext,
  fn: (client: PoolClientLike) => Promise<T>,
): Promise<T> {
  if (!ctx.orgId) {
    throw new Error('ScopeContext.orgId is required');
  }

  const maxVisibility: Visibility = ctx.maxVisibility ?? 'contractor_safe';
  if (maxVisibility !== 'internal' && maxVisibility !== 'contractor_safe') {
    throw new Error(`Invalid maxVisibility: ${String(maxVisibility)}`);
  }

  const client = await appPool.connect();
  let destroyConnection = false;
  try {
    await client.query('BEGIN');
    try {
      await client.query(
        `SELECT
           set_config('app.org_id', $1, true),
           set_config('app.squad_id', $2, true),
           set_config('app.max_visibility', $3, true)`,
        [ctx.orgId, ctx.squadId ?? '', maxVisibility],
      );
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroyConnection = true;
      }
      throw err;
    }
  } finally {
    if (destroyConnection) {
      client.release(true);
    } else {
      client.release();
    }
  }
}

/**
 * Resolves pre-tenant channel/DM membership and effective `maxVisibility` via
 * `resolve_channel_context()` SECURITY DEFINER function. Returns `null` if unbound or revoked.
 */
export async function resolveChannelContext(
  appPool: SqlQueryable,
  input: {
    provider: string;
    externalChannelId: string;
    externalUserId: string;
    isDm?: boolean;
  },
): Promise<ResolvedChannelContext | null> {
  const res = await appPool.query<{
    org_id: string;
    squad_id: string;
    user_id: string;
    access_tier: AccessTier;
    role: SquadRole;
    max_visibility: Visibility;
  }>(
    `SELECT org_id, squad_id, user_id, access_tier, role, max_visibility
     FROM resolve_channel_context($1, $2, $3, $4)`,
    [input.provider, input.externalChannelId, input.externalUserId, input.isDm ?? false],
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    orgId: row.org_id,
    squadId: row.squad_id,
    userId: row.user_id,
    accessTier: row.access_tier,
    role: row.role,
    maxVisibility: row.max_visibility,
  };
}

/**
 * Atomically marks expired running task attempts as `'expired'` and increments
 * `tasks.current_lease_epoch` via `claim_expired_task_leases()` SECURITY DEFINER function.
 */
export async function claimExpiredTaskLeases(
  appPool: SqlQueryable,
): Promise<ExpiredLeaseClaim[]> {
  const res = await appPool.query<{
    org_id: string;
    squad_id: string;
    task_id: string;
    expired_attempt_no: number;
    expired_lease_epoch: number;
    next_lease_epoch: number;
  }>(
    `SELECT org_id, squad_id, task_id, expired_attempt_no, expired_lease_epoch, next_lease_epoch
     FROM claim_expired_task_leases()`,
  );

  return res.rows.map((row) => ({
    orgId: String(row.org_id),
    squadId: String(row.squad_id),
    taskId: String(row.task_id),
    expiredAttemptNo: Number(row.expired_attempt_no),
    expiredLeaseEpoch: Number(row.expired_lease_epoch),
    nextLeaseEpoch: Number(row.next_lease_epoch),
  }));
}
