import type { GoogleChatAuthConfig } from '@opencdre/channels';
import type { PoolLike } from '@opencdre/db';
import type { JobQueueLike } from '@opencdre/orchestrator';
import { Hono } from 'hono';
import type { JSONWebKeySet } from 'jose';
import type { ArtifactTokenVerifierConfig } from './artifact-token.js';
import { handleGetArtifact, type ArtifactS3ClientLike } from './routes/artifacts.js';
import { handleGoogleChatWebhook } from './routes/google-chat.js';

export interface ControlPlaneAppOptions {
  appPool: PoolLike;
  boss: JobQueueLike;
  s3: ArtifactS3ClientLike;
  s3Bucket?: string;
  artifactTokenVerifier: ArtifactTokenVerifierConfig;
  googleChatAuth: GoogleChatAuthConfig;
  googleChatJwks?: JSONWebKeySet;
}

/**
 * Creates the async Hono Control Plane HTTP app (`POST /webhooks/google-chat`,
 * `GET /artifacts/*`, and `GET /healthz`). Zero LLM or coding sandbox execution runs here.
 */
export function createControlPlaneApp(options: ControlPlaneAppOptions): Hono {
  const app = new Hono();
  const s3Bucket = options.s3Bucket?.trim() || 'opencdre-artifacts';

  app.get('/healthz', async (c) => {
    try {
      await options.appPool.query('SELECT 1');
      return c.json({ ok: true, status: 'ok' }, 200);
    } catch {
      return c.json({ ok: false, status: 'error' }, 503);
    }
  });

  app.post('/webhooks/google-chat', async (c) => {
    return await handleGoogleChatWebhook(c, {
      appPool: options.appPool,
      boss: options.boss,
      googleChatAuth: options.googleChatAuth,
      googleChatJwks: options.googleChatJwks,
    });
  });

  app.get('/artifacts/*', async (c) => {
    return await handleGetArtifact(c, {
      appPool: options.appPool,
      s3: options.s3,
      s3Bucket,
      artifactTokenVerifier: options.artifactTokenVerifier,
    });
  });

  return app;
}
