import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { S3Client } from '@aws-sdk/client-s3';
import { createGoogleChatAdapter } from '@opencdre/channels';
import { createPools } from '@opencdre/db';
import type { GitHubAppConfig } from '@opencdre/github';
import type { OrchestratorDeps } from '@opencdre/orchestrator';
import { createSandboxBrokerClient, type S3ClientLike } from '@opencdre/sandbox';
import PgBoss from 'pg-boss';
import { createWorkerRuntime } from './main.js';

export {
  createWorkerRuntime,
  type WorkerBossLike,
  type WorkerJob,
  type WorkerRuntimeDeps,
  type WorkerRuntimeHandle,
} from './main.js';

function normalizePem(raw: string): string {
  return raw.includes('\n') ? raw : raw.replace(/\\n/g, '\n');
}

function createS3ClientFromEnv(): S3ClientLike {
  const endpoint = process.env['S3_ENDPOINT']?.trim();
  const region = process.env['S3_REGION']?.trim() || 'us-east-1';
  const accessKeyId = process.env['S3_ACCESS_KEY_ID']?.trim();
  const secretAccessKey = process.env['S3_SECRET_ACCESS_KEY']?.trim();

  return new S3Client({
    region,
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
    ...(accessKeyId && secretAccessKey
      ? {
          credentials: {
            accessKeyId,
            secretAccessKey,
          },
        }
      : {}),
  }) as unknown as S3ClientLike;
}

function resolveGitHubAppFromEnv(
  env: Record<string, string | undefined> = process.env,
): GitHubAppConfig | undefined {
  const appId = env['GITHUB_APP_ID']?.trim();
  const privateKeyPem = env['GITHUB_APP_PRIVATE_KEY_PEM']?.trim();
  const installationId = env['GITHUB_APP_INSTALLATION_ID']?.trim();

  if (!appId && !privateKeyPem && !installationId) {
    return undefined;
  }
  if (!appId || !privateKeyPem || !installationId) {
    throw new Error(
      'GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_PEM, and GITHUB_APP_INSTALLATION_ID must all be set together',
    );
  }
  return {
    appId,
    installationId,
    privateKeyPem: normalizePem(privateKeyPem),
  };
}

export interface WorkerConfig {
  databaseUrl: string;
  taskTokenPrivateKeyPem: string;
  sandboxBrokerSecret: string;
  sandboxBrokerUrl: string;
  tokenProxyUrl: string;
  logBucket: string;
  googleChatSaJson?: string;
  githubApp?: GitHubAppConfig;
  enableEmbeddings: boolean;
  embeddingModel?: string;
}

export function buildWorkerConfig(
  env: Record<string, string | undefined> = process.env,
): WorkerConfig {
  const databaseUrl = env['DATABASE_URL']?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required');
  }

  const rawPrivateKey = env['TASK_TOKEN_PRIVATE_KEY_PEM']?.trim();
  if (!rawPrivateKey) {
    throw new Error('TASK_TOKEN_PRIVATE_KEY_PEM environment variable is required');
  }
  const taskTokenPrivateKeyPem = normalizePem(rawPrivateKey);

  const sandboxBrokerSecret = env['SANDBOX_BROKER_SECRET']?.trim();
  if (!sandboxBrokerSecret) {
    throw new Error('SANDBOX_BROKER_SECRET environment variable is required');
  }

  const sandboxBrokerUrl = env['SANDBOX_BROKER_URL']?.trim() || 'http://sandbox-broker:8090';
  const tokenProxyUrl = env['TOKEN_PROXY_URL']?.trim() || 'http://token-proxy:8080';
  const logBucket = env['S3_BUCKET']?.trim() || 'opencdre-artifacts';
  const googleChatSaJson = env['GOOGLE_CHAT_SA_JSON']?.trim() || undefined;
  const githubApp = resolveGitHubAppFromEnv(env);
  const enableEmbeddings = env['OPENCDRE_ENABLE_EMBEDDINGS']?.trim().toLowerCase() !== 'false';
  const embeddingModel = env['OPENCDRE_EMBEDDING_MODEL']?.trim() || undefined;

  return {
    databaseUrl,
    taskTokenPrivateKeyPem,
    sandboxBrokerSecret,
    sandboxBrokerUrl,
    tokenProxyUrl,
    logBucket,
    ...(googleChatSaJson ? { googleChatSaJson } : {}),
    ...(githubApp ? { githubApp } : {}),
    enableEmbeddings,
    ...(embeddingModel ? { embeddingModel } : {}),
  };
}

function isMainEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) {
    return false;
  }
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function startStandaloneWorker(): Promise<void> {
  const config = buildWorkerConfig(process.env);

  const { appPool } = createPools({ appUrl: config.databaseUrl });
  if (!appPool) {
    throw new Error('Failed to initialize Worker Postgres pool');
  }

  const channels: OrchestratorDeps['channels'] = config.googleChatSaJson
    ? { google_chat: createGoogleChatAdapter({ serviceAccountJson: config.googleChatSaJson }) }
    : {};

  const s3 = createS3ClientFromEnv();
  const sandboxBroker = createSandboxBrokerClient({
    baseUrl: config.sandboxBrokerUrl,
    secret: config.sandboxBrokerSecret,
    defaultLogBucket: config.logBucket,
  });

  const boss = new PgBoss({
    connectionString: config.databaseUrl,
    schema: 'pgboss',
  });
  boss.on('error', (err) => {
    console.error('[worker] pg-boss error:', err);
  });

  await boss.start();

  const orchestrator: OrchestratorDeps = {
    appPool,
    boss,
    channels,
    taskTokenPrivateKeyPem: config.taskTokenPrivateKeyPem,
    tokenProxyUrl: config.tokenProxyUrl,
    sandboxBroker,
    s3,
    logBucket: config.logBucket,
    enableEmbeddings: config.enableEmbeddings,
    ...(config.embeddingModel ? { embeddingModel: config.embeddingModel } : {}),
    ...(config.githubApp ? { githubApp: config.githubApp } : {}),
    onError: (err, context) => {
      console.error(`[worker] orchestrator error (${context}):`, err);
    },
  };

  const runtime = await createWorkerRuntime({
    boss,
    orchestrator,
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    void runtime
      .stop()
      .catch((err) => {
        console.error('[worker] shutdown error:', err);
      })
      .finally(() => {
        void appPool.end().finally(() => process.exit(0));
      });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (isMainEntrypoint()) {
  void startStandaloneWorker().catch((err) => {
    console.error('[worker] fatal startup error:', err);
    process.exit(1);
  });
}
