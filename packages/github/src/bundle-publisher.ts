import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';
import { parseRepoOwnerAndName } from './app-auth.js';

const execFileAsync = promisify(execFile);

export interface PushBundleInput {
  taskId: string;
  attemptNo: number;
  repo: string;
  baseSha: string;
  bundleBytes: Buffer;
  allowWorkflowEdits: boolean;
  publishToken?: string;
  remoteUrl?: string;
}

export interface PushBundleResult {
  attemptBranch: string;
  commitSha: string;
}

export class ForbiddenPathModificationError extends Error {
  readonly statusCode = 403;
  readonly code = 'FORBIDDEN_PATH_MODIFICATION';
  readonly forbiddenPaths: string[];

  constructor(forbiddenPaths: string[], message?: string) {
    super(
      message ??
        `Refusing to push bundle modifying protected paths: ${forbiddenPaths.join(', ')}`,
    );
    this.name = 'ForbiddenPathModificationError';
    this.forbiddenPaths = forbiddenPaths;
  }
}

export class BundleVerificationError extends Error {
  readonly statusCode = 400;
  readonly code: 'INVALID_INPUT' | 'EMPTY_BUNDLE' | 'INVALID_BUNDLE';

  constructor(
    code: 'INVALID_INPUT' | 'EMPTY_BUNDLE' | 'INVALID_BUNDLE',
    message: string,
  ) {
    super(message);
    this.name = 'BundleVerificationError';
    this.code = code;
  }
}

export function normalizeRepoPath(rawPath: string): string {
  const forward = rawPath.replace(/\\/g, '/').replace(/\/+/g, '/');
  return posix
    .normalize(forward)
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '');
}

export function isForbiddenPath(rawPath: string, allowWorkflowEdits: boolean): boolean {
  const normalized = normalizeRepoPath(rawPath).toLowerCase();
  if (!normalized) {
    return false;
  }
  if (
    normalized === '.git' ||
    normalized.startsWith('.git/') ||
    normalized.endsWith('/.git') ||
    normalized.includes('/.git/')
  ) {
    return true;
  }
  if (
    !allowWorkflowEdits &&
    (normalized === '.github/workflows' || normalized.startsWith('.github/workflows/'))
  ) {
    return true;
  }
  return false;
}

function validatePushInput(input: PushBundleInput): {
  owner: string;
  name: string;
  attemptBranch: string;
  targetRef: string;
  remoteUrl: string;
} {
  if (!/^[A-Za-z0-9._-]+$/.test(input.taskId) || input.taskId === '.' || input.taskId === '..' || input.taskId.includes('..')) {
    throw new BundleVerificationError('INVALID_INPUT', `Invalid taskId for git branch: ${input.taskId}`);
  }
  if (!Number.isInteger(input.attemptNo) || input.attemptNo < 1) {
    throw new BundleVerificationError(
      'INVALID_INPUT',
      `attemptNo must be a positive integer, got: ${String(input.attemptNo)}`,
    );
  }
  if (!/^[0-9a-f]{40,64}$/i.test(input.baseSha)) {
    throw new BundleVerificationError(
      'INVALID_INPUT',
      `baseSha must be a valid 40-64 char hex commit SHA, got: ${input.baseSha}`,
    );
  }
  if (!Buffer.isBuffer(input.bundleBytes) || input.bundleBytes.length === 0) {
    throw new BundleVerificationError('EMPTY_BUNDLE', 'Attempt git bundle is empty');
  }

  const { owner, name } = parseRepoOwnerAndName(input.repo);
  const attemptBranch = `opencdre/${input.taskId}/attempt-${input.attemptNo}`;
  const targetRef = `refs/heads/${attemptBranch}`;
  const remoteUrl = input.remoteUrl ?? `https://github.com/${owner}/${name}.git`;

  return { owner, name, attemptBranch, targetRef, remoteUrl };
}

function buildGitAuthEnv(remoteUrl: string, publishToken?: string): Record<string, string> {
  if (!publishToken) {
    return {};
  }
  if (!/^https?:\/\//i.test(remoteUrl)) {
    return {};
  }
  const parsed = new URL(remoteUrl);
  const basic = Buffer.from(`x-access-token:${publishToken}`, 'utf8').toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${parsed.origin}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
}

async function runGitRaw(
  cwd: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', ...args],
    {
      cwd,
      maxBuffer: 32 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        ...extraEnv,
      },
    },
  );
  return { stdout, stderr };
}

