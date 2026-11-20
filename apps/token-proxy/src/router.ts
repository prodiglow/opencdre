import { decryptSecret } from '@opencdre/crypto';
import type { TaskTokenClaims } from '@opencdre/protocol';
import {
  AnthropicToOpenAiSseTranslator,
  AnthropicUsageTracker,
  OpenAiToAnthropicSseTranslator,
  OpenAiUsageTracker,
  anthropicToOpenAiRequest,
  anthropicToOpenAiResponse,
  openAiToAnthropicRequest,
  openAiToAnthropicResponse,
  sumAnthropicInputTokens,
  type TokenUsage,
} from './anthropic-adapter.js';
import {
  BudgetExceededError,
  computeCostMicroUsd,
  computeWorstCasePricing,
  estimateInputTokens,
  releaseReservation,
  reserveBudget,
  resolveModelPricing,
  settleReservation,
  type ModelPricing,
  type ModelTier,
  type ProxyPoolLike,
} from './budget.js';

export const EMBEDDING_DIMENSIONS = 1536;
const DEFAULT_HEADERS_TIMEOUT_MS = 30_000;
const DEFAULT_BODY_TIMEOUT_MS = 300_000;
const DEFAULT_BASE_COOLDOWN_MS = 30_000;
const DEFAULT_MAX_COOLDOWN_MS = 1_800_000;
const DEFAULT_MAX_TOKENS = 4096n;
const VALID_TIERS = new Set<ModelTier>(['frontier', 'balanced', 'fast_bulk', 'embeddings']);

export interface ProviderMetadata {
  wireProtocol: 'openai' | 'anthropic';
  defaultBaseUrl: string;
}

const PROVIDER_CATALOG: Record<string, ProviderMetadata> = {
  openai: { wireProtocol: 'openai', defaultBaseUrl: 'https://api.openai.com/v1' },
  openrouter: { wireProtocol: 'openai', defaultBaseUrl: 'https://openrouter.ai/api/v1' },
  qwen: {
    wireProtocol: 'openai',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  },
  dashscope: {
    wireProtocol: 'openai',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  },
  deepseek: { wireProtocol: 'openai', defaultBaseUrl: 'https://api.deepseek.com/v1' },
  gemini: {
    wireProtocol: 'openai',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  },
  anthropic: { wireProtocol: 'anthropic', defaultBaseUrl: 'https://api.anthropic.com' },
};

export interface ProviderCandidate {
  id: string;
  orgId: string;
  provider: string;
  tier: ModelTier;
  model: string | null;
  baseUrl: string;
  wireProtocol: 'openai' | 'anthropic';
  keyId: string;
  ciphertext: string;
  iv: string;
  tag: string;
  priority: number;
  effectiveModel: string;
  pricing: ModelPricing;
}

export class ProxyHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly type: string = 'invalid_request_error',
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ProxyHttpError';
  }
}

export interface RouterRuntimeOptions {
  proxyPool: ProxyPoolLike;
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

export function isModelAllowed(allowedModels: string[], requestedModel: string): boolean {
  return allowedModels.includes('*') || allowedModels.includes(requestedModel);
}

function getProviderMeta(provider: string, configuredBaseUrl: string | null): ProviderMetadata {
  const normalized = provider.toLowerCase();
  const known = PROVIDER_CATALOG[normalized];
  if (known) {
    return {
      wireProtocol: known.wireProtocol,
      defaultBaseUrl: configuredBaseUrl ?? known.defaultBaseUrl,
    };
  }
  if (!configuredBaseUrl) {
    throw new ProxyHttpError(
      503,
      'UNSUPPORTED_PROVIDER',
      `Unsupported provider "${provider}" without base_url`,
    );
  }
  return {
    wireProtocol: 'openai',
    defaultBaseUrl: configuredBaseUrl,
  };
}

function resolveUpstreamUrl(
  baseUrl: string,
  wireProtocol: 'openai' | 'anthropic',
  endpoint: 'chat' | 'embeddings',
): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (wireProtocol === 'anthropic') {
    if (clean.endsWith('/v1/messages')) {
      return clean;
    }
    if (clean.endsWith('/v1')) {
      return `${clean}/messages`;
    }
    return `${clean}/v1/messages`;
  }

  const suffix = endpoint === 'embeddings' ? '/embeddings' : '/chat/completions';
  if (clean.endsWith(suffix)) {
    return clean;
  }
  if (clean.endsWith('/v1') || clean.endsWith('/v1beta/openai')) {
    return `${clean}${suffix}`;
  }
  return `${clean}/v1${suffix}`;
}

