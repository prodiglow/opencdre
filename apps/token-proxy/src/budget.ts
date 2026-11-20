import type { QueryConfig, QueryResultRow } from 'pg';

export interface ProxyQueryResultLike<R extends QueryResultRow = any> {
  rows: R[];
  rowCount: number | null;
  command?: string;
}

export interface ProxySqlQueryable {
  query<R extends QueryResultRow = any, I extends any[] = any[]>(
    queryTextOrConfig: string | QueryConfig<I>,
    values?: I,
  ): Promise<ProxyQueryResultLike<R>>;
}

export interface ProxyPoolClientLike extends ProxySqlQueryable {
  release(err?: Error | boolean): void;
}

export interface ProxyPoolLike extends ProxySqlQueryable {
  connect(): Promise<ProxyPoolClientLike>;
  end(): Promise<void>;
}

export interface ModelPricing {
  inputMicroUsdPer1MTokens: bigint;
  outputMicroUsdPer1MTokens: bigint;
}

export type ModelTier = 'frontier' | 'balanced' | 'fast_bulk' | 'embeddings';

export const DEFAULT_PRICING_TABLE: Record<string, ModelPricing> = {
  // Anthropic
  'anthropic:claude-opus-4-1': {
    inputMicroUsdPer1MTokens: 15_000_000n,
    outputMicroUsdPer1MTokens: 75_000_000n,
  },
  'anthropic:claude-sonnet-4': {
    inputMicroUsdPer1MTokens: 3_000_000n,
    outputMicroUsdPer1MTokens: 15_000_000n,
  },
  'anthropic:claude-3-5-sonnet-20241022': {
    inputMicroUsdPer1MTokens: 3_000_000n,
    outputMicroUsdPer1MTokens: 15_000_000n,
  },
  'anthropic:claude-3-5-haiku-20241022': {
    inputMicroUsdPer1MTokens: 800_000n,
    outputMicroUsdPer1MTokens: 4_000_000n,
  },
  'anthropic:*': {
    inputMicroUsdPer1MTokens: 3_000_000n,
    outputMicroUsdPer1MTokens: 15_000_000n,
  },

  // OpenAI
  'openai:gpt-4o': {
    inputMicroUsdPer1MTokens: 2_500_000n,
    outputMicroUsdPer1MTokens: 10_000_000n,
  },
  'openai:gpt-4o-mini': {
    inputMicroUsdPer1MTokens: 150_000n,
    outputMicroUsdPer1MTokens: 600_000n,
  },
  'openai:o3': {
    inputMicroUsdPer1MTokens: 10_000_000n,
    outputMicroUsdPer1MTokens: 40_000_000n,
  },
  'openai:text-embedding-3-small': {
    inputMicroUsdPer1MTokens: 20_000n,
    outputMicroUsdPer1MTokens: 0n,
  },
  'openai:text-embedding-3-large': {
    inputMicroUsdPer1MTokens: 130_000n,
    outputMicroUsdPer1MTokens: 0n,
  },
  'openai:*': {
    inputMicroUsdPer1MTokens: 2_500_000n,
    outputMicroUsdPer1MTokens: 10_000_000n,
  },

  // DeepSeek
  'deepseek:deepseek-chat': {
    inputMicroUsdPer1MTokens: 270_000n,
    outputMicroUsdPer1MTokens: 1_100_000n,
  },
  'deepseek:deepseek-reasoner': {
    inputMicroUsdPer1MTokens: 550_000n,
    outputMicroUsdPer1MTokens: 2_190_000n,
  },
  'deepseek:*': {
    inputMicroUsdPer1MTokens: 270_000n,
    outputMicroUsdPer1MTokens: 1_100_000n,
  },

  // Qwen / DashScope
  'qwen:qwen-max': {
    inputMicroUsdPer1MTokens: 1_600_000n,
    outputMicroUsdPer1MTokens: 6_400_000n,
  },
  'qwen:qwen-plus': {
    inputMicroUsdPer1MTokens: 400_000n,
    outputMicroUsdPer1MTokens: 1_200_000n,
  },
  'qwen:qwen-turbo': {
    inputMicroUsdPer1MTokens: 50_000n,
    outputMicroUsdPer1MTokens: 200_000n,
  },
  'qwen:*': {
    inputMicroUsdPer1MTokens: 400_000n,
    outputMicroUsdPer1MTokens: 1_200_000n,
  },

  // Gemini
  'gemini:gemini-2.5-pro': {
    inputMicroUsdPer1MTokens: 1_250_000n,
    outputMicroUsdPer1MTokens: 10_000_000n,
  },
  'gemini:gemini-2.5-flash': {
    inputMicroUsdPer1MTokens: 150_000n,
    outputMicroUsdPer1MTokens: 600_000n,
  },
  'gemini:*': {
    inputMicroUsdPer1MTokens: 300_000n,
    outputMicroUsdPer1MTokens: 1_200_000n,
  },

  // OpenRouter
  'openrouter:*': {
    inputMicroUsdPer1MTokens: 3_000_000n,
    outputMicroUsdPer1MTokens: 15_000_000n,
  },

  // Tier defaults
  'tier:frontier': {
    inputMicroUsdPer1MTokens: 15_000_000n,
    outputMicroUsdPer1MTokens: 75_000_000n,
  },
  'tier:balanced': {
    inputMicroUsdPer1MTokens: 3_000_000n,
    outputMicroUsdPer1MTokens: 15_000_000n,
  },
  'tier:fast_bulk': {
    inputMicroUsdPer1MTokens: 800_000n,
    outputMicroUsdPer1MTokens: 4_000_000n,
  },
  'tier:embeddings': {
    inputMicroUsdPer1MTokens: 130_000n,
    outputMicroUsdPer1MTokens: 0n,
  },
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_RESERVATION_TTL_MS = 300_000;

export class BudgetExceededError extends Error {
  readonly code = 'BUDGET_EXCEEDED';
  readonly status = 402;
  readonly headroomMicroUsd: bigint;

  constructor(message: string, headroomMicroUsd: bigint = 0n) {
    super(message);
    this.name = 'BudgetExceededError';
    this.headroomMicroUsd = headroomMicroUsd;
  }
}

export function isUuid(value: string | undefined | null): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function parseBigInt(value: string | number | bigint): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(`Expected integer value for BIGINT conversion, received ${value}`);
    }
    return BigInt(value);
  }
  return BigInt(value);
}

