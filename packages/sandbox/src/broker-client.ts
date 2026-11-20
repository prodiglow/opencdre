import type { SandboxJobInput } from './container-spec.js';
import {
  buildAttemptLogKey,
  uploadCompressedRunLog,
  type S3ClientLike,
} from './log-store.js';

export class SandboxBrokerError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'SandboxBrokerError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface SandboxBrokerClientConfig {
  baseUrl: string;
  secret: string;
  fetchImpl?: typeof fetch;
  defaultLogBucket?: string;
}

export interface SandboxLogEntry {
  stream: 'stdout' | 'stderr';
  chunk: string;
}

export interface SandboxRunStreamHandlers {
  onLog?: (entry: SandboxLogEntry) => void;
  signal?: AbortSignal;
}

export interface SandboxRunResult {
  exitCode: number;
  bundleBytes: Buffer;
  logs: string[];
}

export interface SandboxBrokerClient {
  runSandbox(job: SandboxJobInput, handlers?: SandboxRunStreamHandlers): Promise<SandboxRunResult>;
  killExpiredContainers(taskId: string, maxLeaseEpoch: number): Promise<number>;
}

interface ParsedSseEvent {
  event: string;
  data: string;
}

function parseSseBlock(block: string): ParsedSseEvent | null {
  const lines = block.split(/\r?\n/);
  let eventName = 'message';
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) {
      continue;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    const rawValue = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;

    if (field === 'event') {
      eventName = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }

  return {
    event: eventName,
    data: dataLines.join('\n'),
  };
}

async function* iterateSseEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<ParsedSseEvent> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      while (true) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match || match.index === undefined) {
          break;
        }
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const parsed = parseSseBlock(block);
        if (parsed) {
          yield parsed;
        }
      }
    }

    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      const parsed = parseSseBlock(buffer);
      if (parsed) {
        yield parsed;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Creates a Bearer-authenticated HTTP client for `apps/sandbox-broker`.
 */
export function createSandboxBrokerClient(
  config: SandboxBrokerClientConfig,
): SandboxBrokerClient {
  if (!config.baseUrl || config.baseUrl.trim().length === 0) {
    throw new Error('SandboxBrokerClientConfig.baseUrl is required');
  }
  if (!config.secret || config.secret.trim().length === 0) {
    throw new Error('SandboxBrokerClientConfig.secret is required');
  }

  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const fetchImpl = config.fetchImpl ?? fetch;

  return {
    async runSandbox(job, handlers = {}) {
      const payload = {
        taskId: job.taskId,
        attemptNo: job.attemptNo,
        leaseEpoch: job.leaseEpoch,
        baseSha: job.baseSha,
        taskToken: job.taskToken,
        ...(job.cmd ? { cmd: job.cmd } : {}),
        ...(job.preferredCli ? { preferredCli: job.preferredCli } : {}),
        ...(job.prompt !== undefined ? { prompt: job.prompt } : {}),
        ...(job.verificationCommands ? { verificationCommands: job.verificationCommands } : {}),
        ...(job.memoryBytes !== undefined ? { memoryBytes: job.memoryBytes } : {}),
        ...(job.nanoCpus !== undefined ? { nanoCpus: job.nanoCpus } : {}),
        ...(job.pidsLimit !== undefined ? { pidsLimit: job.pidsLimit } : {}),
        ...(job.timeoutMs !== undefined ? { timeoutMs: job.timeoutMs } : {}),
        ...(job.workspaceTar
          ? { workspaceTarBase64: job.workspaceTar.toString('base64') }
          : {}),
      };

      const response = await fetchImpl(`${baseUrl}/runs`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.secret}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(payload),
        signal: handlers.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new SandboxBrokerError(
          response.status,
          response.status === 401 ? 'UNAUTHORIZED' : 'SANDBOX_BROKER_HTTP_ERROR',
          `sandbox-broker POST /runs failed (${response.status}): ${text}`,
        );
      }

      if (!response.body) {
        throw new SandboxBrokerError(
          502,
          'EMPTY_BROKER_STREAM',
          'sandbox-broker POST /runs returned no response body stream',
        );
      }

      const logs: string[] = [];
      let terminalResult: { exitCode: number; bundleBytes: Buffer } | null = null;

      for await (const sseEvent of iterateSseEvents(response.body)) {
        if (sseEvent.event === 'log') {
          const parsed = JSON.parse(sseEvent.data) as {
            stream?: 'stdout' | 'stderr';
            chunk?: string;
          };
          const stream = parsed.stream === 'stderr' ? 'stderr' : 'stdout';
          const chunk = typeof parsed.chunk === 'string' ? parsed.chunk : '';
          if (chunk.length > 0) {
            logs.push(`[${stream}] ${chunk.replace(/\r?\n$/, '')}`);
            handlers.onLog?.({ stream, chunk });
          }
          continue;
        }

        if (sseEvent.event === 'error') {
          const parsed = JSON.parse(sseEvent.data) as {
            code?: string;
            message?: string;
            statusCode?: number;
          };
          throw new SandboxBrokerError(
            parsed.statusCode ?? 502,
            parsed.code ?? 'SANDBOX_EXECUTION_ERROR',
            parsed.message ?? 'Sandbox execution failed',
          );
        }

        if (sseEvent.event === 'result') {
          const parsed = JSON.parse(sseEvent.data) as {
            exitCode?: number;
            bundleBase64?: string;
          };
          const exitCode = typeof parsed.exitCode === 'number' ? parsed.exitCode : 1;
          const bundleBytes =
            typeof parsed.bundleBase64 === 'string' && parsed.bundleBase64.length > 0
              ? Buffer.from(parsed.bundleBase64, 'base64')
              : Buffer.alloc(0);
          terminalResult = { exitCode, bundleBytes };
        }
      }

      if (!terminalResult) {
        throw new SandboxBrokerError(
          502,
          'INCOMPLETE_BROKER_STREAM',
          'sandbox-broker SSE stream closed without terminal result event',
        );
      }

      return {
        exitCode: terminalResult.exitCode,
        bundleBytes: terminalResult.bundleBytes,
        logs,
      };
    },

    async killExpiredContainers(taskId, maxLeaseEpoch) {
      const query = new URLSearchParams({
        taskId,
        maxLeaseEpoch: String(maxLeaseEpoch),
      });
      const response = await fetchImpl(`${baseUrl}/containers?${query.toString()}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${config.secret}`,
        },
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new SandboxBrokerError(
          response.status,
          response.status === 401 ? 'UNAUTHORIZED' : 'SANDBOX_REAP_ERROR',
          `sandbox-broker DELETE /containers failed (${response.status}): ${text}`,
        );
      }

      const data = (await response.json()) as { killedCount?: unknown };
      return typeof data.killedCount === 'number' ? data.killedCount : 0;
    },
  };
}

