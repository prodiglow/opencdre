import { createPrivateKey, createPublicKey } from 'node:crypto';
import { SignJWT, importPKCS8, importSPKI, jwtVerify, type JWTPayload } from 'jose';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_ARTIFACT_TTL_SECONDS = 300;
const MAX_ARTIFACT_TTL_SECONDS = 3600;
const TOKEN_USE_ARTIFACT_VIEWER = 'artifact_viewer';

export class ArtifactTokenError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ArtifactTokenError';
    this.code = code;
  }
}

export interface ArtifactViewerClaims {
  orgId: string;
  squadId: string;
  userId: string;
  objectKey: string;
  bucket?: string;
  iat?: number;
  exp: number;
}

export interface SignArtifactViewerTokenInput {
  orgId: string;
  squadId: string;
  userId: string;
  objectKey: string;
  bucket?: string;
  ttlSeconds?: number;
}

export type ArtifactTokenSignerConfig =
  | { privateKeyPem: string }
  | { hmacSecret: string };

export type ArtifactTokenVerifierConfig =
  | { publicKeyPem: string }
  | { privateKeyPem: string }
  | { hmacSecret: string };

function normalizePem(raw: string): string {
  return raw.includes('\n') ? raw : raw.replace(/\\n/g, '\n');
}

export function isSafeObjectKey(key: string): boolean {
  if (!key || key.length === 0) {
    return false;
  }
  if (
    key.startsWith('/') ||
    key.endsWith('/') ||
    key.includes('..') ||
    key.includes('\\') ||
    key.includes('\0')
  ) {
    return false;
  }
  const segments = key.split('/');
  return segments.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

function assertUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new ArtifactTokenError('INVALID_CLAIMS', `${field} must be a valid UUID`);
  }
  return value;
}

/**
 * Signs a short-TTL artifact viewer JWT (`EdDSA` via Ed25519 or `HS256` via HMAC secret)
 * bound strictly to `(orgId, squadId, userId, objectKey)` and tagged `token_use: 'artifact_viewer'`
 * to prevent cross-protocol replay with sandbox task tokens.
 */
export async function signArtifactViewerToken(
  signer: ArtifactTokenSignerConfig,
  input: SignArtifactViewerTokenInput,
): Promise<string> {
  const orgId = assertUuid(input.orgId, 'orgId');
  const squadId = assertUuid(input.squadId, 'squadId');
  const userId = assertUuid(input.userId, 'userId');
  if (!isSafeObjectKey(input.objectKey)) {
    throw new ArtifactTokenError('UNSAFE_OBJECT_KEY', 'Unsafe artifact object key');
  }

  const requestedTtl = input.ttlSeconds ?? DEFAULT_ARTIFACT_TTL_SECONDS;
  const ttlSeconds = Math.max(1, Math.min(Math.trunc(requestedTtl), MAX_ARTIFACT_TTL_SECONDS));
  const nowSec = Math.floor(Date.now() / 1000);

  const payload: JWTPayload = {
    token_use: TOKEN_USE_ARTIFACT_VIEWER,
    org_id: orgId,
    squad_id: squadId,
    user_id: userId,
    object_key: input.objectKey,
    ...(input.bucket ? { bucket: input.bucket } : {}),
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };

  if ('privateKeyPem' in signer) {
    const privateKey = await importPKCS8(normalizePem(signer.privateKeyPem), 'EdDSA');
    return await new SignJWT(payload)
      .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
      .sign(privateKey);
  }

  if (!signer.hmacSecret || signer.hmacSecret.length === 0) {
    throw new ArtifactTokenError('CONFIG_ERROR', 'Artifact signing secret is required');
  }
  const secretKey = new TextEncoder().encode(signer.hmacSecret);
  return await new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .sign(secretKey);
}

async function resolveVerificationKey(verifier: ArtifactTokenVerifierConfig) {
  if ('publicKeyPem' in verifier) {
    return {
      key: await importSPKI(normalizePem(verifier.publicKeyPem), 'EdDSA'),
      algorithms: ['EdDSA'] as string[],
    };
  }
  if ('privateKeyPem' in verifier) {
    const priv = createPrivateKey(normalizePem(verifier.privateKeyPem));
    const pubPem = createPublicKey(priv).export({ type: 'spki', format: 'pem' }).toString();
    return {
      key: await importSPKI(pubPem, 'EdDSA'),
      algorithms: ['EdDSA'] as string[],
    };
  }
  if (!verifier.hmacSecret || verifier.hmacSecret.length === 0) {
    throw new ArtifactTokenError('CONFIG_ERROR', 'Artifact verification secret is required');
  }
  return {
    key: new TextEncoder().encode(verifier.hmacSecret),
    algorithms: ['HS256'] as string[],
  };
}

/**
 * Verifies an artifact viewer token and validates its embedded tenant, user, and object key claims.
 */
export async function verifyArtifactViewerToken(
  verifier: ArtifactTokenVerifierConfig,
  token: string,
): Promise<ArtifactViewerClaims> {
  if (!token || token.trim().length === 0) {
    throw new ArtifactTokenError('MISSING_TOKEN', 'Artifact viewer token is required');
  }

  const { key, algorithms } = await resolveVerificationKey(verifier);

  let payload: JWTPayload;
  try {
    const verified = await jwtVerify(token.trim(), key, { algorithms });
    payload = verified.payload;
  } catch (err) {
    throw new ArtifactTokenError(
      'INVALID_TOKEN',
      err instanceof Error ? err.message : 'Invalid or expired artifact viewer token',
    );
  }

  if (payload['token_use'] !== TOKEN_USE_ARTIFACT_VIEWER) {
    throw new ArtifactTokenError('INVALID_TOKEN_USE', 'Token is not an artifact viewer token');
  }

  const orgId = assertUuid(payload['org_id'], 'org_id');
  const squadId = assertUuid(payload['squad_id'], 'squad_id');
  const userId = assertUuid(payload['user_id'], 'user_id');
  const objectKey = payload['object_key'];
  if (typeof objectKey !== 'string' || !isSafeObjectKey(objectKey)) {
    throw new ArtifactTokenError('UNSAFE_OBJECT_KEY', 'Invalid object_key claim');
  }

  const bucket = payload['bucket'];
  if (bucket !== undefined && (typeof bucket !== 'string' || bucket.trim().length === 0)) {
    throw new ArtifactTokenError('INVALID_CLAIMS', 'Invalid bucket claim');
  }

  const exp = typeof payload.exp === 'number' ? payload.exp : 0;
  if (!exp) {
    throw new ArtifactTokenError('INVALID_CLAIMS', 'Token exp claim is required');
  }

  return {
    orgId,
    squadId,
    userId,
    objectKey,
    ...(bucket ? { bucket } : {}),
    ...(typeof payload.iat === 'number' ? { iat: payload.iat } : {}),
    exp,
  };
}