function defaultModelForTier(provider: string, tier: ModelTier): string {
  const p = provider.toLowerCase();
  if (p === 'openrouter') {
    if (tier === 'embeddings') return 'openai/text-embedding-3-small';
    if (tier === 'frontier') return 'anthropic/claude-sonnet-4-6';
    if (tier === 'fast_bulk') return 'openai/gpt-4o-mini';
    return 'openai/gpt-4o';
  }
  if (tier === 'embeddings') {
    return 'text-embedding-3-small';
  }
  if (p === 'anthropic') {
    if (tier === 'frontier') return 'claude-opus-4-1';
    if (tier === 'fast_bulk') return 'claude-3-5-haiku-20241022';
    return 'claude-3-5-sonnet-20241022';
  }
  if (p === 'deepseek') {
    return tier === 'frontier' ? 'deepseek-reasoner' : 'deepseek-chat';
  }
  if (p === 'qwen' || p === 'dashscope') {
    if (tier === 'frontier') return 'qwen-max';
    if (tier === 'fast_bulk') return 'qwen-turbo';
    return 'qwen-plus';
  }
  if (p === 'gemini') {
    return tier === 'fast_bulk' ? 'gemini-2.5-flash' : 'gemini-2.5-pro';
  }
  if (tier === 'fast_bulk') return 'gpt-4o-mini';
  return 'gpt-4o';
}

function inferTierFromModelName(model: string): ModelTier {
  const m = model.toLowerCase();
  if (m.includes('embed')) {
    return 'embeddings';
  }
  if (
    m.includes('opus') ||
    m.startsWith('o1') ||
    m.startsWith('o3') ||
    (m.includes('gpt-4o') && !m.includes('mini')) ||
    m.includes('2.5-pro') ||
    m.includes('reasoner') ||
    m.includes('r1')
  ) {
    return 'frontier';
  }
  if (
    m.includes('haiku') ||
    m.includes('mini') ||
    m.includes('flash') ||
    m.includes('nano') ||
    m.includes('turbo')
  ) {
    return 'fast_bulk';
  }
  return 'balanced';
}

async function resolveTargetTier(
  proxyPool: ProxyPoolLike,
  orgId: string,
  requestedModel: string,
  endpoint: 'chat' | 'messages' | 'embeddings',
  explicitTierHeader?: string,
): Promise<ModelTier> {
  if (endpoint === 'embeddings') {
    return 'embeddings';
  }
  if (explicitTierHeader && VALID_TIERS.has(explicitTierHeader as ModelTier)) {
    return explicitTierHeader as ModelTier;
  }
  if (VALID_TIERS.has(requestedModel as ModelTier)) {
    return requestedModel as ModelTier;
  }

  const exactRes = await proxyPool.query<{ tier: ModelTier }>(
    `SELECT tier
     FROM provider_keys
     WHERE org_id = $1 AND enabled = true AND model = $2
     ORDER BY priority ASC, created_at ASC
     LIMIT 1`,
    [orgId, requestedModel],
  );
  if (exactRes.rows[0]?.tier) {
    return exactRes.rows[0].tier;
  }

  return inferTierFromModelName(requestedModel);
}

interface RawProviderKeyRow {
  id: string;
  org_id: string;
  provider: string;
  tier: ModelTier;
  model: string | null;
  base_url: string | null;
  key_id: string;
  ciphertext: string;
  iv: string;
  tag: string;
  aad: string;
  priority: number;
}

async function loadHealthyCandidates(
  proxyPool: ProxyPoolLike,
  orgId: string,
  tier: ModelTier,
  requestedModel: string,
  allowedModels: string[],
  pricingTable?: Record<string, ModelPricing>,
): Promise<ProviderCandidate[]> {
  const res = await proxyPool.query<RawProviderKeyRow>(
    `SELECT
       pk.id, pk.org_id, pk.provider, pk.tier, pk.model, pk.base_url,
       pk.key_id, pk.ciphertext, pk.iv, pk.tag, pk.aad, pk.priority
     FROM provider_keys pk
     LEFT JOIN provider_health ph_model
       ON ph_model.org_id = pk.org_id
      AND ph_model.provider = pk.provider
      AND ph_model.model = COALESCE(pk.model, '*')
     LEFT JOIN provider_health ph_wild
       ON ph_wild.org_id = pk.org_id
      AND ph_wild.provider = pk.provider
      AND ph_wild.model = '*'
     WHERE pk.org_id = $1
       AND pk.tier = $2
       AND pk.enabled = true
       AND (ph_model.cooldown_until IS NULL OR ph_model.cooldown_until <= now())
       AND (ph_wild.cooldown_until IS NULL OR ph_wild.cooldown_until <= now())
     ORDER BY
       CASE WHEN pk.model = $3 THEN 0 WHEN pk.model IS NULL THEN 1 ELSE 2 END,
       pk.priority ASC,
       pk.created_at ASC`,
    [orgId, tier, requestedModel],
  );

  const isAuthorizedTierAlias =
    VALID_TIERS.has(requestedModel as ModelTier) &&
    requestedModel === tier &&
    isModelAllowed(allowedModels, tier);

  const candidates: ProviderCandidate[] = [];
  for (const row of res.rows) {
    // Ensure failover never routes to a specific model outside claims.allowed_models
    if (row.model !== null && !isModelAllowed(allowedModels, row.model)) {
      continue;
    }

    const meta = getProviderMeta(row.provider, row.base_url);
    const effectiveModel =
      row.model ??
      (VALID_TIERS.has(requestedModel as ModelTier)
        ? defaultModelForTier(row.provider, tier)
        : requestedModel);

    if (
      row.model === null &&
      !isAuthorizedTierAlias &&
      !isModelAllowed(allowedModels, effectiveModel)
    ) {
      continue;
    }

    candidates.push({
      id: row.id,
      orgId: row.org_id,
      provider: row.provider,
      tier: row.tier,
      model: row.model,
      baseUrl: meta.defaultBaseUrl,
      wireProtocol: meta.wireProtocol,
      keyId: row.key_id,
      ciphertext: row.ciphertext,
      iv: row.iv,
      tag: row.tag,
      priority: Number(row.priority),
      effectiveModel,
      pricing: resolveModelPricing(row.provider, effectiveModel, tier, pricingTable),
    });
  }

  return candidates;
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs > 0 ? Math.trunc(secs * 1000) : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? delta : null;
  }
  return null;
}

