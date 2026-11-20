import { signTaskToken } from '@opencdre/crypto';

export const EMBEDDING_DIMENSIONS = 1536;
export const DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-small';
export const DEFAULT_EMBEDDING_BUDGET_MICRO_USD = 1_000_000;
export const DEFAULT_EMBEDDING_TTL_SECONDS = 120;

export interface EmbedTextOptions {
  tokenProxyUrl: string;
  privateKeyPem: string;
  orgId: string;
  squadId: string;
  model?: string;
  maxBudgetMicroUsd?: number;
  ttlSeconds?: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

/**
 * Validates that an embedding vector is a finite 1536-dimensional numeric array.
 */
export function assertValidEmbeddingVector(vector: unknown): number[] {
  if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
    const actual = Array.isArray(vector) ? vector.length : typeof vector;
    throw new Error(
      `Expected ${EMBEDDING_DIMENSIONS}-dimensional embedding vector, received ${String(actual)}`,
    );
  }
  for (let i = 0; i < vector.length; i += 1) {
    const val = vector[i];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw new Error(`Invalid non-finite embedding value at index ${i}`);
    }
  }
  return vector as number[];
}

/**
 * Formats a validated 1536-dimensional embedding vector as a pgvector literal string.
 */
export function formatPgVector(vector: number[]): string {
  const valid = assertValidEmbeddingVector(vector);
  return `[${valid.join(',')}]`;
}

/**
 * Mints a short-TTL Ed25519 operational token scoped to `squad_ops:<squadId>:<YYYY-MM-DD>`
 * and calls `apps/token-proxy`'s `/v1/embeddings` endpoint with `dimensions: 1536`.
 */
export async function embedText(input: string, options: EmbedTextOptions): Promise<number[]> {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new Error('Embedding input must be a non-empty string');
  }
  if (!options.tokenProxyUrl) {
    throw new Error('tokenProxyUrl is required for embeddings');
  }
  if (!options.privateKeyPem) {
    throw new Error('privateKeyPem is required for embeddings');
  }
  if (!options.orgId || !options.squadId) {
    throw new Error('orgId and squadId are required for embeddings');
  }

  const now = (options.now ?? (() => new Date()))();
  const nowSec = Math.floor(now.getTime() / 1000);
  const utcDate = now.toISOString().slice(0, 10);
  const ttlSeconds = Math.max(10, Math.trunc(options.ttlSeconds ?? DEFAULT_EMBEDDING_TTL_SECONDS));
  const model = options.model ?? DEFAULT_EMBEDDING_MODEL;
  const maxBudgetMicroUsd = Math.max(
    0,
    Math.trunc(options.maxBudgetMicroUsd ?? DEFAULT_EMBEDDING_BUDGET_MICRO_USD),
  );

  const token = await signTaskToken(options.privateKeyPem, {
    org_id: options.orgId,
    squad_id: options.squadId,
    budget_key: `squad_ops:${options.squadId}:${utcDate}`,
    purpose: 'embeddings',
    allowed_models: [model],
    allowed_tiers: ['embeddings'],
    max_budget_micro_usd: maxBudgetMicroUsd,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  });

  const baseUrl = options.tokenProxyUrl.replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const response = await fetchImpl(`${baseUrl}/v1/embeddings`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      model,
      input,
      dimensions: EMBEDDING_DIMENSIONS,
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(
      `Embeddings request failed with HTTP ${response.status}: ${errText || response.statusText}`,
    );
  }

  const json = (await response.json()) as {
    data?: Array<{ embedding?: unknown }>;
  };

  const rawEmbedding = json?.data?.[0]?.embedding;
  return assertValidEmbeddingVector(rawEmbedding);
}
