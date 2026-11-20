import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { S3Client } from '@aws-sdk/client-s3';
import { serve } from '@hono/node-server';
import type { GoogleChatAuthMode } from '@opencdre/channels';
import { createPools } from '@opencdre/db';
import { initQueues } from '@opencdre/orchestrator';
import PgBoss from 'pg-boss';
import type { ArtifactTokenVerifierConfig } from './artifact-token.js';
import { createControlPlaneApp } from './server.js';

export {
  ArtifactTokenError,
  isSafeObjectKey,
  signArtifactViewerToken,
  verifyArtifactViewerToken,
  type ArtifactTokenSignerConfig,
  type ArtifactTokenVerifierConfig,
  type ArtifactViewerClaims,
  type SignArtifactViewerTokenInput,
} from './artifact-token.js';

export {
  handleGetArtifact,
  type ArtifactObjectOutput,
  type ArtifactRouteDeps,
  type ArtifactS3ClientLike,
} from './routes/artifacts.js';

export {
  handleGoogleChatWebhook,
  type GoogleChatWebhookDeps,
} from './routes/google-chat.js';

export { createControlPlaneApp, type ControlPlaneAppOptions } from './server.js';

function normalizePem(raw: string): string {
  return raw.includes('\n') ? raw : raw.replace(/\\n/g, '\n');
}

function resolveGoogleChatAuthMode(raw: string | undefined): GoogleChatAuthMode {
  if (!raw || raw.trim() === '' || raw.trim() === 'workspace_addon') {
    return 'workspace_addon';
  }
  if (raw.trim() === 'legacy_chat_app') {
    return 'legacy_chat_app';
  }
  throw new Error(`Invalid GOOGLE_CHAT_AUTH_MODE: ${raw}`);
}

function resolveArtifactVerifierFromEnv(): ArtifactTokenVerifierConfig {
  const hmacSecret = process.env['ARTIFACT_SIGNING_SECRET']?.trim();
  if (hmacSecret) {
    return { hmacSecret };
  }
  const privateKeyPem = process.env['TASK_TOKEN_PRIVATE_KEY_PEM']?.trim();
  if (privateKeyPem) {
    return { privateKeyPem: normalizePem(privateKeyPem) };
  }
  throw new Error(
    'Either ARTIFACT_SIGNING_SECRET or TASK_TOKEN_PRIVATE_KEY_PEM environment variable is required',
  );
}

function createS3ClientFromEnv(): S3Client {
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
  });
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

async function startStandaloneServer(): Promise<void> {
  const port = Number.parseInt(process.env['PORT'] ?? '3000', 10);
  const databaseUrl = process.env['DATABASE_URL']?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required');
  }

  const authMode = resolveGoogleChatAuthMode(process.env['GOOGLE_CHAT_AUTH_MODE']);
  const audience = process.env['GOOGLE_CHAT_AUDIENCE']?.trim() ?? '';
  if (!audience) {
    throw new Error('GOOGLE_CHAT_AUDIENCE environment variable is required');
  }

  const expectedServiceAccountEmail =
    process.env['GOOGLE_CHAT_SERVICE_ACCOUNT_EMAIL']?.trim() || undefined;
  if (authMode === 'workspace_addon' && !expectedServiceAccountEmail) {
    throw new Error(
      'GOOGLE_CHAT_SERVICE_ACCOUNT_EMAIL environment variable is required when GOOGLE_CHAT_AUTH_MODE=workspace_addon',
    );
  }

  const artifactTokenVerifier = resolveArtifactVerifierFromEnv();
  const { appPool } = createPools({ appUrl: databaseUrl });
  if (!appPool) {
    throw new Error('Failed to initialize Control Plane Postgres pool');
  }

  const boss = new PgBoss({
    connectionString: databaseUrl,
    schema: 'pgboss',
  });
  boss.on('error', (err) => {
    console.error('[control-plane] pg-boss error:', err);
  });

  await boss.start();
  await initQueues(boss);

  const app = createControlPlaneApp({
    appPool,
    boss,
    s3: createS3ClientFromEnv(),
    s3Bucket: process.env['S3_BUCKET']?.trim() || 'opencdre-artifacts',
    artifactTokenVerifier,
    googleChatAuth: {
      authMode,
      audience,
      ...(expectedServiceAccountEmail ? { expectedServiceAccountEmail } : {}),
    },
  });

  const server = serve({
    fetch: app.fetch,
    port: Number.isFinite(port) ? port : 3000,
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    server.close(() => {
      void boss
        .stop({ graceful: true })
        .catch(() => {})
        .finally(() => {
          void appPool.end().finally(() => process.exit(0));
        });
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (isMainEntrypoint()) {
  void startStandaloneServer().catch((err) => {
    console.error('[control-plane] fatal startup error:', err);
    process.exit(1);
  });
}