async function recordProviderCooldown(
  proxyPool: ProxyPoolLike,
  input: {
    orgId: string;
    provider: string;
    model: string | null;
    statusCode: number;
    errorMessage: string;
    baseCooldownMs: number;
    maxCooldownMs: number;
    retryAfterMs?: number | null;
  },
): Promise<void> {
  const healthModel = input.model ?? '*';
  const baseMs = Math.max(1000, Math.trunc(input.baseCooldownMs));
  const maxMs = Math.max(baseMs, Math.trunc(input.maxCooldownMs));
  const retryOverrideMs =
    input.retryAfterMs !== undefined && input.retryAfterMs !== null
      ? Math.max(1000, Math.min(maxMs, Math.trunc(input.retryAfterMs)))
      : null;

  await proxyPool.query(
    `INSERT INTO provider_health (
       org_id, provider, model, cooldown_until, consecutive_failures, last_status_code, last_error, updated_at
     ) VALUES (
       $1, $2, $3, now() + (COALESCE($7::bigint, $4::bigint)::text || ' milliseconds')::interval, 1, $5, $6, now()
     )
     ON CONFLICT (org_id, provider, model) DO UPDATE SET
       consecutive_failures = provider_health.consecutive_failures + 1,
       cooldown_until = now() + (
         COALESCE(
           $7::bigint,
           LEAST(
             $8::bigint,
             $4::bigint * (1::bigint << LEAST(provider_health.consecutive_failures, 6))
           )
         )::text || ' milliseconds'
       )::interval,
       last_status_code = EXCLUDED.last_status_code,
       last_error = EXCLUDED.last_error,
       updated_at = now()`,
    [
      input.orgId,
      input.provider,
      healthModel,
      String(baseMs),
      input.statusCode,
      input.errorMessage.slice(0, 500),
      retryOverrideMs !== null ? String(retryOverrideMs) : null,
      String(maxMs),
    ],
  );
}

async function recordProviderSuccess(
  proxyPool: ProxyPoolLike,
  orgId: string,
  provider: string,
  model: string | null,
): Promise<void> {
  const healthModel = model ?? '*';
  await proxyPool.query(
    `UPDATE provider_health
     SET consecutive_failures = 0, cooldown_until = NULL, last_status_code = 200, last_error = NULL, updated_at = now()
     WHERE org_id = $1 AND provider = $2 AND model = $3 AND (consecutive_failures > 0 OR cooldown_until IS NOT NULL)`,
    [orgId, provider, healthModel],
  );
}

function decryptCandidateApiKey(
  keyring: Record<string, string>,
  orgId: string,
  candidate: ProviderCandidate,
): string {
  const aad = `${orgId}:${candidate.provider}:${candidate.keyId}`;
  return decryptSecret(keyring, aad, {
    keyId: candidate.keyId,
    ciphertext: candidate.ciphertext,
    iv: candidate.iv,
    tag: candidate.tag,
  });
}

function extractOpenAiJsonUsage(
  json: Record<string, any>,
  fallbackInputTokens: number,
): TokenUsage {
  const usage = json['usage'] as Record<string, unknown> | undefined;
  const inputTokens =
    typeof usage?.['prompt_tokens'] === 'number'
      ? usage['prompt_tokens']
      : typeof usage?.['input_tokens'] === 'number'
        ? usage['input_tokens']
        : typeof usage?.['total_tokens'] === 'number'
          ? usage['total_tokens']
          : fallbackInputTokens;
  const outputTokens =
    typeof usage?.['completion_tokens'] === 'number'
      ? usage['completion_tokens']
      : typeof usage?.['output_tokens'] === 'number'
        ? usage['output_tokens']
        : 0;
  return { inputTokens, outputTokens };
}

function buildUpstreamHeaders(
  candidate: ProviderCandidate,
  apiKey: string,
  incomingAnthropicVersion?: string,
  incomingAnthropicBeta?: string,
): Record<string, string> {
  if (candidate.wireProtocol === 'anthropic') {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': incomingAnthropicVersion || '2023-06-01',
    };
    if (incomingAnthropicBeta) {
      headers['anthropic-beta'] = incomingAnthropicBeta;
    }
    return headers;
  }

  return {
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
  };
}

