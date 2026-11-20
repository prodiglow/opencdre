import { generateKeyPairSync } from 'node:crypto';
import { SignJWT, exportJWK, type JSONWebKeySet } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import {
  buildRevisionDialogOpenResponse,
  buildRevisionDialogSubmitResponse,
  createGoogleChatAdapter,
  normalizeGoogleChatEvent,
  uploadGoogleChatAttachment,
  verifyGoogleChatJwt,
} from '../src/index.js';

async function makeRs256Jwks(kid = 'gchat-key-1') {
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

function makeFakeServiceAccountJson(): string {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return JSON.stringify({
    client_email: 'opencdre-bot@test-project.iam.gserviceaccount.com',
    private_key: privateKey,
    private_key_id: 'sa-key-1',
    token_uri: 'https://oauth2.googleapis.com/token',
  });
}

describe('@opencdre/channels Google Chat adapter', () => {
  it('verifies workspace_addon and legacy_chat_app JWTs and rejects forged/mismatched claims', async () => {
    const { privateKey, jwks, kid } = await makeRs256Jwks();
    const audience = 'https://control-plane.example.com/webhooks/google-chat';
    const expectedEmail = 'service-123456789@gcp-sa-gsuiteaddons.iam.gserviceaccount.com';

    const validAddonToken = await new SignJWT({
      email: expectedEmail,
      email_verified: true,
    })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer('https://accounts.google.com')
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

    expect(
      await verifyGoogleChatJwt(
        `Bearer ${validAddonToken}`,
        {
          authMode: 'workspace_addon',
          audience,
          expectedServiceAccountEmail: expectedEmail,
        },
        jwks,
      ),
    ).toBe(true);

    const wrongEmailToken = await new SignJWT({
      email: 'attacker@evil.iam.gserviceaccount.com',
      email_verified: true,
    })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer('https://accounts.google.com')
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

    expect(
      await verifyGoogleChatJwt(
        `Bearer ${wrongEmailToken}`,
        {
          authMode: 'workspace_addon',
          audience,
          expectedServiceAccountEmail: expectedEmail,
        },
        jwks,
      ),
    ).toBe(false);

    const unverifiedEmailToken = await new SignJWT({
      email: expectedEmail,
      email_verified: false,
    })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer('https://accounts.google.com')
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

    expect(
      await verifyGoogleChatJwt(
        `Bearer ${unverifiedEmailToken}`,
        {
          authMode: 'workspace_addon',
          audience,
          expectedServiceAccountEmail: expectedEmail,
        },
        jwks,
      ),
    ).toBe(false);

    const wrongAudToken = await new SignJWT({
      email: expectedEmail,
      email_verified: true,
    })
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer('https://accounts.google.com')
      .setAudience('https://other-host.example.com/webhooks/google-chat')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

    expect(
      await verifyGoogleChatJwt(
        `Bearer ${wrongAudToken}`,
        {
          authMode: 'workspace_addon',
          audience,
          expectedServiceAccountEmail: expectedEmail,
        },
        jwks,
      ),
    ).toBe(false);

    // Fail closed if expectedServiceAccountEmail is omitted in workspace_addon mode
    expect(
      await verifyGoogleChatJwt(
        `Bearer ${validAddonToken}`,
        {
          authMode: 'workspace_addon',
          audience,
        },
        jwks,
      ),
    ).toBe(false);

    // Unsigned alg:none token must be rejected
    const headerB64 = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payloadB64 = Buffer.from(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: audience,
        email: expectedEmail,
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
    ).toString('base64url');
    expect(
      await verifyGoogleChatJwt(
        `Bearer ${headerB64}.${payloadB64}.`,
        {
          authMode: 'workspace_addon',
          audience,
          expectedServiceAccountEmail: expectedEmail,
        },
        jwks,
      ),
    ).toBe(false);

    // Legacy chat app verification
    const legacyToken = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer('chat@system.gserviceaccount.com')
      .setAudience('1234567890')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

    expect(
      await verifyGoogleChatJwt(
        `Bearer ${legacyToken}`,
        {
          authMode: 'legacy_chat_app',
          audience: '1234567890',
        },
        jwks,
      ),
    ).toBe(true);

    expect(
      await verifyGoogleChatJwt(
        `Bearer ${legacyToken}`,
        {
          authMode: 'legacy_chat_app',
          audience: 'wrong-audience',
        },
        jwks,
      ),
    ).toBe(false);
  });

  it('normalizes nested Workspace Add-on payloads, 1:1 DMs, ignores non-mentions, and computes deterministic dedupe keys without eventId', () => {
    const addonSpaceMention = {
      commonEventObject: {
        hostApp: 'CHAT',
        platform: 'WEB',
      },
      chat: {
        user: {
          name: 'users/111222',
          displayName: 'Alice',
          email: 'alice@example.com',
          type: 'HUMAN',
        },
        eventTime: '2026-11-20T12:00:00.000Z',
        messagePayload: {
          space: {
            name: 'spaces/AAAA1111',
            type: 'SPACE',
            singleUserBotDm: false,
          },
          message: {
            name: 'spaces/AAAA1111/messages/MSG-1.MSG-1',
            sender: {
              name: 'users/111222',
              displayName: 'Alice',
              email: 'alice@example.com',
              type: 'HUMAN',
            },
            createTime: '2026-11-20T12:00:00.000Z',
            text: '<users/999000> Fix CTA button in acme/web',
            thread: { name: 'spaces/AAAA1111/threads/THR-1' },
            annotations: [
              {
                type: 'USER_MENTION',
                startIndex: 0,
                length: 14,
                userMention: {
                  user: { name: 'users/999000', type: 'BOT' },
                  type: 'MENTION',
                },
              },
            ],
          },
        },
      },
    };

    const normalizedMention = normalizeGoogleChatEvent(addonSpaceMention);
    expect(normalizedMention).not.toBeNull();
    expect(normalizedMention?.dedupeKey).toBe('msg:spaces/AAAA1111/messages/MSG-1.MSG-1');
    expect(normalizedMention?.event).toMatchObject({
      kind: 'message',
      provider: 'google_chat',
      externalChannelId: 'spaces/AAAA1111',
      externalUserId: 'users/111222',
      userEmail: 'alice@example.com',
      threadId: 'spaces/AAAA1111/threads/THR-1',
      messageId: 'spaces/AAAA1111/messages/MSG-1.MSG-1',
      isDm: false,
      isMention: true,
    });

    // Casual chatter in SPACE without bot @mention or @chief must be ignored
    const casualChatter = {
      chat: {
        user: { name: 'users/111222', type: 'HUMAN' },
        eventTime: '2026-11-20T12:01:00.000Z',
        messagePayload: {
          space: { name: 'spaces/AAAA1111', type: 'SPACE', singleUserBotDm: false },
          message: {
            name: 'spaces/AAAA1111/messages/MSG-2',
            sender: { name: 'users/111222', type: 'HUMAN' },
            text: 'Hey @bob, lunch at 12?',
            annotations: [
              {
                type: 'USER_MENTION',
                userMention: { user: { name: 'users/bob', type: 'HUMAN' }, type: 'MENTION' },
              },
            ],
          },
        },
      },
    };
    expect(normalizeGoogleChatEvent(casualChatter)).toBeNull();

    // 1:1 DM with zero @mention annotation is accepted
    const dmPayload = {
      chat: {
        user: { name: 'users/333444', type: 'HUMAN' },
        eventTime: '2026-11-20T12:02:00.000Z',
        messagePayload: {
          space: { name: 'spaces/DM-99', type: 'DM', singleUserBotDm: true },
          message: {
            name: 'spaces/DM-99/messages/MSG-3',
            sender: { name: 'users/333444', type: 'HUMAN' },
            text: 'Update hero spacing in acme/web',
          },
        },
      },
    };
    const normalizedDm = normalizeGoogleChatEvent(dmPayload);
    expect(normalizedDm).not.toBeNull();
    expect(normalizedDm?.dedupeKey).toBe('msg:spaces/DM-99/messages/MSG-3');
    expect(normalizedDm?.event).toMatchObject({
      kind: 'message',
      externalChannelId: 'spaces/DM-99',
      externalUserId: 'users/333444',
      isDm: true,
    });

    // Nested cardClickedPayload with formInputs
    const cardPayload = {
      commonEventObject: {
        invokedFunction: 'submit_revision_dialog',
        parameters: { taskId: '11111111-1111-4111-8111-111111111111' },
        formInputs: {
          revision_feedback: {
            stringInputs: {
              value: ['Use crisp white CTA border'],
            },
          },
        },
      },
      chat: {
        user: { name: 'users/111222', type: 'HUMAN' },
        eventTime: '2026-11-20T12:05:00.000Z',
        cardClickedPayload: {
          space: { name: 'spaces/AAAA1111', type: 'SPACE' },
          message: {
            name: 'spaces/AAAA1111/messages/CARD-1',
            thread: { name: 'spaces/AAAA1111/threads/THR-1' },
          },
        },
      },
    };

    const normalizedCard = normalizeGoogleChatEvent(cardPayload);
    expect(normalizedCard).not.toBeNull();
    expect(normalizedCard?.dedupeKey).toBe(
      'card:spaces/AAAA1111/messages/CARD-1:users/111222:submit_revision_dialog:2026-11-20T12:05:00.000Z',
    );
    expect(normalizedCard?.event).toMatchObject({
      kind: 'card_action',
      actionName: 'submit_revision_dialog',
      parameters: { taskId: '11111111-1111-4111-8111-111111111111' },
      formInputs: { revision_feedback: ['Use crisp white CTA border'] },
    });

    // Legacy flat message & card click
    const legacyFlat = normalizeGoogleChatEvent({
      type: 'MESSAGE',
      eventTime: '2026-11-20T12:10:00.000Z',
      space: { name: 'spaces/ROOM-1', type: 'ROOM' },
      user: { name: 'users/555', type: 'HUMAN' },
      message: {
        name: 'spaces/ROOM-1/messages/M99',
        sender: { name: 'users/555', type: 'HUMAN' },
        text: '@chief Build pricing table in acme/web',
      },
    });
    expect(legacyFlat?.dedupeKey).toBe('msg:spaces/ROOM-1/messages/M99');
    expect(legacyFlat?.event.kind).toBe('message');
  });

  it('builds auth-mode-specific Cards v2 dialog responses and executes outbound Google Chat REST calls', async () => {
    const addonOpen = buildRevisionDialogOpenResponse('workspace_addon', 'task-123');
    expect(addonOpen).toMatchObject({
      renderActions: {
        action: {
          navigations: [
            {
              pushCard: expect.objectContaining({
                sections: expect.any(Array),
              }),
            },
          ],
        },
      },
    });
    expect(JSON.stringify(addonOpen)).toContain('revision_feedback');

    const legacyOpen = buildRevisionDialogOpenResponse('legacy_chat_app', 'task-123');
    expect(legacyOpen).toMatchObject({
      actionResponse: {
        type: 'DIALOG',
        dialogAction: {
          dialog: {
            body: expect.objectContaining({
              sections: expect.any(Array),
            }),
          },
        },
      },
    });

    const addonSubmit = buildRevisionDialogSubmitResponse('workspace_addon', { ok: true });
    expect(addonSubmit).toEqual({
      renderActions: {
        action: {
          navigations: [{ endNavigation: 'CLOSE_DIALOG' }],
          notification: {
            text: 'Revision feedback received. Queuing updated attempt.',
          },
        },
      },
    });
    expect(addonSubmit).not.toHaveProperty('renderActions.hostAppAction');

    const addonSubmitInvalid = buildRevisionDialogSubmitResponse('workspace_addon', { ok: false });
    expect(addonSubmitInvalid).toEqual({
      renderActions: {
        action: {
          notification: {
            text: 'Revision feedback cannot be empty.',
          },
        },
      },
    });

    const legacySubmit = buildRevisionDialogSubmitResponse('legacy_chat_app', { ok: true });
    expect(legacySubmit).toMatchObject({
      actionResponse: {
        type: 'DIALOG',
        dialogAction: {
          actionStatus: { statusCode: 'OK' },
        },
      },
    });

    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
    let tokenCalls = 0;
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url === 'https://oauth2.googleapis.com/token') {
        tokenCalls += 1;
        return new Response(JSON.stringify({ access_token: 'gc-oauth-tok', expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const parsedBody =
        typeof init?.body === 'string' ? JSON.parse(init.body) : Buffer.isBuffer(init?.body) ? '<binary>' : null;
      calls.push({ url, method, headers, body: parsedBody });
      return new Response(
        JSON.stringify({
          name: 'spaces/AAAA1111/messages/POSTED-1',
          thread: { name: 'spaces/AAAA1111/threads/THR-1' },
          attachmentDataRef: { resourceName: 'attachments/ATT-1' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const adapter = createGoogleChatAdapter({
      serviceAccountJson: makeFakeServiceAccountJson(),
      fetch: mockFetch,
    });

    const ref = await adapter.postCard(
      { externalChannelId: 'spaces/AAAA1111', threadId: 'spaces/AAAA1111/threads/THR-1' },
      {
        title: 'Confirm Task',
        bodyMarkdown: 'Ready to run?',
        buttons: [
          {
            label: 'Revise',
            actionName: 'open_revision_dialog',
            parameters: { taskId: 't1' },
            opensDialog: true,
          },
        ],
      },
    );

    expect(ref).toEqual({
      provider: 'google_chat',
      externalChannelId: 'spaces/AAAA1111',
      messageId: 'spaces/AAAA1111/messages/POSTED-1',
      threadId: 'spaces/AAAA1111/threads/THR-1',
    });

    await adapter.updateCardStatus(ref, {
      title: 'Updated',
      bodyMarkdown: 'Done',
      statusBadge: 'READY',
    });

    const uploadRes = await uploadGoogleChatAttachment(
      { serviceAccountJson: makeFakeServiceAccountJson(), fetch: mockFetch },
      {
        spaceName: 'spaces/AAAA1111',
        filename: 'preview.png',
        contentType: 'image/png',
        bytes: Buffer.from('png-bytes'),
      },
    );

    expect(uploadRes.attachmentDataRef?.resourceName).toBe('attachments/ATT-1');
    expect(tokenCalls).toBe(2); // 1 cached across postCard+updateCardStatus, 1 for separate helper call
    expect(calls[0]?.url).toContain('/spaces/AAAA1111/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD');
    expect(calls[1]?.method).toBe('PATCH');
    expect(calls[1]?.url).toContain('/spaces/AAAA1111/messages/POSTED-1?updateMask=cardsV2');
  });

  it('Important #10: attaches AbortSignal and aborts hung Google Chat OAuth/REST/upload fetches', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const hangingFetch: typeof fetch = (_input, init) => {
      signals.push(init?.signal ?? undefined);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason ?? new Error('Aborted')),
          { once: true },
        );
      });
    };

    const saJson = makeFakeServiceAccountJson();
    const adapter = createGoogleChatAdapter({
      serviceAccountJson: saJson,
      fetchImpl: hangingFetch,
      requestTimeoutMs: 25,
    });

    await expect(adapter.postText({ externalChannelId: 'spaces/AAAA1111' }, 'hi')).rejects.toThrow();
    expect(signals[0]).toBeInstanceOf(AbortSignal);

    await expect(
      uploadGoogleChatAttachment(
        {
          serviceAccountJson: saJson,
          fetchImpl: hangingFetch,
          requestTimeoutMs: 25,
        },
        {
          spaceName: 'spaces/AAAA1111',
          filename: 'preview.png',
          contentType: 'image/png',
          bytes: Buffer.from('png'),
        },
      ),
    ).rejects.toThrow();
    expect(signals[1]).toBeInstanceOf(AbortSignal);
  });
});
