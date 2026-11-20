import { withScopedContext, type PoolLike, type ScopeContext } from '@opencdre/db';
import { GitHubApiError, parseRepoOwnerAndName } from './app-auth.js';

export class StaleLeaseError extends Error {
  readonly statusCode = 409;
  readonly code = 'STALE_LEASE';
  readonly expectedLeaseEpoch: number;
  readonly actualLeaseEpoch: number;

  constructor(expectedLeaseEpoch: number, actualLeaseEpoch: number, message?: string) {
    super(
      message ??
        `Stale lease epoch: expected ${expectedLeaseEpoch}, current task lease epoch is ${actualLeaseEpoch}`,
    );
    this.name = 'StaleLeaseError';
    this.expectedLeaseEpoch = expectedLeaseEpoch;
    this.actualLeaseEpoch = actualLeaseEpoch;
  }
}

export class TaskNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = 'TASK_NOT_FOUND';

  constructor(taskId: string) {
    super(`Task not found: ${taskId}`);
    this.name = 'TaskNotFoundError';
  }
}

export interface PullRequestSummary {
  prNumber: number;
  prUrl: string;
  nodeId?: string;
  draft?: boolean;
}

export interface GitHubStatusesAndDeployments {
  targetUrls: string[];
  deploymentEnvironmentUrls: string[];
}

export interface GitHubClient {
  promoteBranch(input: { repo: string; targetBranch: string; commitSha: string }): Promise<void>;
  findOpenPullRequest(input: {
    repo: string;
    headBranch: string;
    baseBranch: string;
  }): Promise<PullRequestSummary | null>;
  createPullRequest(input: {
    repo: string;
    title: string;
    body: string;
    head: string;
    base: string;
    draft: boolean;
  }): Promise<PullRequestSummary>;
  updatePullRequest(input: {
    repo: string;
    prNumber: number;
    title?: string;
    body?: string;
  }): Promise<PullRequestSummary>;
  listStatusesAndDeployments(input: {
    repo: string;
    sha: string;
  }): Promise<GitHubStatusesAndDeployments>;
  getPullRequestNodeId(input: { repo: string; prNumber: number }): Promise<string>;
  markPullRequestReadyForReview(input: { nodeId: string }): Promise<void>;
}

export interface GitHubClientConfig {
  token: string;
  apiBaseUrl?: string;
  graphqlUrl?: string;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
}

const DEFAULT_GITHUB_REQUEST_TIMEOUT_MS = 30_000;

function buildTimeoutSignal(timeoutMs: number, callerSignal?: AbortSignal | null): AbortSignal {
  const effectiveMs = Math.max(1, Math.trunc(timeoutMs));
  const timeoutSignal = AbortSignal.timeout(effectiveMs);
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
}

export interface FencedPublishInput {
  taskId: string;
  leaseEpoch: number;
  repo: string;
  baseBranch: string;
  attemptBranch: string;
  commitSha: string;
  title: string;
  body: string;
  targetBranch?: string;
}