function parseMaxTokensFromBody(
  body: Record<string, unknown>,
  defaultMaxTokens: bigint,
): { requestedMaxTokens: bigint; usesCompletionTokensField: boolean } {
  if (typeof body['max_completion_tokens'] === 'number') {
    if (!Number.isInteger(body['max_completion_tokens']) || body['max_completion_tokens'] < 1) {
      throw new ProxyHttpError(400, 'INVALID_REQUEST', 'max_completion_tokens must be >= 1');
    }
    return {
      requestedMaxTokens: BigInt(body['max_completion_tokens']),
      usesCompletionTokensField: true,
    };
  }
  if (typeof body['max_tokens'] === 'number') {
    if (!Number.isInteger(body['max_tokens']) || body['max_tokens'] < 1) {
      throw new ProxyHttpError(400, 'INVALID_REQUEST', 'max_tokens must be >= 1');
    }
    return {
      requestedMaxTokens: BigInt(body['max_tokens']),
      usesCompletionTokensField: false,
    };
  }
  return {
    requestedMaxTokens: defaultMaxTokens,
    usesCompletionTokensField: false,
  };
}

function assertAllowedRequest(
  claims: TaskTokenClaims,
  requestedModel: string,
  tier: ModelTier,
): void {
  if (!isModelAllowed(claims.allowed_models, requestedModel)) {
    throw new ProxyHttpError(
      403,
      'MODEL_NOT_ALLOWED',
      `Model "${requestedModel}" is not allowed by task token claims`,
      'permission_error',
    );
  }
  if (claims.allowed_tiers && !claims.allowed_tiers.includes(tier)) {
    throw new ProxyHttpError(
      403,
      'TIER_NOT_ALLOWED',
      `Tier "${tier}" is not allowed by task token claims`,
      'permission_error',
    );
  }
}

interface ExecuteUpstreamParams {
  runtime: RouterRuntimeOptions;
  claims: TaskTokenClaims;
  endpoint: 'chat' | 'messages' | 'embeddings';
  requestedModel: string;
  tier: ModelTier;
  body: Record<string, unknown>;
  stream: boolean;
  estimatedInputTokens: number;
  requestedMaxTokens: bigint;
  usesCompletionTokensField: boolean;
  clientSignal: AbortSignal;
  incomingAnthropicVersion?: string;
  incomingAnthropicBeta?: string;
}

