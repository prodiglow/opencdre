import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { signTaskToken } from '@opencdre/crypto';
import { createTestDb, type TestDb } from '@opencdre/db/testing';
import type { JobQueueLike, JobSendOptions, QueueCreateOptions } from '@opencdre/orchestrator';
import { SignJWT, exportJWK, type JSONWebKeySet } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createControlPlaneApp,
  signArtifactViewerToken,
  type ArtifactS3ClientLike,
} from '../src/index.js';

class FakeJobQueue implements JobQueueLike {
  readonly createdQueues: Array<{ name: string; options?: QueueCreateOptions }> = [];
  readonly sentJobs: Array<{ name: string; data: unknown; options?: JobSendOptions }> = [];

  async createQueue(name: string, options?: QueueCreateOptions): Promise<void> {
    this.createdQueues.push({ name, options });
  }

  async send(name: string, data: object, options?: JobSendOptions): Promise<string | null> {
    this.sentJobs.push({ name, data, options });
    return `job-${this.sentJobs.length}`;
  }
}

class FakeArtifactS3 implements ArtifactS3ClientLike {
  readonly objects = new Map<
    string,
    { body: Buffer; contentType?: string; contentEncoding?: string }
  >();

  put(key: string, body: Buffer | string, contentType?: string, contentEncoding?: string): void {
    this.objects.set(key, {
      body: typeof body === 'string' ? Buffer.from(body, 'utf8') : body,
      contentType,
      contentEncoding,
    });
  }

  async send(command: GetObjectCommand): Promise<{
    Body?: Uint8Array;
    ContentType?: string;
    ContentEncoding?: string;
    ContentLength?: number;
  }> {
    const key = command.input.Key ?? '';
    const entry = this.objects.get(key);
    if (!entry) {
      const err = new Error(`NoSuchKey: ${key}`) as Error & { name: string };
      err.name = 'NoSuchKey';
      throw err;
    }
    return {
      Body: entry.body,
      ContentType: entry.contentType,
      ContentEncoding: entry.contentEncoding,
      ContentLength: entry.body.length,
    };
  }
}

async function makeRs256Keys(kid = 'addon-key-1') {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const jwk = await exportJWK(publicKey);
  jwk.kid = kid;
  jwk.use = 'sig';
  jwk.alg = 'RS256';
  const jwks: JSONWebKeySet = { keys: [jwk] };
  return { privateKey, jwks, kid };
}

function makeEd25519Pair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKeyPem: publicKey };
}

const AUDIENCE = 'https://cdre.example.com/webhooks/google-chat';
const ADDON_SA_EMAIL = 'service-99887766@gcp-sa-gsuiteaddons.iam.gserviceaccount.com';

