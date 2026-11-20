import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import {
  buildSandboxContainerConfig,
  SANDBOX_IMAGE,
  SANDBOX_NETWORK,
  type ContainerCreateOptions,
  type SandboxJobInput,
} from '@opencdre/sandbox';
import type Dockerode from 'dockerode';
import * as tar from 'tar-stream';

export const BUNDLE_CONTAINER_PATH = '/workspace/.opencdre-attempt.bundle';
export const BUNDLE_ARCHIVE_ENTRY_NAME = '.opencdre-attempt.bundle';
export const DEFAULT_MAX_BUNDLE_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_RUN_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes

export class InvalidBundleArchiveError extends Error {
  readonly statusCode = 422;
  readonly code:
    | 'INVALID_WORKSPACE_TAR'
    | 'REJECTED_NON_REGULAR_FILE'
    | 'REJECTED_MULTIPLE_ARCHIVE_ENTRIES'
    | 'REJECTED_UNEXPECTED_ARCHIVE_ENTRY'
    | 'EMPTY_ARCHIVE'
    | 'BUNDLE_TOO_LARGE';

  constructor(
    code:
      | 'INVALID_WORKSPACE_TAR'
      | 'REJECTED_NON_REGULAR_FILE'
      | 'REJECTED_MULTIPLE_ARCHIVE_ENTRIES'
      | 'REJECTED_UNEXPECTED_ARCHIVE_ENTRY'
      | 'EMPTY_ARCHIVE'
      | 'BUNDLE_TOO_LARGE',
    message: string,
  ) {
    super(message);
    this.name = 'InvalidBundleArchiveError';
    this.code = code;
  }
}

export interface DockerContainerSummary {
  Id: string;
  Labels?: Record<string, string>;
}

export interface DockerContainerLike {
  id: string;
  putArchive(file: Buffer | NodeJS.ReadableStream, options: { path: string }): Promise<unknown>;
  attach(options: {
    stream: boolean;
    stdout: boolean;
    stderr: boolean;
    logs?: boolean;
  }): Promise<NodeJS.ReadableStream>;
  start(): Promise<unknown>;
  wait(): Promise<{ StatusCode?: number }>;
  getArchive(options: { path: string }): Promise<NodeJS.ReadableStream>;
  remove(options?: { force?: boolean; v?: boolean }): Promise<unknown>;
}

export interface DockerLike {
  ping(): Promise<unknown>;
  createContainer(options: ContainerCreateOptions): Promise<DockerContainerLike>;
  listContainers(options?: {
    all?: boolean;
    filters?: Record<string, string[]> | string;
  }): Promise<DockerContainerSummary[]>;
  getContainer(id: string): DockerContainerLike;
}

/**
 * Wraps a real `dockerode` client instance into the minimal `DockerLike` interface.
 */
export function createDockerodeAdapter(docker: Dockerode): DockerLike {
  const wrapContainer = (container: Dockerode.Container): DockerContainerLike => ({
    id: container.id,
    putArchive: (file, options) => container.putArchive(file, options),
    attach: (options) => container.attach(options),
    start: () => container.start(),
    wait: () => container.wait() as Promise<{ StatusCode?: number }>,
    getArchive: (options) => container.getArchive(options),
    remove: (options) => container.remove(options),
  });

  return {
    ping: () => docker.ping(),
    createContainer: async (options) =>
      wrapContainer(await docker.createContainer(options as Dockerode.ContainerCreateOptions)),
    listContainers: async (options) =>
      (await docker.listContainers(options as Dockerode.ContainerListOptions)) as DockerContainerSummary[],
    getContainer: (id) => wrapContainer(docker.getContainer(id)),
  };
}

/**
 * Encodes a payload chunk into Docker's 8-byte multiplexed non-TTY stream frame.
 */