function encodeRefPath(branch: string): string {
  return branch
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function isSafeTargetBranch(branch: string, baseBranch: string): boolean {
  const trimmed = branch.trim();
  if (!trimmed || trimmed === baseBranch || trimmed === 'main' || trimmed === 'master') {
    return false;
  }
  return !trimmed.includes('..') && !trimmed.startsWith('/');
}

function isValidHttpUrl(candidate: unknown): candidate is string {
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Creates a fetch-backed GitHub REST + GraphQL client using an installation token.
 * Deliberately exposes zero pull-request merge methods.
 */
export function createGitHubClient(config: GitHubClientConfig): GitHubClient {
  if (!config.token || config.token.trim().length === 0) {
    throw new GitHubApiError(401, 'MISSING_GITHUB_TOKEN', 'GitHub installation token is required');
  }

  const apiBaseUrl = (config.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const graphqlUrl = (config.graphqlUrl ?? `${apiBaseUrl}/graphql`).replace(/\/+$/, '');
  const fetchImpl = config.fetchImpl ?? fetch;
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_GITHUB_REQUEST_TIMEOUT_MS;

  async function requestJson<T>(
    url: string,
    init: RequestInit = {},
  ): Promise<{ status: number; data: T }> {
    const response = await fetchImpl(url, {
      ...init,
      signal: buildTimeoutSignal(requestTimeoutMs, init.signal),
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'opencdre-github',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new GitHubApiError(
        response.status,
        'GITHUB_API_ERROR',
        `GitHub API ${init.method ?? 'GET'} ${url} failed (${response.status}): ${errorText}`,
        errorText,
      );
    }

    const data = (await response.json()) as T;
    return { status: response.status, data };
  }

  return {
    async promoteBranch(input) {
      const { owner, name } = parseRepoOwnerAndName(input.repo);
      const encodedBranch = encodeRefPath(input.targetBranch);
      const getRefUrl = `${apiBaseUrl}/repos/${owner}/${name}/git/ref/heads/${encodedBranch}`;

      const getResp = await fetchImpl(getRefUrl, {
        method: 'GET',
        signal: buildTimeoutSignal(requestTimeoutMs),
        headers: {
          Authorization: `Bearer ${config.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'opencdre-github',
        },
      });

      if (getResp.status === 404) {
        await requestJson(`${apiBaseUrl}/repos/${owner}/${name}/git/refs`, {
          method: 'POST',
          body: JSON.stringify({
            ref: `refs/heads/${input.targetBranch}`,
            sha: input.commitSha,
          }),
        });
        return;
      }

      if (!getResp.ok) {
        const text = await getResp.text().catch(() => '');
        throw new GitHubApiError(
          getResp.status,
          'GITHUB_API_ERROR',
          `Failed to inspect ref heads/${input.targetBranch}: ${text}`,
          text,
        );
      }

      await requestJson(`${apiBaseUrl}/repos/${owner}/${name}/git/refs/heads/${encodedBranch}`, {
        method: 'PATCH',
        body: JSON.stringify({
          sha: input.commitSha,
          force: true,
        }),
      });
    },

    async findOpenPullRequest(input) {
      const { owner, name } = parseRepoOwnerAndName(input.repo);
      const query = new URLSearchParams({
        state: 'open',
        head: `${owner}:${input.headBranch}`,
        base: input.baseBranch,
      });
      const { data } = await requestJson<
        Array<{ number: number; html_url: string; node_id?: string; draft?: boolean }>
      >(`${apiBaseUrl}/repos/${owner}/${name}/pulls?${query.toString()}`, {
        method: 'GET',
      });

      const first = data[0];
      if (!first) {
        return null;
      }
      return {
        prNumber: first.number,
        prUrl: first.html_url,
        nodeId: first.node_id,
        draft: first.draft,
      };
    },

    async createPullRequest(input) {
      const { owner, name } = parseRepoOwnerAndName(input.repo);
      const { data } = await requestJson<{
        number: number;
        html_url: string;
        node_id?: string;
        draft?: boolean;
      }>(`${apiBaseUrl}/repos/${owner}/${name}/pulls`, {
        method: 'POST',
        body: JSON.stringify({
          title: input.title,
          body: input.body,
          head: input.head,
          base: input.base,
          draft: input.draft,
        }),
      });
      return {
        prNumber: data.number,
        prUrl: data.html_url,
        nodeId: data.node_id,
        draft: data.draft,
      };
    },

    async updatePullRequest(input) {
      const { owner, name } = parseRepoOwnerAndName(input.repo);
      const { data } = await requestJson<{
        number: number;
        html_url: string;
        node_id?: string;
        draft?: boolean;
      }>(`${apiBaseUrl}/repos/${owner}/${name}/pulls/${input.prNumber}`, {
        method: 'PATCH',
        body: JSON.stringify({
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
        }),
      });
      return {
        prNumber: data.number,
        prUrl: data.html_url,
        nodeId: data.node_id,
        draft: data.draft,
      };
    },

    async listStatusesAndDeployments(input) {
      const { owner, name } = parseRepoOwnerAndName(input.repo);
      const encodedSha = encodeURIComponent(input.sha);

      const statusResp = await requestJson<{
        statuses?: Array<{ state?: string; target_url?: string | null }>;
      }>(`${apiBaseUrl}/repos/${owner}/${name}/commits/${encodedSha}/status`, {
        method: 'GET',
      });

      const targetUrls: string[] = [];
      for (const item of statusResp.data.statuses ?? []) {
        if (isValidHttpUrl(item.target_url)) {
          targetUrls.push(item.target_url);
        }
      }

      const deploymentsResp = await requestJson<Array<{ id: number }>>(
        `${apiBaseUrl}/repos/${owner}/${name}/deployments?sha=${encodedSha}&per_page=20`,
        { method: 'GET' },
      );

      const deploymentEnvironmentUrls: string[] = [];
      for (const deployment of deploymentsResp.data ?? []) {
        const depStatusesResp = await requestJson<
          Array<{ state?: string; environment_url?: string | null; target_url?: string | null }>
        >(`${apiBaseUrl}/repos/${owner}/${name}/deployments/${deployment.id}/statuses`, {
          method: 'GET',
        });

        for (const st of depStatusesResp.data ?? []) {
          if (st.state === 'failure' || st.state === 'error' || st.state === 'inactive') {
            continue;
          }
          if (isValidHttpUrl(st.environment_url)) {
            deploymentEnvironmentUrls.push(st.environment_url);
          } else if (st.state === 'success' && isValidHttpUrl(st.target_url)) {
            deploymentEnvironmentUrls.push(st.target_url);
          }
        }
      }

      return { targetUrls, deploymentEnvironmentUrls };
    },

    async getPullRequestNodeId(input) {
      const { owner, name } = parseRepoOwnerAndName(input.repo);
      const { data } = await requestJson<{ node_id?: string }>(
        `${apiBaseUrl}/repos/${owner}/${name}/pulls/${input.prNumber}`,
        { method: 'GET' },
      );
      if (!data.node_id) {
        throw new GitHubApiError(
          502,
          'MISSING_PR_NODE_ID',
          `Pull request #${input.prNumber} missing GraphQL node_id`,
        );
      }
      return data.node_id;
    },

    async markPullRequestReadyForReview(input) {
      const mutation = `
        mutation MarkPullRequestReadyForReview($pullRequestId: ID!) {
          markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
            pullRequest {
              id
              isDraft
            }
          }
        }
      `;

      const { data } = await requestJson<{
        errors?: Array<{ message?: string }>;
      }>(graphqlUrl, {
        method: 'POST',
        body: JSON.stringify({
          query: mutation,
          variables: { pullRequestId: input.nodeId },
        }),
      });

      if (Array.isArray(data.errors) && data.errors.length > 0) {
        throw new GitHubApiError(
          422,
          'GITHUB_GRAPHQL_ERROR',
          data.errors.map((e) => e.message ?? 'GraphQL error').join('; '),
          data.errors,
        );
      }
    },
  };
}

/**
 * Fenced Phase 3 PR publisher: checks `tasks.current_lease_epoch === input.leaseEpoch`
 * under `FOR UPDATE` inside `withScopedContext`, rejecting stale workers with `409 STALE_LEASE`
 * before any GitHub API calls. Promotes the winning attempt commit and opens/updates a Draft PR.
 */
export async function promoteAndOpenDraftPr(
  appPool: PoolLike,
  ctx: ScopeContext,
  gh: GitHubClient,
  input: FencedPublishInput,
): Promise<{ prNumber: number; prUrl: string }> {
  const targetBranch = input.targetBranch ?? `opencdre/${input.taskId}`;
  if (!isSafeTargetBranch(targetBranch, input.baseBranch)) {
    throw new GitHubApiError(
      400,
      'INVALID_TARGET_BRANCH',
      `Refusing unsafe PR head branch: ${targetBranch}`,
    );
  }

  return await withScopedContext(appPool, ctx, async (client) => {
    const taskRes = await client.query<{
      id: string;
      status: string;
      current_lease_epoch: number;
      pr_number: number | null;
      pr_url: string | null;
    }>(
      `SELECT id, status, current_lease_epoch, pr_number, pr_url
       FROM tasks
       WHERE id = $1
       FOR UPDATE`,
      [input.taskId],
    );

    const taskRow = taskRes.rows[0];
    if (!taskRow) {
      throw new TaskNotFoundError(input.taskId);
    }

    const currentEpoch = Number(taskRow.current_lease_epoch);
    if (
      currentEpoch !== input.leaseEpoch ||
      taskRow.status === 'cancelled' ||
      taskRow.status === 'completing' ||
      taskRow.status === 'completed'
    ) {
      throw new StaleLeaseError(
        input.leaseEpoch,
        currentEpoch,
        `Cannot publish Draft PR: task ${input.taskId} is in status "${taskRow.status}" (epoch ${currentEpoch})`,
      );
    }

    await gh.promoteBranch({
      repo: input.repo,
      targetBranch,
      commitSha: input.commitSha,
    });

    const existing = await gh.findOpenPullRequest({
      repo: input.repo,
      headBranch: targetBranch,
      baseBranch: input.baseBranch,
    });

    const pr = existing
      ? await gh.updatePullRequest({
          repo: input.repo,
          prNumber: existing.prNumber,
          title: input.title,
          body: input.body,
        })
      : await gh.createPullRequest({
          repo: input.repo,
          title: input.title,
          body: input.body,
          head: targetBranch,
          base: input.baseBranch,
          draft: true,
        });

    const updateRes = await client.query(
      `UPDATE tasks
       SET pr_url = $2,
           pr_number = $3,
           updated_at = now()
       WHERE id = $1
         AND current_lease_epoch = $4
         AND status NOT IN ('cancelled', 'completing', 'completed')`,
      [input.taskId, pr.prUrl, pr.prNumber, input.leaseEpoch],
    );

    if ((updateRes.rowCount ?? 0) !== 1) {
      throw new StaleLeaseError(input.leaseEpoch, currentEpoch);
    }

    return {
      prNumber: pr.prNumber,
      prUrl: pr.prUrl,
    };
  });
}

/**
 * Collects deduplicated preview deployment URLs from GitHub commit statuses and deployments.
 */
export async function getPrPreviewUrls(
  gh: GitHubClient,
  input: { repo: string; sha: string },
): Promise<string[]> {
  const { targetUrls, deploymentEnvironmentUrls } = await gh.listStatusesAndDeployments(input);
  const seen = new Set<string>();
  const urls: string[] = [];

  for (const candidate of [...deploymentEnvironmentUrls, ...targetUrls]) {
    if (isValidHttpUrl(candidate) && !seen.has(candidate)) {
      seen.add(candidate);
      urls.push(candidate);
    }
  }

  return urls;
}

/**
 * Converts a Draft PR to Ready for Review via GitHub GraphQL `markPullRequestReadyForReview`.
 * Never merges pull requests into the target branch.
 */
export async function markPrReadyForReview(
  gh: GitHubClient,
  input: { repo: string; prNumber: number },
): Promise<void> {
  const nodeId = await gh.getPullRequestNodeId(input);
  await gh.markPullRequestReadyForReview({ nodeId });
}