async function runGit(
  cwd: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<string> {
  const { stdout } = await runGitRaw(cwd, args, extraEnv);
  return stdout.trim();
}

function parseNullDelimitedPaths(rawStdout: string): string[] {
  return rawStdout.split('\0').filter((entry) => entry.length > 0);
}

/**
 * Unpacks a sandbox git bundle inside a clean temporary bare repository with `core.hooksPath=/dev/null`,
 * verifies ancestry against `baseSha`, rejects `.github/workflows/*` edits unless `allowWorkflowEdits === true`,
 * and pushes strictly to `refs/heads/opencdre/<task-id>/attempt-<n>`.
 */
export async function inspectAndPushBundle(input: PushBundleInput): Promise<PushBundleResult> {
  const { attemptBranch, targetRef, remoteUrl } = validatePushInput(input);
  const authEnv = buildGitAuthEnv(remoteUrl, input.publishToken);

  const tmpRoot = await mkdtemp(join(tmpdir(), 'opencdre-bundle-'));
  try {
    const bundlePath = join(tmpRoot, 'attempt.bundle');
    const bareDir = join(tmpRoot, 'repo.git');

    await writeFile(bundlePath, input.bundleBytes);
    await runGit(tmpRoot, ['init', '--bare', bareDir]);

    // Fetch existing heads first so prerequisite baseSha commits exist for bundle verification
    await runGit(
      bareDir,
      ['fetch', '--no-tags', remoteUrl, '+refs/heads/*:refs/remotes/origin/*'],
      authEnv,
    );

    let hasBaseSha = false;
    try {
      await runGit(bareDir, ['rev-parse', '--verify', `${input.baseSha}^{commit}`]);
      hasBaseSha = true;
    } catch {
      hasBaseSha = false;
    }

    if (!hasBaseSha) {
      await runGit(bareDir, ['fetch', '--no-tags', remoteUrl, input.baseSha], authEnv);
      await runGit(bareDir, ['rev-parse', '--verify', `${input.baseSha}^{commit}`]);
    }

    const headsOutput = await runGit(bareDir, ['bundle', 'list-heads', bundlePath]);
    const heads = headsOutput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => {
        const match = /^([0-9a-f]+)\s+(.+)$/i.exec(line);
        if (!match) {
          throw new BundleVerificationError(
            'INVALID_BUNDLE',
            `Malformed git bundle head line: ${line}`,
          );
        }
        return { sha: match[1]!, ref: match[2]! };
      });

    if (heads.length === 0) {
      throw new BundleVerificationError('EMPTY_BUNDLE', 'Git bundle contains no refs');
    }

    const headEntry = heads.find((entry) => entry.ref === 'HEAD');
    const selectedRef = headEntry
      ? headEntry.ref
      : heads.length === 1
        ? heads[0]!.ref
        : (() => {
            throw new BundleVerificationError(
              'INVALID_BUNDLE',
              'Git bundle must advertise HEAD or a single ref',
            );
          })();

    try {
      await runGit(bareDir, ['bundle', 'verify', bundlePath]);
    } catch (err) {
      throw new BundleVerificationError(
        'INVALID_BUNDLE',
        `Git bundle verification failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    await runGit(bareDir, [
      'fetch',
      '--no-tags',
      bundlePath,
      `${selectedRef}:refs/opencdre-staging/attempt`,
    ]);

    const commitSha = await runGit(bareDir, [
      'rev-parse',
      '--verify',
      'refs/opencdre-staging/attempt^{commit}',
    ]);

    if (commitSha.toLowerCase() === input.baseSha.toLowerCase()) {
      throw new BundleVerificationError('EMPTY_BUNDLE', 'Bundle contains no new commits beyond baseSha');
    }

    try {
      await runGit(bareDir, ['merge-base', '--is-ancestor', input.baseSha, commitSha]);
    } catch {
      throw new BundleVerificationError(
        'INVALID_BUNDLE',
        `Bundle commit ${commitSha} is not a descendant of baseSha ${input.baseSha}`,
      );
    }

    const touchedPaths = new Set<string>();

    const netDiff = await runGitRaw(bareDir, [
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      input.baseSha,
      commitSha,
    ]);
    for (const p of parseNullDelimitedPaths(netDiff.stdout)) {
      touchedPaths.add(normalizeRepoPath(p));
    }

    const commitListRaw = await runGit(bareDir, ['rev-list', `${input.baseSha}..${commitSha}`]);
    const commitShas = commitListRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    if (commitShas.length === 0) {
      throw new BundleVerificationError('EMPTY_BUNDLE', 'Bundle contains zero commits after baseSha');
    }

    for (const sha of commitShas) {
      const treeDiff = await runGitRaw(bareDir, [
        'diff-tree',
        '--no-commit-id',
        '--name-only',
        '--no-renames',
        '--root',
        '-r',
        '-m',
        '-z',
        sha,
      ]);
      for (const p of parseNullDelimitedPaths(treeDiff.stdout)) {
        touchedPaths.add(normalizeRepoPath(p));
      }
    }

    const forbiddenPaths = Array.from(touchedPaths).filter((p) =>
      isForbiddenPath(p, input.allowWorkflowEdits),
    );
    if (forbiddenPaths.length > 0) {
      throw new ForbiddenPathModificationError(forbiddenPaths);
    }

    await runGit(
      bareDir,
      ['push', remoteUrl, `refs/opencdre-staging/attempt:${targetRef}`],
      authEnv,
    );

    return {
      attemptBranch,
      commitSha,
    };
  } finally {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
}