export function encodeDockerMuxFrame(streamType: 1 | 2, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function demuxDockerStream(
  stream: NodeJS.ReadableStream,
  onLog: (entry: { stream: 'stdout' | 'stderr'; chunk: string }) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    stream.on('data', (chunk: Buffer | string) => {
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      buffer = Buffer.concat([buffer, piece]);

      while (buffer.length > 0) {
        if (buffer.length < 8) {
          break;
        }
        const streamByte = buffer[0]!;
        const isMuxHeader =
          (streamByte === 0 || streamByte === 1 || streamByte === 2) &&
          buffer[1] === 0 &&
          buffer[2] === 0 &&
          buffer[3] === 0;

        if (!isMuxHeader) {
          onLog({ stream: 'stdout', chunk: buffer.toString('utf8') });
          buffer = Buffer.alloc(0);
          break;
        }

        const frameSize = buffer.readUInt32BE(4);
        if (buffer.length < 8 + frameSize) {
          break;
        }

        const payload = buffer.subarray(8, 8 + frameSize);
        buffer = buffer.subarray(8 + frameSize);
        if (payload.length > 0) {
          onLog({
            stream: streamByte === 2 ? 'stderr' : 'stdout',
            chunk: payload.toString('utf8'),
          });
        }
      }
    });

    stream.on('end', () => {
      if (buffer.length > 0) {
        onLog({ stream: 'stdout', chunk: buffer.toString('utf8') });
        buffer = Buffer.alloc(0);
      }
      finishResolve();
    });

    stream.on('close', () => {
      finishResolve();
    });

    stream.on('error', (err) => {
      finishReject(err);
    });
  });
}

const ALLOWED_WORKSPACE_TAR_TYPES = new Set([
  'file',
  'contiguous-file',
  'directory',
  'symlink',
  'link',
]);

function assertSafeArchiveEntryName(name: string): string {
  if (!name || name.includes('\0')) {
    throw new InvalidBundleArchiveError(
      'INVALID_WORKSPACE_TAR',
      'Archive entry name must be non-empty and must not contain null bytes',
    );
  }
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new InvalidBundleArchiveError(
      'INVALID_WORKSPACE_TAR',
      `Archive entry must not be absolute: ${name}`,
    );
  }
  const segments = normalized.split('/');
  if (segments.includes('..')) {
    throw new InvalidBundleArchiveError(
      'INVALID_WORKSPACE_TAR',
      `Archive entry contains path traversal: ${name}`,
    );
  }
  return normalized;
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk);
  }
  return Buffer.from(String(chunk), 'utf8');
}

/**
 * Rewrites every entry in a workspace tar archive to `uid: 1000, gid: 1000`
 * while rejecting path traversal or absolute paths before `container.putArchive()`.
 */
