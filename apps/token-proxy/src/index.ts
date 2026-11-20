import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import pg from 'pg';
import { startReservationReaper } from './budget.js';
import { createTokenProxyApp } from './server.js';

export {
  BudgetExceededError,
  DEFAULT_PRICING_TABLE,
  ceilDivBigInt,
  computeCostMicroUsd,
  computeWorstCasePricing,
  estimateInputTokens,
  reapExpiredReservations,
  releaseReservation,
  reserveBudget,
  resolveModelPricing,
  runTransaction,
  settleReservation,
  startReservationReaper,
  type ModelPricing,
  type ModelTier,
  type ProxyPoolClientLike,
  type ProxyPoolLike,
  type ProxyQueryResultLike,
  type ProxySqlQueryable,
  type ReleaseReservationResult,
  type ReservationReaperHandle,
  type ReserveBudgetInput,
  type ReserveBudgetResult,
  type SettleReservationInput,
  type SettleReservationResult,
} from './budget.js';

export {
  AnthropicToOpenAiSseTranslator,
  AnthropicUsageTracker,
  OpenAiToAnthropicSseTranslator,
  OpenAiUsageTracker,
  SseParser,
  anthropicToOpenAiRequest,
  anthropicToOpenAiResponse,
  openAiToAnthropicRequest,
  openAiToAnthropicResponse,
  sumAnthropicInputTokens,
  type SseEvent,
  type TokenUsage,
} from './anthropic-adapter.js';

export {
  EMBEDDING_DIMENSIONS,
  ProxyHttpError,
  dispatchAnthropicMessages,
  dispatchChatCompletion,
  dispatchEmbeddings,
  isModelAllowed,
  type ProviderCandidate,
  type RouterRuntimeOptions,
} from './router.js';

export { createTokenProxyApp, type TokenProxyAppOptions } from './server.js';

function normalizePem(raw: string): string {
  return raw.includes('\n') ? raw : raw.replace(/\\n/g, '\n');
}

function parseKeyringEnv(raw: string | undefined): Record<string, string> {
  if (!raw || raw.trim().length === 0) {
    throw new Error('VAULT_MASTER_KEYRING environment variable is required');
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('VAULT_MASTER_KEYRING must be a JSON object mapping keyId to base64/hex key');
  }
  return parsed as Record<string, string>;
}

function isMainEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) {
    return false;
  }
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function startStandaloneServer(): Promise<void> {
  const port = Number.parseInt(process.env['PORT'] ?? '8080', 10);
  const databaseUrl = process.env['DATABASE_URL'];
  const rawPublicKey = process.env['TASK_TOKEN_PUBLIC_KEY_PEM'];

  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required');
  }
  if (!rawPublicKey) {
    throw new Error('TASK_TOKEN_PUBLIC_KEY_PEM environment variable is required');
  }

  const vaultMasterKeyring = parseKeyringEnv(process.env['VAULT_MASTER_KEYRING']);
  const taskTokenPublicKeyPem = normalizePem(rawPublicKey);

  const { Pool } = pg;
  const proxyPool = new Pool({ connectionString: databaseUrl });

  const app = createTokenProxyApp({
    proxyPool,
    taskTokenPublicKeyPem,
    vaultMasterKeyring,
  });

  const reaper = startReservationReaper(proxyPool, 30_000);
  const server = serve({
    fetch: app.fetch,
    port: Number.isFinite(port) ? port : 8080,
  });

  const shutdown = () => {
    reaper.stop();
    server.close(() => {
      void proxyPool.end().finally(() => process.exit(0));
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (isMainEntrypoint()) {
  void startStandaloneServer().catch((err) => {
    console.error('[token-proxy] fatal startup error:', err);
    process.exit(1);
  });
}
