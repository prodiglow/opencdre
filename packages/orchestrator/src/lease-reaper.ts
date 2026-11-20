import {
  claimExpiredTaskLeases,
  withScopedContext,
  type PoolClientLike,
  type Visibility,
} from '@opencdre/db';
import { killExpiredContainers } from '@opencdre/sandbox';
import {
  QUEUE_NAMES,
  notifyChannelText,
  parseChannelRef,
  type OrchestratorDeps,
  type Phase2ExecuteJobData,
  type StoredChannelRef,
} from './queues.js';

async function resolveRetryVisibility(
  client: PoolClientLike,
  input: {
    orgId: string;
    squadId: string;
    requestedByUserId: string | null;
    channelRef: StoredChannelRef | null;
  },
): Promise<Visibility> {
  if (input.channelRef?.maxVisibility) {
    return input.channelRef.maxVisibility;
  }

  let channelMax: Visibility = 'contractor_safe';
  if (input.channelRef) {
    const chRes = await client.query<{ max_visibility: Visibility }>(
      `SELECT max_visibility
       FROM channel_bindings
       WHERE org_id = $1
         AND squad_id = $2
         AND provider = $3
         AND external_channel_id = $4
       LIMIT 1`,
      [
        input.orgId,
        input.squadId,
        input.channelRef.provider,
        input.channelRef.externalChannelId,
      ],
    );
    if (chRes.rows[0]?.max_visibility === 'internal') {
      channelMax = 'internal';
    }
  }

  if (channelMax === 'contractor_safe' || !input.requestedByUserId) {
    return 'contractor_safe';
  }

  const memberRes = await client.query<{ access_tier: string }>(
    `SELECT access_tier
     FROM squad_memberships
     WHERE org_id = $1
       AND squad_id = $2
       AND user_id = $3
       AND revoked_at IS NULL
     LIMIT 1`,
    [input.orgId, input.squadId, input.requestedByUserId],
  );

  return memberRes.rows[0]?.access_tier === 'internal' ? 'internal' : 'contractor_safe';
}

/**
 * Reaps expired Phase 2 worker leases across squads via `claimExpiredTaskLeases(appPool)`,
 * kills any orphaned sandbox containers for the expired epoch, and dispatches fenced retries
 * (`attemptNo + 1`, bumped `leaseEpoch`) up to `tasks.max_attempts` (else marks failed).
 */
export async function reapExpiredLeases(deps: OrchestratorDeps): Promise<number> {
  const claims = await claimExpiredTaskLeases(deps.appPool);

  for (const claim of claims) {
    try {
      try {
        await killExpiredContainers(
          deps.sandboxBroker,
          claim.taskId,
          claim.expiredLeaseEpoch,
        );
      } catch (err) {
        deps.onError?.(err, `killExpiredContainers(${claim.taskId}, ${claim.expiredLeaseEpoch})`);
      }

      const decision = await withScopedContext(
        deps.appPool,
        { orgId: claim.orgId, squadId: claim.squadId, maxVisibility: 'internal' },
        async (client) => {
          const taskRes = await client.query<{
            id: string;
            max_attempts: number;
            status: string;
            current_lease_epoch: number;
            requested_by_user_id: string | null;
            channel_ref: unknown;
          }>(
            `SELECT id, max_attempts, status, current_lease_epoch, requested_by_user_id, channel_ref
             FROM tasks
             WHERE id = $1
             FOR UPDATE`,
            [claim.taskId],
          );

          const row = taskRes.rows[0];
          if (!row) {
            return { action: 'skip' as const };
          }
          if (
            Number(row.current_lease_epoch) !== claim.nextLeaseEpoch ||
            row.status === 'cancelled' ||
            row.status === 'completing' ||
            row.status === 'completed'
          ) {
            return { action: 'skip' as const };
          }

          const channelRef = parseChannelRef(row.channel_ref);
          const nextAttemptNo = claim.expiredAttemptNo + 1;
          const maxAttempts = Number(row.max_attempts);

          if (nextAttemptNo <= maxAttempts) {
            const maxVisibility = await resolveRetryVisibility(client, {
              orgId: claim.orgId,
              squadId: claim.squadId,
              requestedByUserId: row.requested_by_user_id ?? null,
              channelRef,
            });
            return {
              action: 'retry' as const,
              nextAttemptNo,
              maxVisibility,
            };
          }

          await client.query(
            `UPDATE tasks
             SET status = 'failed',
                 updated_at = now()
             WHERE id = $1
               AND current_lease_epoch = $2`,
            [claim.taskId, claim.nextLeaseEpoch],
          );

          return {
            action: 'fail' as const,
            maxAttempts,
            channelRef,
          };
        },
      );

      if (decision.action === 'retry') {
        await deps.boss.send(QUEUE_NAMES.PHASE2_EXEC, {
          orgId: claim.orgId,
          squadId: claim.squadId,
          taskId: claim.taskId,
          attemptNo: decision.nextAttemptNo,
          leaseEpoch: claim.nextLeaseEpoch,
          maxVisibility: decision.maxVisibility,
        } satisfies Phase2ExecuteJobData);
      } else if (decision.action === 'fail') {
        try {
          await notifyChannelText(
            deps,
            decision.channelRef,
            `Task ${claim.taskId} failed after attempt ${claim.expiredAttemptNo}: execution lease expired and max attempts (${decision.maxAttempts}) reached.`,
          );
        } catch (err) {
          deps.onError?.(err, `reapExpiredLeases notifyChannelText(${claim.taskId})`);
        }
      }
    } catch (err) {
      deps.onError?.(
        err,
        `reapExpiredLeases(${claim.taskId}, epoch=${claim.expiredLeaseEpoch}->${claim.nextLeaseEpoch})`,
      );
    }
  }

  return claims.length;
}

/**
 * Runs `reapExpiredLeases` immediately on worker startup and repeats every `intervalMs` (default 60s).
 */
export function startLeaseReaperLoop(
  deps: OrchestratorDeps,
  intervalMs = 60_000,
): { stop: () => void } {
  let stopped = false;
  let running = false;

  const tick = async () => {
    if (stopped || running) {
      return;
    }
    running = true;
    try {
      await reapExpiredLeases(deps);
    } catch (err) {
      deps.onError?.(err, 'reapExpiredLeases');
    } finally {
      running = false;
    }
  };

  void tick();
  const handle = setInterval(() => {
    void tick();
  }, intervalMs);
  if (typeof handle.unref === 'function') {
    handle.unref();
  }

  return {
    stop() {
      stopped = true;
      clearInterval(handle);
    },
  };
}
