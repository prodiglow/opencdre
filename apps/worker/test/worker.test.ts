import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createTestDb, type TestDb } from '@opencdre/db/testing';
import { QUEUE_NAMES, type OrchestratorDeps, type QueueCreateOptions } from '@opencdre/orchestrator';
import type { S3ClientLike, SandboxBrokerClient } from '@opencdre/sandbox';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildWorkerConfig,
  createWorkerRuntime,
  type WorkerBossLike,
  type WorkerJob,
} from '../src/index.js';

class FakeWorkerBoss implements WorkerBossLike {
  readonly createdQueues: Array<{ name: string; options?: QueueCreateOptions }> = [];
  readonly handlers = new Map<string, (jobs: WorkerJob<any>[]) => Promise<unknown>>();
  readonly sentJobs: Array<{ name: string; data: object }> = [];
  stopped = false;

  async createQueue(name: string, options?: QueueCreateOptions): Promise<void> {
    this.createdQueues.push({ name, options });
  }

  async send(name: string, data: object): Promise<string | null> {
    this.sentJobs.push({ name, data });
    return `job-${this.sentJobs.length}`;
  }

  async work<T = object>(
    name: string,
    handler: (jobs: WorkerJob<T>[]) => Promise<unknown>,
  ): Promise<string> {
    this.handlers.set(name, handler as (jobs: WorkerJob<any>[]) => Promise<unknown>);
    return `worker-${name}`;
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }
}

