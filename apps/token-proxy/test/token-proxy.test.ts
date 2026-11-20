import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { encryptSecret, signTaskToken } from '@opencdre/crypto';
import { runMigrations } from '@opencdre/db';
import { createTestDb, type TestDb } from '@opencdre/db/testing';
import type { TaskTokenClaims } from '@opencdre/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AnthropicUsageTracker,
  DEFAULT_PRICING_TABLE,
  createTokenProxyApp,
  reapExpiredReservations,
  releaseReservation,
  reserveBudget,
  resolveModelPricing,
  runTransaction,
  settleReservation,
  startReservationReaper,
  type ModelPricing,
  type ProxyPoolClientLike,
  type ProxyPoolLike,
} from '../src/index.js';

interface RunningHttpServer {
  url: string;
  close(): Promise<void>;
}

function readNodeRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function startNodeServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<RunningHttpServer> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(String(err));
      } else {
        res.destroy();
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function makeEd25519Pair(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKeyPem: publicKey };
}

function makeKeyring(): { activeKeyId: string; keyring: Record<string, string> } {
  const activeKeyId = 'vault-k1';
  return {
    activeKeyId,
    keyring: {
      [activeKeyId]: randomBytes(32).toString('base64'),
    },
  };
}

async function seedProviderKey(
  db: TestDb,
  keyring: Record<string, string>,
  keyId: string,
  input: {
    orgId: string;
    provider: string;
    tier: 'frontier' | 'balanced' | 'fast_bulk' | 'embeddings';
    model: string | null;
    baseUrl: string;
    apiKey: string;
    priority?: number;
  },
): Promise<void> {
  const aad = `${input.orgId}:${input.provider}:${keyId}`;
  const blob = encryptSecret(keyring, keyId, aad, input.apiKey);
  await db.adminPool.query(
    `INSERT INTO provider_keys (
       org_id, provider, tier, model, base_url, key_id, ciphertext, iv, tag, aad, priority, enabled
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true)`,
    [
      input.orgId,
      input.provider,
      input.tier,
      input.model,
      input.baseUrl,
      blob.keyId,
      blob.ciphertext,
      blob.iv,
      blob.tag,
      aad,
      input.priority ?? 100,
    ],
  );
}

