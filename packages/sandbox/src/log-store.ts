import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { PutObjectCommand } from '@aws-sdk/client-s3';

const gzipAsync = promisify(gzip);

export interface S3ClientLike {
  send(command: PutObjectCommand): Promise<unknown>;
}

export interface UploadRunLogInput {
  bucket: string;
  key: string;
  lines: string[] | string;
  metadata?: Record<string, string>;
}

export interface UploadRunLogResult {
  logKey: string;
  compressedBytes: number;
  uncompressedBytes: number;
}

function sanitizeSegment(segment: string, label: string): string {
  const trimmed = segment.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error(`Invalid ${label} segment for S3 log key: ${segment}`);
  }
  return trimmed;
}

export function buildAttemptLogKey(input: {
  orgId?: string;
  taskId: string;
  attemptNo: number;
}): string {
  const orgSegment = sanitizeSegment(input.orgId ?? 'default', 'orgId');
  const taskSegment = sanitizeSegment(input.taskId, 'taskId');
  if (!Number.isInteger(input.attemptNo) || input.attemptNo < 1) {
    throw new Error(`Invalid attemptNo for log key: ${String(input.attemptNo)}`);
  }
  return `logs/${orgSegment}/${taskSegment}/attempt-${input.attemptNo}.log.gz`;
}

function assertSafeObjectKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('..') || trimmed.includes('\\')) {
    throw new Error(`Unsafe S3 object key: ${key}`);
  }
  return trimmed;
}

/**
 * Gzips sandbox stdout/stderr logs and uploads them directly to S3/MinIO (zero Postgres writes).
 */
export async function uploadCompressedRunLog(
  s3: S3ClientLike,
  input: UploadRunLogInput,
): Promise<UploadRunLogResult> {
  if (!input.bucket || input.bucket.trim().length === 0) {
    throw new Error('S3 bucket is required');
  }
  const safeKey = assertSafeObjectKey(input.key);

  const rawText = Array.isArray(input.lines)
    ? input.lines.length > 0
      ? `${input.lines.join('\n')}\n`
      : ''
    : input.lines;

  const rawBuffer = Buffer.from(rawText, 'utf8');
  const compressed = await gzipAsync(rawBuffer);

  await s3.send(
    new PutObjectCommand({
      Bucket: input.bucket,
      Key: safeKey,
      Body: compressed,
      ContentType: 'text/plain; charset=utf-8',
      ContentEncoding: 'gzip',
      ...(input.metadata ? { Metadata: input.metadata } : {}),
    }),
  );

  return {
    logKey: safeKey,
    compressedBytes: compressed.length,
    uncompressedBytes: rawBuffer.length,
  };
}