export interface RunSandboxedWebDevOptions {
  logBucket?: string;
  onLog?: (entry: SandboxLogEntry) => void;
  signal?: AbortSignal;
}

/**
 * Executes a Mode B `web-dev` job inside an ephemeral container via `apps/sandbox-broker`,
 * gzips ephemeral streamed logs to S3/MinIO, and returns the extracted git bundle bytes.
 */
export async function runSandboxedWebDev(
  broker: SandboxBrokerClient,
  s3: S3ClientLike,
  job: SandboxJobInput,
  options: RunSandboxedWebDevOptions = {},
): Promise<{ bundleBytes: Buffer; logKey: string; exitCode: number }> {
  const bucket =
    options.logBucket ?? job.logBucket ?? process.env['S3_BUCKET'] ?? 'opencdre-artifacts';
  const logKey =
    job.logKey ??
    buildAttemptLogKey({
      orgId: job.orgId,
      taskId: job.taskId,
      attemptNo: job.attemptNo,
    });

  const streamedLines: string[] = [];
  let runResult: SandboxRunResult;

  try {
    runResult = await broker.runSandbox(job, {
      signal: options.signal,
      onLog: (entry) => {
        streamedLines.push(`[${entry.stream}] ${entry.chunk.replace(/\r?\n$/, '')}`);
        options.onLog?.(entry);
      },
    });
  } catch (err) {
    if (streamedLines.length > 0) {
      await uploadCompressedRunLog(s3, {
        bucket,
        key: logKey,
        lines: streamedLines,
        metadata: {
          task_id: job.taskId,
          attempt_no: String(job.attemptNo),
          lease_epoch: String(job.leaseEpoch),
          status: 'error',
        },
      }).catch(() => {});
    }
    throw err;
  }

  const linesToStore = runResult.logs.length > 0 ? runResult.logs : streamedLines;
  await uploadCompressedRunLog(s3, {
    bucket,
    key: logKey,
    lines: linesToStore,
    metadata: {
      task_id: job.taskId,
      attempt_no: String(job.attemptNo),
      lease_epoch: String(job.leaseEpoch),
      exit_code: String(runResult.exitCode),
    },
  });

  return {
    bundleBytes: runResult.bundleBytes,
    logKey,
    exitCode: runResult.exitCode,
  };
}

/**
 * Reaps any orphaned sandbox containers for `taskId` with `opencdre.lease_epoch <= maxLeaseEpoch`.
 */
export async function killExpiredContainers(
  broker: SandboxBrokerClient,
  taskId: string,
  maxLeaseEpoch: number,
): Promise<number> {
  return await broker.killExpiredContainers(taskId, maxLeaseEpoch);
}