async function executeWithBudgetAndFailover(params: ExecuteUpstreamParams): Promise<Response> {
  const { runtime, claims, endpoint, requestedModel, tier, body, stream } = params;
  const fetchImpl = runtime.fetchImpl ?? globalThis.fetch;
  const headersTimeoutMs = runtime.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  const bodyTimeoutMs = runtime.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS;
  const baseCooldownMs = runtime.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS;
  const maxCooldownMs = runtime.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS;

  const candidates = await loadHealthyCandidates(
    runtime.proxyPool,
    claims.org_id,
    tier,
    requestedModel,
    claims.allowed_models,
    runtime.pricingTable,
  );

  if (candidates.length === 0) {
    throw new ProxyHttpError(
      503,
      'NO_HEALTHY_PROVIDERS',
      `No enabled healthy provider keys available for tier "${tier}"`,
      'api_error',
    );
  }

  const worstCasePricing = computeWorstCasePricing(candidates.map((c) => c.pricing));
  const reserveResult = await reserveBudget(runtime.proxyPool, {
    orgId: claims.org_id,
    squadId: claims.squad_id,
    taskId: claims.task_id,
    budgetKey: claims.budget_key,
    claimsMaxBudgetMicroUsd: BigInt(claims.max_budget_micro_usd),
    estimatedInputTokens: BigInt(params.estimatedInputTokens),
    requestedMaxTokens: params.requestedMaxTokens,
    worstCasePricing,
    reservationTtlMs: runtime.reservationTtlMs,
    isEmbeddings: endpoint === 'embeddings',
  });

  if (!reserveResult.ok) {
    throw new BudgetExceededError(
      `Budget cap exceeded for "${claims.budget_key}"`,
      reserveResult.headroomMicroUsd,
    );
  }

  const reservationId = reserveResult.reservationId;
  const clampedMaxTokens = reserveResult.clampedMaxTokens;

  let lastFailStatus = 502;
  let lastFailCode = 'UPSTREAM_ERROR';
  let lastFailMessage = 'All upstream providers failed';

  for (const candidate of candidates) {
    if (params.clientSignal.aborted) {
      await releaseReservation(runtime.proxyPool, reservationId, claims.budget_key);
      return new Response(null, { status: 499 });
    }

    let apiKey: string;
    try {
      apiKey = decryptCandidateApiKey(runtime.vaultMasterKeyring, claims.org_id, candidate);
    } catch (err) {
      lastFailStatus = 502;
      lastFailCode = 'KEY_DECRYPT_ERROR';
      lastFailMessage = err instanceof Error ? err.message : 'Failed to decrypt provider key';
      await recordProviderCooldown(runtime.proxyPool, {
        orgId: claims.org_id,
        provider: candidate.provider,
        model: candidate.model,
        statusCode: 500,
        errorMessage: lastFailMessage,
        baseCooldownMs,
        maxCooldownMs,
      });
      continue;
    }

    const upstreamUrl = resolveUpstreamUrl(
      candidate.baseUrl,
      candidate.wireProtocol,
      endpoint === 'embeddings' ? 'embeddings' : 'chat',
    );

    const upstreamBody = buildCandidateUpstreamPayload({
      endpoint,
      candidate,
      body,
      clampedMaxTokens,
      stream,
      usesCompletionTokensField: params.usesCompletionTokensField,
    });

    const headers = buildUpstreamHeaders(
      candidate,
      apiKey,
      params.incomingAnthropicVersion,
      params.incomingAnthropicBeta,
    );

    const attemptController = new AbortController();
    let abortReason: 'client' | 'headers_timeout' | 'body_timeout' | null = null;
    const onClientAbort = () => {
      abortReason = 'client';
      attemptController.abort();
    };

    if (params.clientSignal.aborted) {
      await releaseReservation(runtime.proxyPool, reservationId, claims.budget_key);
      return new Response(null, { status: 499 });
    }
    params.clientSignal.addEventListener('abort', onClientAbort, { once: true });

    const headersTimer = setTimeout(() => {
      abortReason = 'headers_timeout';
      attemptController.abort();
    }, headersTimeoutMs);

    let upstreamRes: Response;
    try {
      upstreamRes = await fetchImpl(upstreamUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamBody),
        signal: attemptController.signal,
      });
    } catch (err) {
      clearTimeout(headersTimer);
      params.clientSignal.removeEventListener('abort', onClientAbort);

      if (abortReason === 'client' || params.clientSignal.aborted) {
        await releaseReservation(runtime.proxyPool, reservationId, claims.budget_key);
        return new Response(null, { status: 499 });
      }

      const isTimeout = abortReason === 'headers_timeout';
      lastFailStatus = isTimeout ? 504 : 502;
      lastFailCode = isTimeout ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_NETWORK_ERROR';
      lastFailMessage = err instanceof Error ? err.message : 'Upstream fetch error';

      await recordProviderCooldown(runtime.proxyPool, {
        orgId: claims.org_id,
        provider: candidate.provider,
        model: candidate.model,
        statusCode: lastFailStatus,
        errorMessage: lastFailMessage,
        baseCooldownMs,
        maxCooldownMs,
      });
      continue;
    }

    clearTimeout(headersTimer);

    if (!upstreamRes.ok) {
      const retryAfterMs = parseRetryAfterMs(upstreamRes.headers.get('retry-after'));
      const errorText = await upstreamRes.text().catch(() => '');
      params.clientSignal.removeEventListener('abort', onClientAbort);

      if (upstreamRes.status === 429 || upstreamRes.status >= 500) {
        lastFailStatus = upstreamRes.status;
        lastFailCode = upstreamRes.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_ERROR';
        lastFailMessage = errorText || `Upstream returned HTTP ${upstreamRes.status}`;

        await recordProviderCooldown(runtime.proxyPool, {
          orgId: claims.org_id,
          provider: candidate.provider,
          model: candidate.model,
          statusCode: upstreamRes.status,
          errorMessage: lastFailMessage,
          baseCooldownMs,
          maxCooldownMs,
          retryAfterMs,
        });
        continue;
      }

      await releaseReservation(runtime.proxyPool, reservationId, claims.budget_key);
      return new Response(errorText || JSON.stringify({ error: { message: 'Upstream 4xx error' } }), {
        status: upstreamRes.status,
        headers: {
          'content-type': upstreamRes.headers.get('content-type') ?? 'application/json',
        },
      });
    }

    // 2xx headers received: wire body timeout
    const bodyTimer = setTimeout(() => {
      abortReason = 'body_timeout';
      attemptController.abort();
    }, bodyTimeoutMs);

    if (!stream) {
      try {
        const rawJsonText = await upstreamRes.text();
        clearTimeout(bodyTimer);
        params.clientSignal.removeEventListener('abort', onClientAbort);

        const parsedJson = JSON.parse(rawJsonText) as Record<string, any>;

        if (endpoint === 'embeddings') {
          validateEmbeddingDimensions(parsedJson);
          const usage = extractOpenAiJsonUsage(parsedJson, params.estimatedInputTokens);
          const costMicroUsd = computeCostMicroUsd(usage.inputTokens, 0, candidate.pricing);
          await settleReservation(runtime.proxyPool, {
            reservationId,
            orgId: claims.org_id,
            squadId: claims.squad_id,
            taskId: claims.task_id,
            budgetKey: claims.budget_key,
            provider: candidate.provider,
            model: candidate.effectiveModel,
            tier,
            purpose: claims.purpose,
            inputTokens: usage.inputTokens,
            outputTokens: 0,
            costMicroUsd,
          });
          await recordProviderSuccess(
            runtime.proxyPool,
            claims.org_id,
            candidate.provider,
            candidate.model,
          );
          return Response.json(parsedJson, { status: 200 });
        }

        const normalized = normalizeNonStreamingResponse(
          endpoint,
          candidate.wireProtocol,
          parsedJson,
          candidate.effectiveModel,
          params.estimatedInputTokens,
        );
        const costMicroUsd = computeCostMicroUsd(
          normalized.usage.inputTokens,
          normalized.usage.outputTokens,
          candidate.pricing,
        );
        await settleReservation(runtime.proxyPool, {
          reservationId,
          orgId: claims.org_id,
          squadId: claims.squad_id,
          taskId: claims.task_id,
          budgetKey: claims.budget_key,
          provider: candidate.provider,
          model: candidate.effectiveModel,
          tier,
          purpose: claims.purpose,
          inputTokens: normalized.usage.inputTokens,
          outputTokens: normalized.usage.outputTokens,
          costMicroUsd,
        });
        await recordProviderSuccess(
          runtime.proxyPool,
          claims.org_id,
          candidate.provider,
          candidate.model,
        );
        return Response.json(normalized.body, { status: 200 });
      } catch (err) {
        clearTimeout(bodyTimer);
        params.clientSignal.removeEventListener('abort', onClientAbort);
        await releaseReservation(runtime.proxyPool, reservationId, claims.budget_key);
        if (err instanceof ProxyHttpError) {
          throw err;
        }
        if (abortReason === 'body_timeout') {
          throw new ProxyHttpError(504, 'UPSTREAM_BODY_TIMEOUT', 'Upstream body timed out', 'api_error');
        }
        if (abortReason === 'client' || params.clientSignal.aborted) {
          return new Response(null, { status: 499 });
        }
        throw new ProxyHttpError(
          502,
          'UPSTREAM_BAD_RESPONSE',
          err instanceof Error ? err.message : 'Invalid upstream JSON response',
          'api_error',
        );
      }
    }

    // Streaming response (embeddings never stream)
    if (endpoint === 'embeddings') {
      clearTimeout(bodyTimer);
      params.clientSignal.removeEventListener('abort', onClientAbort);
      await releaseReservation(runtime.proxyPool, reservationId, claims.budget_key);
      throw new ProxyHttpError(400, 'INVALID_REQUEST', 'Embeddings endpoint does not support streaming');
    }

    const upstreamBodyStream = upstreamRes.body;
    if (!upstreamBodyStream) {
      clearTimeout(bodyTimer);
      params.clientSignal.removeEventListener('abort', onClientAbort);
      await releaseReservation(runtime.proxyPool, reservationId, claims.budget_key);
      throw new ProxyHttpError(502, 'UPSTREAM_EMPTY_BODY', 'Upstream stream body missing', 'api_error');
    }

    const streamResponse = createManagedSseResponse({
      upstreamBody: upstreamBodyStream,
      endpoint,
      candidate,
      claims,
      tier,
      reservationId,
      proxyPool: runtime.proxyPool,
      attemptController,
      clientSignal: params.clientSignal,
      onClientAbort,
      bodyTimer,
    });
    return streamResponse;
  }

  await releaseReservation(runtime.proxyPool, reservationId, claims.budget_key);
  throw new ProxyHttpError(lastFailStatus, lastFailCode, lastFailMessage, 'api_error');
}