export function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new Error('Denominator must be positive');
  }
  if (numerator <= 0n) {
    return 0n;
  }
  return (numerator + denominator - 1n) / denominator;
}

export function resolveModelPricing(
  provider: string,
  model: string,
  tier: ModelTier,
  customTable?: Record<string, ModelPricing>,
): ModelPricing {
  const exactCandidates = [`${provider}:${model}`, model];

  if (customTable) {
    for (const key of exactCandidates) {
      const found = customTable[key];
      if (found) {
        return found;
      }
    }
    const customTier = customTable[`tier:${tier}`];
    if (customTier) {
      return customTier;
    }
    if (tier !== 'embeddings') {
      const customProviderWildcard = customTable[`${provider}:*`];
      if (customProviderWildcard) {
        return customProviderWildcard;
      }
    }
  }

  for (const key of exactCandidates) {
    const found = DEFAULT_PRICING_TABLE[key];
    if (found) {
      return found;
    }
  }

  const tierDefault = DEFAULT_PRICING_TABLE[`tier:${tier}`];
  if (tierDefault) {
    return tierDefault;
  }

  const providerWildcard = DEFAULT_PRICING_TABLE[`${provider}:*`];
  if (providerWildcard) {
    return providerWildcard;
  }

  return DEFAULT_PRICING_TABLE['tier:balanced']!;
}

export function computeWorstCasePricing(pricings: ModelPricing[]): ModelPricing {
  if (pricings.length === 0) {
    return DEFAULT_PRICING_TABLE['tier:balanced']!;
  }

  let maxInput = 0n;
  let maxOutput = 0n;
  for (const p of pricings) {
    if (p.inputMicroUsdPer1MTokens > maxInput) {
      maxInput = p.inputMicroUsdPer1MTokens;
    }
    if (p.outputMicroUsdPer1MTokens > maxOutput) {
      maxOutput = p.outputMicroUsdPer1MTokens;
    }
  }

  return {
    inputMicroUsdPer1MTokens: maxInput,
    outputMicroUsdPer1MTokens: maxOutput,
  };
}

