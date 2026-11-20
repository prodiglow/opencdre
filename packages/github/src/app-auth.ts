import { createPrivateKey } from 'node:crypto';
import { SignJWT } from 'jose';

export interface GitHubAppConfig {
  appId: string;
  installationId: string | number;
  privateKeyPem: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
}

const DEFAULT_APP_AUTH_TIMEOUT_MS = 30_000;

export interface InstallationTokenResult {
  token: string;
  expiresAt: string;
  permissions?: Record<string, string>;
}

export class GitHubApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'GitHubApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function normalizePem(raw: string): string {
  return raw.includes('\n') ? raw : raw.replace(/\\n/g, '\n');
}

/**
 * Validates and splits a canonical `owner/repo` slug while blocking path traversal or URL injection.
 */
export function parseRepoOwnerAndName(repo: string): { owner: string; name: string } {
  const trimmed = repo.trim();
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new GitHubApiError(400, 'INVALID_REPO', `Invalid GitHub repository slug: ${repo}`);
  }
  const [owner, name] = trimmed.split('/') as [string, string];
  if (
    owner === '.' ||
    owner === '..' ||
    name === '.' ||
    name === '..' ||
    owner.includes('..') ||
    name.includes('..')
  ) {
    throw new GitHubApiError(400, 'INVALID_REPO', `Invalid GitHub repository slug: ${repo}`);
  }
  return { owner, name };
}

/**
 * Signs a short-lived GitHub App RS256 JWT (supporting both PKCS#1 and PKCS#8 private keys).
 */
export async function createGitHubAppJwt(
  config: Pick<GitHubAppConfig, 'appId' | 'privateKeyPem'>,
  now: Date = new Date(),
): Promise<string> {
  if (!config.appId || String(config.appId).trim().length === 0) {
    throw new GitHubApiError(400, 'INVALID_APP_CONFIG', 'GitHub App ID is required');
  }
  if (!config.privateKeyPem || config.privateKeyPem.trim().length === 0) {
    throw new GitHubApiError(400, 'INVALID_APP_CONFIG', 'GitHub App private key PEM is required');
  }

  const nowSec = Math.floor(now.getTime() / 1000);
  const privateKey = createPrivateKey(normalizePem(config.privateKeyPem));

  return await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(String(config.appId))
    .setIssuedAt(nowSec - 60)
    .setExpirationTime(nowSec + 9 * 60)
    .sign(privateKey);
}

async function requestInstallationToken(
  config: GitHubAppConfig,
  repo: string,
  permissions: Record<string, 'read' | 'write'>,
): Promise<{ token: string; expiresAt: string }> {
  const { name } = parseRepoOwnerAndName(repo);
  const apiBaseUrl = (config.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
  const fetchImpl = config.fetchImpl ?? fetch;
  const installationId = String(config.installationId).trim();
  if (!/^\d+$/.test(installationId)) {
    throw new GitHubApiError(400, 'INVALID_APP_CONFIG', `Invalid installationId: ${installationId}`);
  }

  const appJwt = await createGitHubAppJwt(config);
  const url = `${apiBaseUrl}/app/installations/${installationId}/access_tokens`;

  const timeoutMs = Math.max(1, Math.trunc(config.requestTimeoutMs ?? DEFAULT_APP_AUTH_TIMEOUT_MS));
  const response = await fetchImpl(url, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Authorization: `Bearer ${appJwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'opencdre-github',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      repositories: [name],
      permissions,
    }),
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new GitHubApiError(
      response.status,
      'GITHUB_APP_TOKEN_ERROR',
      `Failed to mint GitHub App installation token (${response.status}): ${bodyText}`,
      bodyText,
    );
  }

  const parsed = (await response.json()) as {
    token?: unknown;
    expires_at?: unknown;
  };
  if (typeof parsed.token !== 'string' || typeof parsed.expires_at !== 'string') {
    throw new GitHubApiError(
      502,
      'GITHUB_APP_TOKEN_INVALID',
      'GitHub App access_tokens response omitted token or expires_at',
    );
  }

  return {
    token: parsed.token,
    expiresAt: parsed.expires_at,
  };
}

/**
 * Mints a least-privilege GitHub App installation token strictly scoped to `{ contents: 'read' }`
 * for worker pre-cloning before stripping git credentials and sending the repo to a sandbox.
 */
export async function getReadOnlyCloneToken(
  config: GitHubAppConfig,
  repo: string,
): Promise<{ token: string; expiresAt: string }> {
  return await requestInstallationToken(config, repo, { contents: 'read' });
}

/**
 * Mints a write-capable GitHub App installation token held strictly by `apps/worker` (never sandboxes).
 */
export async function getPublishToken(
  config: GitHubAppConfig,
  repo: string,
): Promise<{ token: string; expiresAt: string }> {
  return await requestInstallationToken(config, repo, {
    contents: 'write',
    pull_requests: 'write',
    statuses: 'read',
    deployments: 'read',
  });
}