export async function normalizeWorkspaceTar(inputTar: Buffer): Promise<Buffer> {
  if (!Buffer.isBuffer(inputTar) || inputTar.length === 0) {
    throw new InvalidBundleArchiveError('INVALID_WORKSPACE_TAR', 'Workspace tar buffer is empty');
  }

  const extract = tar.extract();
  const pack = tar.pack();
  const outputChunks: Buffer[] = [];
  pack.on('data', (chunk: unknown) => outputChunks.push(toBuffer(chunk)));

  const packDone = new Promise<void>((resolve, reject) => {
    pack.on('end', resolve);
    pack.on('error', reject);
  });

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      extract.destroy();
      pack.destroy();
      reject(err);
    };

    extract.on('entry', (header, entryStream, next) => {
      try {
        const safeName = assertSafeArchiveEntryName(header.name);
        if (!header.type || !ALLOWED_WORKSPACE_TAR_TYPES.has(header.type)) {
          throw new InvalidBundleArchiveError(
            'INVALID_WORKSPACE_TAR',
            `Unsupported workspace tar entry type "${String(header.type)}" for ${safeName}`,
          );
        }

        if (header.type === 'symlink') {
          const rawLink = header.linkname;
          if (typeof rawLink !== 'string' || rawLink.length === 0 || rawLink.includes('\0')) {
            throw new InvalidBundleArchiveError(
              'INVALID_WORKSPACE_TAR',
              `Workspace tar symlink missing valid linkname: ${safeName}`,
            );
          }
          const linkTarget = rawLink.replace(/\\/g, '/');
          if (linkTarget.startsWith('/') || /^[A-Za-z]:/.test(linkTarget)) {
            throw new InvalidBundleArchiveError(
              'INVALID_WORKSPACE_TAR',
              `Workspace tar symlink escapes /workspace: ${safeName} -> ${rawLink}`,
            );
          }
          const entryParent = path.posix.dirname(safeName.replace(/\/+$/, '') || '.');
          const resolved = path.posix.resolve('/workspace', entryParent, linkTarget);
          if (resolved !== '/workspace' && !resolved.startsWith('/workspace/')) {
            throw new InvalidBundleArchiveError(
              'INVALID_WORKSPACE_TAR',
              `Workspace tar symlink escapes /workspace: ${safeName} -> ${rawLink}`,
            );
          }
        } else if (header.type === 'link') {
          const rawLink = header.linkname;
          if (typeof rawLink !== 'string' || rawLink.length === 0 || rawLink.includes('\0')) {
            throw new InvalidBundleArchiveError(
              'INVALID_WORKSPACE_TAR',
              `Workspace tar hardlink missing valid linkname: ${safeName}`,
            );
          }
          const linkTarget = rawLink.replace(/\\/g, '/');
          if (
            linkTarget.startsWith('/') ||
            /^[A-Za-z]:/.test(linkTarget) ||
            linkTarget.split('/').includes('..')
          ) {
            throw new InvalidBundleArchiveError(
              'INVALID_WORKSPACE_TAR',
              `Workspace tar hardlink escapes /workspace: ${safeName} -> ${rawLink}`,
            );
          }
          const resolved = path.posix.resolve('/workspace', linkTarget);
          if (!resolved.startsWith('/workspace/')) {
            throw new InvalidBundleArchiveError(
              'INVALID_WORKSPACE_TAR',
              `Workspace tar hardlink escapes /workspace: ${safeName} -> ${rawLink}`,
            );
          }
        }

        const chunks: Buffer[] = [];
        entryStream.on('data', (chunk: unknown) => chunks.push(toBuffer(chunk)));
        entryStream.on('error', fail);
        entryStream.on('end', () => {
          const body = Buffer.concat(chunks);
          const normalizedHeader: tar.Header = {
            ...header,
            name: safeName,
            uid: 1000,
            gid: 1000,
            uname: 'sandbox',
            gname: 'sandbox',
            pax: null,
            ...(header.type === 'file' || header.type === 'contiguous-file'
              ? { size: body.length }
              : {}),
          };

          if (header.type === 'file' || header.type === 'contiguous-file') {
            pack.entry(normalizedHeader, body, (err) => {
              if (err) fail(err);
              else next();
            });
          } else {
            pack.entry(normalizedHeader, (err) => {
              if (err) fail(err);
              else next();
            });
          }
        });
      } catch (err) {
        entryStream.resume();
        fail(err);
      }
    });

    extract.on('finish', () => {
      if (settled) return;
      settled = true;
      pack.finalize();
      resolve();
    });

    extract.on('error', (err) => fail(err));
    Readable.from(inputTar).pipe(extract);
  });

  await packDone;
  return Buffer.concat(outputChunks);
}

/**
 * Extracts strictly one regular file (`type === 'file'`) named `.opencdre-attempt.bundle`
 * from a Docker `getArchive()` tar stream. Rejects symlinks, hardlinks, directories, multi-entry
 * archives, traversal names, and oversized payloads.
 */
