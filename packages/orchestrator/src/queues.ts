import {
  withScopedContext,
  type PoolClientLike,
  type PoolLike,
  type ScopeContext,
  type Visibility,
} from '@opencdre/db';
import {
  createGitHubClient,
  getPublishToken,
  type GitHubAppConfig,
  type GitHubClient,
  type PushBundleInput,
  type PushBundleResult,
} from '@opencdre/github';
import {
  validateSchema,
  type ChannelAdapter,
  type ChannelProvider,
  type PostedMessageRef,
  type SkillManifest,
} from '@opencdre/protocol';
import type { S3ClientLike, SandboxBrokerClient } from '@opencdre/sandbox';
import type PgBoss from 'pg-boss';

export const QUEUE_NAMES = {
  COS_INBOUND: 'cos.inbound',
  PHASE1_PLAN: 'task.phase1.plan',
  PHASE2_EXEC: 'task.phase2.execute',
  PHASE3_PUBLISH: 'task.phase3.publish',
  PREVIEW_POLL: 'task.preview.poll',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export interface QueueCreateOptions {
  name: string;
  retryLimit?: number;
  retryDelay?: number;
  retryBackoff?: boolean;
  expireInSeconds?: number;
  retentionMinutes?: number;
  policy?: 'standard' | 'short' | 'singleton' | 'stately';
  deadLetter?: string;
}

export interface JobSendOptions {
  id?: string;
  priority?: number;
  startAfter?: number | string | Date;
  singletonKey?: string;
  singletonSeconds?: number;
  retryLimit?: number;
  expireInSeconds?: number;
}

/**
 * Narrow queue abstraction implemented directly by `PgBoss` v10+ in production
 * and lightweight in-memory fakes in unit tests.
 */
export interface JobQueueLike {
  createQueue(name: string, options?: QueueCreateOptions): Promise<void>;
  send(name: string, data: object): Promise<string | null>;
  send(name: string, data: object, options: JobSendOptions): Promise<string | null>;
}

export interface CosInboundJobData {
  event: import('@opencdre/protocol').NormalizedChannelEvent;
  dedupeKey?: string;
}

export interface Phase1PlanJobData {
  orgId: string;
  squadId: string;
  taskId: string;
  leaseEpoch: number;
  maxVisibility: Visibility;
  attemptNo?: number;
  revisionFeedback?: string;
  requestedByUserId?: string;
}

export interface Phase2ExecuteJobData {
  orgId: string;
  squadId: string;
  taskId: string;
  attemptNo: number;
  leaseEpoch: number;
  maxVisibility: Visibility;
  revisionFeedback?: string;
}

export interface Phase3PublishJobData {
  orgId: string;
  squadId: string;
  taskId: string;
  attemptNo: number;
  leaseEpoch: number;
  maxVisibility: Visibility;
  attemptBranch: string;
  commitSha: string;
  logKey?: string;
}

export interface PreviewPollJobData {
  orgId: string;
  squadId: string;
  taskId: string;
  attemptNo?: number;
  leaseEpoch: number;
  maxVisibility: Visibility;
  repo: string;
  commitSha: string;
  prNumber: number;
  prUrl: string;
  cardRef: PostedMessageRef;
  pollCount: number;
}

export interface StoredChannelRef {
  provider: ChannelProvider;
  externalChannelId: string;
  threadId?: string;
  messageId?: string;
  maxVisibility?: Visibility;
}

export interface PreparedWorkspace {
  baseSha: string;
  workspaceTar: Buffer;
  remoteUrl?: string;
}

export interface OrchestratorDeps {
  appPool: PoolLike;
  boss: JobQueueLike;
  channels?: Partial<Record<ChannelProvider, ChannelAdapter>>;
  channelAdapter?: ChannelAdapter;
  taskTokenPrivateKeyPem: string;
  tokenProxyUrl: string;
  sandboxBroker: SandboxBrokerClient;
  s3: S3ClientLike;
  logBucket?: string;
  githubApp?: GitHubAppConfig;
  githubClient?: GitHubClient;
  githubClientFactory?: (repo: string) => Promise<GitHubClient>;
  prepareWorkspace?: (input: {
    taskId: string;
    attemptNo: number;
    repo: string;
    baseBranch: string;
  }) => Promise<PreparedWorkspace>;
  pushAttemptBundle?: (input: PushBundleInput) => Promise<PushBundleResult>;
  fetchImpl?: typeof fetch;
  plannerModel?: string;
  defaultRepo?: string;
  defaultBaseBranch?: string;
  defaultMaxBudgetMicroUsd?: number;
  phase1TokenTtlSeconds?: number;
  phase2LeaseSeconds?: number;
  enableEmbeddings?: boolean;
  embeddingModel?: string;
  remoteUrl?: string;
  onError?: (err: unknown, context: string) => void;
}

const QUEUE_DEFINITIONS: ReadonlyArray<{ name: QueueName; options: QueueCreateOptions }> = [
  {
    name: QUEUE_NAMES.COS_INBOUND,
    options: {
      name: QUEUE_NAMES.COS_INBOUND,
      retryLimit: 2,
      retryDelay: 5,
      retryBackoff: true,
      expireInSeconds: 120,
    },
  },
  {
    name: QUEUE_NAMES.PHASE1_PLAN,
    options: {
      name: QUEUE_NAMES.PHASE1_PLAN,
      retryLimit: 1,
      retryDelay: 10,
      retryBackoff: true,
      expireInSeconds: 300,
    },
  },
  {
    name: QUEUE_NAMES.PHASE2_EXEC,
    options: {
      name: QUEUE_NAMES.PHASE2_EXEC,
      // CRITICAL: pg-boss must never auto-retry Phase 2 behind our lease epoch back.
      retryLimit: 0,
      expireInSeconds: 7500,
    },
  },
  {
    name: QUEUE_NAMES.PHASE3_PUBLISH,
    options: {
      name: QUEUE_NAMES.PHASE3_PUBLISH,
      retryLimit: 2,
      retryDelay: 10,
      retryBackoff: true,
      expireInSeconds: 300,
    },
  },
  {
    name: QUEUE_NAMES.PREVIEW_POLL,
    options: {
      name: QUEUE_NAMES.PREVIEW_POLL,
      retryLimit: 1,
      retryDelay: 15,
      retryBackoff: false,
      expireInSeconds: 120,
    },
  },
];

/**
 * Explicitly creates all 5 orchestrator queues required by `pg-boss` v10+ on service boot,
 * enforcing `retryLimit: 0` on `task.phase2.execute` so only lease-epoch-bumped retries dispatch.
 */
export async function initQueues(boss: JobQueueLike | PgBoss): Promise<void> {
  for (const def of QUEUE_DEFINITIONS) {
    await boss.createQueue(def.name, def.options);
  }
}

export function resolveChannelAdapter(
  deps: Pick<OrchestratorDeps, 'channels' | 'channelAdapter'>,
  provider: ChannelProvider,
): ChannelAdapter | undefined {
  const mapped = deps.channels?.[provider];
  if (mapped) {
    return mapped;
  }
  if (deps.channelAdapter && deps.channelAdapter.provider === provider) {
    return deps.channelAdapter;
  }
  return undefined;
}

export function parseChannelRef(raw: unknown): StoredChannelRef | null {
  if (!raw) {
    return null;
  }
  const obj = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return null;
  }
  const record = obj as Record<string, unknown>;
  const provider = record['provider'];
  const externalChannelId = record['externalChannelId'];
  if (
    (provider !== 'google_chat' && provider !== 'microsoft_teams') ||
    typeof externalChannelId !== 'string' ||
    externalChannelId.trim().length === 0
  ) {
    return null;
  }
  const maxVis = record['maxVisibility'];
  return {
    provider,
    externalChannelId,
    ...(typeof record['threadId'] === 'string' && record['threadId'].length > 0
      ? { threadId: record['threadId'] }
      : {}),
    ...(typeof record['messageId'] === 'string' && record['messageId'].length > 0
      ? { messageId: record['messageId'] }
      : {}),
    ...(maxVis === 'internal' || maxVis === 'contractor_safe' ? { maxVisibility: maxVis } : {}),
  };
}

