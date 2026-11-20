import { createHash, timingSafeEqual } from 'node:crypto';
import type { SandboxJobInput } from '@opencdre/sandbox';
import { Hono, type Context } from 'hono';
import {
  InvalidBundleArchiveError,
  executeSandboxContainer,
  reapManagedContainers,
  type DockerLike,
} from './docker-exec.js';

export interface SandboxBrokerAppOptions {
  secret: string;
  docker: DockerLike;
  sandboxImage?: string;
  sandboxNetwork?: string;
  tokenProxyUrl?: string;
  egressProxyUrl?: string;
  maxBundleBytes?: number;
  defaultTimeoutMs?: number;
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function verifyBearerSecret(authHeader: string | undefined, expectedSecret: string): boolean {
  if (!expectedSecret || expectedSecret.length === 0) {
    return false;
  }
  if (!authHeader) {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match || !match[1]) {
    return false;
  }
  const provided = match[1].trim();
  if (provided.length === 0) {
    return false;
  }

  return timingSafeEqual(sha256Digest(provided), sha256Digest(expectedSecret));
}

function formatSseEvent(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

interface ParsedRunRequest {
  job: SandboxJobInput;
  workspaceTar?: Buffer;
}

async function parseRunRequest(c: Context): Promise<ParsedRunRequest> {
  const contentType = c.req.header('content-type') ?? '';
  let bodyObj: Record<string, unknown>;
  let workspaceTar: Buffer | undefined;

  if (contentType.toLowerCase().includes('multipart/form-data')) {
    const form = await c.req.parseBody();
    const rawMeta = form['metadata'];
    if (typeof rawMeta !== 'string') {
      throw new Error('multipart/form-data request requires JSON metadata field');
    }
    const parsedMeta = JSON.parse(rawMeta) as unknown;
    if (!parsedMeta || typeof parsedMeta !== 'object' || Array.isArray(parsedMeta)) {
      throw new Error('metadata must be a JSON object');
    }
    bodyObj = parsedMeta as Record<string, unknown>;

    const workspaceEntry = form['workspace'];
    if (workspaceEntry && typeof workspaceEntry === 'object' && 'arrayBuffer' in workspaceEntry) {
      workspaceTar = Buffer.from(await workspaceEntry.arrayBuffer());
    }
  } else {
    const parsed = (await c.req.json()) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Request body must be a JSON object');
    }
    bodyObj = parsed as Record<string, unknown>;
    if (typeof bodyObj['workspaceTarBase64'] === 'string' && bodyObj['workspaceTarBase64'].length > 0) {
      workspaceTar = Buffer.from(bodyObj['workspaceTarBase64'], 'base64');
    }
  }

  const taskId = bodyObj['taskId'];
  const attemptNo = bodyObj['attemptNo'];
  const leaseEpoch = bodyObj['leaseEpoch'];
  const baseSha = bodyObj['baseSha'];
  const taskToken = bodyObj['taskToken'];

  if (typeof taskId !== 'string' || taskId.trim().length === 0) {
    throw new Error('taskId must be a non-empty string');
  }
  if (typeof attemptNo !== 'number' || !Number.isInteger(attemptNo) || attemptNo < 1) {
    throw new Error('attemptNo must be a positive integer');
  }
  if (typeof leaseEpoch !== 'number' || !Number.isInteger(leaseEpoch) || leaseEpoch < 0) {
    throw new Error('leaseEpoch must be a non-negative integer');
  }
  if (typeof baseSha !== 'string' || !/^[0-9a-f]{40,64}$/i.test(baseSha)) {
    throw new Error('baseSha must be a 40-64 char hex commit SHA');
  }
  if (typeof taskToken !== 'string' || taskToken.trim().length === 0) {
    throw new Error('taskToken must be a non-empty string');
  }

  const cmd = Array.isArray(bodyObj['cmd'])
    ? bodyObj['cmd'].filter((item): item is string => typeof item === 'string')
    : undefined;
  const verificationCommands = Array.isArray(bodyObj['verificationCommands'])
    ? bodyObj['verificationCommands'].filter((item): item is string => typeof item === 'string')
    : undefined;

  const preferredCli =
    bodyObj['preferredCli'] === 'claude' ||
    bodyObj['preferredCli'] === 'codex' ||
    bodyObj['preferredCli'] === 'opencode'
      ? bodyObj['preferredCli']
      : undefined;

  return {
    job: {
      taskId: taskId.trim(),
      attemptNo,
      leaseEpoch,
      baseSha: baseSha.trim(),
      taskToken,
      ...(cmd && cmd.length > 0 ? { cmd } : {}),
      ...(preferredCli ? { preferredCli } : {}),
      ...(typeof bodyObj['prompt'] === 'string' ? { prompt: bodyObj['prompt'] } : {}),
      ...(verificationCommands && verificationCommands.length > 0
        ? { verificationCommands }
        : {}),
      ...(typeof bodyObj['memoryBytes'] === 'number' ? { memoryBytes: bodyObj['memoryBytes'] } : {}),
      ...(typeof bodyObj['nanoCpus'] === 'number' ? { nanoCpus: bodyObj['nanoCpus'] } : {}),
      ...(typeof bodyObj['pidsLimit'] === 'number' ? { pidsLimit: bodyObj['pidsLimit'] } : {}),
      ...(typeof bodyObj['timeoutMs'] === 'number' ? { timeoutMs: bodyObj['timeoutMs'] } : {}),
    },
    workspaceTar,
  };
}

/**
 * Creates the standalone secret-less Hono app for `apps/sandbox-broker`.
 * Owns Docker socket operations, authenticates all non-`/healthz` routes via
 * `Authorization: Bearer ${SANDBOX_BROKER_SECRET}` (`crypto.timingSafeEqual`),
 * pins hardened container flags, and guarantees container cleanup in `finally`.
 */
export function createSandboxBrokerApp(options: SandboxBrokerAppOptions): Hono {
  if (!options.secret || options.secret.length === 0) {
    throw new Error('SANDBOX_BROKER_SECRET is required');
  }

  const app = new Hono();

  app.get('/healthz', async (c) => {
    try {
      await options.docker.ping();
      return c.json({ ok: true, status: 'ok' }, 200);
    } catch {
      return c.json({ ok: false, status: 'error' }, 503);
    }
  });

  app.use('*', async (c, next) => {
    if (c.req.path === '/healthz' && c.req.method === 'GET') {
      await next();
      return undefined;
    }

    const authHeader = c.req.header('authorization');
    if (!verifyBearerSecret(authHeader, options.secret)) {
      return c.json(
        {
          error: {
            code: 'UNAUTHORIZED',
            message: 'Missing or invalid sandbox broker bearer token',
          },
        },
        401,
      );
    }

    await next();
    return undefined;
  });

  app.post('/runs', async (c) => {
    let parsed: ParsedRunRequest;
    try {
      parsed = await parseRunRequest(c);
    } catch (err) {
      return c.json(
        {
          error: {
            code: 'INVALID_REQUEST',
            message: err instanceof Error ? err.message : 'Invalid sandbox run payload',
          },
        },
        400,
      );
    }

    const abortController = new AbortController();
    const rawSignal = c.req.raw.signal;
    const onRequestAbort = () => abortController.abort();
    if (rawSignal.aborted) {
      abortController.abort();
    } else {
      rawSignal.addEventListener('abort', onRequestAbort, { once: true });
    }

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let streamClosed = false;
        const safeEnqueue = (bytes: Uint8Array) => {
          if (streamClosed) {
            return;
          }
          try {
            controller.enqueue(bytes);
          } catch {
            streamClosed = true;
          }
        };

        try {
          const result = await executeSandboxContainer({
            docker: options.docker,
            job: parsed.job,
            workspaceTar: parsed.workspaceTar,
            pinnedImage: options.sandboxImage,
            pinnedNetwork: options.sandboxNetwork,
            pinnedTokenProxyUrl: options.tokenProxyUrl,
            pinnedEgressProxyUrl: options.egressProxyUrl,
            maxBundleBytes: options.maxBundleBytes,
            timeoutMs: parsed.job.timeoutMs ?? options.defaultTimeoutMs,
            signal: abortController.signal,
            onLog: (entry) => {
              safeEnqueue(formatSseEvent('log', entry));
            },
          });

          safeEnqueue(
            formatSseEvent('result', {
              exitCode: result.exitCode,
              bundleBase64: result.bundleBytes.toString('base64'),
              bundleBytesLength: result.bundleBytes.length,
            }),
          );
        } catch (err) {
          const code =
            err instanceof InvalidBundleArchiveError ? err.code : 'SANDBOX_EXECUTION_FAILED';
          const statusCode = err instanceof InvalidBundleArchiveError ? err.statusCode : 500;
          safeEnqueue(
            formatSseEvent('error', {
              code,
              statusCode,
              message: err instanceof Error ? err.message : 'Sandbox container execution failed',
            }),
          );
        } finally {
          rawSignal.removeEventListener('abort', onRequestAbort);
          if (!streamClosed) {
            streamClosed = true;
            try {
              controller.close();
            } catch {
              // Ignore already-closed stream
            }
          }
        }
      },
      cancel() {
        abortController.abort();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
      },
    });
  });

  app.delete('/containers', async (c) => {
    const taskId = c.req.query('taskId')?.trim() || undefined;
    const rawEpoch = c.req.query('maxLeaseEpoch')?.trim();

    let maxLeaseEpoch: number | undefined;
    if (rawEpoch !== undefined && rawEpoch.length > 0) {
      if (!/^-?\d+$/.test(rawEpoch)) {
        return c.json(
          {
            error: {
              code: 'INVALID_QUERY',
              message: 'maxLeaseEpoch must be an integer',
            },
          },
          400,
        );
      }
      maxLeaseEpoch = Number.parseInt(rawEpoch, 10);
    }

    const removedIds = await reapManagedContainers(options.docker, {
      taskId,
      maxLeaseEpoch,
    });

    return c.json(
      {
        killedCount: removedIds.length,
        containerIds: removedIds,
      },
      200,
    );
  });

  return app;
}