export async function extractSingleBundleFromArchive(
  archiveStream: NodeJS.ReadableStream,
  maxBundleBytes: number = DEFAULT_MAX_BUNDLE_BYTES,
): Promise<Buffer> {
  const extract = tar.extract();
  let entryCount = 0;
  let bundleBytes: Buffer | null = null;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      extract.destroy();
      const destroyable = archiveStream as unknown as { destroy?: () => void };
      if (typeof destroyable.destroy === 'function') {
        destroyable.destroy();
      }
      reject(err);
    };

    extract.on('entry', (header, entryStream, next) => {
      entryCount += 1;
      if (entryCount > 1) {
        entryStream.resume();
        fail(
          new InvalidBundleArchiveError(
            'REJECTED_MULTIPLE_ARCHIVE_ENTRIES',
            'getArchive() returned more than one tar entry',
          ),
        );
        return;
      }

      if (header.type !== 'file') {
        entryStream.resume();
        fail(
          new InvalidBundleArchiveError(
            'REJECTED_NON_REGULAR_FILE',
            `Refusing non-regular tar entry type "${String(header.type)}" for ${header.name}`,
          ),
        );
        return;
      }

      const normalizedName = header.name.replace(/\\/g, '/').replace(/^\.\//, '');
      if (
        normalizedName !== BUNDLE_ARCHIVE_ENTRY_NAME ||
        normalizedName.includes('..') ||
        normalizedName.includes('/')
      ) {
        entryStream.resume();
        fail(
          new InvalidBundleArchiveError(
            'REJECTED_UNEXPECTED_ARCHIVE_ENTRY',
            `Unexpected tar archive entry name: ${header.name}`,
          ),
        );
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      entryStream.on('data', (rawChunk: unknown) => {
        const chunk = toBuffer(rawChunk);
        totalBytes += chunk.length;
        if (totalBytes > maxBundleBytes) {
          fail(
            new InvalidBundleArchiveError(
              'BUNDLE_TOO_LARGE',
              `Attempt bundle exceeds maximum allowed size (${maxBundleBytes} bytes)`,
            ),
          );
          return;
        }
        chunks.push(chunk);
      });
      entryStream.on('error', fail);
      entryStream.on('end', () => {
        bundleBytes = Buffer.concat(chunks);
        next();
      });
    });

    extract.on('finish', () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    });

    extract.on('error', (err) => fail(err));
    archiveStream.on('error', (err) => fail(err));
    archiveStream.pipe(extract);
  });

  if (entryCount === 0 || bundleBytes === null) {
    throw new InvalidBundleArchiveError('EMPTY_ARCHIVE', 'getArchive() returned an empty tar archive');
  }

  return bundleBytes;
}

function isDockerNotFoundError(err: unknown): boolean {
  if (err instanceof InvalidBundleArchiveError) {
    return false;
  }
  if (!err || typeof err !== 'object') {
    return false;
  }
  const statusCode = (err as { statusCode?: unknown }).statusCode;
  if (statusCode === 404) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /no such (container|file|directory)|could not find the file|404/i.test(message);
}

export interface ExecuteSandboxContainerOptions {
  docker: DockerLike;
  job: SandboxJobInput;
  workspaceTar?: Buffer;
  pinnedImage?: string;
  pinnedNetwork?: string;
  pinnedTokenProxyUrl?: string;
  pinnedEgressProxyUrl?: string;
  maxBundleBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLog?: (entry: { stream: 'stdout' | 'stderr'; chunk: string }) => void;
}

export interface ExecuteSandboxContainerResult {
  exitCode: number;
  bundleBytes: Buffer;
}

/**
 * Runs a single ephemeral sandbox container with pinned security flags, UID/GID 1000 tar
 * normalization, live stdout/stderr demuxing, strict regular-file bundle extraction, and
 * guaranteed `container.remove({ force: true, v: true })` cleanup in `finally`.
 */