async function signGoogleAddonJwt(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  kid: string,
  overrides: {
    iss?: string;
    aud?: string;
    email?: string;
    email_verified?: boolean;
  } = {},
): Promise<string> {
  return await new SignJWT({
    email: overrides.email ?? ADDON_SA_EMAIL,
    email_verified: overrides.email_verified ?? true,
  })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(overrides.iss ?? 'https://accounts.google.com')
    .setAudience(overrides.aud ?? AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

describe('@opencdre/control-plane webhooks & artifact proxy', () => {
  const activeDbs: TestDb[] = [];

  afterEach(async () => {
    while (activeDbs.length > 0) {
      await activeDbs.pop()!.close();
    }
  });

  async function setupApp(authMode: 'workspace_addon' | 'legacy_chat_app' = 'workspace_addon') {
    const db = await createTestDb({ migrate: true });
    activeDbs.push(db);
    const { privateKey, jwks, kid } = await makeRs256Keys();
    const ed = makeEd25519Pair();
    const boss = new FakeJobQueue();
    const s3 = new FakeArtifactS3();

    const app = createControlPlaneApp({
      appPool: db.appPool,
      boss,
      s3,
      s3Bucket: 'opencdre-artifacts',
      artifactTokenVerifier: { privateKeyPem: ed.privateKeyPem },
      googleChatAuth: {
        authMode,
        audience: AUDIENCE,
        expectedServiceAccountEmail: ADDON_SA_EMAIL,
      },
      googleChatJwks: jwks,
    });

    return { db, app, boss, s3, privateKey, jwks, kid, ed };
  }

  it('test_jwt_verifies_workspace_addon_and_rejects_wrong_email_or_aud', async () => {
    const { app, boss, privateKey, kid } = await setupApp('workspace_addon');

    const healthRes = await app.request('/healthz');
    expect(healthRes.status).toBe(200);

    const payload = {
      chat: {
        user: { name: 'users/u1', type: 'HUMAN' },
        eventTime: '2026-11-20T12:00:00Z',
        messagePayload: {
          space: { name: 'spaces/sp1', type: 'SPACE' },
          message: {
            name: 'spaces/sp1/messages/m1',
            sender: { name: 'users/u1', type: 'HUMAN' },
            text: '@chief Ping',
          },
        },
      },
    };

    const unauthRes = await app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(unauthRes.status).toBe(401);

    const wrongEmailJwt = await signGoogleAddonJwt(privateKey, kid, {
      email: 'rogue@evil.iam.gserviceaccount.com',
    });
    const wrongEmailRes = await app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${wrongEmailJwt}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    expect(wrongEmailRes.status).toBe(401);

    const wrongAudJwt = await signGoogleAddonJwt(privateKey, kid, {
      aud: 'https://wrong-audience.example.com/webhooks/google-chat',
    });
    const wrongAudRes = await app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${wrongAudJwt}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    expect(wrongAudRes.status).toBe(401);

    const unsignedHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const unsignedPayload = Buffer.from(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: AUDIENCE,
        email: ADDON_SA_EMAIL,
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
    ).toString('base64url');
    const unsignedRes = await app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${unsignedHeader}.${unsignedPayload}.`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    expect(unsignedRes.status).toBe(401);
    expect(boss.sentJobs).toHaveLength(0);

    const validJwt = await signGoogleAddonJwt(privateKey, kid);
    const okRes = await app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${validJwt}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    expect(okRes.status).toBe(200);
    expect(boss.sentJobs).toHaveLength(1);
  });

  it('test_workspace_addon_mention_and_dm_dedupe_without_eventId', async () => {
    const { db, app, boss, privateKey, kid } = await setupApp('workspace_addon');
    const jwt = await signGoogleAddonJwt(privateKey, kid);

    const nestedMentionPayload = {
      commonEventObject: { hostApp: 'CHAT' },
      chat: {
        user: { name: 'users/u10', displayName: 'Sam', type: 'HUMAN' },
        eventTime: '2026-11-20T12:15:00Z',
        messagePayload: {
          space: { name: 'spaces/SPC-1', type: 'SPACE', singleUserBotDm: false },
          message: {
            name: 'spaces/SPC-1/messages/MSG-100',
            sender: { name: 'users/u10', type: 'HUMAN' },
            text: '<users/bot-1> Fix CTA in acme/web',
            thread: { name: 'spaces/SPC-1/threads/TH-1' },
            annotations: [
              {
                type: 'USER_MENTION',
                userMention: { user: { name: 'users/bot-1', type: 'BOT' }, type: 'MENTION' },
              },
            ],
          },
        },
      },
    };

    const t0 = performance.now();
    const res1 = await app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(nestedMentionPayload),
    });
    const res2 = await app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(nestedMentionPayload),
    });
    const elapsedMs = performance.now() - t0;

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(elapsedMs).toBeLessThan(200);
    expect(boss.sentJobs).toHaveLength(1);
    expect(boss.sentJobs[0]?.name).toBe('cos.inbound');

    const dedupeRows = await db.appPool.query<{ dedupe_key: string }>(
      `SELECT dedupe_key FROM webhook_dedupe WHERE provider = 'google_chat'`,
    );
    expect(dedupeRows.rows.map((r) => r.dedupe_key)).toEqual(['msg:spaces/SPC-1/messages/MSG-100']);

    // 1:1 DM with zero @mention annotation is accepted
    const dmPayload = {
      chat: {
        user: { name: 'users/u10', type: 'HUMAN' },
        eventTime: '2026-11-20T12:16:00Z',
        messagePayload: {
          space: { name: 'spaces/DM-10', type: 'DM', singleUserBotDm: true },
          message: {
            name: 'spaces/DM-10/messages/MSG-200',
            sender: { name: 'users/u10', type: 'HUMAN' },
            text: 'Deploy landing page in acme/web',
          },
        },
      },
    };
    const dmRes = await app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(dmPayload),
    });
    expect(dmRes.status).toBe(200);
    expect(boss.sentJobs).toHaveLength(2);

    // Non-@mention message in SPACE is ignored
    const casualChatter = {
      chat: {
        user: { name: 'users/u10', type: 'HUMAN' },
        eventTime: '2026-11-20T12:17:00Z',
        messagePayload: {
          space: { name: 'spaces/SPC-1', type: 'SPACE', singleUserBotDm: false },
          message: {
            name: 'spaces/SPC-1/messages/MSG-300',
            sender: { name: 'users/u10', type: 'HUMAN' },
            text: 'just chatting with the team',
          },
        },
      },
    };
    const chatterRes = await app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(casualChatter),
    });
    expect(chatterRes.status).toBe(200);
    expect(boss.sentJobs).toHaveLength(2);
  });

  it('test_cards_v2_revision_dialog_open_and_submit', async () => {
    const taskId = randomUUID();

    // Test workspace_addon mode
    const addon = await setupApp('workspace_addon');
    const addonJwt = await signGoogleAddonJwt(addon.privateKey, addon.kid);

    const openPayload = {
      commonEventObject: {
        invokedFunction: 'open_revision_dialog',
        parameters: { taskId },
      },
      chat: {
        user: { name: 'users/u1', type: 'HUMAN' },
        eventTime: '2026-11-20T12:20:00Z',
        cardClickedPayload: {
          space: { name: 'spaces/S1', type: 'SPACE' },
          message: { name: 'spaces/S1/messages/M1' },
        },
      },
    };

    const tOpen0 = performance.now();
    const openRes = await addon.app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${addonJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(openPayload),
    });
    const openMs = performance.now() - tOpen0;

    expect(openRes.status).toBe(200);
    expect(openMs).toBeLessThan(50);
    expect(addon.boss.sentJobs).toHaveLength(0);
    const openBody = (await openRes.json()) as Record<string, any>;
    expect(openBody['renderActions']?.['action']?.['navigations']?.[0]?.['pushCard']).toBeDefined();
    expect(JSON.stringify(openBody)).toContain('revision_feedback');

    const submitPayload = {
      commonEventObject: {
        invokedFunction: 'submit_revision_dialog',
        parameters: { taskId },
        formInputs: {
          revision_feedback: {
            stringInputs: {
              value: ['Increase button contrast and keep footer compact'],
            },
          },
        },
      },
      chat: {
        user: { name: 'users/u1', type: 'HUMAN' },
        eventTime: '2026-11-20T12:21:00Z',
        cardClickedPayload: {
          space: { name: 'spaces/S1', type: 'SPACE' },
          message: { name: 'spaces/S1/messages/M1' },
        },
      },
    };

    const submitRes1 = await addon.app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${addonJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(submitPayload),
    });
    const submitRes2 = await addon.app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${addonJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(submitPayload),
    });

    expect(submitRes1.status).toBe(200);
    expect(submitRes2.status).toBe(200);
    expect(addon.boss.sentJobs).toHaveLength(1);
    expect(addon.boss.sentJobs[0]?.name).toBe('cos.inbound');
    expect((addon.boss.sentJobs[0]?.data as any).event.formInputs.revision_feedback).toEqual([
      'Increase button contrast and keep footer compact',
    ]);
    const submitBody = (await submitRes1.json()) as Record<string, any>;
    expect(submitBody).toEqual({
      renderActions: {
        action: {
          navigations: [{ endNavigation: 'CLOSE_DIALOG' }],
          notification: {
            text: 'Revision feedback received. Queuing updated attempt.',
          },
        },
      },
    });

    // Test legacy_chat_app mode dialog envelope
    const legacy = await setupApp('legacy_chat_app');
    const legacyJwt = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: legacy.kid })
      .setIssuer('chat@system.gserviceaccount.com')
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(legacy.privateKey);

    const legacyOpenRes = await legacy.app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${legacyJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'CARD_CLICKED',
        eventTime: '2026-11-20T12:22:00Z',
        space: { name: 'spaces/S1', type: 'ROOM' },
        user: { name: 'users/u1', type: 'HUMAN' },
        message: { name: 'spaces/S1/messages/M2' },
        action: {
          actionMethodName: 'open_revision_dialog',
          parameters: [{ key: 'taskId', value: taskId }],
        },
      }),
    });
    expect(legacyOpenRes.status).toBe(200);
    const legacyOpenBody = (await legacyOpenRes.json()) as Record<string, any>;
    expect(legacyOpenBody['actionResponse']?.['type']).toBe('DIALOG');
    expect(legacyOpenBody['actionResponse']?.['dialogAction']?.['dialog']?.['body']).toBeDefined();
    expect(JSON.stringify(legacyOpenBody)).toContain('revision_feedback');

    const legacySubmitRes = await legacy.app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${legacyJwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'CARD_CLICKED',
        eventTime: '2026-11-20T12:23:00Z',
        space: { name: 'spaces/S1', type: 'ROOM' },
        user: { name: 'users/u1', type: 'HUMAN' },
        message: { name: 'spaces/S1/messages/M2' },
        action: {
          actionMethodName: 'submit_revision_dialog',
          parameters: [{ key: 'taskId', value: taskId }],
        },
        common: {
          invokedFunction: 'submit_revision_dialog',
          formInputs: {
            revision_feedback: { stringInputs: { value: ['Fix spacing'] } },
          },
        },
      }),
    });
    expect(legacySubmitRes.status).toBe(200);
    expect(legacy.boss.sentJobs).toHaveLength(1);
    const legacySubmitBody = (await legacySubmitRes.json()) as Record<string, any>;
    expect(legacySubmitBody['actionResponse']?.['dialogAction']?.['actionStatus']?.['statusCode']).toBe('OK');
  });

  it('test_artifact_wildcard_route_handles_slashes_blocks_traversal_and_revoked_users', async () => {
    const { db, app, s3, ed } = await setupApp('workspace_addon');

    const orgId = randomUUID();
    const squadId = randomUUID();
    const activeUserId = randomUUID();
    const revokedUserId = randomUUID();

    await db.adminPool.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Acme', 'acme')`, [orgId]);
    await db.adminPool.query(`INSERT INTO squads (id, org_id, name) VALUES ($1, $2, 'Core')`, [
      squadId,
      orgId,
    ]);
    await db.adminPool.query(
      `INSERT INTO users (id, org_id, email) VALUES ($1, $2, 'active@acme.com'), ($3, $2, 'revoked@acme.com')`,
      [activeUserId, orgId, revokedUserId],
    );
    await db.adminPool.query(
      `INSERT INTO squad_memberships (org_id, squad_id, user_id, access_tier, role, revoked_at)
       VALUES ($1, $2, $3, 'internal', 'member', NULL),
              ($1, $2, $4, 'contractor', 'member', now())`,
      [orgId, squadId, activeUserId, revokedUserId],
    );

    const objectKey = 'logs/org1/task1/attempt-1.log.gz';
    const logBytes = Buffer.from('fake-gzip-bytes', 'utf8');
    s3.put(objectKey, logBytes, 'text/plain; charset=utf-8', 'gzip');

    const activeToken = await signArtifactViewerToken(
      { privateKeyPem: ed.privateKeyPem },
      { orgId, squadId, userId: activeUserId, objectKey, ttlSeconds: 300 },
    );

    const okRes = await app.request(`/artifacts/${objectKey}?token=${encodeURIComponent(activeToken)}`);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('cache-control')).toBe('private, no-store');
    expect(Buffer.from(await okRes.arrayBuffer())).toEqual(logBytes);

    // Path traversal checks -> 403
    const traversalEncoded = await app.request(
      `/artifacts/logs/org1/%2e%2e/secret?token=${encodeURIComponent(activeToken)}`,
    );
    expect(traversalEncoded.status).toBe(403);

    const leadingSlash = await app.request(
      `/artifacts//${objectKey}?token=${encodeURIComponent(activeToken)}`,
    );
    expect(leadingSlash.status).toBe(403);

    const backslash = await app.request(
      `/artifacts/logs%5Corg1%5Csecret?token=${encodeURIComponent(activeToken)}`,
    );
    expect(backslash.status).toBe(403);

    // Mismatched objectKey -> 403
    s3.put('logs/org1/task1/other.log.gz', 'other');
    const mismatchRes = await app.request(
      `/artifacts/logs/org1/task1/other.log.gz?token=${encodeURIComponent(activeToken)}`,
    );
    expect(mismatchRes.status).toBe(403);

    // Revoked user -> 403
    const revokedToken = await signArtifactViewerToken(
      { privateKeyPem: ed.privateKeyPem },
      { orgId, squadId, userId: revokedUserId, objectKey, ttlSeconds: 300 },
    );
    const revokedRes = await app.request(
      `/artifacts/${objectKey}?token=${encodeURIComponent(revokedToken)}`,
    );
    expect(revokedRes.status).toBe(403);

    // Missing or cross-protocol task token -> 401
    const noTokenRes = await app.request(`/artifacts/${objectKey}`);
    expect(noTokenRes.status).toBe(401);

    const taskToken = await signTaskToken(ed.privateKeyPem, {
      org_id: orgId,
      squad_id: squadId,
      task_id: randomUUID(),
      budget_key: 'task:t1',
      purpose: 'phase2_execute',
      attempt_no: 1,
      lease_epoch: 1,
      max_budget_micro_usd: 1000,
      allowed_models: ['balanced'],
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const crossProtoRes = await app.request(
      `/artifacts/${objectKey}?token=${encodeURIComponent(taskToken)}`,
    );
    expect(crossProtoRes.status).toBe(401);
  });

  it('supports HMAC-SHA256 artifact tokens, ReadableStream bodies, expired token 401, and empty revision feedback guard', async () => {
    const db = await createTestDb({ migrate: true });
    activeDbs.push(db);
    const { privateKey, jwks, kid } = await makeRs256Keys();
    const boss = new FakeJobQueue();
    const hmacSecret = 'super-secret-artifact-hmac-key-256bit';

    const orgId = randomUUID();
    const squadId = randomUUID();
    const userId = randomUUID();
    await db.adminPool.query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Beta', 'beta')`, [orgId]);
    await db.adminPool.query(`INSERT INTO squads (id, org_id, name) VALUES ($1, $2, 'Design')`, [
      squadId,
      orgId,
    ]);
    await db.adminPool.query(`INSERT INTO users (id, org_id, email) VALUES ($1, $2, 'u@beta.com')`, [
      userId,
      orgId,
    ]);
    await db.adminPool.query(
      `INSERT INTO squad_memberships (org_id, squad_id, user_id, access_tier, role)
       VALUES ($1, $2, $3, 'internal', 'member')`,
      [orgId, squadId, userId],
    );

    const streamS3: ArtifactS3ClientLike = {
      async send() {
        return {
          Body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('streamed-reel-bytes'));
              controller.close();
            },
          }),
          ContentType: 'video/mp4',
        };
      },
    };

    const app = createControlPlaneApp({
      appPool: db.appPool,
      boss,
      s3: streamS3,
      s3Bucket: 'opencdre-artifacts',
      artifactTokenVerifier: { hmacSecret },
      googleChatAuth: {
        authMode: 'workspace_addon',
        audience: AUDIENCE,
        expectedServiceAccountEmail: ADDON_SA_EMAIL,
      },
      googleChatJwks: jwks,
    });

    const objectKey = 'reels/beta/task-9/final.mp4';
    const validHmacToken = await signArtifactViewerToken(
      { hmacSecret },
      { orgId, squadId, userId, objectKey, ttlSeconds: 120 },
    );

    const streamRes = await app.request(`/artifacts/${objectKey}`, {
      headers: { authorization: `Bearer ${validHmacToken}` },
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toBe('video/mp4');
    expect(streamRes.headers.get('cache-control')).toBe('private, no-store');
    expect(await streamRes.text()).toBe('streamed-reel-bytes');

    const expiredToken = await new SignJWT({
      token_use: 'artifact_viewer',
      org_id: orgId,
      squad_id: squadId,
      user_id: userId,
      object_key: objectKey,
      iat: Math.floor(Date.now() / 1000) - 600,
      exp: Math.floor(Date.now() / 1000) - 60,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .sign(new TextEncoder().encode(hmacSecret));

    const expiredRes = await app.request(
      `/artifacts/${objectKey}?token=${encodeURIComponent(expiredToken)}`,
    );
    expect(expiredRes.status).toBe(401);

    // Empty revision feedback returns notification without enqueueing or closing dialog
    const jwt = await signGoogleAddonJwt(privateKey, kid);
    const emptySubmitRes = await app.request('/webhooks/google-chat', {
      method: 'POST',
      headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        commonEventObject: {
          invokedFunction: 'submit_revision_dialog',
          parameters: { taskId: randomUUID() },
          formInputs: {
            revision_feedback: { stringInputs: { value: ['   '] } },
          },
        },
        chat: {
          user: { name: 'users/u1', type: 'HUMAN' },
          eventTime: '2026-11-20T12:30:00Z',
          cardClickedPayload: {
            space: { name: 'spaces/S1', type: 'SPACE' },
            message: { name: 'spaces/S1/messages/M9' },
          },
        },
      }),
    });
    expect(emptySubmitRes.status).toBe(200);
    const emptyBody = (await emptySubmitRes.json()) as Record<string, any>;
    expect(emptyBody).toEqual({
      renderActions: {
        action: {
          notification: {
            text: 'Revision feedback cannot be empty.',
          },
        },
      },
    });
    expect(boss.sentJobs).toHaveLength(0);
  });
});
