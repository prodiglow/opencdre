import {
  buildRevisionDialogOpenResponse,
  buildRevisionDialogSubmitResponse,
  normalizeGoogleChatEvent,
  verifyGoogleChatJwt,
  type GoogleChatAuthConfig,
} from '@opencdre/channels';
import type { PoolLike } from '@opencdre/db';
import { QUEUE_NAMES, type CosInboundJobData, type JobQueueLike } from '@opencdre/orchestrator';
import type { NormalizedChannelEvent } from '@opencdre/protocol';
import type { Context } from 'hono';
import type { JSONWebKeySet } from 'jose';

export interface GoogleChatWebhookDeps {
  appPool: PoolLike;
  boss: JobQueueLike;
  googleChatAuth: GoogleChatAuthConfig;
  googleChatJwks?: JSONWebKeySet;
}

async function enqueueDeduplicatedInbound(
  deps: GoogleChatWebhookDeps,
  event: NormalizedChannelEvent,
  dedupeKey: string,
): Promise<boolean> {
  const dedupeRes = await deps.appPool.query<{ dedupe_key: string }>(
    `INSERT INTO webhook_dedupe (provider, dedupe_key)
     VALUES ($1, $2)
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING dedupe_key`,
    ['google_chat', dedupeKey],
  );

  if (dedupeRes.rows.length === 0) {
    return false;
  }

  try {
    await deps.boss.send(QUEUE_NAMES.COS_INBOUND, {
      event,
      dedupeKey,
    } satisfies CosInboundJobData);
  } catch (err) {
    // Allow provider retry to succeed if queue dispatch failed transiently after dedupe insert
    await deps.appPool
      .query(
        `DELETE FROM webhook_dedupe
         WHERE provider = $1 AND dedupe_key = $2`,
        ['google_chat', dedupeKey],
      )
      .catch(() => {});
    throw err;
  }

  return true;
}

/**
 * Handles `POST /webhooks/google-chat`:
 * 1. Verifies Google Chat Bearer JWT (`workspace_addon` or `legacy_chat_app`).
 * 2. Responds synchronously (<50ms, 0 jobs) to `open_revision_dialog` with Cards v2 dialog JSON.
 * 3. Handles `submit_revision_dialog` with deterministic dedupe, `cos.inbound` enqueue, and sync `DIALOG` OK status.
 * 4. Deduplicates all other `@chief`/DM/card events into `webhook_dedupe`, enqueues `cos.inbound`, and ACKs <2s.
 */
export async function handleGoogleChatWebhook(
  c: Context,
  deps: GoogleChatWebhookDeps,
): Promise<Response> {
  const verified = await verifyGoogleChatJwt(
    c.req.header('authorization'),
    deps.googleChatAuth,
    deps.googleChatJwks,
  );
  if (!verified) {
    return c.json(
      {
        error: {
          code: 'UNAUTHORIZED',
          message: 'Missing or invalid Google Chat bearer token',
        },
      },
      401,
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json(
      {
        error: {
          code: 'INVALID_JSON',
          message: 'Webhook request body must be valid JSON',
        },
      },
      400,
    );
  }

  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return c.json(
      {
        error: {
          code: 'INVALID_PAYLOAD',
          message: 'Webhook payload must be a JSON object',
        },
      },
      400,
    );
  }

  const normalized = normalizeGoogleChatEvent(rawBody);
  if (!normalized) {
    return c.json({}, 200);
  }

  const authMode = deps.googleChatAuth.authMode ?? 'workspace_addon';
  const { event, dedupeKey } = normalized;

  if (event.kind === 'card_action' && event.actionName === 'open_revision_dialog') {
    const taskId = event.parameters['taskId'] ?? event.parameters['task_id'];
    return c.json(buildRevisionDialogOpenResponse(authMode, taskId), 200);
  }

  if (event.kind === 'card_action' && event.actionName === 'submit_revision_dialog') {
    const feedback = event.formInputs['revision_feedback']?.[0]?.trim() ?? '';
    if (!feedback) {
      return c.json(
        buildRevisionDialogSubmitResponse(authMode, {
          ok: false,
          message: 'Revision feedback cannot be empty.',
        }),
        200,
      );
    }

    await enqueueDeduplicatedInbound(deps, event, dedupeKey);
    return c.json(buildRevisionDialogSubmitResponse(authMode, { ok: true }), 200);
  }

  const inserted = await enqueueDeduplicatedInbound(deps, event, dedupeKey);
  return c.json(
    {
      ok: true,
      deduplicated: !inserted,
      dedupeKey,
    },
    200,
  );
}