function buildCandidateUpstreamPayload(params: {
  endpoint: 'chat' | 'messages' | 'embeddings';
  candidate: ProviderCandidate;
  body: Record<string, unknown>;
  clampedMaxTokens: bigint;
  stream: boolean;
  usesCompletionTokensField: boolean;
}): Record<string, unknown> {
  const { endpoint, candidate, body, clampedMaxTokens, stream, usesCompletionTokensField } = params;

  if (endpoint === 'embeddings') {
    return {
      ...body,
      model: candidate.effectiveModel,
      dimensions: EMBEDDING_DIMENSIONS,
    };
  }

  if (endpoint === 'messages') {
    if (candidate.wireProtocol === 'anthropic') {
      return {
        ...body,
        model: candidate.effectiveModel,
        max_tokens: Number(clampedMaxTokens),
        stream,
      };
    }
    return anthropicToOpenAiRequest(body, candidate.effectiveModel, clampedMaxTokens, stream);
  }

  // endpoint === 'chat'
  if (candidate.wireProtocol === 'anthropic') {
    return openAiToAnthropicRequest(body, candidate.effectiveModel, clampedMaxTokens, stream);
  }

  const out: Record<string, unknown> = {
    ...body,
    model: candidate.effectiveModel,
  };
  if (usesCompletionTokensField) {
    out['max_completion_tokens'] = Number(clampedMaxTokens);
  } else {
    out['max_tokens'] = Number(clampedMaxTokens);
  }
  if (stream) {
    const existingStreamOpts =
      body['stream_options'] && typeof body['stream_options'] === 'object'
        ? (body['stream_options'] as Record<string, unknown>)
        : {};
    out['stream_options'] = {
      ...existingStreamOpts,
      include_usage: true,
    };
  }
  return out;
}

function validateEmbeddingDimensions(json: Record<string, any>): void {
  const data = json['data'];
  if (!Array.isArray(data) || data.length === 0) {
    throw new ProxyHttpError(
      502,
      'INVALID_EMBEDDING_RESPONSE',
      'Upstream embeddings response missing data array',
      'api_error',
    );
  }
  for (let i = 0; i < data.length; i += 1) {
    const emb = data[i]?.['embedding'];
    if (!Array.isArray(emb) || emb.length !== EMBEDDING_DIMENSIONS) {
      throw new ProxyHttpError(
        502,
        'INVALID_EMBEDDING_DIMENSIONS',
        `Expected ${EMBEDDING_DIMENSIONS}-dimensional embedding vector at index ${i}, received ${Array.isArray(emb) ? emb.length : typeof emb}`,
        'api_error',
      );
    }
  }
}

