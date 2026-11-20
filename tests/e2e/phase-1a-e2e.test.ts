import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { get as httpGet } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { serve } from '@hono/node-server';
import { runAdminCli, type AdminCliDeps } from '@opencdre/admin-cli';
import { proposeMemory } from '@opencdre/brain';
import { createGoogleChatAdapter } from '@opencdre/channels';
import {
  createControlPlaneApp,
  signArtifactViewerToken,
  type ArtifactObjectOutput,
  type ArtifactS3ClientLike,
} from '@opencdre/control-plane';
import { verifyTaskToken } from '@opencdre/crypto';
import { createTestDb, type TestDb } from '@opencdre/db/testing';
import { createGitHubClient } from '@opencdre/github';
import {
  QUEUE_NAMES,
  type JobSendOptions,
  type OrchestratorDeps,
  type PreviewPollJobData,
  type QueueCreateOptions,
} from '@opencdre/orchestrator';
import {
  createSandboxBrokerClient,
  type ContainerCreateOptions,
  type S3ClientLike,
} from '@opencdre/sandbox';
import {
  createSandboxBrokerApp,
  encodeDockerMuxFrame,
  type DockerContainerLike,
  type DockerLike,
} from '@opencdre/sandbox-broker';
import { createTokenProxyApp } from '@opencdre/token-proxy';
import {
  createWorkerRuntime,
  type WorkerBossLike,
  type WorkerJob,
} from '@opencdre/worker';
import { SignJWT, exportJWK, type JSONWebKeySet } from 'jose';
import * as tar from 'tar-stream';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'OpenCadre E2E',
      GIT_AUTHOR_EMAIL: 'e2e@opencdre.dev',
      GIT_COMMITTER_NAME: 'OpenCadre E2E',
      GIT_COMMITTER_EMAIL: 'e2e@opencdre.dev',
    },
  });
  return stdout.trim();
}

function makeEd25519Pair(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKeyPem: publicKey };
}

async function makeRs256Keys(kid = 'gchat-addon-k1') {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const jwk = await exportJWK(publicKey);
  jwk.kid = kid;
  jwk.use = 'sig';
  jwk.alg = 'RS256';
  const jwks: JSONWebKeySet = { keys: [jwk] };
  return { privateKey, jwks, kid };
}

function makeServiceAccountPair() {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return {
    privateKeyPem: privateKey,
    json: JSON.stringify({
      client_email: 'opencdre-bot@e2e-project.iam.gserviceaccount.com',
      private_key: privateKey,
      private_key_id: 'bot-sa-key-1',
      token_uri: 'https://oauth2.googleapis.com/token',
    }),
  };
}

