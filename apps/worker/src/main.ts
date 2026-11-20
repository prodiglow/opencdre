import {
  QUEUE_NAMES,
  handleInboundEvent,
  initQueues,
  pollPrPreviews,
  runTaskPhase1Plan,
  runTaskPhase2Execute,
  runTaskPhase3Publish,
  startLeaseReaperLoop,
  type CosInboundJobData,
  type JobQueueLike,
  type OrchestratorDeps,
  type Phase1PlanJobData,
  type Phase2ExecuteJobData,
  type Phase3PublishJobData,
  type PreviewPollJobData,
} from '@opencdre/orchestrator';
import type PgBoss from 'pg-boss';

export interface WorkerJob<T = object> {
  id: string;
  name: string;
  data: T;
}

export interface WorkerBossLike extends JobQueueLike {
  work<T = object>(
    name: string,
    handler: (jobs: WorkerJob<T>[]) => Promise<unknown>,
  ): Promise<string>;
  stop?(options?: { graceful?: boolean; timeout?: number }): Promise<void>;
}

export interface WorkerRuntimeDeps {
  boss: WorkerBossLike | PgBoss;
  orchestrator: OrchestratorDeps;
  leaseReaperIntervalMs?: number;
}

export interface WorkerRuntimeHandle {
  stop(): Promise<void>;
}

async function processBatch<T>(
  jobs: WorkerJob<T>[],
  fn: (data: T) => Promise<unknown>,
): Promise<void> {
  for (const job of jobs) {
    await fn(job.data);
  }
}

/**
 * Initializes all 5 orchestrator `pg-boss` v10 queues, registers handlers for
 * `cos.inbound`, `task.phase1.plan`, `task.phase2.execute`, `task.phase3.publish`,
 * and `task.preview.poll`, and starts the `reapExpiredLeases` startup + 60s loop.
 */
export async function createWorkerRuntime(
  deps: WorkerRuntimeDeps,
): Promise<WorkerRuntimeHandle> {
  await initQueues(deps.boss);

  await deps.boss.work<CosInboundJobData>(QUEUE_NAMES.COS_INBOUND, async (jobs) => {
    await processBatch(jobs, (data) => handleInboundEvent(deps.orchestrator, data.event));
  });

  await deps.boss.work<Phase1PlanJobData>(QUEUE_NAMES.PHASE1_PLAN, async (jobs) => {
    await processBatch(jobs, (data) => runTaskPhase1Plan(deps.orchestrator, data));
  });

  await deps.boss.work<Phase2ExecuteJobData>(QUEUE_NAMES.PHASE2_EXEC, async (jobs) => {
    await processBatch(jobs, (data) => runTaskPhase2Execute(deps.orchestrator, data));
  });

  await deps.boss.work<Phase3PublishJobData>(QUEUE_NAMES.PHASE3_PUBLISH, async (jobs) => {
    await processBatch(jobs, (data) => runTaskPhase3Publish(deps.orchestrator, data));
  });

  await deps.boss.work<PreviewPollJobData>(QUEUE_NAMES.PREVIEW_POLL, async (jobs) => {
    await processBatch(jobs, (data) => pollPrPreviews(deps.orchestrator, data));
  });

  const reaper = startLeaseReaperLoop(
    deps.orchestrator,
    deps.leaseReaperIntervalMs ?? 60_000,
  );

  let stopped = false;

  return {
    async stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      reaper.stop();
      if (deps.boss.stop) {
        await deps.boss.stop({ graceful: true });
      }
    },
  };
}