export function channelTargetFromRef(ref: {
  externalChannelId: string;
  threadId?: string;
}): { externalChannelId: string; threadId?: string } {
  return {
    externalChannelId: ref.externalChannelId,
    ...(ref.threadId ? { threadId: ref.threadId } : {}),
  };
}

export async function notifyChannelText(
  deps: OrchestratorDeps,
  ref: StoredChannelRef | null,
  text: string,
): Promise<void> {
  if (!ref) {
    return;
  }
  const adapter = resolveChannelAdapter(deps, ref.provider);
  if (!adapter) {
    return;
  }
  await adapter.postText(channelTargetFromRef(ref), text);
}

export async function resolveGitHubClient(
  deps: Pick<
    OrchestratorDeps,
    'githubClient' | 'githubClientFactory' | 'githubApp' | 'fetchImpl'
  >,
  repo: string,
): Promise<GitHubClient> {
  if (deps.githubClient) {
    return deps.githubClient;
  }
  if (deps.githubClientFactory) {
    return await deps.githubClientFactory(repo);
  }
  if (deps.githubApp) {
    const { token } = await getPublishToken(deps.githubApp, repo);
    return createGitHubClient({
      token,
      apiBaseUrl: deps.githubApp.apiBaseUrl,
      fetchImpl: deps.githubApp.fetchImpl ?? deps.fetchImpl,
    });
  }
  throw new Error('OrchestratorDeps requires githubClient, githubClientFactory, or githubApp');
}