function normalizeNonStreamingResponse(
  endpoint: 'chat' | 'messages',
  wireProtocol: 'openai' | 'anthropic',
  parsedJson: Record<string, any>,
  effectiveModel: string,
  fallbackInputTokens: number,
): { body: Record<string, unknown>; usage: TokenUsage } {
  if (endpoint === 'messages') {
    if (wireProtocol === 'anthropic') {
      const rawUsage = parsedJson['usage'] as Record<string, unknown> | undefined;
      const inputTokens = sumAnthropicInputTokens(rawUsage) ?? fallbackInputTokens;
      const outputTokens =
        typeof rawUsage?.['output_tokens'] === 'number' ? rawUsage['output_tokens'] : 0;
      return { body: parsedJson, usage: { inputTokens, outputTokens } };
    }
    return openAiToAnthropicResponse(parsedJson, effectiveModel);
  }

  if (wireProtocol === 'anthropic') {
    return anthropicToOpenAiResponse(parsedJson, effectiveModel);
  }
  return {
    body: parsedJson,
    usage: extractOpenAiJsonUsage(parsedJson, fallbackInputTokens),
  };
}

function createManagedSseResponse(params: {
  upstreamBody: ReadableStream<Uint8Array>;
  endpoint: 'chat' | 'messages';
  candidate: ProviderCandidate;
  claims: TaskTokenClaims;
  tier: ModelTier;
  reservationId: string;
  proxyPool: ProxyPoolLike;
  attemptController: AbortController;
  clientSignal: AbortSignal;
  onClientAbort: () => void;
  bodyTimer: ReturnType<typeof setTimeout>;
}): Response {
  const {
    upstreamBody,
    endpoint,
    candidate,
    claims,
    tier,
    reservationId,
    proxyPool,
    attemptController,
    clientSignal,
    onClientAbort,
    bodyTimer,
  } = params;

  const reader = upstreamBody.getReader();
  const mode =
    endpoint === 'messages'
      ? candidate.wireProtocol === 'anthropic'
        ? 'anthropic_passthrough'
        : 'openai_to_anthropic'
      : candidate.wireProtocol === 'anthropic'
        ? 'anthropic_to_openai'
        : 'openai_passthrough';

  const openAiTracker = mode === 'openai_passthrough' ? new OpenAiUsageTracker() : null;
  const anthropicTracker = mode === 'anthropic_passthrough' ? new AnthropicUsageTracker() : null;
  const o2aTranslator =
    mode === 'openai_to_anthropic'
      ? new OpenAiToAnthropicSseTranslator(candidate.effectiveModel)
      : null;
  const a2oTranslator =
    mode === 'anthropic_to_openai'
      ? new AnthropicToOpenAiSseTranslator(candidate.effectiveModel)
      : null;

  let finalized = false;
  let releasePromise: Promise<void> | null = null;

  const cleanupListeners = () => {
    clearTimeout(bodyTimer);
    clientSignal.removeEventListener('abort', onClientAbort);
  };

  const releaseOnce = () => {
    if (!releasePromise) {
      finalized = true;
      releasePromise = releaseReservation(proxyPool, reservationId, claims.budget_key)
        .then(() => undefined)
        .catch(() => undefined);
    }
    return releasePromise;
  };

  const readable = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (!value || value.byteLength === 0) {
            continue;
          }

          if (openAiTracker) {
            openAiTracker.feed(value);
            controller.enqueue(value);
          } else if (anthropicTracker) {
            anthropicTracker.feed(value);
            controller.enqueue(value);
          } else if (o2aTranslator) {
            for (const outChunk of o2aTranslator.feed(value)) {
              controller.enqueue(outChunk);
            }
          } else if (a2oTranslator) {
            for (const outChunk of a2oTranslator.feed(value)) {
              controller.enqueue(outChunk);
            }
          }
        }

        if (finalized || clientSignal.aborted || attemptController.signal.aborted) {
          await releaseOnce();
          try {
            controller.close();
          } catch {
            // Stream already closed/cancelled
          }
          return;
        }

        let usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
        if (openAiTracker) {
          usage = openAiTracker.flush();
        } else if (anthropicTracker) {
          usage = anthropicTracker.flush();
        } else if (o2aTranslator) {
          const flushed = o2aTranslator.flush();
          for (const outChunk of flushed.chunks) {
            controller.enqueue(outChunk);
          }
          usage = flushed.usage;
        } else if (a2oTranslator) {
          const flushed = a2oTranslator.flush();
          for (const outChunk of flushed.chunks) {
            controller.enqueue(outChunk);
          }
          usage = flushed.usage;
        }

        finalized = true;
        const costMicroUsd = computeCostMicroUsd(
          usage.inputTokens,
          usage.outputTokens,
          candidate.pricing,
        );
        await settleReservation(proxyPool, {
          reservationId,
          orgId: claims.org_id,
          squadId: claims.squad_id,
          taskId: claims.task_id,
          budgetKey: claims.budget_key,
          provider: candidate.provider,
          model: candidate.effectiveModel,
          tier,
          purpose: claims.purpose,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costMicroUsd,
        });
        await recordProviderSuccess(
          proxyPool,
          claims.org_id,
          candidate.provider,
          candidate.model,
        );

        controller.close();
      } catch (err) {
        await releaseOnce();
        try {
          controller.error(err);
        } catch {
          // Stream may already be errored/closed
        }
      } finally {
        cleanupListeners();
      }
    },
    async cancel() {
      attemptController.abort();
      await reader.cancel().catch(() => undefined);
      await releaseOnce();
      cleanupListeners();
    },
  });

  return new Response(readable, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    },
  });
}