export async function executeSandboxContainer(
  options: ExecuteSandboxContainerOptions,
): Promise<ExecuteSandboxContainerResult> {
  const { docker, job } = options;

  const containerConfig = buildSandboxContainerConfig({
    taskId: job.taskId,
    attemptNo: job.attemptNo,
    leaseEpoch: job.leaseEpoch,
    baseSha: job.baseSha,
    taskToken: job.taskToken,
    tokenProxyUrl: options.pinnedTokenProxyUrl,
    egressProxyUrl: options.pinnedEgressProxyUrl,
    cmd: job.cmd,
    preferredCli: job.preferredCli,
    prompt: job.prompt,
    verificationCommands: job.verificationCommands,
    memoryBytes: job.memoryBytes,
    nanoCpus: job.nanoCpus,
    pidsLimit: job.pidsLimit,
  });

  // Broker enforces pinned image and egress-isolated network regardless of caller inputs
  containerConfig.Image = options.pinnedImage ?? SANDBOX_IMAGE;
  containerConfig.HostConfig.NetworkMode = options.pinnedNetwork ?? SANDBOX_NETWORK;

  const normalizedTar = options.workspaceTar
    ? await normalizeWorkspaceTar(options.workspaceTar)
    : undefined;

  const timeoutMs = options.timeoutMs ?? job.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const maxBundleBytes = options.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES;

  let container: DockerContainerLike | undefined;
  let attachedStream: NodeJS.ReadableStream | undefined;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  try {
    container = await docker.createContainer(containerConfig);

    if (normalizedTar) {
      await container.putArchive(normalizedTar, { path: '/workspace' });
    }

    attachedStream = await container.attach({
      stream: true,
      stdout: true,
      stderr: true,
      logs: true,
    });

    const streamDone = demuxDockerStream(attachedStream, (entry) => {
      options.onLog?.(entry);
    });
    streamDone.catch(() => {});

    await container.start();

    const waitAndStream = Promise.all([container.wait(), streamDone]);
    waitAndStream.catch(() => {});

    const abortOrTimeout = new Promise<never>((_, reject) => {
      if (options.signal?.aborted) {
        reject(new Error('Sandbox execution aborted by client'));
        return;
      }

      const onAbort = () => reject(new Error('Sandbox execution aborted by client'));
      options.signal?.addEventListener('abort', onAbort, { once: true });

      timeoutHandle = setTimeout(() => {
        options.signal?.removeEventListener('abort', onAbort);
        reject(new Error(`Sandbox execution timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    const [waitResult] = await Promise.race([waitAndStream, abortOrTimeout]);
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = undefined;
    }

    const exitCode = typeof waitResult?.StatusCode === 'number' ? waitResult.StatusCode : 1;

    let bundleBytes: Buffer = Buffer.alloc(0);
    try {
      const archiveStream = await container.getArchive({ path: BUNDLE_CONTAINER_PATH });
      bundleBytes = await extractSingleBundleFromArchive(archiveStream, maxBundleBytes);
    } catch (err) {
      if (!isDockerNotFoundError(err)) {
        throw err;
      }
    }

    return {
      exitCode,
      bundleBytes,
    };
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
    if (attachedStream) {
      const destroyable = attachedStream as unknown as { destroy?: () => void };
      if (typeof destroyable.destroy === 'function') {
        destroyable.destroy();
      }
    }
    if (container) {
      await container.remove({ force: true, v: true }).catch(() => {});
    }
  }
}

/**
 * Reaps managed sandbox containers belonging to `taskId` (or all managed containers when omitted)
 * whose `opencdre.lease_epoch` is `<= maxLeaseEpoch`.
 */
export async function reapManagedContainers(
  docker: DockerLike,
  filter: { taskId?: string; maxLeaseEpoch?: number },
): Promise<string[]> {
  const labelFilters = ['opencdre.managed=true'];
  if (filter.taskId) {
    labelFilters.push(`opencdre.task_id=${filter.taskId}`);
  }

  const containers = await docker.listContainers({
    all: true,
    filters: { label: labelFilters },
  });

  const removedIds: string[] = [];

  for (const item of containers) {
    const labels = item.Labels ?? {};
    if (labels['opencdre.managed'] !== 'true') {
      continue;
    }
    if (filter.taskId && labels['opencdre.task_id'] !== filter.taskId) {
      continue;
    }
    if (filter.maxLeaseEpoch !== undefined) {
      const rawEpoch = labels['opencdre.lease_epoch'];
      if (rawEpoch === undefined || !/^-?\d+$/.test(rawEpoch)) {
        continue;
      }
      const epoch = Number.parseInt(rawEpoch, 10);
      if (epoch > filter.maxLeaseEpoch) {
        continue;
      }
    }

    try {
      await docker.getContainer(item.Id).remove({ force: true, v: true });
      removedIds.push(item.Id);
    } catch (err) {
      if (!isDockerNotFoundError(err)) {
        throw err;
      }
    }
  }

  return removedIds;
}

export { PassThrough };