describe('@opencdre/token-proxy', () => {
  const cleanups: Array<() => Promise<void>> = [];

  async function setupProxyDb(): Promise<TestDb> {
    const db = await createTestDb({ migrate: false });
    await runMigrations(db.adminPool);
    cleanups.push(() => db.close());
    return db;
  }

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  it('test_auth_rejects_expired_tampered_or_disallowed_model', async () => {
    const db = await setupProxyDb();
    const { privateKeyPem, publicKeyPem } = makeEd25519Pair();
    const { privateKeyPem: wrongPrivateKeyPem } = makeEd25519Pair();
    const { keyring } = makeKeyring();

    const app = createTokenProxyApp({
      proxyPool: db.proxyPool,
      taskTokenPublicKeyPem: publicKeyPem,
      vaultMasterKeyring: keyring,
    });

    const orgId = randomUUID();
    const squadId = randomUUID();
    const taskId = randomUUID();
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Missing token -> 401
    const missingRes = await app.request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(missingRes.status).toBe(401);

    // 2. Expired token -> 401
    const expiredClaims: TaskTokenClaims = {
      org_id: orgId,
      squad_id: squadId,
      task_id: taskId,
      budget_key: `task:${taskId}`,
      max_budget_micro_usd: 500_000,
      allowed_models: ['gpt-4o-mini'],
      exp: nowSec - 60,
      iat: nowSec - 120,
    };
    const expiredToken = await signTaskToken(privateKeyPem, expiredClaims);
    const expiredRes = await app.request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${expiredToken}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(expiredRes.status).toBe(401);

    // 3. Tampered / wrong signing key -> 401
    const forgedToken = await signTaskToken(wrongPrivateKeyPem, {
      ...expiredClaims,
      exp: nowSec + 300,
      iat: nowSec,
    });
    const forgedRes = await app.request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${forgedToken}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(forgedRes.status).toBe(401);

    // 4. Valid token requesting model absent from claims.allowed_models -> 403
    const validToken = await signTaskToken(privateKeyPem, {
      org_id: orgId,
      squad_id: squadId,
      task_id: taskId,
      budget_key: `task:${taskId}`,
      max_budget_micro_usd: 500_000,
      allowed_models: ['gpt-4o-mini'],
      allowed_tiers: ['fast_bulk'],
      exp: nowSec + 300,
    });

    const disallowedOpenAi = await app.request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${validToken}`,
      },
      body: JSON.stringify({
        model: 'claude-3-5-sonnet-20241022',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(disallowedOpenAi.status).toBe(403);

    const disallowedAnthropic = await app.request('http://proxy.local/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': validToken,
      },
      body: JSON.stringify({
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: 128,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(disallowedAnthropic.status).toBe(403);

    const disallowedEmbeddingsTier = await app.request('http://proxy.local/v1/embeddings', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${validToken}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        input: 'hello world',
      }),
    });
    expect(disallowedEmbeddingsTier.status).toBe(403);

    const healthRes = await app.request('http://proxy.local/healthz');
    expect(healthRes.status).toBe(200);
  });

  it('test_concurrent_budget_cap_never_overshoots', async () => {
    const db = await setupProxyDb();
    const { privateKeyPem, publicKeyPem } = makeEd25519Pair();
    const { activeKeyId, keyring } = makeKeyring();

    const orgId = randomUUID();
    const squadId = randomUUID();
    const taskId = randomUUID();
    const budgetKey = 'task:t1';

    await db.adminPool.query(
      `INSERT INTO budgets (budget_key, org_id, max_budget_micro_usd, spent_micro_usd, reserved_micro_usd)
       VALUES ($1, $2, 300000, 0, 0)`,
      [budgetKey, orgId],
    );

    const observedUpstreamBodies: Array<Record<string, unknown>> = [];
    const upstream = await startNodeServer(async (req, res) => {
      const raw = await readNodeRequestBody(req);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      observedUpstreamBodies.push(parsed);

      res.statusCode = 200;
      res.setHeader('content-type', 'text/event-stream; charset=utf-8');
      res.write(
        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n',
      );
      await new Promise((r) => setTimeout(r, 40));
      res.write(
        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5000,"total_tokens":5010}}\n\n',
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    cleanups.push(() => upstream.close());

    await seedProviderKey(db, keyring, activeKeyId, {
      orgId,
      provider: 'openai',
      tier: 'balanced',
      model: 'gpt-4o-mini',
      baseUrl: upstream.url,
      apiKey: 'sk-upstream-concurrent-test',
      priority: 10,
    });

    const pricingTable: Record<string, ModelPricing> = {
      'openai:gpt-4o-mini': {
        inputMicroUsdPer1MTokens: 1_000_000n, // 1 micro-USD per input token
        outputMicroUsdPer1MTokens: 10_000_000n, // 10 micro-USD per output token
      },
    };

    const app = createTokenProxyApp({
      proxyPool: db.proxyPool,
      taskTokenPublicKeyPem: publicKeyPem,
      vaultMasterKeyring: keyring,
      pricingTable,
    });

    const token = await signTaskToken(privateKeyPem, {
      org_id: orgId,
      squad_id: squadId,
      task_id: taskId,
      budget_key: budgetKey,
      max_budget_micro_usd: 300_000,
      allowed_models: ['gpt-4o-mini'],
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.request('http://proxy.local/v1/chat/completions', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            model: 'gpt-4o-mini',
            stream: true,
            max_tokens: 10_000, // worst-case ~100_000+ clamped cleanly against 300_000 cap
            messages: [{ role: 'user', content: 'hi' }],
          }),
        }),
      ),
    );

    const status200 = responses.filter((r) => r.status === 200);
    const status402 = responses.filter((r) => r.status === 402);

    expect(status200).toHaveLength(3);
    expect(status402).toHaveLength(7);

    for (const res of status402) {
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('BUDGET_EXCEEDED');
    }

    // Consume all 3 streaming responses completely
    await Promise.all(status200.map((r) => r.text()));

    expect(observedUpstreamBodies).toHaveLength(3);
    for (const reqBody of observedUpstreamBodies) {
      expect(reqBody['stream_options']).toEqual({ include_usage: true });
      expect(Number(reqBody['max_tokens'])).toBeLessThanOrEqual(10_000);
      expect(Number(reqBody['max_tokens'])).toBeGreaterThan(0);
    }

    const budgetRow = await db.proxyPool.query<{
      spent_micro_usd: string | number;
      reserved_micro_usd: string | number;
    }>('SELECT spent_micro_usd, reserved_micro_usd FROM budgets WHERE budget_key = $1', [
      budgetKey,
    ]);
    const spent = BigInt(budgetRow.rows[0]!.spent_micro_usd);
    const reserved = BigInt(budgetRow.rows[0]!.reserved_micro_usd);

    expect(reserved).toBe(0n);
    expect(spent).toBe(3n * (10n * 1n + 5000n * 10n)); // 3 * 50_010 = 150_030
    expect(spent + reserved).toBeLessThanOrEqual(300_000n);
  });

  it('test_mid_stream_disconnect_and_expired_reservation_release_idempotently', async () => {
    const db = await setupProxyDb();
    const { privateKeyPem, publicKeyPem } = makeEd25519Pair();
    const { activeKeyId, keyring } = makeKeyring();

    const orgId = randomUUID();
    const squadId = randomUUID();
    const taskId = randomUUID();
    const budgetKey = `task:${taskId}`;

    let upstreamAborted = false;
    let releaseUpstreamHang!: () => void;
    const upstreamHanging = new Promise<void>((resolve) => {
      releaseUpstreamHang = resolve;
    });

    const upstream = await startNodeServer(async (req, res) => {
      res.on('close', () => {
        if (!res.writableEnded) {
          upstreamAborted = true;
          releaseUpstreamHang();
        }
      });
      await readNodeRequestBody(req);

      res.statusCode = 200;
      res.setHeader('content-type', 'text/event-stream; charset=utf-8');
      res.write(
        'data: {"id":"chatcmpl-abort","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n',
      );
      await upstreamHanging;
      if (!res.destroyed) {
        res.end();
      }
    });
    cleanups.push(() => {
      releaseUpstreamHang();
      return upstream.close();
    });

    await seedProviderKey(db, keyring, activeKeyId, {
      orgId,
      provider: 'openai',
      tier: 'fast_bulk',
      model: 'gpt-4o-mini',
      baseUrl: upstream.url,
      apiKey: 'sk-abort-test',
    });

    const app = createTokenProxyApp({
      proxyPool: db.proxyPool,
      taskTokenPublicKeyPem: publicKeyPem,
      vaultMasterKeyring: keyring,
      pricingTable: {
        'openai:gpt-4o-mini': {
          inputMicroUsdPer1MTokens: 1_000_000n,
          outputMicroUsdPer1MTokens: 5_000_000n,
        },
      },
    });

    // Host over real HTTP server so socket close propagates naturally
    let proxyHttpServer!: ReturnType<typeof serve>;
    const proxyAddress = await new Promise<AddressInfo>((resolve) => {
      proxyHttpServer = serve(
        {
          fetch: app.fetch,
          port: 0,
          hostname: '127.0.0.1',
        },
        (info) => resolve(info),
      );
    });
    const proxyBaseUrl = `http://127.0.0.1:${proxyAddress.port}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          proxyHttpServer.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    const token = await signTaskToken(privateKeyPem, {
      org_id: orgId,
      squad_id: squadId,
      task_id: taskId,
      budget_key: budgetKey,
      max_budget_micro_usd: 200_000,
      allowed_models: ['gpt-4o-mini'],
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    const clientController = new AbortController();
    const res = await fetch(`${proxyBaseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        stream: true,
        max_tokens: 1000,
        messages: [{ role: 'user', content: 'stream then abort' }],
      }),
      signal: clientController.signal,
    });
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    expect(firstChunk.value).toBeDefined();
    expect(Buffer.from(firstChunk.value!).toString('utf8')).toContain('partial');

    // Confirm reservation is actively open while mid-stream
    const midRes = await db.proxyPool.query<{
      status: string;
      reserved_micro_usd: string | number;
    }>('SELECT status, reserved_micro_usd FROM budget_reservations WHERE budget_key = $1', [
      budgetKey,
    ]);
    expect(midRes.rows).toHaveLength(1);
    expect(midRes.rows[0]?.status).toBe('open');
    expect(BigInt(midRes.rows[0]!.reserved_micro_usd)).toBeGreaterThan(0n);

    // Abort mid-SSE!
    clientController.abort();
    await reader.cancel().catch(() => undefined);

    await vi.waitFor(
      async () => {
        const afterAbort = await db.proxyPool.query<{ status: string }>(
          'SELECT status FROM budget_reservations WHERE budget_key = $1',
          [budgetKey],
        );
        expect(afterAbort.rows[0]?.status).toBe('released');
        expect(upstreamAborted).toBe(true);
      },
      { timeout: 3000, interval: 25 },
    );

    const budgetAfterAbort = await db.proxyPool.query<{
      spent_micro_usd: string | number;
      reserved_micro_usd: string | number;
    }>('SELECT spent_micro_usd, reserved_micro_usd FROM budgets WHERE budget_key = $1', [
      budgetKey,
    ]);
    expect(BigInt(budgetAfterAbort.rows[0]!.reserved_micro_usd)).toBe(0n);
    expect(BigInt(budgetAfterAbort.rows[0]!.spent_micro_usd)).toBe(0n);

    // Part B: Settlement is strictly idempotent (calling twice settles only once)
    const reserved = await reserveBudget(db.proxyPool, {
      orgId,
      squadId,
      taskId,
      budgetKey,
      claimsMaxBudgetMicroUsd: 200_000n,
      estimatedInputTokens: 10n,
      requestedMaxTokens: 100n,
      worstCasePricing: {
        inputMicroUsdPer1MTokens: 1_000_000n,
        outputMicroUsdPer1MTokens: 5_000_000n,
      },
    });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) throw new Error('expected reservation');

    const settle1 = await settleReservation(db.proxyPool, {
      reservationId: reserved.reservationId,
      orgId,
      squadId,
      taskId,
      budgetKey,
      provider: 'openai',
      model: 'gpt-4o-mini',
      tier: 'fast_bulk',
      inputTokens: 10,
      outputTokens: 20,
      costMicroUsd: 110n,
    });
    const settle2 = await settleReservation(db.proxyPool, {
      reservationId: reserved.reservationId,
      orgId,
      squadId,
      taskId,
      budgetKey,
      provider: 'openai',
      model: 'gpt-4o-mini',
      tier: 'fast_bulk',
      inputTokens: 10,
      outputTokens: 20,
      costMicroUsd: 110n,
    });
    const releaseAfterSettle = await releaseReservation(db.proxyPool, reserved.reservationId);

    expect(settle1.settled).toBe(true);
    expect(settle2.settled).toBe(false);
    expect(releaseAfterSettle.released).toBe(false);

    const ledgerRows = await db.proxyPool.query<{ cost_micro_usd: string | number }>(
      'SELECT cost_micro_usd FROM usage_ledger WHERE reservation_id = $1',
      [reserved.reservationId],
    );
    expect(ledgerRows.rows).toHaveLength(1);
    expect(BigInt(ledgerRows.rows[0]!.cost_micro_usd)).toBe(110n);

    // Part C: Expired reservation reaper clears artificially expired open row
    const expiredResId = randomUUID();
    await db.proxyPool.query(
      `UPDATE budgets SET reserved_micro_usd = reserved_micro_usd + 75000 WHERE budget_key = $1`,
      [budgetKey],
    );
    await db.proxyPool.query(
      `INSERT INTO budget_reservations (id, budget_key, org_id, task_id, reserved_micro_usd, status, expires_at)
       VALUES ($1, $2, $3, $4, 75000, 'open', now() - interval '10 minutes')`,
      [expiredResId, budgetKey, orgId, taskId],
    );

    const reapedCount = await reapExpiredReservations(db.proxyPool);
    expect(reapedCount).toBe(1);
    expect(await reapExpiredReservations(db.proxyPool)).toBe(0);

    const expiredRow = await db.proxyPool.query<{ status: string }>(
      'SELECT status FROM budget_reservations WHERE id = $1',
      [expiredResId],
    );
    expect(expiredRow.rows[0]?.status).toBe('expired');

    const finalBudget = await db.proxyPool.query<{
      spent_micro_usd: string | number;
      reserved_micro_usd: string | number;
    }>('SELECT spent_micro_usd, reserved_micro_usd FROM budgets WHERE budget_key = $1', [
      budgetKey,
    ]);
    expect(BigInt(finalBudget.rows[0]!.reserved_micro_usd)).toBe(0n);
    expect(BigInt(finalBudget.rows[0]!.spent_micro_usd)).toBe(110n);
  });

  it('test_anthropic_v1_messages_and_embeddings_1536_work', async () => {
    const db = await setupProxyDb();
    const { privateKeyPem, publicKeyPem } = makeEd25519Pair();
    const { activeKeyId, keyring } = makeKeyring();

    const orgId = randomUUID();
    const squadId = randomUUID();
    const taskId = randomUUID();
    const brandNewBudgetKey = `squad_ops:${squadId}:2026-11-20`;

    let anthropicUpstreamApiKey = '';
    let anthropicUpstreamPath = '';
    const anthropicUpstream = await startNodeServer(async (req, res) => {
      anthropicUpstreamApiKey = String(req.headers['x-api-key'] ?? '');
      anthropicUpstreamPath = req.url ?? '';
      await readNodeRequestBody(req);

      res.statusCode = 200;
      res.setHeader('content-type', 'text/event-stream; charset=utf-8');
      res.write(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-3-5-sonnet-20241022","content":[],"usage":{"input_tokens":200,"output_tokens":1}}}\n\n',
      );
      res.write(
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      );
      res.write(
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello from Anthropic"}}\n\n',
      );
      res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
      res.write(
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":50}}\n\n',
      );
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
    });
    cleanups.push(() => anthropicUpstream.close());

    let observedEmbeddingReqBody: Record<string, unknown> | null = null;
    let returnWrongDimensions = false;
    const embeddingsUpstream = await startNodeServer(async (req, res) => {
      const raw = await readNodeRequestBody(req);
      observedEmbeddingReqBody = JSON.parse(raw) as Record<string, unknown>;
      const dims = returnWrongDimensions ? 768 : Number(observedEmbeddingReqBody['dimensions']);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            {
              object: 'embedding',
              index: 0,
              embedding: Array.from({ length: dims }, (_, i) => i * 0.001),
            },
          ],
          model: 'text-embedding-3-small',
          usage: { prompt_tokens: 15, total_tokens: 15 },
        }),
      );
    });
    cleanups.push(() => embeddingsUpstream.close());

    await seedProviderKey(db, keyring, activeKeyId, {
      orgId,
      provider: 'anthropic',
      tier: 'balanced',
      model: 'claude-3-5-sonnet-20241022',
      baseUrl: anthropicUpstream.url,
      apiKey: 'sk-ant-secret-key',
      priority: 10,
    });
    await seedProviderKey(db, keyring, activeKeyId, {
      orgId,
      provider: 'openai',
      tier: 'embeddings',
      model: 'text-embedding-3-small',
      baseUrl: embeddingsUpstream.url,
      apiKey: 'sk-emb-secret-key',
      priority: 10,
    });

    const pricingTable: Record<string, ModelPricing> = {
      'anthropic:claude-3-5-sonnet-20241022': {
        inputMicroUsdPer1MTokens: 3_000_000n,
        outputMicroUsdPer1MTokens: 15_000_000n,
      },
      'openai:text-embedding-3-small': {
        inputMicroUsdPer1MTokens: 20_000n,
        outputMicroUsdPer1MTokens: 0n,
      },
    };

    const app = createTokenProxyApp({
      proxyPool: db.proxyPool,
      taskTokenPublicKeyPem: publicKeyPem,
      vaultMasterKeyring: keyring,
      pricingTable,
    });

    const token = await signTaskToken(privateKeyPem, {
      org_id: orgId,
      squad_id: squadId,
      task_id: taskId,
      budget_key: brandNewBudgetKey,
      max_budget_micro_usd: 500_000,
      allowed_models: ['claude-3-5-sonnet-20241022', 'text-embedding-3-small'],
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    // 1. Anthropic /v1/messages SSE passthrough & exact settlement (auto-upserting brandNewBudgetKey!)
    const msgRes = await app.request('http://proxy.local/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': token,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: 512,
        stream: true,
        messages: [{ role: 'user', content: 'Say hello' }],
      }),
    });

    expect(msgRes.status).toBe(200);
    const sseText = await msgRes.text();
    expect(sseText).toContain('event: message_start');
    expect(sseText).toContain('Hello from Anthropic');
    expect(sseText).toContain('event: message_delta');
    expect(sseText).toContain('event: message_stop');
    expect(anthropicUpstreamApiKey).toBe('sk-ant-secret-key');
    expect(anthropicUpstreamPath).toBe('/v1/messages');

    // 200 * 3 + 50 * 15 = 600 + 750 = 1350 micro_usd
    const expectedAnthropicCost = 1350n;

    // 2. Embeddings: reject non-1536 dimensions with 400
    const badDimsReq = await app.request('http://proxy.local/v1/embeddings', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        dimensions: 768,
        input: 'hello',
      }),
    });
    expect(badDimsReq.status).toBe(400);

    // 3. Embeddings: enforce dimensions: 1536 and assert vector length === 1536
    const embRes = await app.request('http://proxy.local/v1/embeddings', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: 'corporate decision memory',
      }),
    });
    expect(embRes.status).toBe(200);
    expect(observedEmbeddingReqBody?.['dimensions']).toBe(1536);

    const embJson = (await embRes.json()) as {
      data: Array<{ embedding: number[] }>;
    };
    expect(embJson.data[0]?.embedding).toHaveLength(1536);

    // 4. Embeddings: upstream returns 768 instead of 1536 -> 502 and reservation released
    returnWrongDimensions = true;
    const wrongUpstreamEmb = await app.request('http://proxy.local/v1/embeddings', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: 'text-embedding-3-small',
        input: 'bad upstream vector length',
      }),
    });
    expect(wrongUpstreamEmb.status).toBe(502);

    const ledgerRes = await db.proxyPool.query<{
      provider: string;
      tier: string;
      input_tokens: number;
      output_tokens: number;
      cost_micro_usd: string | number;
    }>(
      'SELECT provider, tier, input_tokens, output_tokens, cost_micro_usd FROM usage_ledger WHERE budget_key = $1 ORDER BY created_at ASC',
      [brandNewBudgetKey],
    );
    expect(ledgerRes.rows).toHaveLength(2);
    expect(ledgerRes.rows[0]).toMatchObject({
      provider: 'anthropic',
      tier: 'balanced',
      input_tokens: 200,
      output_tokens: 50,
    });
    expect(BigInt(ledgerRes.rows[0]!.cost_micro_usd)).toBe(expectedAnthropicCost);
    expect(ledgerRes.rows[1]).toMatchObject({
      provider: 'openai',
      tier: 'embeddings',
      input_tokens: 15,
      output_tokens: 0,
    });

    const budgetRow = await db.proxyPool.query<{
      reserved_micro_usd: string | number;
      spent_micro_usd: string | number;
    }>('SELECT reserved_micro_usd, spent_micro_usd FROM budgets WHERE budget_key = $1', [
      brandNewBudgetKey,
    ]);
    expect(BigInt(budgetRow.rows[0]!.reserved_micro_usd)).toBe(0n);
    expect(BigInt(budgetRow.rows[0]!.spent_micro_usd)).toBe(
      expectedAnthropicCost + BigInt(ledgerRes.rows[1]!.cost_micro_usd),
    );
  });

  it('test_provider_429_failover_respects_max_candidate_pricing_and_isolation', async () => {
    const db = await setupProxyDb();
    const { privateKeyPem, publicKeyPem } = makeEd25519Pair();
    const { activeKeyId, keyring } = makeKeyring();

    const orgId = randomUUID();
    const squadId = randomUUID();
    const taskId = randomUUID();
    const budgetKey = `task:${taskId}`;

    await db.adminPool.query(
      `INSERT INTO budgets (budget_key, org_id, max_budget_micro_usd, spent_micro_usd, reserved_micro_usd)
       VALUES ($1, $2, 100000, 0, 0)`,
      [budgetKey, orgId],
    );

    let primaryCalls = 0;
    const primaryCheapUpstream = await startNodeServer(async (req, res) => {
      primaryCalls += 1;
      await readNodeRequestBody(req);
      res.statusCode = 429;
      res.setHeader('retry-after', '60');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'rate limit exceeded' } }));
    });
    cleanups.push(() => primaryCheapUpstream.close());

    let secondaryCalls = 0;
    const secondaryBodies: Array<Record<string, unknown>> = [];
    const secondaryPricierUpstream = await startNodeServer(async (req, res) => {
      secondaryCalls += 1;
      const raw = await readNodeRequestBody(req);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      secondaryBodies.push(parsed);
      const clampedMax = Number(parsed['max_tokens']);
      const emittedTokens = Math.min(clampedMax, 1000);

      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'chatcmpl-failover',
          object: 'chat.completion',
          model: parsed['model'],
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'recovered via secondary' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: emittedTokens,
            total_tokens: 10 + emittedTokens,
          },
        }),
      );
    });
    cleanups.push(() => secondaryPricierUpstream.close());

    await seedProviderKey(db, keyring, activeKeyId, {
      orgId,
      provider: 'deepseek',
      tier: 'balanced',
      model: 'deepseek-chat',
      baseUrl: primaryCheapUpstream.url,
      apiKey: 'sk-deepseek-cheap',
      priority: 10,
    });
    await seedProviderKey(db, keyring, activeKeyId, {
      orgId,
      provider: 'openai',
      tier: 'balanced',
      model: 'gpt-4o',
      baseUrl: secondaryPricierUpstream.url,
      apiKey: 'sk-openai-pricier',
      priority: 20,
    });

    const pricingTable: Record<string, ModelPricing> = {
      'deepseek:deepseek-chat': {
        inputMicroUsdPer1MTokens: 1_000_000n,
        outputMicroUsdPer1MTokens: 1_000_000n,
      },
      'openai:gpt-4o': {
        inputMicroUsdPer1MTokens: 2_000_000n,
        outputMicroUsdPer1MTokens: 20_000_000n,
      },
    };

    const app = createTokenProxyApp({
      proxyPool: db.proxyPool,
      taskTokenPublicKeyPem: publicKeyPem,
      vaultMasterKeyring: keyring,
      pricingTable,
    });

    const token = await signTaskToken(privateKeyPem, {
      org_id: orgId,
      squad_id: squadId,
      task_id: taskId,
      budget_key: budgetKey,
      max_budget_micro_usd: 100_000,
      allowed_models: ['deepseek-chat', 'gpt-4o'],
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    // Request 10_000 max_tokens: cheap provider would fit, pricier secondary requires clamping <= ~4998
    const res1 = await app.request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        max_tokens: 10_000,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(res1.status).toBe(200);
    expect(primaryCalls).toBe(1);
    expect(secondaryCalls).toBe(1);
    expect(secondaryBodies[0]?.['model']).toBe('gpt-4o');
    // Clamped against pricier secondary rate so worst-case never exceeds 100_000!
    expect(Number(secondaryBodies[0]?.['max_tokens'])).toBeLessThan(5000);

    const healthRow = await db.proxyPool.query<{
      consecutive_failures: number;
      last_status_code: number;
      cooldown_until: Date | string | null;
    }>(
      `SELECT consecutive_failures, last_status_code, cooldown_until
       FROM provider_health
       WHERE org_id = $1 AND provider = 'deepseek' AND model = 'deepseek-chat'`,
      [orgId],
    );
    expect(healthRow.rows[0]?.consecutive_failures).toBe(1);
    expect(healthRow.rows[0]?.last_status_code).toBe(429);
    expect(healthRow.rows[0]?.cooldown_until).not.toBeNull();

    const budgetRow = await db.proxyPool.query<{
      spent_micro_usd: string | number;
      reserved_micro_usd: string | number;
    }>('SELECT spent_micro_usd, reserved_micro_usd FROM budgets WHERE budget_key = $1', [
      budgetKey,
    ]);
    const spent = BigInt(budgetRow.rows[0]!.spent_micro_usd);
    const reserved = BigInt(budgetRow.rows[0]!.reserved_micro_usd);
    expect(reserved).toBe(0n);
    expect(spent).toBeGreaterThan(0n);
    expect(spent).toBeLessThanOrEqual(100_000n);

    // Subsequent request skips primary in cooldown and hits secondary directly
    const res2 = await app.request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        max_tokens: 500,
        messages: [{ role: 'user', content: 'hi again' }],
      }),
    });
    expect(res2.status).toBe(200);
    expect(primaryCalls).toBe(1);
    expect(secondaryCalls).toBe(2);

    // Static isolation check: zero pg-boss / @opencdre/orchestrator / runtime @opencdre/db
    const pkgPath = path.resolve(import.meta.dirname, '../package.json');
    const pkgJson = JSON.parse(await readFile(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkgJson.dependencies ?? {}).not.toHaveProperty('pg-boss');
    expect(pkgJson.dependencies ?? {}).not.toHaveProperty('@opencdre/orchestrator');
    expect(pkgJson.dependencies ?? {}).not.toHaveProperty('@opencdre/db');
    expect(pkgJson.devDependencies ?? {}).not.toHaveProperty('pg-boss');
    expect(pkgJson.devDependencies ?? {}).not.toHaveProperty('@opencdre/orchestrator');

    const srcDir = path.resolve(import.meta.dirname, '../src');
    const srcFiles = (await readdir(srcDir)).filter((f) => f.endsWith('.ts'));
    for (const file of srcFiles) {
      const srcContent = await readFile(path.join(srcDir, file), 'utf8');
      expect(srcContent).not.toMatch(/pg-boss|@opencdre\/orchestrator|@opencdre\/db/);
      expect(srcContent).not.toContain('TASK_TOKEN_PRIVATE_KEY_PEM');
    }
  });

  it('test_anthropic_v1_messages_translation_via_openai_provider', async () => {
    const db = await setupProxyDb();
    const { privateKeyPem, publicKeyPem } = makeEd25519Pair();
    const { activeKeyId, keyring } = makeKeyring();

    const orgId = randomUUID();
    const squadId = randomUUID();
    const taskId = randomUUID();
    const budgetKey = `task:${taskId}`;

    let observedOpenAiReq: Record<string, unknown> | null = null;
    const openRouterUpstream = await startNodeServer(async (req, res) => {
      observedOpenAiReq = JSON.parse(await readNodeRequestBody(req)) as Record<string, unknown>;
      res.statusCode = 200;
      res.setHeader('content-type', 'text/event-stream; charset=utf-8');
      res.write(
        'data: {"id":"chatcmpl-tr","object":"chat.completion.chunk","model":"anthropic/claude-3.5-sonnet","choices":[{"index":0,"delta":{"content":"Translated "}}]}\n\n',
      );
      res.write(
        'data: {"id":"chatcmpl-tr","object":"chat.completion.chunk","model":"anthropic/claude-3.5-sonnet","choices":[{"index":0,"delta":{"content":"SSE"},"finish_reason":"stop"}],"usage":{"prompt_tokens":80,"completion_tokens":25,"total_tokens":105}}\n\n',
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    cleanups.push(() => openRouterUpstream.close());

    await seedProviderKey(db, keyring, activeKeyId, {
      orgId,
      provider: 'openrouter',
      tier: 'balanced',
      model: 'anthropic/claude-3.5-sonnet',
      baseUrl: openRouterUpstream.url,
      apiKey: 'sk-or-translation-key',
    });

    const app = createTokenProxyApp({
      proxyPool: db.proxyPool,
      taskTokenPublicKeyPem: publicKeyPem,
      vaultMasterKeyring: keyring,
      pricingTable: {
        'openrouter:anthropic/claude-3.5-sonnet': {
          inputMicroUsdPer1MTokens: 3_000_000n,
          outputMicroUsdPer1MTokens: 15_000_000n,
        },
      },
    });

    const token = await signTaskToken(privateKeyPem, {
      org_id: orgId,
      squad_id: squadId,
      task_id: taskId,
      budget_key: budgetKey,
      max_budget_micro_usd: 500_000,
      allowed_models: ['anthropic/claude-3.5-sonnet'],
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    const res = await app.request('http://proxy.local/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': token,
      },
      body: JSON.stringify({
        model: 'anthropic/claude-3.5-sonnet',
        max_tokens: 256,
        stream: true,
        system: 'You are concise.',
        messages: [{ role: 'user', content: 'Say hi' }],
      }),
    });

    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).toContain('event: message_start');
    expect(bodyText).toContain('Translated ');
    expect(bodyText).toContain('event: message_delta');
    expect(bodyText).toContain('event: message_stop');
    expect(observedOpenAiReq?.['stream_options']).toEqual({ include_usage: true });
    expect(observedOpenAiReq?.['messages']).toEqual([
      { role: 'system', content: 'You are concise.' },
      { role: 'user', content: 'Say hi' },
    ]);

    const ledgerRes = await db.proxyPool.query<{
      provider: string;
      input_tokens: number;
      output_tokens: number;
      cost_micro_usd: string | number;
    }>('SELECT provider, input_tokens, output_tokens, cost_micro_usd FROM usage_ledger WHERE budget_key = $1', [
      budgetKey,
    ]);
    expect(ledgerRes.rows).toHaveLength(1);
    expect(ledgerRes.rows[0]).toMatchObject({
      provider: 'openrouter',
      input_tokens: 80,
      output_tokens: 25,
    });
    // 80 * 3 + 25 * 15 = 240 + 375 = 615 micro_usd
    expect(BigInt(ledgerRes.rows[0]!.cost_micro_usd)).toBe(615n);
  });

  it('test_upstream_headers_timeout_failover_and_background_reaper', async () => {
    const db = await setupProxyDb();
    const { privateKeyPem, publicKeyPem } = makeEd25519Pair();
    const { activeKeyId, keyring } = makeKeyring();

    const orgId = randomUUID();
    const squadId = randomUUID();
    const taskId = randomUUID();
    const budgetKey = `task:${taskId}`;

    let releaseSlowHeaders!: () => void;
    const slowWait = new Promise<void>((resolve) => {
      releaseSlowHeaders = resolve;
    });

    const slowUpstream = await startNodeServer(async (_req, res) => {
      await slowWait;
      if (!res.destroyed && !res.writableEnded) {
        res.statusCode = 200;
        res.end('{}');
      }
    });
    cleanups.push(() => {
      releaseSlowHeaders();
      return slowUpstream.close();
    });

    const healthyUpstream = await startNodeServer(async (req, res) => {
      await readNodeRequestBody(req);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'chatcmpl-fast',
          object: 'chat.completion',
          model: 'gpt-4o-mini',
          choices: [{ index: 0, message: { role: 'assistant', content: 'fast fallback' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }),
      );
    });
    cleanups.push(() => healthyUpstream.close());

    await seedProviderKey(db, keyring, activeKeyId, {
      orgId,
      provider: 'qwen',
      tier: 'fast_bulk',
      model: 'gpt-4o-mini',
      baseUrl: slowUpstream.url,
      apiKey: 'sk-slow-qwen',
      priority: 10,
    });
    await seedProviderKey(db, keyring, activeKeyId, {
      orgId,
      provider: 'openai',
      tier: 'fast_bulk',
      model: 'gpt-4o-mini',
      baseUrl: healthyUpstream.url,
      apiKey: 'sk-fast-openai',
      priority: 20,
    });

    const app = createTokenProxyApp({
      proxyPool: db.proxyPool,
      taskTokenPublicKeyPem: publicKeyPem,
      vaultMasterKeyring: keyring,
      headersTimeoutMs: 75,
    });

    const token = await signTaskToken(privateKeyPem, {
      org_id: orgId,
      squad_id: squadId,
      task_id: taskId,
      budget_key: budgetKey,
      max_budget_micro_usd: 100_000,
      allowed_models: ['gpt-4o-mini'],
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    const res = await app.request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        max_tokens: 50,
        messages: [{ role: 'user', content: 'timeout failover' }],
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(json.choices[0]?.message.content).toBe('fast fallback');

    // Background reaper interval clears expired open reservation cleanly
    const expiredId = randomUUID();
    await db.proxyPool.query(
      'UPDATE budgets SET reserved_micro_usd = reserved_micro_usd + 10000 WHERE budget_key = $1',
      [budgetKey],
    );
    await db.proxyPool.query(
      `INSERT INTO budget_reservations (id, budget_key, org_id, task_id, reserved_micro_usd, status, expires_at)
       VALUES ($1, $2, $3, $4, 10000, 'open', now() - interval '1 minute')`,
      [expiredId, budgetKey, orgId, taskId],
    );

    const reaper = startReservationReaper(db.proxyPool, 25);
    cleanups.push(async () => reaper.stop());

    await vi.waitFor(
      async () => {
        const check = await db.proxyPool.query<{ status: string }>(
          'SELECT status FROM budget_reservations WHERE id = $1',
          [expiredId],
        );
        expect(check.rows[0]?.status).toBe('expired');
      },
      { timeout: 2000, interval: 25 },
    );
    reaper.stop();
  });

  it('destroys pool client via release(true) on ROLLBACK failure and rejects mismatched AAD keys', async () => {
    const rollbackFailRelease = vi.fn();
    const rollbackFailClient: ProxyPoolClientLike = {
      async query(queryTextOrConfig) {
        const text =
          typeof queryTextOrConfig === 'string' ? queryTextOrConfig : queryTextOrConfig.text;
        if (text === 'ROLLBACK') {
          throw new Error('rollback transport failure');
        }
        return { rows: [], rowCount: 0, command: '' };
      },
      release: rollbackFailRelease,
    };
    const mockPool: ProxyPoolLike = {
      async connect() {
        return rollbackFailClient;
      },
      async query() {
        return { rows: [], rowCount: 0, command: '' };
      },
      async end() {},
    };

    await expect(
      runTransaction(mockPool, async () => {
        throw new Error('inner sql failure');
      }),
    ).rejects.toThrow('inner sql failure');
    expect(rollbackFailRelease).toHaveBeenCalledTimes(1);
    expect(rollbackFailRelease).toHaveBeenCalledWith(true);

    // Cross-org / AAD-tampered provider_keys row cannot decrypt under another orgId
    const db = await setupProxyDb();
    const { privateKeyPem, publicKeyPem } = makeEd25519Pair();
    const { activeKeyId, keyring } = makeKeyring();

    const realOrgId = randomUUID();
    const attackerOrgId = randomUUID();
    const squadId = randomUUID();
    const taskId = randomUUID();

    // Encrypt secret under realOrgId AAD, then insert row claiming attackerOrgId
    const blob = encryptSecret(keyring, activeKeyId, `${realOrgId}:openai:${activeKeyId}`, 'sk-real-secret');
    await db.adminPool.query(
      `INSERT INTO provider_keys (
         org_id, provider, tier, model, base_url, key_id, ciphertext, iv, tag, aad, priority, enabled
       ) VALUES ($1, 'openai', 'fast_bulk', 'gpt-4o-mini', 'http://127.0.0.1:9', $2, $3, $4, $5, $6, 10, true)`,
      [
        attackerOrgId,
        blob.keyId,
        blob.ciphertext,
        blob.iv,
        blob.tag,
        `${realOrgId}:openai:${activeKeyId}`,
      ],
    );

    const app = createTokenProxyApp({
      proxyPool: db.proxyPool,
      taskTokenPublicKeyPem: publicKeyPem,
      vaultMasterKeyring: keyring,
    });

    const attackerToken = await signTaskToken(privateKeyPem, {
      org_id: attackerOrgId,
      squad_id: squadId,
      task_id: taskId,
      budget_key: `task:${taskId}`,
      max_budget_micro_usd: 100_000,
      allowed_models: ['gpt-4o-mini'],
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    const res = await app.request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${attackerToken}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'steal key' }],
      }),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('KEY_DECRYPT_ERROR');
  });

  it('test_resolve_model_pricing_prefers_tier_defaults_over_provider_wildcards', () => {
    const frontierPricing = resolveModelPricing(
      'openrouter',
      'anthropic/claude-opus-4-1',
      'frontier',
    );
    expect(frontierPricing).toEqual(DEFAULT_PRICING_TABLE['tier:frontier']);
    expect(frontierPricing).toEqual({
      inputMicroUsdPer1MTokens: 15_000_000n,
      outputMicroUsdPer1MTokens: 75_000_000n,
    });

    const embeddingPricing = resolveModelPricing(
      'openai',
      'text-embedding-custom-v4',
      'embeddings',
    );
    expect(embeddingPricing).toEqual(DEFAULT_PRICING_TABLE['tier:embeddings']);
    expect(embeddingPricing).toEqual({
      inputMicroUsdPer1MTokens: 130_000n,
      outputMicroUsdPer1MTokens: 0n,
    });

    // Exact catalogued entry still takes priority over tier defaults
    expect(resolveModelPricing('openai', 'text-embedding-3-small', 'embeddings')).toEqual(
      DEFAULT_PRICING_TABLE['openai:text-embedding-3-small'],
    );
  });

  it('test_non_streaming_anthropic_and_message_delta_sum_cache_tokens', async () => {
    const db = await setupProxyDb();
    const { privateKeyPem, publicKeyPem } = makeEd25519Pair();
    const { activeKeyId, keyring } = makeKeyring();

    const orgId = randomUUID();
    const squadId = randomUUID();
    const taskId = randomUUID();
    const budgetKey = `task:${taskId}`;

    const anthropicUpstream = await startNodeServer(async (req, res) => {
      await readNodeRequestBody(req);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'msg_cache_nonstream',
          type: 'message',
          role: 'assistant',
          model: 'claude-3-5-sonnet-20241022',
          content: [{ type: 'text', text: 'cached ok' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 100,
            cache_creation_input_tokens: 250,
            cache_read_input_tokens: 150,
            output_tokens: 40,
          },
        }),
      );
    });
    cleanups.push(() => anthropicUpstream.close());

    await seedProviderKey(db, keyring, activeKeyId, {
      orgId,
      provider: 'anthropic',
      tier: 'balanced',
      model: 'claude-3-5-sonnet-20241022',
      baseUrl: anthropicUpstream.url,
      apiKey: 'sk-ant-cache-test',
    });

    const app = createTokenProxyApp({
      proxyPool: db.proxyPool,
      taskTokenPublicKeyPem: publicKeyPem,
      vaultMasterKeyring: keyring,
      pricingTable: {
        'anthropic:claude-3-5-sonnet-20241022': {
          inputMicroUsdPer1MTokens: 3_000_000n,
          outputMicroUsdPer1MTokens: 15_000_000n,
        },
      },
    });

    const token = await signTaskToken(privateKeyPem, {
      org_id: orgId,
      squad_id: squadId,
      task_id: taskId,
      budget_key: budgetKey,
      max_budget_micro_usd: 500_000,
      allowed_models: ['claude-3-5-sonnet-20241022'],
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    // 1. Direct non-streaming /v1/messages sums 100 + 250 + 150 = 500 input tokens
    const msgRes = await app.request('http://proxy.local/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': token,
      },
      body: JSON.stringify({
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: 128,
        stream: false,
        messages: [{ role: 'user', content: 'cache check 1' }],
      }),
    });
    expect(msgRes.status).toBe(200);

    // 2. Non-streaming /v1/chat/completions -> anthropic sums 500 input tokens into prompt_tokens & ledger
    const chatRes = await app.request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: 128,
        stream: false,
        messages: [{ role: 'user', content: 'cache check 2' }],
      }),
    });
    expect(chatRes.status).toBe(200);
    const chatJson = (await chatRes.json()) as {
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    expect(chatJson.usage.prompt_tokens).toBe(500);
    expect(chatJson.usage.completion_tokens).toBe(40);

    const ledgerRes = await db.proxyPool.query<{
      input_tokens: number;
      output_tokens: number;
      cost_micro_usd: string | number;
    }>(
      'SELECT input_tokens, output_tokens, cost_micro_usd FROM usage_ledger WHERE budget_key = $1 ORDER BY created_at ASC',
      [budgetKey],
    );
    expect(ledgerRes.rows).toHaveLength(2);
    for (const row of ledgerRes.rows) {
      expect(row.input_tokens).toBe(500);
      expect(row.output_tokens).toBe(40);
      // 500 * 3 + 40 * 15 = 1500 + 600 = 2100 micro_usd
      expect(BigInt(row.cost_micro_usd)).toBe(2100n);
    }

    // 3. SSE message_delta also sums cache_creation_input_tokens + cache_read_input_tokens
    const tracker = new AnthropicUsageTracker();
    const enc = new TextEncoder();
    tracker.feed(
      enc.encode(
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
      ),
    );
    tracker.feed(
      enc.encode(
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":20,"cache_creation_input_tokens":30,"cache_read_input_tokens":50,"output_tokens":15}}\n\n',
      ),
    );
    expect(tracker.flush()).toEqual({ inputTokens: 100, outputTokens: 15 });
  });

  it('test_openai_chat_completions_anthropic_tool_calling_roundtrip', async () => {
    const db = await setupProxyDb();
    const { privateKeyPem, publicKeyPem } = makeEd25519Pair();
    const { activeKeyId, keyring } = makeKeyring();

    const orgId = randomUUID();
    const squadId = randomUUID();
    const taskId = randomUUID();
    const budgetKey = `task:${taskId}`;

    const observedUpstreamBodies: Array<Record<string, unknown>> = [];
    const anthropicUpstream = await startNodeServer(async (req, res) => {
      const parsed = JSON.parse(await readNodeRequestBody(req)) as Record<string, unknown>;
      observedUpstreamBodies.push(parsed);

      if (parsed['stream'] === true) {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.write(
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_tool_sse","usage":{"input_tokens":60,"cache_read_input_tokens":40,"output_tokens":1}}}\n\n',
        );
        res.write(
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_sse_1","name":"get_weather","input":{}}}\n\n',
        );
        res.write(
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\""}}\n\n',
        );
        res.write(
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"Riyadh\\"}"}}\n\n',
        );
        res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
        res.write(
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":20}}\n\n',
        );
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end();
        return;
      }

      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'msg_tool_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-3-5-sonnet-20241022',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_123',
              name: 'get_weather',
              input: { city: 'Dubai' },
            },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 75, output_tokens: 18 },
        }),
      );
    });
    cleanups.push(() => anthropicUpstream.close());

    await seedProviderKey(db, keyring, activeKeyId, {
      orgId,
      provider: 'anthropic',
      tier: 'balanced',
      model: 'claude-3-5-sonnet-20241022',
      baseUrl: anthropicUpstream.url,
      apiKey: 'sk-ant-tools',
    });

    const app = createTokenProxyApp({
      proxyPool: db.proxyPool,
      taskTokenPublicKeyPem: publicKeyPem,
      vaultMasterKeyring: keyring,
    });

    const token = await signTaskToken(privateKeyPem, {
      org_id: orgId,
      squad_id: squadId,
      task_id: taskId,
      budget_key: budgetKey,
      max_budget_micro_usd: 500_000,
      allowed_models: ['claude-3-5-sonnet-20241022'],
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    // 1. Non-streaming OpenAI request with tools, tool_choice, prior tool_calls + tool result
    const res = await app.request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: 256,
        stream: false,
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Get weather by city',
              parameters: {
                type: 'object',
                properties: { city: { type: 'string' } },
                required: ['city'],
              },
            },
          },
        ],
        tool_choice: { type: 'function', function: { name: 'get_weather' } },
        messages: [
          { role: 'user', content: 'Check Abu Dhabi and Dubai' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'toolu_prev',
                type: 'function',
                function: { name: 'get_weather', arguments: '{"city":"Abu Dhabi"}' },
              },
            ],
          },
          {
            role: 'tool',
            tool_call_id: 'toolu_prev',
            content: '{"temp_c":31}',
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      choices: Array<{
        finish_reason: string;
        message: {
          content: string | null;
          tool_calls?: Array<{
            id: string;
            type: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };

    expect(observedUpstreamBodies[0]?.['tools']).toEqual([
      {
        name: 'get_weather',
        description: 'Get weather by city',
        input_schema: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    ]);
    expect(observedUpstreamBodies[0]?.['tool_choice']).toEqual({
      type: 'tool',
      name: 'get_weather',
    });
    expect(observedUpstreamBodies[0]?.['messages']).toEqual([
      { role: 'user', content: 'Check Abu Dhabi and Dubai' },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_prev',
            name: 'get_weather',
            input: { city: 'Abu Dhabi' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_prev',
            content: '{"temp_c":31}',
          },
        ],
      },
    ]);

    expect(json.choices[0]?.finish_reason).toBe('tool_calls');
    expect(json.choices[0]?.message.content).toBeNull();
    expect(json.choices[0]?.message.tool_calls).toEqual([
      {
        id: 'toolu_123',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"Dubai"}' },
      },
    ]);

    // 2. Streaming SSE tool_use -> OpenAI delta.tool_calls translation
    const sseRes = await app.request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: 256,
        stream: true,
        tool_choice: 'auto',
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              parameters: { type: 'object', properties: { city: { type: 'string' } } },
            },
          },
        ],
        messages: [{ role: 'user', content: 'Weather in Riyadh?' }],
      }),
    });

    expect(sseRes.status).toBe(200);
    const sseBody = await sseRes.text();
    const dataPayloads = sseBody
      .split('\n\n')
      .map((frame) => frame.trim())
      .filter((frame) => frame.startsWith('data: ') && frame !== 'data: [DONE]')
      .map((frame) => JSON.parse(frame.slice(6)) as Record<string, any>);

    const deltas = dataPayloads.flatMap(
      (chunk) => chunk['choices']?.[0]?.['delta']?.['tool_calls'] ?? [],
    );
    expect(deltas[0]).toMatchObject({
      index: 0,
      id: 'toolu_sse_1',
      type: 'function',
      function: { name: 'get_weather' },
    });
    const combinedArgs = deltas.map((d: any) => d.function?.arguments ?? '').join('');
    expect(JSON.parse(combinedArgs)).toEqual({ city: 'Riyadh' });

    const finalChunk = dataPayloads[dataPayloads.length - 1];
    expect(finalChunk?.['choices']?.[0]?.['finish_reason']).toBe('tool_calls');
    expect(finalChunk?.['usage']).toEqual({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
    });
  });

  it('Important #5: resolves openrouter wildcard balanced key to openai/gpt-4o and blocks wildcard tier escalation onto disallowed models', async () => {
    const db = await setupProxyDb();
    const { privateKeyPem, publicKeyPem } = makeEd25519Pair();
    const { activeKeyId, keyring } = makeKeyring();

    const orgId = randomUUID();
    const squadId = randomUUID();
    const taskId = randomUUID();
    const budgetKey = `task:${taskId}`;

    const observedModels: string[] = [];
    const upstream = await startNodeServer(async (req, res) => {
      const body = JSON.parse(await readNodeRequestBody(req)) as { model: string };
      observedModels.push(body.model);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'chatcmpl-or',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }),
      );
    });
    cleanups.push(() => upstream.close());

    await seedProviderKey(db, keyring, activeKeyId, {
      orgId,
      provider: 'openrouter',
      tier: 'balanced',
      model: null,
      baseUrl: upstream.url,
      apiKey: 'sk-or-wildcard-balanced',
    });
    await seedProviderKey(db, keyring, activeKeyId, {
      orgId,
      provider: 'openrouter',
      tier: 'frontier',
      model: null,
      baseUrl: upstream.url,
      apiKey: 'sk-or-wildcard-frontier',
    });

    const app = createTokenProxyApp({
      proxyPool: db.proxyPool,
      taskTokenPublicKeyPem: publicKeyPem,
      vaultMasterKeyring: keyring,
    });

    // 1. Wildcard openrouter balanced key resolves to 'openai/gpt-4o'
    const balancedToken = await signTaskToken(privateKeyPem, {
      org_id: orgId,
      squad_id: squadId,
      task_id: taskId,
      budget_key: budgetKey,
      max_budget_micro_usd: 500_000,
      allowed_models: ['balanced'],
      allowed_tiers: ['balanced', 'frontier'],
      exp: Math.floor(Date.now() / 1000) + 300,
    });

    const okRes = await app.request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${balancedToken}`,
      },
      body: JSON.stringify({
        model: 'balanced',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(okRes.status).toBe(200);
    expect(observedModels).toEqual(['openai/gpt-4o']);

    // 2. Trying to escalate onto wildcard 'frontier' key via x-opencdre-tier: frontier when token only allows 'balanced' is rejected
    const escalatedRes = await app.request('http://proxy.local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${balancedToken}`,
        'x-opencdre-tier': 'frontier',
      },
      body: JSON.stringify({
        model: 'balanced',
        max_tokens: 32,
        messages: [{ role: 'user', content: 'escalate to frontier' }],
      }),
    });
    expect(escalatedRes.status).toBe(503);
    expect(observedModels).toEqual(['openai/gpt-4o']);
  });
});
