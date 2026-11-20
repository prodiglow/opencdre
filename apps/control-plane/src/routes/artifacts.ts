import { Readable } from 'node:stream';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { withScopedContext, type PoolLike } from '@opencdre/db';
import type { Context } from 'hono';
import {
  ArtifactTokenError,
  isSafeObjectKey,
  verifyArtifactViewerToken,
  type ArtifactTokenVerifierConfig,
  type ArtifactViewerClaims,
} from '../artifact-token.js';

export interface ArtifactObjectOutput {
  Body?: unknown;
  ContentType?: string;
  ContentEncoding?: string;
  ContentLength?: number;
}

export interface ArtifactS3ClientLike {
  send(command: GetObjectCommand): Promise<ArtifactObjectOutput>;
}

export interface ArtifactRouteDeps {
  appPool: PoolLike;
  s3: ArtifactS3ClientLike;
  s3Bucket: string;
  artifactTokenVerifier: ArtifactTokenVerifierConfig;
}

function extractRawSuffixAfterArtifacts(rawUrl: string): string | null {
  const withoutOrigin = rawUrl.replace(/^[a-z]+:\/\/[^/?#]+/i, '');
  const pathOnly = withoutOrigin.split(/[?#]/, 1)[0] ?? '';
  const prefix = '/artifacts/';
  const idx = pathOnly.indexOf(prefix);
  if (idx === -1) {
    return null;
  }
  return pathOnly.slice(idx + prefix.length);
}

function hasUnsafeRawEncoding(rawSuffix: string): boolean {
  if (!rawSuffix || rawSuffix.startsWith('/') || rawSuffix.endsWith('/')) {
    return true;
  }
  const lower = rawSuffix.toLowerCase();
  if (
    lower.includes('..') ||
    lower.includes('%2e%2e') ||
    lower.includes('%2e.') ||
    lower.includes('.%2e') ||
    lower.includes('\\') ||
    lower.includes('%5c') ||
    lower.includes('\0') ||
    lower.includes('%00') ||
    lower.includes('//') ||
    lower.includes('%2f%2f')
  ) {
    return true;
  }
  return false;
}

function extractRequestedObjectKey(c: Context): string | null {
  const rawSuffix = extractRawSuffixAfterArtifacts(c.req.raw.url);
  if (rawSuffix !== null) {
    if (hasUnsafeRawEncoding(rawSuffix)) {
      return null;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSuffix);
    } catch {
      return null;
    }
    return isSafeObjectKey(decoded) ? decoded : null;
  }

  const fallback = c.req.path.startsWith('/artifacts/')
    ? c.req.path.slice('/artifacts/'.length)
    : '';
  return isSafeObjectKey(fallback) ? fallback : null;
}

function extractViewerToken(c: Context): string | undefined {
  const queryToken = c.req.query('token')?.trim();
  if (queryToken) {
    return queryToken;
  }
  const authHeader = c.req.header('authorization');
  if (!authHeader) {
    return undefined;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim();
}

function inferContentType(key: string): string {
  const lower = key.toLowerCase();
  if (lower.endsWith('.log.gz') || lower.endsWith('.gz')) {
    return 'application/gzip';
  }
  if (lower.endsWith('.log') || lower.endsWith('.txt')) {
    return 'text/plain; charset=utf-8';
  }
  if (lower.endsWith('.json')) {
    return 'application/json; charset=utf-8';
  }
  if (lower.endsWith('.png')) {
    return 'image/png';
  }
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    return 'image/jpeg';
  }
  if (lower.endsWith('.webp')) {
    return 'image/webp';
  }
  if (lower.endsWith('.mp4')) {
    return 'video/mp4';
  }
  return 'application/octet-stream';
}

type ResponseBody = NonNullable<ConstructorParameters<typeof Response>[0]>;

function toResponseBody(body: unknown): ResponseBody | null {
  if (body === null || body === undefined) {
    return null;
  }
  if (body instanceof ReadableStream) {
    return body as ReadableStream<Uint8Array>;
  }
  if (body instanceof Uint8Array) {
    const copy = new Uint8Array(body.byteLength);
    copy.set(body);
    return copy;
  }
  if (typeof body === 'string') {
    return body;
  }
  const maybeSdkStream = body as { transformToWebStream?: () => ReadableStream<Uint8Array> };
  if (typeof maybeSdkStream.transformToWebStream === 'function') {
    return maybeSdkStream.transformToWebStream();
  }
  if (body instanceof Readable || typeof (body as { pipe?: unknown }).pipe === 'function') {
    return Readable.toWeb(body as Readable) as unknown as ReadableStream<Uint8Array>;
  }
  return null;
}

function isS3NotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const rec = err as { name?: unknown; Code?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return (
    rec.name === 'NoSuchKey' ||
    rec.Code === 'NoSuchKey' ||
    rec.$metadata?.httpStatusCode === 404
  );
}

/**
 * Handles `GET /artifacts/*`:
 * - Blocks path traversal (`..`, `\`, `\0`, leading `/`, empty segments) with `403`.
 * - Verifies short-TTL signed artifact viewer token (`401` on invalid/missing/expired).
 * - Enforces exact `claims.objectKey === requestedKey` and active `squad_memberships.revoked_at IS NULL`
 *   inside RLS `withScopedContext(appPool, ...)` (`403` otherwise).
 * - Streams from S3/MinIO with `Cache-Control: private, no-store`.
 */
export async function handleGetArtifact(
  c: Context,
  deps: ArtifactRouteDeps,
): Promise<Response> {
  const requestedKey = extractRequestedObjectKey(c);
  if (!requestedKey) {
    return c.json(
      {
        error: {
          code: 'FORBIDDEN',
          message: 'Invalid or unsafe artifact path',
        },
      },
      403,
    );
  }

  const rawToken = extractViewerToken(c);
  if (!rawToken) {
    return c.json(
      {
        error: {
          code: 'UNAUTHORIZED',
          message: 'Artifact viewer token is required',
        },
      },
      401,
    );
  }

  let claims: ArtifactViewerClaims;
  try {
    claims = await verifyArtifactViewerToken(deps.artifactTokenVerifier, rawToken);
  } catch (err) {
    const message =
      err instanceof ArtifactTokenError ? err.message : 'Invalid artifact viewer token';
    return c.json(
      {
        error: {
          code: 'UNAUTHORIZED',
          message,
        },
      },
      401,
    );
  }

  if (claims.objectKey !== requestedKey) {
    return c.json(
      {
        error: {
          code: 'FORBIDDEN',
          message: 'Artifact viewer token is not scoped to the requested object',
        },
      },
      403,
    );
  }

  if (claims.bucket && claims.bucket !== deps.s3Bucket) {
    return c.json(
      {
        error: {
          code: 'FORBIDDEN',
          message: 'Artifact viewer token bucket mismatch',
        },
      },
      403,
    );
  }

  const isActiveMember = await withScopedContext(
    deps.appPool,
    {
      orgId: claims.orgId,
      squadId: claims.squadId,
      maxVisibility: 'contractor_safe',
    },
    async (client) => {
      const res = await client.query<{ active: number }>(
        `SELECT 1 AS active
         FROM squad_memberships
         WHERE org_id = $1
           AND squad_id = $2
           AND user_id = $3
           AND revoked_at IS NULL
         LIMIT 1`,
        [claims.orgId, claims.squadId, claims.userId],
      );
      return res.rows.length > 0;
    },
  );

  if (!isActiveMember) {
    return c.json(
      {
        error: {
          code: 'FORBIDDEN',
          message: 'Squad membership is missing or revoked',
        },
      },
      403,
    );
  }

  try {
    const obj = await deps.s3.send(
      new GetObjectCommand({
        Bucket: deps.s3Bucket,
        Key: requestedKey,
      }),
    );

    const responseBody = toResponseBody(obj.Body);
    if (responseBody === null) {
      return c.json(
        {
          error: {
            code: 'NOT_FOUND',
            message: 'Artifact object body is empty',
          },
        },
        404,
      );
    }

    const headers = new Headers({
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': obj.ContentType || inferContentType(requestedKey),
    });
    if (obj.ContentEncoding) {
      headers.set('Content-Encoding', obj.ContentEncoding);
    }
    if (typeof obj.ContentLength === 'number' && Number.isFinite(obj.ContentLength)) {
      headers.set('Content-Length', String(obj.ContentLength));
    }

    return new Response(responseBody, {
      status: 200,
      headers,
    });
  } catch (err) {
    if (isS3NotFoundError(err)) {
      return c.json(
        {
          error: {
            code: 'NOT_FOUND',
            message: 'Artifact not found',
          },
        },
        404,
      );
    }
    throw err;
  }
}
