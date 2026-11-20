import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ScopeContext } from '@opencdre/db';
import { createTestDb, type TestDb } from '@opencdre/db/testing';
import { jwtVerify, importSPKI } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ForbiddenPathModificationError,
  StaleLeaseError,
  createGitHubClient,
  getPrPreviewUrls,
  getPublishToken,
  getReadOnlyCloneToken,
  inspectAndPushBundle,
  isForbiddenPath,
  markPrReadyForReview,
  promoteAndOpenDraftPr,
  type GitHubClient,
} from '../src/index.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@opencdre.dev',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@opencdre.dev',
    },
  });
  return stdout.trim();
}

describe('@opencdre/github Fenced Publisher & Bundle Inspector', () => {
  const activeDbs: TestDb[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeDbs.length > 0) {
      const db = activeDbs.pop();
      if (db) {
        await db.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });

  async function seedTaskDb(leaseEpoch: number) {
    const db = await createTestDb({ migrate: true });
    activeDbs.push(db);

    const orgId = randomUUID();
    const squadId = randomUUID();
    const taskId = randomUUID();

    await db.adminPool.query('INSERT INTO orgs (id, name) VALUES ($1, $2)', [orgId, 'Acme']);
    await db.adminPool.query('INSERT INTO squads (id, org_id, name) VALUES ($1, $2, $3)', [
      squadId,
      orgId,
      'Web',
    ]);
    await db.adminPool.query(
      `INSERT INTO tasks (
         id, org_id, squad_id, skill_name, title, prompt, repo, base_branch, status, current_lease_epoch
       ) VALUES ($1, $2, $3, 'web-dev', 'Fix CTA', 'Update CTA button', 'acme/webapp', 'main', 'running', $4)`,
      [taskId, orgId, squadId, leaseEpoch],
    );

    const ctx: ScopeContext = {
      orgId,
      squadId,
      maxVisibility: 'internal',
    };

    return { db, orgId, squadId, taskId, ctx };
  }

  async function setupLocalGitRepoFixture(
    modifyFn: (workDir: string) => Promise<void>,
  ): Promise<{ bareRepoDir: string; baseSha: string; bundleBytes: Buffer }> {
    const root = await mkdtemp(join(tmpdir(), 'opencdre-gh-test-'));
    tempDirs.push(root);

    const bareRepoDir = join(root, 'origin.git');
    const seedDir = join(root, 'seed');
    const workDir = join(root, 'work');
    const bundlePath = join(root, 'attempt.bundle');

    await runGit(root, ['init', '--bare', '--initial-branch=main', bareRepoDir]);
    await runGit(root, ['clone', bareRepoDir, seedDir]);
    await writeFile(join(seedDir, 'README.md'), '# webapp\n', 'utf8');
    await mkdir(join(seedDir, 'src'), { recursive: true });
    await writeFile(join(seedDir, 'src', 'index.ts'), 'export const v = 1;\n', 'utf8');
    await runGit(seedDir, ['add', '-A']);
    await runGit(seedDir, ['commit', '-m', 'initial commit']);
    await runGit(seedDir, ['push', 'origin', 'HEAD:refs/heads/main']);
    const baseSha = await runGit(seedDir, ['rev-parse', 'HEAD']);

    await runGit(root, ['clone', bareRepoDir, workDir]);
    await runGit(workDir, ['checkout', baseSha]);
    await modifyFn(workDir);
    await runGit(workDir, ['bundle', 'create', bundlePath, `${baseSha}..HEAD`]);

    const { readFile } = await import('node:fs/promises');
    const bundleBytes = await readFile(bundlePath);

    return { bareRepoDir, baseSha, bundleBytes };
  }

  it('test_stale_lease_epoch_rejected_with_409', async () => {
    const { db, taskId, ctx } = await seedTaskDb(2);

    const mockGh: GitHubClient = {
      promoteBranch: vi.fn(async () => {}),
      findOpenPullRequest: vi.fn(async () => null),
      createPullRequest: vi.fn(async () => ({
        prNumber: 101,
        prUrl: 'https://github.com/acme/webapp/pull/101',
      })),
      updatePullRequest: vi.fn(async () => ({
        prNumber: 101,
        prUrl: 'https://github.com/acme/webapp/pull/101',
      })),
      listStatusesAndDeployments: vi.fn(async () => ({
        targetUrls: [],
        deploymentEnvironmentUrls: [],
      })),
      getPullRequestNodeId: vi.fn(async () => 'PR_node_101'),
      markPullRequestReadyForReview: vi.fn(async () => {}),
    };

    let caught: unknown;
    try {
      await promoteAndOpenDraftPr(db.appPool, ctx, mockGh, {
        taskId,
        leaseEpoch: 1,
        repo: 'acme/webapp',
        baseBranch: 'main',
        attemptBranch: `opencdre/${taskId}/attempt-1`,
        commitSha: 'a'.repeat(40),
        title: 'Fix CTA',
        body: 'Automated PR',
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(StaleLeaseError);
    expect((caught as StaleLeaseError).statusCode).toBe(409);
    expect((caught as StaleLeaseError).code).toBe('STALE_LEASE');

    expect(mockGh.promoteBranch).not.toHaveBeenCalled();
    expect(mockGh.findOpenPullRequest).not.toHaveBeenCalled();
    expect(mockGh.createPullRequest).not.toHaveBeenCalled();
    expect(mockGh.updatePullRequest).not.toHaveBeenCalled();

    // Verify matching epoch DOES succeed, promotes branch, opens Draft PR, and persists PR metadata
    const published = await promoteAndOpenDraftPr(db.appPool, ctx, mockGh, {
      taskId,
      leaseEpoch: 2,
      repo: 'acme/webapp',
      baseBranch: 'main',
      attemptBranch: `opencdre/${taskId}/attempt-2`,
      commitSha: 'b'.repeat(40),
      title: 'Fix CTA',
      body: 'Automated PR',
    });

    expect(published).toEqual({
      prNumber: 101,
      prUrl: 'https://github.com/acme/webapp/pull/101',
    });
    expect(mockGh.promoteBranch).toHaveBeenCalledWith({
      repo: 'acme/webapp',
      targetBranch: `opencdre/${taskId}`,
      commitSha: 'b'.repeat(40),
    });
    expect(mockGh.createPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: 'acme/webapp',
        head: `opencdre/${taskId}`,
        base: 'main',
        draft: true,
      }),
    );

    const taskCheck = await db.adminPool.query<{ pr_number: number; pr_url: string }>(
      'SELECT pr_number, pr_url FROM tasks WHERE id = $1',
      [taskId],
    );
    expect(taskCheck.rows[0]).toEqual({
      pr_number: 101,
      pr_url: 'https://github.com/acme/webapp/pull/101',
    });
  }, 15_000);

  it('test_bundle_publisher_rejects_unauthorized_workflow_edits', async () => {
    const { bareRepoDir, baseSha, bundleBytes } = await setupLocalGitRepoFixture(async (workDir) => {
      await mkdir(join(workDir, '.github', 'workflows'), { recursive: true });
      await writeFile(
        join(workDir, '.github', 'workflows', 'ci.yml'),
        'name: Pwn\non: [push]\njobs: {}\n',
        'utf8',
      );
      await runGit(workDir, ['add', '-A']);
      await runGit(workDir, ['commit', '-m', 'sneaky workflow edit']);
    });

    const taskId = 'task-wf-1';
    let caught: unknown;
    try {
      await inspectAndPushBundle({
        taskId,
        attemptNo: 1,
        repo: 'acme/webapp',
        baseSha,
        bundleBytes,
        allowWorkflowEdits: false,
        remoteUrl: bareRepoDir,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ForbiddenPathModificationError);
    expect((caught as ForbiddenPathModificationError).code).toBe('FORBIDDEN_PATH_MODIFICATION');
    expect((caught as ForbiddenPathModificationError).forbiddenPaths).toContain(
      '.github/workflows/ci.yml',
    );

    // Ensure nothing was pushed to bare remote
    const refsAfterReject = await runGit(bareRepoDir, ['for-each-ref', '--format=%(refname)']);
    expect(refsAfterReject.split(/\r?\n/)).toEqual(['refs/heads/main']);

    // Even if a second commit reverts the workflow edit, intermediate commit history is still caught
    const revertFixture = await setupLocalGitRepoFixture(async (workDir) => {
      await mkdir(join(workDir, '.github', 'workflows'), { recursive: true });
      await writeFile(join(workDir, '.github', 'workflows', 'deploy.yml'), 'bad: true\n', 'utf8');
      await runGit(workDir, ['add', '-A']);
      await runGit(workDir, ['commit', '-m', 'commit 1 adds workflow']);
      await rm(join(workDir, '.github', 'workflows', 'deploy.yml'));
      await writeFile(join(workDir, 'src', 'index.ts'), 'export const v = 2;\n', 'utf8');
      await runGit(workDir, ['add', '-A']);
      await runGit(workDir, ['commit', '-m', 'commit 2 reverts workflow']);
    });

    await expect(
      inspectAndPushBundle({
        taskId: 'task-wf-revert',
        attemptNo: 1,
        repo: 'acme/webapp',
        baseSha: revertFixture.baseSha,
        bundleBytes: revertFixture.bundleBytes,
        allowWorkflowEdits: false,
        remoteUrl: revertFixture.bareRepoDir,
      }),
    ).rejects.toThrow(ForbiddenPathModificationError);

    // Case-insensitive, backslash, and traversal path normalization checks
    expect(isForbiddenPath('.GitHub/Workflows/ci.yml', false)).toBe(true);
    expect(isForbiddenPath('.github\\workflows\\deploy.yml', false)).toBe(true);
    expect(isForbiddenPath('a/../.github/workflows/ci.yml', false)).toBe(true);
    expect(isForbiddenPath('.git/hooks/pre-push', true)).toBe(true);
    expect(isForbiddenPath('src/workflows/ci.yml', false)).toBe(false);

    // When allowWorkflowEdits === true, the bundle pushes strictly refs/heads/opencdre/<taskId>/attempt-<n>
    const allowed = await inspectAndPushBundle({
      taskId,
      attemptNo: 1,
      repo: 'acme/webapp',
      baseSha,
      bundleBytes,
      allowWorkflowEdits: true,
      remoteUrl: bareRepoDir,
    });

    expect(allowed.attemptBranch).toBe(`opencdre/${taskId}/attempt-1`);
    expect(allowed.commitSha).toMatch(/^[0-9a-f]{40}$/);

    const refsAfterAllow = await runGit(bareRepoDir, ['for-each-ref', '--format=%(refname)']);
    expect(refsAfterAllow.split(/\r?\n/).sort()).toEqual([
      'refs/heads/main',
      `refs/heads/opencdre/${taskId}/attempt-1`,
    ]);
    // main was NOT modified
    const mainSha = await runGit(bareRepoDir, ['rev-parse', 'refs/heads/main']);
    expect(mainSha).toBe(baseSha);
  }, 15_000);

  it('test_approve_flips_draft_to_ready_and_never_merges', async () => {
    const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? init.body : undefined;
      fetchCalls.push({ url, method, body });

      if (url.endsWith('/repos/acme/webapp/pulls/42') && method === 'GET') {
        return new Response(JSON.stringify({ id: 42, node_id: 'PR_kwDO_42', draft: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.endsWith('/graphql') && method === 'POST') {
        return new Response(
          JSON.stringify({
            data: {
              markPullRequestReadyForReview: {
                pullRequest: { id: 'PR_kwDO_42', isDraft: false },
              },
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }

      return new Response('Not Found', { status: 404 });
    };

    const gh = createGitHubClient({
      token: 'ghs_publish_secret',
      fetchImpl: fetchMock,
    });

    await markPrReadyForReview(gh, { repo: 'acme/webapp', prNumber: 42 });

    expect(fetchCalls.length).toBe(2);
    expect(fetchCalls[0]?.url).toBe('https://api.github.com/repos/acme/webapp/pulls/42');
    expect(fetchCalls[1]?.url).toBe('https://api.github.com/graphql');
    expect(fetchCalls[1]?.body).toContain('markPullRequestReadyForReview');
    expect(fetchCalls[1]?.body).toContain('PR_kwDO_42');
    for (const call of fetchCalls) {
      expect(call.url).not.toMatch(/\/merge$/);
      expect(call.body ?? '').not.toMatch(/mergePullRequest/);
    }
  });

  it('test_github_app_auth_separates_read_only_clone_and_publish_permissions', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    const requests: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requests.push({ url, auth: headers.get('authorization'), body });

      return new Response(
        JSON.stringify({
          token: body['permissions'] && (body['permissions'] as Record<string, string>)['contents'] === 'write'
            ? 'ghs_write_token'
            : 'ghs_readonly_token',
          expires_at: '2026-11-21T03:00:00Z',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    };

    const config = {
      appId: '123456',
      installationId: '7890',
      privateKeyPem: privateKey,
      fetchImpl: fetchMock,
    };

    const readOnly = await getReadOnlyCloneToken(config, 'acme/webapp');
    expect(readOnly).toEqual({ token: 'ghs_readonly_token', expiresAt: '2026-11-21T03:00:00Z' });
    expect(requests[0]?.body).toEqual({
      repositories: ['webapp'],
      permissions: { contents: 'read' },
    });

    const jwtToken = requests[0]?.auth?.replace(/^Bearer\s+/, '') ?? '';
    const spki = await importSPKI(publicKey, 'RS256');
    const verified = await jwtVerify(jwtToken, spki, { algorithms: ['RS256'] });
    expect(verified.payload.iss).toBe('123456');

    const publish = await getPublishToken(config, 'acme/webapp');
    expect(publish).toEqual({ token: 'ghs_write_token', expiresAt: '2026-11-21T03:00:00Z' });
    expect(requests[1]?.body).toEqual({
      repositories: ['webapp'],
      permissions: {
        contents: 'write',
        pull_requests: 'write',
        statuses: 'read',
        deployments: 'read',
      },
    });
  });

  it('test_get_pr_preview_urls_collects_and_deduplicates_preview_links', async () => {
    const fetchMock: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/commits/deadbeef/status')) {
        return new Response(
          JSON.stringify({
            statuses: [
              { context: 'vercel', state: 'success', target_url: 'https://preview-1.vercel.app' },
              { context: 'ci/tests', state: 'success', target_url: '' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/deployments?sha=deadbeef')) {
        return new Response(JSON.stringify([{ id: 501 }, { id: 502 }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/deployments/501/statuses')) {
        return new Response(
          JSON.stringify([
            { state: 'success', environment_url: 'https://preview-1.vercel.app' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/deployments/502/statuses')) {
        return new Response(
          JSON.stringify([
            { state: 'success', environment_url: 'https://deploy-preview-42--acme.netlify.app' },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const gh = createGitHubClient({ token: 'ghs_token', fetchImpl: fetchMock });
    const urls = await getPrPreviewUrls(gh, { repo: 'acme/webapp', sha: 'deadbeef' });

    expect(urls).toEqual([
      'https://preview-1.vercel.app',
      'https://deploy-preview-42--acme.netlify.app',
    ]);
  });

  it('test_bundle_publisher_rejects_sub_dot_git_and_workflow_rename', async () => {
    expect(isForbiddenPath('sub/.git', true)).toBe(true);
    expect(isForbiddenPath('a/b/.git', false)).toBe(true);

    const root = await mkdtemp(join(tmpdir(), 'opencdre-gh-rename-'));
    tempDirs.push(root);

    const bareRepoDir = join(root, 'origin.git');
    const seedDir = join(root, 'seed');
    const workDir = join(root, 'work');
    const bundlePath = join(root, 'rename.bundle');

    await runGit(root, ['init', '--bare', '--initial-branch=main', bareRepoDir]);
    await runGit(root, ['clone', bareRepoDir, seedDir]);
    await mkdir(join(seedDir, '.github', 'workflows'), { recursive: true });
    await writeFile(
      join(seedDir, '.github', 'workflows', 'ci.yml'),
      'name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n',
      'utf8',
    );
    await runGit(seedDir, ['add', '-A']);
    await runGit(seedDir, ['commit', '-m', 'seed workflow']);
    await runGit(seedDir, ['push', 'origin', 'HEAD:refs/heads/main']);
    const baseSha = await runGit(seedDir, ['rev-parse', 'HEAD']);

    await runGit(root, ['clone', bareRepoDir, workDir]);
    await runGit(workDir, ['checkout', baseSha]);
    await mkdir(join(workDir, 'docs'), { recursive: true });
    await runGit(workDir, ['mv', '.github/workflows/ci.yml', 'docs/ci.yml']);
    await runGit(workDir, ['commit', '-m', 'rename workflow out of .github/workflows']);
    await runGit(workDir, ['bundle', 'create', bundlePath, `${baseSha}..HEAD`]);

    const { readFile } = await import('node:fs/promises');
    const bundleBytes = await readFile(bundlePath);

    let caught: unknown;
    try {
      await inspectAndPushBundle({
        taskId: 'task-wf-rename',
        attemptNo: 1,
        repo: 'acme/webapp',
        baseSha,
        bundleBytes,
        allowWorkflowEdits: false,
        remoteUrl: bareRepoDir,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ForbiddenPathModificationError);
    expect((caught as ForbiddenPathModificationError).forbiddenPaths).toContain(
      '.github/workflows/ci.yml',
    );

    const refsAfterReject = await runGit(bareRepoDir, ['for-each-ref', '--format=%(refname)']);
    expect(refsAfterReject.split(/\r?\n/)).toEqual(['refs/heads/main']);
  }, 15_000);

  it('Important #2: promoteAndOpenDraftPr rejects cancelled, completing, or completed tasks with StaleLeaseError', async () => {
    const { db, taskId, ctx } = await seedTaskDb(1);

    for (const blockedStatus of ['cancelled', 'completing', 'completed'] as const) {
      await db.adminPool.query('UPDATE tasks SET status = $2 WHERE id = $1', [
        taskId,
        blockedStatus,
      ]);

      const mockGh: GitHubClient = {
        promoteBranch: vi.fn(async () => {}),
        findOpenPullRequest: vi.fn(async () => null),
        createPullRequest: vi.fn(async () => ({
          prNumber: 1,
          prUrl: 'https://github.com/acme/webapp/pull/1',
        })),
        updatePullRequest: vi.fn(async () => ({
          prNumber: 1,
          prUrl: 'https://github.com/acme/webapp/pull/1',
        })),
        listStatusesAndDeployments: vi.fn(async () => ({
          targetUrls: [],
          deploymentEnvironmentUrls: [],
        })),
        getPullRequestNodeId: vi.fn(async () => 'PR_node_1'),
        markPullRequestReadyForReview: vi.fn(async () => {}),
      };

      await expect(
        promoteAndOpenDraftPr(db.appPool, ctx, mockGh, {
          taskId,
          leaseEpoch: 1,
          repo: 'acme/webapp',
          baseBranch: 'main',
          attemptBranch: `opencdre/${taskId}/attempt-1`,
          commitSha: 'a'.repeat(40),
          title: 'Fix CTA',
          body: 'PR body',
        }),
      ).rejects.toBeInstanceOf(StaleLeaseError);
      expect(mockGh.promoteBranch).not.toHaveBeenCalled();
    }
  }, 15_000);

  it('Important #10: GitHub REST/GraphQL and App auth fetches attach AbortSignal and abort hung requests', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const hangingFetch: typeof fetch = (_input, init) => {
      signals.push(init?.signal ?? undefined);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason ?? new Error('Aborted')),
          { once: true },
        );
      });
    };

    const gh = createGitHubClient({
      token: 'ghs_timeout_test',
      fetchImpl: hangingFetch,
      requestTimeoutMs: 25,
    });

    await expect(
      gh.promoteBranch({
        repo: 'acme/webapp',
        targetBranch: 'opencdre/t1',
        commitSha: 'a'.repeat(40),
      }),
    ).rejects.toThrow();
    expect(signals[0]).toBeInstanceOf(AbortSignal);

    await expect(
      gh.findOpenPullRequest({
        repo: 'acme/webapp',
        headBranch: 'opencdre/t1',
        baseBranch: 'main',
      }),
    ).rejects.toThrow();
    expect(signals[1]).toBeInstanceOf(AbortSignal);

    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    await expect(
      getPublishToken(
        {
          appId: '123456',
          installationId: '7890',
          privateKeyPem: privateKey,
          fetchImpl: hangingFetch,
          requestTimeoutMs: 25,
        },
        'acme/webapp',
      ),
    ).rejects.toThrow();
    expect(signals[2]).toBeInstanceOf(AbortSignal);
  });
});
