import { verifyTaskToken } from '@opencdre/crypto';
import type { TaskTokenClaims } from '@opencdre/protocol';
import { Hono, type Context } from 'hono';
import { BudgetExceededError, type ModelPricing, type ProxyPoolLike } from './budget.js';
import {
  ProxyHttpError,
  dispatchAnthropicMessages,
  dispatchChatCompletion,
  dispatchEmbeddings,
  type RouterRuntimeOptions,
} from './router.js';

export interface TokenProxyAppOptions {
  proxyPool: ProxyPoolLike;
  taskTokenPublicKeyPem: string;
  vaultMasterKeyring: Record<string, string>;
  pricingTable?: Record<string, ModelPricing>;
  fetchImpl?: typeof fetch;
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  reservationTtlMs?: number;
  defaultMaxTokens?: number;
}

function extractTaskToken(c: Context): string | null {
  const auth = c.req.header('authorization');
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match && match[1]) {
      return match[1].trim();
    }
  }

  const xApiKey = c.req.header('x-api-key');
  if (xApiKey && xApiKey.trim().length > 0) {
    return xApiKey.trim();
  }

  return null;
}

async function authenticateTaskRequest(
  c: Context,
  publicKeyPem: string,
): Promise<TaskTokenClaims> {
  const token = extractTaskToken(c);
  if (!token) {
    throw new ProxyHttpError(
      401,
      'UNAUTHORIZED',
      'Missing task token in Authorization or x-api-key header',
      'authentication_error',
    );
  }

  try {
    return await verifyTaskToken(publicKeyPem, token);
  } catch (err) {
    throw new ProxyHttpError(
      401,
      'INVALID_TASK_TOKEN',
      err instanceof Error ? err.message : 'Invalid or expired task token',
      'authentication_error',
    );
  }
}

async function readJsonBody(c: Context): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    throw new ProxyHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ProxyHttpError(400, 'INVALID_REQUEST', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function errorToResponse(c: Context, err: unknown): Response {
  if (err instanceof BudgetExceededError) {
    return c.json(
      {
        error: {
          type: 'insufficient_quota',
          code: err.code,
          message: err.message,
          headroom_micro_usd: err.headroomMicroUsd.toString(),
        },
      },
      402,
    );
  }

  if (err instanceof ProxyHttpError) {
    return c.json(
      {
        error: {
          type: err.type,
          code: err.code,
          message: err.message,
        },
      },
      err.status as any,
    );
  }

  return c.json(
    {
      error: {
        type: 'api_error',
        code: 'INTERNAL_ERROR',
        message: 'Internal proxy error',
      },
    },
    500,
  );
}

/**
 * Creates the standalone Hono HTTP app for `apps/token-proxy` supporting
 * `/v1/chat/completions`, `/v1/messages`, `/v1/embeddings`, and `/healthz`.
 */
export function createTokenProxyApp(options: TokenProxyAppOptions): Hono {
  const app = new Hono();

  const runtime: RouterRuntimeOptions = {
    proxyPool: options.proxyPool,
    vaultMasterKeyring: options.vaultMasterKeyring,
    pricingTable: options.pricingTable,
    fetchImpl: options.fetchImpl,
    headersTimeoutMs: options.headersTimeoutMs,
    bodyTimeoutMs: options.bodyTimeoutMs,
    baseCooldownMs: options.baseCooldownMs,
    maxCooldownMs: options.maxCooldownMs,
    reservationTtlMs: options.reservationTtlMs,
    defaultMaxTokens: options.defaultMaxTokens,
  };

  app.get('/healthz', async (c) => {
    try {
      await options.proxyPool.query('SELECT 1');
      return c.json({ ok: true, status: 'ok' }, 200);
    } catch {
      return c.json({ ok: false, status: 'error' }, 503);
    }
  });

  app.post('/v1/chat/completions', async (c) => {
    try {
      const claims = await authenticateTaskRequest(c, options.taskTokenPublicKeyPem);
      const body = await readJsonBody(c);
      return await dispatchChatCompletion(runtime, claims, body, {
        clientSignal: c.req.raw.signal,
        explicitTier: c.req.header('x-opencdre-tier'),
      });
    } catch (err) {
      return errorToResponse(c, err);
    }
  });

  app.post('/v1/messages', async (c) => {
    try {
      const claims = await authenticateTaskRequest(c, options.taskTokenPublicKeyPem);
      const body = await readJsonBody(c);
      return await dispatchAnthropicMessages(runtime, claims, body, {
        clientSignal: c.req.raw.signal,
        explicitTier: c.req.header('x-opencdre-tier'),
        anthropicVersion: c.req.header('anthropic-version'),
        anthropicBeta: c.req.header('anthropic-beta'),
      });
    } catch (err) {
      return errorToResponse(c, err);
    }
  });

  app.post('/v1/embeddings', async (c) => {
    try {
      const claims = await authenticateTaskRequest(c, options.taskTokenPublicKeyPem);
      const body = await readJsonBody(c);
      return await dispatchEmbeddings(runtime, claims, body, {
        clientSignal: c.req.raw.signal,
      });
    } catch (err) {
      return errorToResponse(c, err);
    }
  });

  return app;
}