export async function dispatchChatCompletion(
  runtime: RouterRuntimeOptions,
  claims: TaskTokenClaims,
  body: Record<string, unknown>,
  options: { clientSignal: AbortSignal; explicitTier?: string },
): Promise<Response> {
  const model = body['model'];
  if (typeof model !== 'string' || model.length === 0) {
    throw new ProxyHttpError(400, 'INVALID_REQUEST', 'Field "model" must be a non-empty string');
  }
  if (!Array.isArray(body['messages']) || body['messages'].length === 0) {
    throw new ProxyHttpError(400, 'INVALID_REQUEST', 'Field "messages" must be a non-empty array');
  }

  const tier = await resolveTargetTier(
    runtime.proxyPool,
    claims.org_id,
    model,
    'chat',
    options.explicitTier,
  );
  assertAllowedRequest(claims, model, tier);

  const defaultMax = BigInt(runtime.defaultMaxTokens ?? Number(DEFAULT_MAX_TOKENS));
  const { requestedMaxTokens, usesCompletionTokensField } = parseMaxTokensFromBody(
    body,
    defaultMax,
  );
  const estimatedInputTokens = Number(
    estimateInputTokens('chat', {
      messages: body['messages'],
      system: body['system'],
      tools: body['tools'],
    }),
  );

  return executeWithBudgetAndFailover({
    runtime,
    claims,
    endpoint: 'chat',
    requestedModel: model,
    tier,
    body,
    stream: body['stream'] === true,
    estimatedInputTokens,
    requestedMaxTokens,
    usesCompletionTokensField,
    clientSignal: options.clientSignal,
  });
}

export async function dispatchAnthropicMessages(
  runtime: RouterRuntimeOptions,
  claims: TaskTokenClaims,
  body: Record<string, unknown>,
  options: {
    clientSignal: AbortSignal;
    explicitTier?: string;
    anthropicVersion?: string;
    anthropicBeta?: string;
  },
): Promise<Response> {
  const model = body['model'];
  if (typeof model !== 'string' || model.length === 0) {
    throw new ProxyHttpError(400, 'INVALID_REQUEST', 'Field "model" must be a non-empty string');
  }
  if (!Array.isArray(body['messages']) || body['messages'].length === 0) {
    throw new ProxyHttpError(400, 'INVALID_REQUEST', 'Field "messages" must be a non-empty array');
  }

  const tier = await resolveTargetTier(
    runtime.proxyPool,
    claims.org_id,
    model,
    'messages',
    options.explicitTier,
  );
  assertAllowedRequest(claims, model, tier);

  const defaultMax = BigInt(runtime.defaultMaxTokens ?? Number(DEFAULT_MAX_TOKENS));
  const { requestedMaxTokens } = parseMaxTokensFromBody(body, defaultMax);
  const estimatedInputTokens = Number(
    estimateInputTokens('chat', {
      messages: body['messages'],
      system: body['system'],
      tools: body['tools'],
    }),
  );

  return executeWithBudgetAndFailover({
    runtime,
    claims,
    endpoint: 'messages',
    requestedModel: model,
    tier,
    body,
    stream: body['stream'] === true,
    estimatedInputTokens,
    requestedMaxTokens,
    usesCompletionTokensField: false,
    clientSignal: options.clientSignal,
    incomingAnthropicVersion: options.anthropicVersion,
    incomingAnthropicBeta: options.anthropicBeta,
  });
}

export async function dispatchEmbeddings(
  runtime: RouterRuntimeOptions,
  claims: TaskTokenClaims,
  body: Record<string, unknown>,
  options: { clientSignal: AbortSignal },
): Promise<Response> {
  const model =
    typeof body['model'] === 'string' && body['model'].length > 0
      ? body['model']
      : 'text-embedding-3-small';

  if (body['input'] === undefined || body['input'] === null) {
    throw new ProxyHttpError(400, 'INVALID_REQUEST', 'Field "input" is required');
  }
  if (body['dimensions'] !== undefined && body['dimensions'] !== EMBEDDING_DIMENSIONS) {
    throw new ProxyHttpError(
      400,
      'INVALID_DIMENSIONS',
      `Embeddings dimensions must be ${EMBEDDING_DIMENSIONS}`,
    );
  }

  assertAllowedRequest(claims, model, 'embeddings');

  const estimatedInputTokens = Number(
    estimateInputTokens('embeddings', { input: body['input'] }),
  );

  return executeWithBudgetAndFailover({
    runtime,
    claims,
    endpoint: 'embeddings',
    requestedModel: model,
    tier: 'embeddings',
    body,
    stream: false,
    estimatedInputTokens,
    requestedMaxTokens: 0n,
    usesCompletionTokensField: false,
    clientSignal: options.clientSignal,
  });
}