export function computeCostMicroUsd(
  inputTokens: number | bigint,
  outputTokens: number | bigint,
  pricing: ModelPricing,
): bigint {
  const safeInt = (val: number | bigint): bigint => {
    if (typeof val === 'bigint') {
      return val > 0n ? val : 0n;
    }
    if (!Number.isFinite(val)) {
      return 0n;
    }
    return BigInt(Math.max(0, Math.trunc(val)));
  };
  const inTokens = safeInt(inputTokens);
  const outTokens = safeInt(outputTokens);
  const inCost = ceilDivBigInt(inTokens * pricing.inputMicroUsdPer1MTokens, 1_000_000n);
  const outCost = ceilDivBigInt(outTokens * pricing.outputMicroUsdPer1MTokens, 1_000_000n);
  return inCost + outCost;
}

function measureValueBytes(value: unknown): number {
  if (typeof value === 'string') {
    return Buffer.byteLength(value, 'utf8');
  }
  if (value === null || value === undefined) {
    return 0;
  }
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return 0;
  }
}

export function estimateInputTokens(
  kind: 'chat' | 'embeddings',
  payload: {
    messages?: unknown[];
    system?: unknown;
    tools?: unknown;
    input?: unknown;
  },
): bigint {
  if (kind === 'embeddings') {
    const input = payload.input;
    if (typeof input === 'string') {
      const bytes = Buffer.byteLength(input, 'utf8');
      return BigInt(Math.max(1, Math.ceil(bytes / 3) + 4));
    }
    if (Array.isArray(input)) {
      let bytes = 0;
      for (const item of input) {
        bytes += measureValueBytes(item);
      }
      return BigInt(Math.max(1, Math.ceil(bytes / 3) + input.length * 4));
    }
    const bytes = measureValueBytes(input);
    return BigInt(Math.max(1, Math.ceil(bytes / 3) + 4));
  }

  let totalBytes = 0;
  let itemCount = 0;

  if (payload.system !== undefined) {
    totalBytes += measureValueBytes(payload.system);
    itemCount += 1;
  }
  if (Array.isArray(payload.messages)) {
    for (const msg of payload.messages) {
      totalBytes += measureValueBytes(msg);
      itemCount += 1;
    }
  }
  if (payload.tools !== undefined) {
    totalBytes += measureValueBytes(payload.tools);
    itemCount += 1;
  }

  return BigInt(Math.max(1, Math.ceil(totalBytes / 3) + itemCount * 4));
}

/**
 * Runs a callback inside a PostgreSQL transaction and destroys the pooled client
 * via `release(true)` if `ROLLBACK` fails so poisoned connections are never reused.
 */
export async function runTransaction<T>(
  pool: ProxyPoolLike,
  fn: (client: ProxyPoolClientLike) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let destroyConnection = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyConnection = true;
    }
    throw err;
  } finally {
    if (destroyConnection) {
      client.release(true);
    } else {
      client.release();
    }
  }
}

export interface ReserveBudgetInput {
  orgId: string;
  squadId?: string;
  taskId?: string;
  budgetKey: string;
  claimsMaxBudgetMicroUsd: bigint;
  estimatedInputTokens: bigint;
  requestedMaxTokens: bigint;
  worstCasePricing: ModelPricing;
  reservationTtlMs?: number;
  isEmbeddings?: boolean;
}

export type ReserveBudgetResult =
  | {
      ok: true;
      reservationId: string;
      reservedMicroUsd: bigint;
      clampedMaxTokens: bigint;
      effectiveMaxMicroUsd: bigint;
    }
  | {
      ok: false;
      reason: 'BUDGET_EXCEEDED';
      headroomMicroUsd: bigint;
    };

/**
 * Atomically auto-initializes the budget bucket if absent, acquires `FOR UPDATE`,
 * reaps expired reservations on that bucket, clamps `max_tokens` to remaining headroom,
 * and inserts an `open` budget reservation using strict integer BIGINT micro-USD math.
 */