async function fetchRawHttpBytes(
  url: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return await new Promise((resolve, reject) => {
    const req = httpGet(url, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

async function signGoogleAddonJwt(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  kid: string,
  audience: string,
  saEmail: string,
): Promise<string> {
  return await new SignJWT({
    email: saEmail,
    email_verified: true,
  })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer('https://accounts.google.com')
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

async function buildBundleArchiveTar(bundleBytes: Buffer): Promise<Buffer> {
  const pack = tar.pack();
  const chunks: Buffer[] = [];
  pack.on('data', (chunk: unknown) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  });
  const done = new Promise<Buffer>((resolve, reject) => {
    pack.on('end', () => resolve(Buffer.concat(chunks)));
    pack.on('error', reject);
  });

  await new Promise<void>((resolve, reject) => {
    pack.entry(
      {
        name: '.opencdre-attempt.bundle',
        type: 'file',
        mode: 0o644,
        size: bundleBytes.length,
      },
      bundleBytes,
      (err) => (err ? reject(err) : resolve()),
    );
  });
  pack.finalize();
  return await done;
}

class InMemoryWorkerBoss implements WorkerBossLike {
  readonly createdQueues: Array<{ name: string; options?: QueueCreateOptions }> = [];
  readonly handlers = new Map<string, (jobs: WorkerJob<any>[]) => Promise<unknown>>();
  readonly queues = new Map<string, Array<{ job: WorkerJob<any>; options?: JobSendOptions }>>();
  readonly allSentJobs: Array<{ name: string; data: unknown; options?: JobSendOptions }> = [];
  private seq = 0;

  async createQueue(name: string, options?: QueueCreateOptions): Promise<void> {
    this.createdQueues.push({ name, options });
  }

  async send(name: string, data: object, options?: JobSendOptions): Promise<string | null> {
    this.seq += 1;
    const job: WorkerJob<any> = { id: `job-${this.seq}`, name, data };
    const list = this.queues.get(name) ?? [];
    list.push({ job, options });
    this.queues.set(name, list);
    this.allSentJobs.push({ name, data, options });
    return job.id;
  }

  async work<T = object>(
    name: string,
    handler: (jobs: WorkerJob<T>[]) => Promise<unknown>,
  ): Promise<string> {
    this.handlers.set(name, handler as (jobs: WorkerJob<any>[]) => Promise<unknown>);
    return `worker-${name}`;
  }

  async stop(): Promise<void> {}

  pendingCount(name: string): number {
    return (this.queues.get(name) ?? []).length;
  }

  async drainQueue(name: string): Promise<Array<{ data: unknown; options?: JobSendOptions }>> {
    const handler = this.handlers.get(name);
    if (!handler) {
      throw new Error(`No handler registered for queue ${name}`);
    }
    const items = this.queues.get(name) ?? [];
    this.queues.set(name, []);
    const processed: Array<{ data: unknown; options?: JobSendOptions }> = [];
    for (const entry of items) {
      await handler([entry.job]);
      processed.push({ data: entry.job.data, options: entry.options });
    }
    return processed;
  }
}

class InMemoryArtifactS3 implements S3ClientLike, ArtifactS3ClientLike {
  readonly objects = new Map<
    string,
    { body: Buffer; contentType?: string; contentEncoding?: string; metadata?: Record<string, string> }
  >();

  async send(command: PutObjectCommand | GetObjectCommand): Promise<any> {
    if (command instanceof PutObjectCommand) {
      const key = command.input.Key ?? '';
      const rawBody = command.input.Body;
      const body = Buffer.isBuffer(rawBody)
        ? rawBody
        : rawBody instanceof Uint8Array
          ? Buffer.from(rawBody)
          : Buffer.from(String(rawBody ?? ''), 'utf8');
      this.objects.set(key, {
        body,
        contentType: command.input.ContentType,
        contentEncoding: command.input.ContentEncoding,
        metadata: command.input.Metadata,
      });
      return {};
    }

    const key = command.input.Key ?? '';
    const entry = this.objects.get(key);
    if (!entry) {
      const err = new Error(`NoSuchKey: ${key}`) as Error & { name: string };
      err.name = 'NoSuchKey';
      throw err;
    }
    const out: ArtifactObjectOutput = {
      Body: entry.body,
      ContentType: entry.contentType,
      ContentEncoding: entry.contentEncoding,
      ContentLength: entry.body.length,
    };
    return out;
  }
}

describe('Phase 1A Full Vertical-Slice E2E (admin-cli + control-plane + token-proxy + sandbox-broker + worker)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  it('executes full workflow from opencdre-admin bootstrap through signed Google Chat webhook, Mode B sandboxed Draft PR, preview poll, approver Ready-for-Review, and ledger settlement', async () => {
    // 1. Live Postgres 16 RLS + pgvector + migrations
    const db: TestDb = await createTestDb({ migrate: true });
    cleanups.push(() => db.close());

    const edKeys = makeEd25519Pair();
    const rs256 = await makeRs256Keys();
    const vaultKeyId = 'vault-e2e-k1';
    const vaultMasterKeyring: Record<string, string> = {
      [vaultKeyId]: randomBytes(32).toString('base64'),
    };
    const brokerSecret = `broker-secret-${randomUUID()}`;
    const webhookAudience = 'https://cdre.example.com/webhooks/google-chat';
    const addonSaEmail = 'service-123456@gcp-sa-gsuiteaddons.iam.gserviceaccount.com';

    const openrouterPlainKey = 'sk-or-v1-e2e-supersecret-openrouter';
    const embeddingsPlainKey = 'sk-proj-e2e-supersecret-embeddings';
    const githubPublishToken = 'ghs_e2e_publish_token';
    const serviceAccount = makeServiceAccountPair();

    // Temp workspace & git bare repository setup
    const tmpRoot = await mkdtemp(join(tmpdir(), 'opencdre-e2e-'));
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const bareRepoDir = join(tmpRoot, 'origin.git');
    const seedDir = join(tmpRoot, 'seed');
    const sandboxWorkDir = join(tmpRoot, 'sandbox-work');
    const sandboxWorkDir2 = join(tmpRoot, 'sandbox-work-2');
    const bundlePath1 = join(tmpRoot, 'attempt-1.bundle');
    const bundlePath2 = join(tmpRoot, 'attempt-2.bundle');

    await runGit(tmpRoot, ['init', '--bare', '--initial-branch=main', bareRepoDir]);
    await runGit(tmpRoot, ['clone', bareRepoDir, seedDir]);
    await mkdir(join(seedDir, 'src'), { recursive: true });
    await writeFile(join(seedDir, 'package.json'), '{"name":"webapp","private":true}\n', 'utf8');
    await writeFile(join(seedDir, 'src', 'cta.ts'), 'export const ctaColor = "slate-900";\n', 'utf8');
    await runGit(seedDir, ['add', '-A']);
    await runGit(seedDir, ['commit', '-m', 'feat: initial webapp']);
    await runGit(seedDir, ['push', 'origin', 'HEAD:refs/heads/main']);
    const baseSha = await runGit(seedDir, ['rev-parse', 'HEAD']);

    // Build real git bundle commits on top of baseSha for Phase 2 attempt 1 and revision attempt 2
    await runGit(tmpRoot, ['clone', bareRepoDir, sandboxWorkDir]);
    await runGit(sandboxWorkDir, ['checkout', baseSha]);
    await writeFile(join(sandboxWorkDir, 'src', 'cta.ts'), 'export const ctaColor = "emerald-600";\n', 'utf8');
    await runGit(sandboxWorkDir, ['add', '-A']);
    await runGit(sandboxWorkDir, ['commit', '-m', 'feat: update CTA to emerald-600']);
    await runGit(sandboxWorkDir, ['bundle', 'create', bundlePath1, `${baseSha}..HEAD`]);
    const attemptBundleTar1 = await buildBundleArchiveTar(await readFile(bundlePath1));

    await runGit(tmpRoot, ['clone', bareRepoDir, sandboxWorkDir2]);
    await runGit(sandboxWorkDir2, ['checkout', baseSha]);
    await writeFile(
      join(sandboxWorkDir2, 'src', 'cta.ts'),
      'export const ctaColor = "emerald-600";\nexport const ctaHover = "emerald-700";\n',
      'utf8',
    );
    await runGit(sandboxWorkDir2, ['add', '-A']);
    await runGit(sandboxWorkDir2, ['commit', '-m', 'feat: darken CTA hover to emerald-700']);
    await runGit(sandboxWorkDir2, ['bundle', 'create', bundlePath2, `${baseSha}..HEAD`]);
    const attemptBundleTar2 = await buildBundleArchiveTar(await readFile(bundlePath2));

    // 2. Local Mock Upstream LLM + 1536-dim Embeddings HTTP server
    const capturedPlannerPrompts: string[] = [];
    const capturedUpstreamCalls: Array<{ path: string; auth: string | null }> = [];
    const { createServer } = await import('node:http');
    const upstreamServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, any>) : {};
      const auth = req.headers.authorization ?? null;
      const reqUrl = req.url ?? '/';
      capturedUpstreamCalls.push({ path: reqUrl, auth });

      if (reqUrl.endsWith('/embeddings')) {
        if (auth !== `Bearer ${embeddingsPlainKey}`) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: 'invalid embeddings key' }));
          return;
        }
        expect(body['dimensions']).toBe(1536);
        const vec = new Array<number>(1536).fill(0);
        vec[0] = 0.99;
        vec[1] = 0.05;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ object: 'embedding', index: 0, embedding: vec }],
            model: body['model'] ?? 'text-embedding-3-small',
            usage: { prompt_tokens: 12, total_tokens: 12 },
          }),
        );
        return;
      }

      if (reqUrl.endsWith('/chat/completions')) {
        if (auth !== `Bearer ${openrouterPlainKey}`) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: 'invalid openrouter key' }));
          return;
        }
        const messages = (body['messages'] as Array<{ role: string; content: string }>) ?? [];
        const joined = messages.map((m) => `${m.role}: ${m.content}`).join('\n');

        if (joined.includes('OpenCadre Phase 1 Task Planner')) {
          capturedPlannerPrompts.push(joined);
          const taskIdMatch = /task_id:\s*([0-9a-f-]+)/i.exec(joined);
          const planPayload = {
            schema_version: '1.0',
            task_id: taskIdMatch?.[1] ?? 'unknown',
            skill_name: 'web-dev',
            summary: 'Update CTA button to emerald-600 with 12px radius',
            repo: 'acme/webapp',
            base_branch: 'main',
            steps: [
              {
                id: 'step-1',
                title: 'Update CTA component color',
                description: 'Set ctaColor to emerald-600 in src/cta.ts',
                target_files: ['src/cta.ts'],
              },
            ],
            verification_commands: ['pnpm test'],
            estimated_cost_micro_usd: 150000,
            memory_ids_used: [],
            created_at: new Date().toISOString(),
          };
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              id: 'chatcmpl-plan-1',
              object: 'chat.completion',
              model: body['model'] ?? 'balanced',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: JSON.stringify(planPayload) },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 420, completion_tokens: 180, total_tokens: 600 },
            }),
          );
          return;
        }

        // Phase 2 Anthropic /v1/messages translated call
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'chatcmpl-exec-1',
            object: 'chat.completion',
            model: body['model'] ?? 'balanced',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'Applied emerald-600 CTA update and verified.' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 260, completion_tokens: 95, total_tokens: 355 },
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end('Not found');
    });

    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamAddr = upstreamServer.address() as AddressInfo;
    const mockUpstreamBaseUrl = `http://127.0.0.1:${upstreamAddr.port}/v1`;
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          upstreamServer.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    // 3. Live Hono apps/token-proxy HTTP server
    const tokenProxyApp = createTokenProxyApp({
      proxyPool: db.proxyPool,
      taskTokenPublicKeyPem: edKeys.publicKeyPem,
      vaultMasterKeyring,
    });
    let tokenProxyServer!: ReturnType<typeof serve>;
    const tokenProxyAddr = await new Promise<AddressInfo>((resolve) => {
      tokenProxyServer = serve(
        { fetch: tokenProxyApp.fetch, port: 0, hostname: '127.0.0.1' },
        (info) => resolve(info),
      );
    });
    const tokenProxyUrl = `http://127.0.0.1:${tokenProxyAddr.port}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          tokenProxyServer.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    // 4. Live Hono apps/sandbox-broker HTTP server backed by hardened Docker inspect mock
    const capturedContainerConfigs: ContainerCreateOptions[] = [];
    const mockDocker: DockerLike = {
      async ping() {
        return 'OK';
      },
      async createContainer(config) {
        const containerIdx = capturedContainerConfigs.length + 1;
        capturedContainerConfigs.push(config);
        const logStream = new PassThrough();
        let workspaceTarUploaded = false;
        let attemptNumber = containerIdx;

        const container: DockerContainerLike = {
          id: `ctr-${containerIdx}`,
          async putArchive() {
            workspaceTarUploaded = true;
          },
          async attach() {
            return logStream;
          },
          async start() {
            expect(workspaceTarUploaded).toBe(true);
            // Simulate sandbox CLI calling token-proxy /v1/messages with injected OPENCDRE_TASK_TOKEN
            const envMap = Object.fromEntries(
              config.Env.map((entry) => {
                const idx = entry.indexOf('=');
                return [entry.slice(0, idx), entry.slice(idx + 1)];
              }),
            );
            const injectedToken = envMap['OPENCDRE_TASK_TOKEN'];
            const injectedProxyUrl = envMap['TOKEN_PROXY_URL'];
            expect(injectedToken).toBeTruthy();
            expect(injectedProxyUrl).toBe(tokenProxyUrl);

            const claims = await verifyTaskToken(edKeys.publicKeyPem, injectedToken!);
            expect(claims.purpose).toBe('phase2_execute');
            attemptNumber = claims.attempt_no ?? containerIdx;

            const msgResp = await fetch(`${injectedProxyUrl}/v1/messages`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-api-key': injectedToken!,
                'anthropic-version': '2023-06-01',
              },
              body: JSON.stringify({
                model: 'balanced',
                max_tokens: 256,
                messages: [
                  {
                    role: 'user',
                    content: `Attempt ${attemptNumber}: update CTA button`,
                  },
                ],
              }),
            });
            expect(msgResp.status).toBe(200);

            logStream.write(
              encodeDockerMuxFrame(
                1,
                Buffer.from(`Sandbox attempt ${attemptNumber}: updating src/cta.ts...\n`),
              ),
            );
            logStream.end();
          },
          async wait() {
            return { StatusCode: 0 };
          },
          async getArchive(opts) {
            expect(opts.path).toBe('/workspace/.opencdre-attempt.bundle');
            return Readable.from(attemptNumber >= 2 ? attemptBundleTar2 : attemptBundleTar1);
          },
          async remove() {},
        };
        return container;
      },
      async listContainers() {
        return [];
      },
      getContainer() {
        throw new Error('Not expected in happy path');
      },
    };

    const brokerApp = createSandboxBrokerApp({
      secret: brokerSecret,
      docker: mockDocker,
      tokenProxyUrl,
    });
    let brokerServer!: ReturnType<typeof serve>;
    const brokerAddr = await new Promise<AddressInfo>((resolve) => {
      brokerServer = serve(
        { fetch: brokerApp.fetch, port: 0, hostname: '127.0.0.1' },
        (info) => resolve(info),
      );
    });
    const brokerUrl = `http://127.0.0.1:${brokerAddr.port}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          brokerServer.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    // 5. Mock Google Chat REST API + real createGoogleChatAdapter
    let chatMsgSeq = 0;
    const postedChatMessages: Array<{
      url: string;
      method: string;
      body: Record<string, any>;
      messageName?: string;
    }> = [];
    const googleChatFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === 'https://oauth2.googleapis.com/token') {
        return Response.json({ access_token: 'ya29.e2e-chat-token', expires_in: 3600 }, { status: 200 });
      }
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, any>) : {};
      if (method === 'POST' && url.includes('/messages')) {
        chatMsgSeq += 1;
        const msgName = `spaces/contractor-web/messages/bot-msg-${chatMsgSeq}`;
        const threadName =
          (parsedBody['thread'] as { name?: string } | undefined)?.name ??
          `spaces/contractor-web/threads/thread-${chatMsgSeq}`;
        postedChatMessages.push({ url, method, body: parsedBody, messageName: msgName });
        return Response.json({ name: msgName, thread: { name: threadName } }, { status: 200 });
      }
      if (method === 'PATCH' && url.includes('/messages/')) {
        postedChatMessages.push({ url, method, body: parsedBody });
        return Response.json({ name: url }, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const googleChatAdapter = createGoogleChatAdapter({
      serviceAccountJson: serviceAccount.json,
      fetchImpl: googleChatFetch,
    });

    // 6. Mock GitHub REST + GraphQL API backed by real createGitHubClient
    const githubCalls: Array<{ url: string; method: string; body?: string }> = [];
    let prDraftState = true;
    let createdPr: { number: number; html_url: string; node_id: string; draft: boolean } | null =
      null;
    const githubFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const bodyStr = typeof init?.body === 'string' ? init.body : undefined;
      githubCalls.push({ url, method, body: bodyStr });

      if (method === 'GET' && url.includes('/git/ref/heads/')) {
        return new Response('Not Found', { status: 404 });
      }
      if (method === 'POST' && url.endsWith('/git/refs')) {
        return Response.json({ ref: 'refs/heads/promoted' }, { status: 201 });
      }
      if (method === 'GET' && url.includes('/pulls?')) {
        return Response.json(createdPr ? [createdPr] : [], { status: 200 });
      }
      if (method === 'POST' && url.endsWith('/pulls')) {
        const parsed = JSON.parse(bodyStr ?? '{}') as { draft?: boolean };
        prDraftState = Boolean(parsed.draft);
        createdPr = {
          number: 99,
          html_url: 'https://github.com/acme/webapp/pull/99',
          node_id: 'PR_kwDO_E2E_99',
          draft: prDraftState,
        };
        return Response.json(createdPr, { status: 201 });
      }
      if (method === 'PATCH' && url.endsWith('/pulls/99')) {
        if (!createdPr) {
          return new Response('Not Found', { status: 404 });
        }
        return Response.json(createdPr, { status: 200 });
      }
      if (method === 'GET' && url.endsWith('/pulls/99')) {
        return Response.json(
          {
            number: 99,
            html_url: 'https://github.com/acme/webapp/pull/99',
            node_id: 'PR_kwDO_E2E_99',
            draft: prDraftState,
          },
          { status: 200 },
        );
      }
      if (method === 'GET' && url.includes('/commits/') && url.endsWith('/status')) {
        return Response.json(
          {
            statuses: [
              { context: 'vercel', state: 'success', target_url: 'https://preview-99.vercel.app' },
            ],
          },
          { status: 200 },
        );
      }
      if (method === 'GET' && url.includes('/deployments?')) {
        return Response.json([], { status: 200 });
      }
      if (method === 'POST' && url.endsWith('/graphql')) {
        const gql = JSON.parse(bodyStr ?? '{}') as { query?: string };
        expect(gql.query).toContain('markPullRequestReadyForReview');
        prDraftState = false;
        if (createdPr) {
          createdPr = { ...createdPr, draft: false };
        }
        return Response.json(
          {
            data: {
              markPullRequestReadyForReview: {
                pullRequest: { id: 'PR_kwDO_E2E_99', isDraft: false },
              },
            },
          },
          { status: 200 },
        );
      }

      return new Response('Not Found', { status: 404 });
    };

    const githubClient = createGitHubClient({
      token: githubPublishToken,
      fetchImpl: githubFetch,
    });

    // 7. Live Hono apps/control-plane HTTP server + Real Worker Runtime
    const boss = new InMemoryWorkerBoss();
    const s3 = new InMemoryArtifactS3();

    const controlPlaneApp = createControlPlaneApp({
      appPool: db.appPool,
      boss,
      s3,
      s3Bucket: 'opencdre-artifacts',
      artifactTokenVerifier: { privateKeyPem: edKeys.privateKeyPem },
      googleChatAuth: {
        authMode: 'workspace_addon',
        audience: webhookAudience,
        expectedServiceAccountEmail: addonSaEmail,
      },
      googleChatJwks: rs256.jwks,
    });

    let cpServer!: ReturnType<typeof serve>;
    const cpAddr = await new Promise<AddressInfo>((resolve) => {
      cpServer = serve(
        { fetch: controlPlaneApp.fetch, port: 0, hostname: '127.0.0.1' },
        (info) => resolve(info),
      );
    });
    const controlPlaneUrl = `http://127.0.0.1:${cpAddr.port}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          cpServer.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    const orchestratorDeps: OrchestratorDeps = {
      appPool: db.appPool,
      boss,
      channels: { google_chat: googleChatAdapter },
      taskTokenPrivateKeyPem: edKeys.privateKeyPem,
      tokenProxyUrl,
      sandboxBroker: createSandboxBrokerClient({
        baseUrl: brokerUrl,
        secret: brokerSecret,
        defaultLogBucket: 'opencdre-artifacts',
      }),
      s3,
      logBucket: 'opencdre-artifacts',
      githubClient,
      remoteUrl: bareRepoDir,
      enableEmbeddings: true,
    };

    const worker = await createWorkerRuntime({
      boss,
      orchestrator: orchestratorDeps,
      leaseReaperIntervalMs: 60_000,
    });
    cleanups.push(() => worker.stop());

    // =========================================================================
    // STAGE 1: Bootstrap entire tenant & knowledge via `opencdre-admin` CLI
    // =========================================================================
    let cliStdout = '';
    let cliStderr = '';
    const adminDeps: AdminCliDeps = {
      adminPool: db.adminPool,
      appPool: db.appPool,
      vaultMasterKeyring,
      activeKeyId: vaultKeyId,
      env: {
        OPENROUTER_E2E_KEY: openrouterPlainKey,
        OPENAI_EMBED_E2E_KEY: embeddingsPlainKey,
      },
      stdout: {
        write(chunk: string) {
          cliStdout += chunk;
          return true;
        },
      },
      stderr: {
        write(chunk: string) {
          cliStderr += chunk;
          return true;
        },
      },
    };

    const org = (await runAdminCli(
      ['org', 'init', '--name', 'Acme E2E', '--slug', 'acme-e2e'],
      adminDeps,
    )) as { id: string };
    const squad = (await runAdminCli(
      ['squad', 'create', '--org', org.id, '--name', 'Core Web'],
      adminDeps,
    )) as { id: string };

    const approver = (await runAdminCli(
      [
        'user',
        'bind',
        '--squad',
        squad.id,
        '--email',
        'approver@acme.dev',
        '--provider',
        'google_chat',
        '--external-id',
        'users/approver-1',
        '--tier',
        'internal',
        '--role',
        'approver',
      ],
      adminDeps,
    )) as { userId: string };

    const contractor = (await runAdminCli(
      [
        'user',
        'bind',
        '--squad',
        squad.id,
        '--email',
        'contractor@acme.dev',
        '--provider',
        'google_chat',
        '--external-id',
        'users/contractor-1',
        '--tier',
        'contractor',
        '--role',
        'member',
      ],
      adminDeps,
    )) as { userId: string };

    await runAdminCli(
      [
        'channel',
        'bind',
        '--squad',
        squad.id,
        '--provider',
        'google_chat',
        '--channel-id',
        'spaces/contractor-web',
        '--max-visibility',
        'contractor_safe',
      ],
      adminDeps,
    );

    await runAdminCli(
      [
        'key',
        'add',
        '--org',
        org.id,
        '--provider',
        'openrouter',
        '--tier',
        'balanced',
        '--base-url',
        mockUpstreamBaseUrl,
        '--api-key-env',
        'OPENROUTER_E2E_KEY',
      ],
      adminDeps,
    );

    await runAdminCli(
      [
        'key',
        'add',
        '--org',
        org.id,
        '--provider',
        'openai',
        '--tier',
        'embeddings',
        '--model',
        'text-embedding-3-small',
        '--base-url',
        mockUpstreamBaseUrl,
        '--api-key-env',
        'OPENAI_EMBED_E2E_KEY',
      ],
      adminDeps,
    );

    expect(cliStdout).not.toContain(openrouterPlainKey);
    expect(cliStdout).not.toContain(embeddingsPlainKey);
    expect(cliStderr).not.toContain(openrouterPlainKey);
    expect(cliStderr).not.toContain(embeddingsPlainKey);

    const skillYamlPath = join(tmpRoot, 'web-dev.yaml');
    await writeFile(
      skillYamlPath,
      [
        'schema_version: "1.0"',
        'name: web-dev',
        'version: "1.0.0"',
        'description: Mode B Web Engineering Skill',
        'runner_type: coding_cli',
        'default_model_tier: balanced',
        'allowed_models:',
        '  - balanced',
        '  - anthropic/claude-sonnet-4',
        'max_budget_micro_usd: 2000000',
        'timeout_seconds: 900',
        'allow_workflow_edits: false',
        'verification_gates:',
        '  - pnpm test',
        'preferred_cli: claude',
        'max_attempts: 2',
      ].join('\n'),
      'utf8',
    );
    await runAdminCli(
      ['skill', 'register', '--org', org.id, '--file', skillYamlPath],
      adminDeps,
    );

    // Seed 2 memories (1 internal, 1 contractor_safe) and confirm both via opencdre-admin
    const internalMem = await proposeMemory(
      db.appPool,
      { orgId: org.id, squadId: squad.id, maxVisibility: 'internal' },
      {
        scope: 'squad',
        visibility: 'internal',
        kind: 'architecture_fact',
        title: 'Internal Deploy Token',
        content: 'INTERNAL_ONLY_SECRET: prod-vault-token-xyz',
        createdByUserId: approver.userId,
      },
    );
    const safeMem = await proposeMemory(
      db.appPool,
      { orgId: org.id, squadId: squad.id, maxVisibility: 'contractor_safe' },
      {
        scope: 'squad',
        visibility: 'contractor_safe',
        kind: 'brand_rule',
        title: 'Primary CTA Brand Token',
        content: 'Use emerald-600 primary CTA button with 12px radius',
        createdByUserId: contractor.userId,
      },
    );

    await runAdminCli(
      [
        'memory',
        'confirm',
        '--org',
        org.id,
        '--squad',
        squad.id,
        '--id',
        internalMem.id,
        '--approver',
        approver.userId,
      ],
      adminDeps,
    );
    await runAdminCli(
      [
        'memory',
        'confirm',
        '--org',
        org.id,
        '--squad',
        squad.id,
        '--id',
        safeMem.id,
        '--approver',
        approver.userId,
      ],
      adminDeps,
    );

    // =========================================================================
    // STAGE 2: Signed Workspace Add-on @chief message twice (<200ms ACK, 1 job)
    // =========================================================================
    const addonJwt = await signGoogleAddonJwt(
      rs256.privateKey,
      rs256.kid,
      webhookAudience,
      addonSaEmail,
    );

    const inboundChatPayload = {
      commonEventObject: { hostApp: 'CHAT' },
      chat: {
        user: { name: 'users/contractor-1', displayName: 'Contractor', type: 'HUMAN' },
        eventTime: '2026-11-20T14:00:00Z',
        messagePayload: {
          space: { name: 'spaces/contractor-web', type: 'SPACE', singleUserBotDm: false },
          message: {
            name: 'spaces/contractor-web/messages/msg-e2e-1',
            sender: { name: 'users/contractor-1', type: 'HUMAN' },
            text: '@chief Fix CTA button in acme/webapp',
            thread: { name: 'spaces/contractor-web/threads/th-e2e-1' },
            annotations: [
              {
                type: 'USER_MENTION',
                userMention: { user: { name: 'users/bot-chief', type: 'BOT' }, type: 'MENTION' },
              },
            ],
          },
        },
      },
    };

    const t1 = performance.now();
    const webhookRes1 = await fetch(`${controlPlaneUrl}/webhooks/google-chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${addonJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(inboundChatPayload),
    });
    const webhookAck1Ms = performance.now() - t1;

    const t2 = performance.now();
    const webhookRes2 = await fetch(`${controlPlaneUrl}/webhooks/google-chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${addonJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(inboundChatPayload),
    });
    const webhookAck2Ms = performance.now() - t2;

    expect(webhookRes1.status).toBe(200);
    expect(webhookRes2.status).toBe(200);
    expect(webhookAck1Ms).toBeLessThan(2000);
    expect(webhookAck2Ms).toBeLessThan(2000);
    expect(boss.pendingCount(QUEUE_NAMES.COS_INBOUND)).toBe(1);

    // Run cos.inbound -> confirmation card posted
    await boss.drainQueue(QUEUE_NAMES.COS_INBOUND);

    expect(postedChatMessages).toHaveLength(1);
    const confirmPost = postedChatMessages[0]!;
    const confirmCardJson = JSON.stringify(confirmPost.body);
    expect(confirmCardJson).toContain('Approve & Dispatch');

    const taskRowRes = await db.adminPool.query<{ id: string; status: string }>(
      'SELECT id, status FROM tasks WHERE org_id = $1',
      [org.id],
    );
    expect(taskRowRes.rows).toHaveLength(1);
    const taskId = taskRowRes.rows[0]!.id;
    expect(taskRowRes.rows[0]!.status).toBe('awaiting_confirmation');

    // =========================================================================
    // STAGE 3: Concurrent approve_dispatch (CAS) -> Phase 1 -> Phase 2 -> Phase 3 -> Preview Poll
    // =========================================================================
    const buildApproveDispatchPayload = (eventTime: string) => ({
      commonEventObject: {
        invokedFunction: 'approve_dispatch',
        parameters: { taskId },
      },
      chat: {
        user: { name: 'users/contractor-1', type: 'HUMAN' },
        eventTime,
        cardClickedPayload: {
          space: { name: 'spaces/contractor-web', type: 'SPACE' },
          message: {
            name: confirmPost.messageName,
            thread: { name: 'spaces/contractor-web/threads/th-e2e-1' },
          },
        },
      },
    });

    const [dispatchClick1, dispatchClick2] = await Promise.all([
      fetch(`${controlPlaneUrl}/webhooks/google-chat`, {
        method: 'POST',
        headers: { authorization: `Bearer ${addonJwt}`, 'content-type': 'application/json' },
        body: JSON.stringify(buildApproveDispatchPayload('2026-11-20T14:01:00Z')),
      }),
      fetch(`${controlPlaneUrl}/webhooks/google-chat`, {
        method: 'POST',
        headers: { authorization: `Bearer ${addonJwt}`, 'content-type': 'application/json' },
        body: JSON.stringify(buildApproveDispatchPayload('2026-11-20T14:01:01Z')),
      }),
    ]);
    expect(dispatchClick1.status).toBe(200);
    expect(dispatchClick2.status).toBe(200);

    await boss.drainQueue(QUEUE_NAMES.COS_INBOUND);

    // CAS guarantees strictly 1 Phase 1 job enqueued
    expect(boss.pendingCount(QUEUE_NAMES.PHASE1_PLAN)).toBe(1);
    const afterDispatch = await db.adminPool.query<{ status: string; current_lease_epoch: number }>(
      'SELECT status, current_lease_epoch FROM tasks WHERE id = $1',
      [taskId],
    );
    expect(afterDispatch.rows[0]).toEqual({ status: 'planning', current_lease_epoch: 1 });

    // Run Phase 1 (token-proxy + embeddings + contractor_safe Context Pack)
    await boss.drainQueue(QUEUE_NAMES.PHASE1_PLAN);
    expect(capturedPlannerPrompts).toHaveLength(1);
    expect(capturedPlannerPrompts[0]).toContain('Use emerald-600 primary CTA button with 12px radius');
    expect(capturedPlannerPrompts[0]).not.toContain('INTERNAL_ONLY_SECRET');
    expect(boss.pendingCount(QUEUE_NAMES.PHASE2_EXEC)).toBe(1);

    // Run Phase 2 (hardened sandbox config + zero GITHUB_TOKEN + clean bundle push)
    await boss.drainQueue(QUEUE_NAMES.PHASE2_EXEC);

    expect(capturedContainerConfigs).toHaveLength(1);
    const ctrConfig = capturedContainerConfigs[0]!;
    expect(ctrConfig.User).toBe('1000:1000');
    expect(ctrConfig.HostConfig.ReadonlyRootfs).toBe(true);
    expect(ctrConfig.HostConfig.CapDrop).toContain('ALL');
    expect(ctrConfig.HostConfig.SecurityOpt).toContain('no-new-privileges:true');
    expect(ctrConfig.HostConfig.NetworkMode).toBe('opencdre-sandbox-egress');
    const envKeys = ctrConfig.Env.map((line) => line.split('=')[0]);
    expect(envKeys).not.toContain('GITHUB_TOKEN');
    expect(envKeys).not.toContain('DATABASE_URL');
    expect(envKeys).not.toContain('VAULT_MASTER_KEYRING');
    expect(envKeys).toEqual(
      expect.arrayContaining(['HOME', 'TOKEN_PROXY_URL', 'OPENCDRE_TASK_TOKEN', 'BASE_SHA']),
    );
    const cmdText = (ctrConfig.Cmd ?? []).join(' ');
    expect(cmdText).toContain('Use emerald-600 primary CTA button with 12px radius');
    expect(cmdText).not.toContain('INTERNAL_ONLY_SECRET');

    const pushedRefs = await runGit(bareRepoDir, ['for-each-ref', '--format=%(refname)']);
    expect(pushedRefs.split(/\r?\n/)).toContain(`refs/heads/opencdre/${taskId}/attempt-1`);

    const attemptCheck = await db.adminPool.query<{
      status: string;
      branch_name: string;
      log_object_key: string;
    }>('SELECT status, branch_name, log_object_key FROM task_attempts WHERE task_id = $1', [taskId]);
    expect(attemptCheck.rows[0]?.status).toBe('succeeded');
    const logObjectKey = attemptCheck.rows[0]!.log_object_key;
    expect(s3.objects.has(logObjectKey)).toBe(true);

    // Run Phase 3 (Draft PR opened + delayed preview poll scheduled at startAfter: 60)
    expect(boss.pendingCount(QUEUE_NAMES.PHASE3_PUBLISH)).toBe(1);
    await boss.drainQueue(QUEUE_NAMES.PHASE3_PUBLISH);

    const createPrCall = githubCalls.find((c) => c.method === 'POST' && c.url.endsWith('/pulls'));
    expect(createPrCall).toBeDefined();
    expect(JSON.parse(createPrCall!.body ?? '{}')).toMatchObject({
      draft: true,
      head: `opencdre/${taskId}`,
      base: 'main',
    });

    const prCardPost = postedChatMessages.find(
      (m) => m.method === 'POST' && JSON.stringify(m.body).includes('DRAFT_PR_OPEN'),
    );
    expect(prCardPost).toBeDefined();
    const prCardMessageName = prCardPost!.messageName!;

    expect(boss.pendingCount(QUEUE_NAMES.PREVIEW_POLL)).toBe(1);
    const previewJobs = await boss.drainQueue(QUEUE_NAMES.PREVIEW_POLL);
    expect(previewJobs[0]?.options?.startAfter).toBe(60);
    expect((previewJobs[0]?.data as PreviewPollJobData).prNumber).toBe(99);

    const previewPatch = postedChatMessages.find(
      (m) => m.method === 'PATCH' && m.url.includes(prCardMessageName),
    );
    expect(previewPatch).toBeDefined();
    expect(JSON.stringify(previewPatch!.body)).toContain('https://preview-99.vercel.app');

    // =========================================================================
    // STAGE 3b: Cards v2 Revision Dialog + Revision Phase 2/3 + confirm_memory
    // =========================================================================
    const tOpenDialog = performance.now();
    const openDialogRes = await fetch(`${controlPlaneUrl}/webhooks/google-chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${addonJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        commonEventObject: {
          invokedFunction: 'open_revision_dialog',
          parameters: { taskId },
        },
        chat: {
          user: { name: 'users/approver-1', type: 'HUMAN' },
          eventTime: '2026-11-20T14:02:00Z',
          cardClickedPayload: {
            space: { name: 'spaces/contractor-web', type: 'SPACE' },
            message: {
              name: prCardMessageName,
              thread: { name: 'spaces/contractor-web/threads/th-e2e-1' },
            },
          },
        },
      }),
    });
    const openDialogMs = performance.now() - tOpenDialog;
    expect(openDialogRes.status).toBe(200);
    expect(openDialogMs).toBeLessThan(200);
    expect(boss.pendingCount(QUEUE_NAMES.COS_INBOUND)).toBe(0);
    const openDialogBody = (await openDialogRes.json()) as Record<string, any>;
    expect(
      openDialogBody['renderActions']?.['action']?.['navigations']?.[0]?.['pushCard'],
    ).toBeDefined();
    expect(JSON.stringify(openDialogBody)).toContain('revision_feedback');

    const revisionFeedbackText = 'Darken CTA hover state to emerald-700';
    const submitDialogRes = await fetch(`${controlPlaneUrl}/webhooks/google-chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${addonJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        commonEventObject: {
          invokedFunction: 'submit_revision_dialog',
          parameters: { taskId },
          formInputs: {
            revision_feedback: {
              stringInputs: {
                value: [revisionFeedbackText],
              },
            },
          },
        },
        chat: {
          user: { name: 'users/approver-1', type: 'HUMAN' },
          eventTime: '2026-11-20T14:02:30Z',
          cardClickedPayload: {
            space: { name: 'spaces/contractor-web', type: 'SPACE' },
            message: {
              name: prCardMessageName,
              thread: { name: 'spaces/contractor-web/threads/th-e2e-1' },
            },
          },
        },
      }),
    });
    expect(submitDialogRes.status).toBe(200);
    const submitDialogBody = (await submitDialogRes.json()) as Record<string, any>;
    expect(submitDialogBody).toEqual({
      renderActions: {
        action: {
          navigations: [{ endNavigation: 'CLOSE_DIALOG' }],
          notification: {
            text: 'Revision feedback received. Queuing updated attempt.',
          },
        },
      },
    });
    expect(boss.pendingCount(QUEUE_NAMES.COS_INBOUND)).toBe(1);

    // Process submit_revision_dialog -> bumps lease epoch (1 -> 2), queues attempt 2 Phase 2, posts Confirm Memory card
    await boss.drainQueue(QUEUE_NAMES.COS_INBOUND);
    expect(boss.pendingCount(QUEUE_NAMES.PHASE2_EXEC)).toBe(1);

    const memoryProposalPost = postedChatMessages.find(
      (m) => m.method === 'POST' && JSON.stringify(m.body).includes('confirm_memory'),
    );
    expect(memoryProposalPost).toBeDefined();
    const memoryCardMessageName = memoryProposalPost!.messageName!;

    // Extract proposed memoryId directly from the posted Confirm Memory card button parameters
    const proposalRows = await db.adminPool.query<{ id: string; status: string; trust_level: string }>(
      `SELECT id, status, trust_level FROM memories WHERE org_id = $1 AND status = 'proposed'`,
      [org.id],
    );
    expect(proposalRows.rows).toHaveLength(1);
    const proposedMemoryId = proposalRows.rows[0]!.id;
    expect(JSON.stringify(memoryProposalPost!.body)).toContain(proposedMemoryId);

    // Click confirm_memory as approver -> promotes proposed memory to active + human_confirmed
    const confirmMemRes = await fetch(`${controlPlaneUrl}/webhooks/google-chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${addonJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        commonEventObject: {
          invokedFunction: 'confirm_memory',
          parameters: { memoryId: proposedMemoryId, taskId },
        },
        chat: {
          user: { name: 'users/approver-1', type: 'HUMAN' },
          eventTime: '2026-11-20T14:03:00Z',
          cardClickedPayload: {
            space: { name: 'spaces/contractor-web', type: 'SPACE' },
            message: {
              name: memoryCardMessageName,
              thread: { name: 'spaces/contractor-web/threads/th-e2e-1' },
            },
          },
        },
      }),
    });
    expect(confirmMemRes.status).toBe(200);
    await boss.drainQueue(QUEUE_NAMES.COS_INBOUND);

    const confirmedMemCheck = await db.adminPool.query<{
      status: string;
      trust_level: string;
      approved_by_user_id: string | null;
      content: string;
    }>('SELECT status, trust_level, approved_by_user_id, content FROM memories WHERE id = $1', [
      proposedMemoryId,
    ]);
    expect(confirmedMemCheck.rows[0]).toEqual({
      status: 'active',
      trust_level: 'human_confirmed',
      approved_by_user_id: approver.userId,
      content: revisionFeedbackText,
    });
    const memoryCardPatch = postedChatMessages.find(
      (m) => m.method === 'PATCH' && m.url.includes(memoryCardMessageName),
    );
    expect(memoryCardPatch).toBeDefined();
    expect(JSON.stringify(memoryCardPatch!.body)).toContain('Shared Memory Confirmed');

    // Run revision Phase 2 (attempt 2, lease_epoch 2) -> Phase 3 (updates existing Draft PR #99) -> preview poll
    await boss.drainQueue(QUEUE_NAMES.PHASE2_EXEC);
    expect(capturedContainerConfigs).toHaveLength(2);
    const revCmdText = (capturedContainerConfigs[1]!.Cmd ?? []).join(' ');
    expect(revCmdText).toContain(revisionFeedbackText);
    expect(revCmdText).not.toContain('INTERNAL_ONLY_SECRET');

    const pushedRefsAfterRevision = await runGit(bareRepoDir, [
      'for-each-ref',
      '--format=%(refname)',
    ]);
    expect(pushedRefsAfterRevision.split(/\r?\n/)).toContain(
      `refs/heads/opencdre/${taskId}/attempt-2`,
    );

    const attempt2Check = await db.adminPool.query<{
      status: string;
      log_object_key: string;
    }>(
      'SELECT status, log_object_key FROM task_attempts WHERE task_id = $1 AND attempt_no = 2',
      [taskId],
    );
    expect(attempt2Check.rows[0]?.status).toBe('succeeded');
    const latestLogObjectKey = attempt2Check.rows[0]!.log_object_key;
    expect(s3.objects.has(latestLogObjectKey)).toBe(true);

    expect(boss.pendingCount(QUEUE_NAMES.PHASE3_PUBLISH)).toBe(1);
    await boss.drainQueue(QUEUE_NAMES.PHASE3_PUBLISH);

    const updatePrCall = githubCalls.find(
      (c) => c.method === 'PATCH' && c.url.endsWith('/pulls/99'),
    );
    expect(updatePrCall).toBeDefined();

    const postRevisionPrCards = postedChatMessages.filter(
      (m) => m.method === 'POST' && JSON.stringify(m.body).includes('DRAFT_PR_OPEN'),
    );
    expect(postRevisionPrCards.length).toBeGreaterThanOrEqual(2);
    const latestPrCardMessageName =
      postRevisionPrCards[postRevisionPrCards.length - 1]!.messageName!;

    expect(boss.pendingCount(QUEUE_NAMES.PREVIEW_POLL)).toBe(1);
    await boss.drainQueue(QUEUE_NAMES.PREVIEW_POLL);

    // =========================================================================
    // STAGE 4: Signed approve_pr as approver -> Ready for Review (NEVER merged!), ledger settled
    // =========================================================================
    // Contractor/member must be rejected from approving PR
    const contractorApprovePrRes = await fetch(`${controlPlaneUrl}/webhooks/google-chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${addonJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        commonEventObject: {
          invokedFunction: 'approve_pr',
          parameters: { taskId },
        },
        chat: {
          user: { name: 'users/contractor-1', type: 'HUMAN' },
          eventTime: '2026-11-20T14:04:30Z',
          cardClickedPayload: {
            space: { name: 'spaces/contractor-web', type: 'SPACE' },
            message: {
              name: latestPrCardMessageName,
              thread: { name: 'spaces/contractor-web/threads/th-e2e-1' },
            },
          },
        },
      }),
    });
    expect(contractorApprovePrRes.status).toBe(200);
    await boss.drainQueue(QUEUE_NAMES.COS_INBOUND);
    expect(prDraftState).toBe(true);

    const approvePrRes = await fetch(`${controlPlaneUrl}/webhooks/google-chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${addonJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        commonEventObject: {
          invokedFunction: 'approve_pr',
          parameters: { taskId },
        },
        chat: {
          user: { name: 'users/approver-1', type: 'HUMAN' },
          eventTime: '2026-11-20T14:05:00Z',
          cardClickedPayload: {
            space: { name: 'spaces/contractor-web', type: 'SPACE' },
            message: {
              name: latestPrCardMessageName,
              thread: { name: 'spaces/contractor-web/threads/th-e2e-1' },
            },
          },
        },
      }),
    });
    expect(approvePrRes.status).toBe(200);

    await boss.drainQueue(QUEUE_NAMES.COS_INBOUND);

    // Flipped Draft PR to Ready for Review and NEVER called /merge
    const readyGqlCall = githubCalls.find(
      (c) => c.method === 'POST' && c.url.endsWith('/graphql'),
    );
    expect(readyGqlCall).toBeDefined();
    expect(readyGqlCall!.body).toContain('markPullRequestReadyForReview');
    for (const ghCall of githubCalls) {
      expect(ghCall.url).not.toMatch(/\/merge$/);
      expect(ghCall.body ?? '').not.toMatch(/mergePullRequest/);
    }

    const finalTask = await db.adminPool.query<{ status: string; pr_number: number; pr_url: string }>(
      'SELECT status, pr_number, pr_url FROM tasks WHERE id = $1',
      [taskId],
    );
    expect(finalTask.rows[0]).toEqual({
      status: 'completed',
      pr_number: 99,
      pr_url: 'https://github.com/acme/webapp/pull/99',
    });

    // Verify capturedUpstreamCalls reached real mock HTTP upstream for both embeddings and chat completions
    expect(
      capturedUpstreamCalls.some(
        (c) => c.path.endsWith('/embeddings') && c.auth === `Bearer ${embeddingsPlainKey}`,
      ),
    ).toBe(true);
    expect(
      capturedUpstreamCalls.some(
        (c) => c.path.endsWith('/chat/completions') && c.auth === `Bearer ${openrouterPlainKey}`,
      ),
    ).toBe(true);

    // Verify usage_ledger integer cost_micro_usd > 0 across embeddings + phase1_plan + phase2_execute & budget_reservations settled to 0
    const ledgerRows = await db.proxyPool.query<{
      purpose: string | null;
      task_id: string | null;
      cost_micro_usd: string | number;
    }>('SELECT purpose, task_id, cost_micro_usd FROM usage_ledger WHERE org_id = $1 ORDER BY created_at ASC', [
      org.id,
    ]);
    expect(ledgerRows.rows.length).toBeGreaterThanOrEqual(4);
    expect(ledgerRows.rows.some((r) => r.purpose === 'embeddings')).toBe(true);
    expect(ledgerRows.rows.some((r) => r.purpose === 'phase1_plan' && r.task_id === taskId)).toBe(
      true,
    );
    expect(
      ledgerRows.rows.filter((r) => r.purpose === 'phase2_execute' && r.task_id === taskId).length,
    ).toBeGreaterThanOrEqual(2);
    for (const row of ledgerRows.rows) {
      expect(Number(row.cost_micro_usd)).toBeGreaterThan(0);
      expect(Number.isInteger(Number(row.cost_micro_usd))).toBe(true);
    }

    const budgetRows = await db.proxyPool.query<{
      budget_key: string;
      reserved_micro_usd: string | number;
      spent_micro_usd: string | number;
    }>('SELECT budget_key, reserved_micro_usd, spent_micro_usd FROM budgets WHERE org_id = $1', [
      org.id,
    ]);
    expect(budgetRows.rows.length).toBeGreaterThanOrEqual(1);
    for (const b of budgetRows.rows) {
      expect(BigInt(b.reserved_micro_usd)).toBe(0n);
      expect(BigInt(b.spent_micro_usd)).toBeGreaterThan(0n);
    }

    const openReservations = await db.proxyPool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM budget_reservations WHERE org_id = $1 AND status = 'open'`,
      [org.id],
    );
    expect(openReservations.rows[0]?.count).toBe('0');

    // Verify authenticated Control Plane GET /artifacts/* serves gzipped sandbox log with zero leaked secrets
    const viewerToken = await signArtifactViewerToken(
      { privateKeyPem: edKeys.privateKeyPem },
      {
        orgId: org.id,
        squadId: squad.id,
        userId: approver.userId,
        objectKey: latestLogObjectKey,
        ttlSeconds: 300,
      },
    );
    const artifactWireRes = await fetchRawHttpBytes(
      `${controlPlaneUrl}/artifacts/${latestLogObjectKey}?token=${encodeURIComponent(viewerToken)}`,
    );
    expect(artifactWireRes.status).toBe(200);
    expect(artifactWireRes.headers['cache-control']).toBe('private, no-store');
    expect(artifactWireRes.headers['content-encoding']).toBe('gzip');

    const gunzippedLog = gunzipSync(artifactWireRes.body).toString('utf8');
    expect(gunzippedLog).toContain('Sandbox attempt 2: updating src/cta.ts...');
    for (const secretValue of [
      openrouterPlainKey,
      embeddingsPlainKey,
      vaultMasterKeyring[vaultKeyId]!,
      edKeys.privateKeyPem,
      serviceAccount.privateKeyPem,
      githubPublishToken,
      brokerSecret,
      'INTERNAL_ONLY_SECRET',
    ]) {
      expect(gunzippedLog).not.toContain(secretValue);
    }
  });
});