export async function loadSkillManifestInTx(
  client: PoolClientLike,
  skillName: string,
): Promise<SkillManifest | null> {
  const res = await client.query<{ manifest_json: unknown }>(
    `SELECT manifest_json
     FROM skills
     WHERE name = $1
       AND enabled = true
     LIMIT 1`,
    [skillName],
  );
  const raw = res.rows[0]?.manifest_json;
  if (!raw) {
    return null;
  }
  const parsed = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  const checked = validateSchema<SkillManifest>('skill-manifest', parsed);
  return checked.ok ? checked.data : null;
}

export async function loadTaskWithSkill(
  appPool: PoolLike,
  ctx: ScopeContext,
  taskId: string,
): Promise<{
  task: {
    id: string;
    orgId: string;
    squadId: string;
    skillName: string;
    title: string | null;
    prompt: string;
    repo: string | null;
    baseBranch: string;
    status: string;
    currentLeaseEpoch: number;
    maxAttempts: number;
    maxBudgetMicroUsd: number;
    planJson: unknown;
    prUrl: string | null;
    prNumber: number | null;
    channelRef: StoredChannelRef | null;
  } | null;
  skillManifest: SkillManifest | null;
}> {
  return await withScopedContext(appPool, ctx, async (client) => {
    const taskRes = await client.query<{
      id: string;
      org_id: string;
      squad_id: string;
      skill_name: string;
      title: string | null;
      prompt: string;
      repo: string | null;
      base_branch: string | null;
      status: string;
      current_lease_epoch: number;
      max_attempts: number;
      max_budget_micro_usd: string | number;
      plan_json: unknown;
      pr_url: string | null;
      pr_number: number | null;
      channel_ref: unknown;
    }>(
      `SELECT id, org_id, squad_id, skill_name, title, prompt, repo, base_branch, status,
              current_lease_epoch, max_attempts, max_budget_micro_usd, plan_json, pr_url, pr_number, channel_ref
       FROM tasks
       WHERE id = $1`,
      [taskId],
    );

    const row = taskRes.rows[0];
    if (!row) {
      return { task: null, skillManifest: null };
    }

    const skillManifest = await loadSkillManifestInTx(client, row.skill_name);
    return {
      task: {
        id: String(row.id),
        orgId: String(row.org_id),
        squadId: String(row.squad_id),
        skillName: row.skill_name,
        title: row.title ?? null,
        prompt: row.prompt,
        repo: row.repo ?? null,
        baseBranch: row.base_branch ?? 'main',
        status: row.status,
        currentLeaseEpoch: Number(row.current_lease_epoch),
        maxAttempts: Number(row.max_attempts),
        maxBudgetMicroUsd: Number(row.max_budget_micro_usd),
        planJson: row.plan_json ?? null,
        prUrl: row.pr_url ?? null,
        prNumber: row.pr_number !== null && row.pr_number !== undefined ? Number(row.pr_number) : null,
        channelRef: parseChannelRef(row.channel_ref),
      },
      skillManifest,
    };
  });
}