export async function reserveBudget(
  proxyPool: ProxyPoolLike,
  input: ReserveBudgetInput,
): Promise<ReserveBudgetResult> {
  const ttlMs = input.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS;

  return runTransaction(proxyPool, async (client) => {
    await client.query(
      `INSERT INTO budgets (budget_key, org_id, max_budget_micro_usd, spent_micro_usd, reserved_micro_usd)
       VALUES ($1, $2, $3, 0, 0)
       ON CONFLICT (budget_key) DO NOTHING`,
      [input.budgetKey, input.orgId, input.claimsMaxBudgetMicroUsd.toString()],
    );

    const budgetRes = await client.query<{
      budget_key: string;
      org_id: string;
      max_budget_micro_usd: string | number | bigint;
      spent_micro_usd: string | number | bigint;
      reserved_micro_usd: string | number | bigint;
    }>(
      `SELECT budget_key, org_id, max_budget_micro_usd, spent_micro_usd, reserved_micro_usd
       FROM budgets
       WHERE budget_key = $1
       FOR UPDATE`,
      [input.budgetKey],
    );

    const budgetRow = budgetRes.rows[0];
    if (!budgetRow) {
      throw new Error(`Budget row missing after upsert for key "${input.budgetKey}"`);
    }

    const rowMax = parseBigInt(budgetRow.max_budget_micro_usd);
    const effectiveMax =
      rowMax < input.claimsMaxBudgetMicroUsd ? rowMax : input.claimsMaxBudgetMicroUsd;
    const spent = parseBigInt(budgetRow.spent_micro_usd);
    let reserved = parseBigInt(budgetRow.reserved_micro_usd);

    // Reap expired open reservations for this bucket under the same row lock
    const reapRes = await client.query<{
      reclaimed: string | number | bigint;
    }>(
      `WITH expired AS (
         UPDATE budget_reservations
         SET status = 'expired', updated_at = now()
         WHERE budget_key = $1 AND status = 'open' AND expires_at < now()
         RETURNING reserved_micro_usd
       )
       SELECT COALESCE(SUM(reserved_micro_usd), 0)::bigint AS reclaimed
       FROM expired`,
      [input.budgetKey],
    );

    const reclaimed = parseBigInt(reapRes.rows[0]?.reclaimed ?? 0);
    if (reclaimed > 0n) {
      const updatedBudget = await client.query<{
        reserved_micro_usd: string | number | bigint;
      }>(
        `UPDATE budgets
         SET reserved_micro_usd = GREATEST(0, reserved_micro_usd - $2), updated_at = now()
         WHERE budget_key = $1
         RETURNING reserved_micro_usd`,
        [input.budgetKey, reclaimed.toString()],
      );
      reserved = parseBigInt(updatedBudget.rows[0]!.reserved_micro_usd);
    }

    const headroom = effectiveMax - spent - reserved;
    if (headroom <= 0n) {
      return {
        ok: false,
        reason: 'BUDGET_EXCEEDED',
        headroomMicroUsd: 0n,
      };
    }

    const estimatedInputCost = ceilDivBigInt(
      input.estimatedInputTokens * input.worstCasePricing.inputMicroUsdPer1MTokens,
      1_000_000n,
    );

    let clampedMaxTokens = 0n;
    let reserveMicroUsd = 0n;

    if (input.isEmbeddings) {
      reserveMicroUsd = estimatedInputCost;
      if (reserveMicroUsd > headroom) {
        return {
          ok: false,
          reason: 'BUDGET_EXCEEDED',
          headroomMicroUsd: headroom,
        };
      }
    } else {
      if (headroom <= estimatedInputCost) {
        return {
          ok: false,
          reason: 'BUDGET_EXCEEDED',
          headroomMicroUsd: headroom,
        };
      }

      const availableForOutput = headroom - estimatedInputCost;
      clampedMaxTokens = input.requestedMaxTokens;

      if (input.worstCasePricing.outputMicroUsdPer1MTokens > 0n) {
        const maxAffordableTokens =
          (availableForOutput * 1_000_000n) / input.worstCasePricing.outputMicroUsdPer1MTokens;
        if (maxAffordableTokens < 1n) {
          return {
            ok: false,
            reason: 'BUDGET_EXCEEDED',
            headroomMicroUsd: headroom,
          };
        }
        if (maxAffordableTokens < clampedMaxTokens) {
          clampedMaxTokens = maxAffordableTokens;
        }
      }

      if (clampedMaxTokens < 1n) {
        return {
          ok: false,
          reason: 'BUDGET_EXCEEDED',
          headroomMicroUsd: headroom,
        };
      }

      const worstCaseOutputCost = ceilDivBigInt(
        clampedMaxTokens * input.worstCasePricing.outputMicroUsdPer1MTokens,
        1_000_000n,
      );
      reserveMicroUsd = estimatedInputCost + worstCaseOutputCost;
    }

    const insertRes = await client.query<{ id: string }>(
      `INSERT INTO budget_reservations (
         budget_key, org_id, task_id, reserved_micro_usd, status, expires_at
       ) VALUES ($1, $2, $3, $4, 'open', now() + ($5::text || ' milliseconds')::interval)
       RETURNING id`,
      [
        input.budgetKey,
        input.orgId,
        isUuid(input.taskId) ? input.taskId : null,
        reserveMicroUsd.toString(),
        String(Math.max(1, Math.trunc(ttlMs))),
      ],
    );

    const reservationId = insertRes.rows[0]!.id;

    await client.query(
      `UPDATE budgets
       SET reserved_micro_usd = reserved_micro_usd + $2, updated_at = now()
       WHERE budget_key = $1`,
      [input.budgetKey, reserveMicroUsd.toString()],
    );

    return {
      ok: true,
      reservationId,
      reservedMicroUsd: reserveMicroUsd,
      clampedMaxTokens,
      effectiveMaxMicroUsd: effectiveMax,
    };
  });
}