describe('@opencdre/worker runtime', () => {
  const activeDbs: TestDb[] = [];

  afterEach(async () => {
    while (activeDbs.length > 0) {
      await activeDbs.pop()!.close();
    }
  });

  it('initializes all 5 queues, registers all 5 handlers, runs startup lease reaper, and stops cleanly', async () => {
    const db = await createTestDb({ migrate: true });
    activeDbs.push(db);

    const { privateKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    const boss = new FakeWorkerBoss();
    const broker: SandboxBrokerClient = {
      runSandbox: vi.fn(async () => ({ exitCode: 0, bundleBytes: Buffer.alloc(0), logs: [] })),
      killExpiredContainers: vi.fn(async () => 0),
    };
    const s3: S3ClientLike = { send: vi.fn(async () => ({})) };

    const orchestrator: OrchestratorDeps = {
      appPool: db.appPool,
      boss,
      taskTokenPrivateKeyPem: privateKey,
      tokenProxyUrl: 'http://token-proxy:8080',
      sandboxBroker: broker,
      s3,
    };

    const runtime = await createWorkerRuntime({
      boss,
      orchestrator,
      leaseReaperIntervalMs: 60_000,
    });

    expect(boss.createdQueues.map((q) => q.name)).toEqual([
      QUEUE_NAMES.COS_INBOUND,
      QUEUE_NAMES.PHASE1_PLAN,
      QUEUE_NAMES.PHASE2_EXEC,
      QUEUE_NAMES.PHASE3_PUBLISH,
      QUEUE_NAMES.PREVIEW_POLL,
    ]);
    const phase2Queue = boss.createdQueues.find((q) => q.name === QUEUE_NAMES.PHASE2_EXEC);
    expect(phase2Queue?.options?.retryLimit).toBe(0);

    for (const queueName of Object.values(QUEUE_NAMES)) {
      expect(boss.handlers.has(queueName)).toBe(true);
    }

    // Exercise cos.inbound handler cleanly with an unbound message
    const cosHandler = boss.handlers.get(QUEUE_NAMES.COS_INBOUND)!;
    await cosHandler([
      {
        id: 'j1',
        name: QUEUE_NAMES.COS_INBOUND,
        data: {
          event: {
            kind: 'message',
            provider: 'google_chat',
            externalChannelId: 'spaces/unknown',
            externalUserId: 'users/unknown',
            messageId: 'spaces/unknown/messages/m1',
            text: '@chief hello',
            isDm: false,
            isMention: true,
            receivedAt: new Date().toISOString(),
          },
        },
      },
    ]);

    // Exercise phase1 handler cleanly on missing task
    const phase1Handler = boss.handlers.get(QUEUE_NAMES.PHASE1_PLAN)!;
    await phase1Handler([
      {
        id: 'j2',
        name: QUEUE_NAMES.PHASE1_PLAN,
        data: {
          orgId: randomUUID(),
          squadId: randomUUID(),
          taskId: randomUUID(),
          leaseEpoch: 1,
          maxVisibility: 'contractor_safe',
        },
      },
    ]);

    // Exercise phase2, phase3, and preview_poll handlers cleanly on missing task
    await boss.handlers.get(QUEUE_NAMES.PHASE2_EXEC)!([
      {
        id: 'j3',
        name: QUEUE_NAMES.PHASE2_EXEC,
        data: {
          orgId: randomUUID(),
          squadId: randomUUID(),
          taskId: randomUUID(),
          attemptNo: 1,
          leaseEpoch: 1,
          maxVisibility: 'contractor_safe',
        },
      },
    ]);
    await boss.handlers.get(QUEUE_NAMES.PHASE3_PUBLISH)!([
      {
        id: 'j4',
        name: QUEUE_NAMES.PHASE3_PUBLISH,
        data: {
          orgId: randomUUID(),
          squadId: randomUUID(),
          taskId: randomUUID(),
          attemptNo: 1,
          leaseEpoch: 1,
          maxVisibility: 'contractor_safe',
          attemptBranch: 'opencdre/t1/attempt-1',
          commitSha: 'a'.repeat(40),
        },
      },
    ]);

    await runtime.stop();
    expect(boss.stopped).toBe(true);
  });

  it('reaps expired leases on worker startup and kills orphaned containers', async () => {
    const db = await createTestDb({ migrate: true });
    activeDbs.push(db);

    const orgId = randomUUID();
    const squadId = randomUUID();
    const taskId = randomUUID();

    await db.adminPool.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Acme', 'acme')`, [orgId]);
    await db.adminPool.query(`INSERT INTO squads (id, org_id, name) VALUES ($1, $2, 'Core')`, [
      squadId,
      orgId,
    ]);
    await db.adminPool.query(
      `INSERT INTO tasks (id, org_id, squad_id, title, prompt, repo, status, current_lease_epoch, max_attempts)
       VALUES ($1, $2, $3, 'T1', 'Fix CTA', 'acme/web', 'running', 1, 2)`,
      [taskId, orgId, squadId],
    );
    await db.adminPool.query(
      `INSERT INTO task_attempts (org_id, squad_id, task_id, attempt_no, status, lease_epoch, lease_expires_at)
       VALUES ($1, $2, $3, 1, 'running', 1, now() - interval '5 minutes')`,
      [orgId, squadId, taskId],
    );

    const { privateKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    const boss = new FakeWorkerBoss();
    const killExpiredContainers = vi.fn(async () => 1);
    const broker: SandboxBrokerClient = {
      runSandbox: vi.fn(async () => ({ exitCode: 0, bundleBytes: Buffer.alloc(0), logs: [] })),
      killExpiredContainers,
    };
    const s3: S3ClientLike = { send: vi.fn(async () => ({})) };

    const runtime = await createWorkerRuntime({
      boss,
      orchestrator: {
        appPool: db.appPool,
        boss,
        taskTokenPrivateKeyPem: privateKey,
        tokenProxyUrl: 'http://token-proxy:8080',
        sandboxBroker: broker,
        s3,
      },
      leaseReaperIntervalMs: 60_000,
    });

    // Wait briefly for startup immediate reaper tick
    await vi.waitFor(() => {
      expect(killExpiredContainers).toHaveBeenCalledWith(taskId, 1);
      expect(boss.sentJobs.some((j) => j.name === QUEUE_NAMES.PHASE2_EXEC)).toBe(true);
    });

    await runtime.stop();
  });

  it('Important #7: buildWorkerConfig defaults enableEmbeddings to true and respects OPENCDRE_ENABLE_EMBEDDINGS=false', () => {
    const baseEnv = {
      DATABASE_URL: 'postgres://opencdre_app:pw@postgres:5432/opencdre',
      TASK_TOKEN_PRIVATE_KEY_PEM: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----',
      SANDBOX_BROKER_SECRET: 'broker-secret',
    };

    const defaultCfg = buildWorkerConfig(baseEnv);
    expect(defaultCfg.enableEmbeddings).toBe(true);
    expect(defaultCfg.embeddingModel).toBeUndefined();

    const disabledCfg = buildWorkerConfig({
      ...baseEnv,
      OPENCDRE_ENABLE_EMBEDDINGS: 'false',
      OPENCDRE_EMBEDDING_MODEL: 'text-embedding-3-large',
    });
    expect(disabledCfg.enableEmbeddings).toBe(false);
    expect(disabledCfg.embeddingModel).toBe('text-embedding-3-large');
  });
});