export interface SettleReservationInput {
  reservationId: string;
  orgId: string;
  squadId?: string;
  taskId?: string;
  budgetKey?: string;
  provider: string;
  model: string;
  tier: string;
  purpose?: string;
  inputTokens: number;
  outputTokens: number;
  costMicroUsd: bigint;
}

export interface SettleReservationResult {
  settled: boolean;
  reservedMicroUsd: bigint;
}

/**
 * Idempotently settles an `open` reservation, adjusts `budgets` balances,
 * and records an immutable row in `usage_ledger`. Locks `budgets` before
 * `budget_reservations` to keep lock ordering consistent across all writers.
 */
export async function settleReservation(
  proxyPool: ProxyPoolLike,
  input: SettleReservationInput,
): Promise<SettleReservationResult> {
  const budgetKey =
    input.budgetKey ??
    (
      await proxyPool.query<{ budget_key: string }>(
        'SELECT budget_key FROM budget_reservations WHERE id = $1',
        [input.reservationId],
      )
    ).rows[0]?.budget_key;

  if (!budgetKey) {
    return { settled: false, reservedMicroUsd: 0n };
  }

  return runTransaction(proxyPool, async (client) => {
    await client.query('SELECT budget_key FROM budgets WHERE budget_key = $1 FOR UPDATE', [
      budgetKey,
    ]);

    const settleRes = await client.query<{
      reserved_micro_usd: string | number | bigint;
    }>(
      `UPDATE budget_reservations
       SET status = 'settled', settled_micro_usd = $2, updated_at = now()
       WHERE id = $1 AND status = 'open'
       RETURNING reserved_micro_usd`,
      [input.reservationId, input.costMicroUsd.toString()],
    );

    if (settleRes.rowCount === 0 || settleRes.rows.length === 0) {
      return { settled: false, reservedMicroUsd: 0n };
    }

    const reservedMicroUsd = parseBigInt(settleRes.rows[0]!.reserved_micro_usd);

    await client.query(
      `UPDATE budgets
       SET
         reserved_micro_usd = GREATEST(0, reserved_micro_usd - $2),
         spent_micro_usd = spent_micro_usd + $3,
         updated_at = now()
       WHERE budget_key = $1`,
      [budgetKey, reservedMicroUsd.toString(), input.costMicroUsd.toString()],
    );

    await client.query(
      `INSERT INTO usage_ledger (
         org_id, squad_id, task_id, budget_key, reservation_id,
         provider, model, tier, purpose, input_tokens, output_tokens, cost_micro_usd
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        input.orgId,
        isUuid(input.squadId) ? input.squadId : null,
        isUuid(input.taskId) ? input.taskId : null,
        budgetKey,
        input.reservationId,
        input.provider,
        input.model,
        input.tier,
        input.purpose ?? null,
        Math.max(0, Math.trunc(input.inputTokens)),
        Math.max(0, Math.trunc(input.outputTokens)),
        input.costMicroUsd.toString(),
      ],
    );

    return { settled: true, reservedMicroUsd };
  });
}

export interface ReleaseReservationResult {
  released: boolean;
  reservedMicroUsd: bigint;
}

/**
 * Idempotently releases an `open` reservation back to the budget bucket on
 * client disconnect or unrecoverable upstream error.
 */
export async function releaseReservation(
  proxyPool: ProxyPoolLike,
  reservationId: string,
  budgetKeyHint?: string,
): Promise<ReleaseReservationResult> {
  const budgetKey =
    budgetKeyHint ??
    (
      await proxyPool.query<{ budget_key: string }>(
        'SELECT budget_key FROM budget_reservations WHERE id = $1',
        [reservationId],
      )
    ).rows[0]?.budget_key;

  if (!budgetKey) {
    return { released: false, reservedMicroUsd: 0n };
  }

  return runTransaction(proxyPool, async (client) => {
    await client.query('SELECT budget_key FROM budgets WHERE budget_key = $1 FOR UPDATE', [
      budgetKey,
    ]);

    const releaseRes = await client.query<{
      reserved_micro_usd: string | number | bigint;
    }>(
      `UPDATE budget_reservations
       SET status = 'released', updated_at = now()
       WHERE id = $1 AND status = 'open'
       RETURNING reserved_micro_usd`,
      [reservationId],
    );

    if (releaseRes.rowCount === 0 || releaseRes.rows.length === 0) {
      return { released: false, reservedMicroUsd: 0n };
    }

    const reservedMicroUsd = parseBigInt(releaseRes.rows[0]!.reserved_micro_usd);

    await client.query(
      `UPDATE budgets
       SET reserved_micro_usd = GREATEST(0, reserved_micro_usd - $2), updated_at = now()
       WHERE budget_key = $1`,
      [budgetKey, reservedMicroUsd.toString()],
    );

    return { released: true, reservedMicroUsd };
  });
}

/**
 * Reaps all expired `open` budget reservations (`expires_at < now()`), marking them
 * `'expired'` and decrementing `budgets.reserved_micro_usd` under consistent
 * `budgets` -> `budget_reservations` row lock ordering.
 */
export async function reapExpiredReservations(proxyPool: ProxyPoolLike): Promise<number> {
  const keysRes = await proxyPool.query<{ budget_key: string }>(
    `SELECT DISTINCT budget_key
     FROM budget_reservations
     WHERE status = 'open' AND expires_at < now()
     ORDER BY budget_key ASC`,
  );

  let totalReaped = 0;
  for (const row of keysRes.rows) {
    const count = await runTransaction(proxyPool, async (client) => {
      await client.query('SELECT budget_key FROM budgets WHERE budget_key = $1 FOR UPDATE', [
        row.budget_key,
      ]);

      const expiredRes = await client.query<{
        reaped_count: number;
        reclaimed: string | number | bigint;
      }>(
        `WITH expired AS (
           UPDATE budget_reservations
           SET status = 'expired', updated_at = now()
           WHERE budget_key = $1 AND status = 'open' AND expires_at < now()
           RETURNING reserved_micro_usd
         )
         SELECT COUNT(*)::int AS reaped_count, COALESCE(SUM(reserved_micro_usd), 0)::bigint AS reclaimed
         FROM expired`,
        [row.budget_key],
      );

      const reapedCount = Number(expiredRes.rows[0]?.reaped_count ?? 0);
      const reclaimed = parseBigInt(expiredRes.rows[0]?.reclaimed ?? 0);

      if (reclaimed > 0n) {
        await client.query(
          `UPDATE budgets
           SET reserved_micro_usd = GREATEST(0, reserved_micro_usd - $2), updated_at = now()
           WHERE budget_key = $1`,
          [row.budget_key, reclaimed.toString()],
        );
      }

      return reapedCount;
    });

    totalReaped += count;
  }

  return totalReaped;
}

export interface ReservationReaperHandle {
  stop(): void;
}

/**
 * Starts a periodic background reservation reaper (default every 30s) with overlap protection.
 */
export function startReservationReaper(
  proxyPool: ProxyPoolLike,
  intervalMs: number = 30_000,
  onError?: (err: unknown) => void,
): ReservationReaperHandle {
  let running = false;
  const timer = setInterval(() => {
    if (running) {
      return;
    }
    running = true;
    void reapExpiredReservations(proxyPool)
      .catch((err) => {
        if (onError) {
          onError(err);
        } else {
          console.error('[token-proxy] background reservation reaper error:', err);
        }
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);

  timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
  };
}
