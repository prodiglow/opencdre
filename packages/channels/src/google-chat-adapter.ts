import { createPrivateKey } from 'node:crypto';
import type {
  ChannelAdapter,
  ChannelCardPayload,
  NormalizedCardActionEvent,
  NormalizedChannelEvent,
  NormalizedMessageEvent,
  PostedMessageRef,
} from '@opencdre/protocol';
import { SignJWT } from 'jose';
import type { GoogleChatAuthMode } from './google-chat-jwt.js';

const GOOGLE_CHAT_BOT_SCOPE = 'https://www.googleapis.com/auth/chat.bot';
const DEFAULT_OAUTH_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const DEFAULT_CHAT_API_BASE_URL = 'https://chat.googleapis.com/v1';
const DEFAULT_CHAT_UPLOAD_BASE_URL = 'https://chat.googleapis.com/upload/v1';
const DEFAULT_CHAT_REQUEST_TIMEOUT_MS = 30_000;

function buildTimeoutSignal(timeoutMs: number): AbortSignal {
  return AbortSignal.timeout(Math.max(1, Math.trunc(timeoutMs)));
}

export interface GoogleChatServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
  private_key_id?: string;
}

export interface GoogleChatAdapterConfig {
  serviceAccountJson: string;
  fetch?: typeof fetch;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  uploadBaseUrl?: string;
  requestTimeoutMs?: number;
}

export interface NormalizedGoogleChatResult {
  event: NormalizedChannelEvent;
  dedupeKey: string;
}

export interface GoogleChatUploadAttachmentInput {
  spaceName: string;
  filename: string;
  contentType: string;
  bytes: Buffer;
}

export interface GoogleChatUploadAttachmentResult {
  attachmentDataRef?: {
    resourceName?: string;
    attachmentUploadToken?: string;
  };
}

function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    return null;
  }
  return val as Record<string, unknown>;
}

function asString(val: unknown): string | undefined {
  if (typeof val !== 'string') {
    return undefined;
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isGoogleChatDmSpace(space: Record<string, unknown> | null): boolean {
  if (!space) {
    return false;
  }
  return (
    space['singleUserBotDm'] === true ||
    asString(space['type']) === 'DM' ||
    asString(space['spaceType']) === 'DIRECT_MESSAGE'
  );
}

function extractParameters(
  common: Record<string, unknown> | null,
  actionObj: Record<string, unknown> | null,
): Record<string, string> {
  const out: Record<string, string> = {};

  const actionParams = actionObj?.['parameters'];
  if (Array.isArray(actionParams)) {
    for (const item of actionParams) {
      const rec = asRecord(item);
      const key = asString(rec?.['key']);
      const value = rec?.['value'];
      if (key && typeof value === 'string') {
        out[key] = value;
      }
    }
  } else {
    const paramRecord = asRecord(actionParams);
    if (paramRecord) {
      for (const [k, v] of Object.entries(paramRecord)) {
        if (typeof v === 'string') {
          out[k] = v;
        }
      }
    }
  }

  const commonParams = asRecord(common?.['parameters']);
  if (commonParams) {
    for (const [k, v] of Object.entries(commonParams)) {
      if (typeof v === 'string') {
        out[k] = v;
      }
    }
  }

  return out;
}

function extractFormInputs(common: Record<string, unknown> | null): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const rawInputs = asRecord(common?.['formInputs']);
  if (!rawInputs) {
    return out;
  }

  for (const [fieldName, rawEntry] of Object.entries(rawInputs)) {
    if (Array.isArray(rawEntry)) {
      const vals = rawEntry.filter((v): v is string => typeof v === 'string');
      if (vals.length > 0) {
        out[fieldName] = vals;
      }
      continue;
    }

    const entryRec = asRecord(rawEntry);
    const stringInputs = asRecord(entryRec?.['stringInputs']);
    const stringVals = stringInputs?.['value'];
    if (Array.isArray(stringVals)) {
      const vals = stringVals.filter((v): v is string => typeof v === 'string');
      if (vals.length > 0) {
        out[fieldName] = vals;
      }
    }
  }

  return out;
}

function hasBotUserMention(message: Record<string, unknown>): boolean {
  const annotations = message['annotations'];
  if (!Array.isArray(annotations)) {
    return false;
  }
  for (const ann of annotations) {
    const annRec = asRecord(ann);
    if (asString(annRec?.['type']) !== 'USER_MENTION') {
      continue;
    }
    const userMention = asRecord(annRec?.['userMention']);
    const user = asRecord(userMention?.['user']);
    if (asString(user?.['type']) === 'BOT') {
      return true;
    }
  }
  return false;
}

/**
 * Normalizes both nested Google Workspace Add-on payloads (`event.chat.*` + `commonEventObject`)
 * and legacy flat Google Chat App payloads into `@opencdre/protocol` events with deterministic
 * `dedupeKey` values (without relying on a non-existent `eventId`).
 */
export function normalizeGoogleChatEvent(raw: unknown): NormalizedGoogleChatResult | null {
  const root = asRecord(raw);
  if (!root) {
    return null;
  }

  const chat = asRecord(root['chat']);
  const isWorkspaceAddon = chat !== null;
  const common = asRecord(root['commonEventObject']) ?? asRecord(root['common']);
  const eventTime = asString(chat?.['eventTime']) ?? asString(root['eventTime']) ?? '';
  const topUser = asRecord(chat?.['user']) ?? asRecord(root['user']);
  const legacyType = asString(root['type']);

  const cardPayload =
    asRecord(chat?.['cardClickedPayload']) ??
    asRecord(chat?.['buttonClickedPayload']) ??
    (legacyType === 'CARD_CLICKED' ? root : null);

  if (cardPayload) {
    const dialogEventType = asString(root['dialogEventType']) ?? asString(cardPayload['dialogEventType']);
    if (dialogEventType === 'CANCEL_DIALOG') {
      return null;
    }

    const message = asRecord(cardPayload['message']) ?? asRecord(root['message']);
    const space =
      asRecord(cardPayload['space']) ??
      asRecord(message?.['space']) ??
      asRecord(chat?.['space']) ??
      asRecord(root['space']);
    const actor = asRecord(cardPayload['user']) ?? topUser;
    const actionObj = asRecord(cardPayload['action']) ?? asRecord(root['action']);

    const externalChannelId = asString(space?.['name']);
    const externalUserId = asString(actor?.['name']);
    const actionName =
      asString(common?.['invokedFunction']) ?? asString(actionObj?.['actionMethodName']);

    if (!externalChannelId || !externalUserId || !actionName) {
      return null;
    }
    if (asString(actor?.['type']) === 'BOT') {
      return null;
    }

    const messageName = asString(message?.['name']);
    const thread = asRecord(message?.['thread']);
    const threadId = asString(thread?.['name']);
    const userEmail = asString(actor?.['email']);
    const userDisplayName = asString(actor?.['displayName']);
    const isDm = isGoogleChatDmSpace(space);

    const cardEvent: NormalizedCardActionEvent = {
      kind: 'card_action',
      provider: 'google_chat',
      externalChannelId,
      externalUserId,
      ...(userEmail ? { userEmail } : {}),
      ...(userDisplayName ? { userDisplayName } : {}),
      ...(threadId ? { threadId } : {}),
      messageId: messageName ?? '',
      actionName,
      parameters: extractParameters(common, actionObj),
      formInputs: extractFormInputs(common),
      isDm,
      receivedAt: eventTime || new Date().toISOString(),
      rawEventType: isWorkspaceAddon ? 'WORKSPACE_ADDON_CARD_CLICKED' : 'CARD_CLICKED',
    };

    const messageKey = messageName ?? externalChannelId;
    return {
      event: cardEvent,
      dedupeKey: `card:${messageKey}:${externalUserId}:${actionName}:${eventTime}`,
    };
  }

  if (legacyType === 'ADDED_TO_SPACE' || legacyType === 'REMOVED_FROM_SPACE') {
    return null;
  }

  const msgPayload =
    asRecord(chat?.['messagePayload']) ??
    (legacyType === 'MESSAGE' || (!isWorkspaceAddon && asRecord(root['message'])) ? root : null);

  if (!msgPayload) {
    return null;
  }

  const message = asRecord(msgPayload['message']) ?? asRecord(root['message']);
  const space =
    asRecord(msgPayload['space']) ??
    asRecord(message?.['space']) ??
    asRecord(chat?.['space']) ??
    asRecord(root['space']);
  if (!space || !message) {
    return null;
  }

  const messageName = asString(message['name']);
  const externalChannelId = asString(space['name']);
  const sender = asRecord(message['sender']) ?? topUser;
  const externalUserId = asString(sender?.['name']);

  if (!messageName || !externalChannelId || !externalUserId) {
    return null;
  }
  if (asString(sender?.['type']) === 'BOT') {
    return null;
  }

  const text =
    (typeof message['text'] === 'string' ? message['text'] : undefined) ??
    (typeof message['argumentText'] === 'string' ? message['argumentText'] : undefined) ??
    '';

  const isDm = isGoogleChatDmSpace(space);
  const isMention = hasBotUserMention(message) || /(?:^|\s)@chief\b/i.test(text);
  if (!isDm && !isMention) {
    return null;
  }

  const thread = asRecord(message['thread']);
  const threadId = asString(thread?.['name']);
  const userEmail = asString(sender?.['email']);
  const userDisplayName = asString(sender?.['displayName']);
  const createTime = asString(message['createTime']);

  const msgEvent: NormalizedMessageEvent = {
    kind: 'message',
    provider: 'google_chat',
    externalChannelId,
    externalUserId,
    ...(userEmail ? { userEmail } : {}),
    ...(userDisplayName ? { userDisplayName } : {}),
    ...(threadId ? { threadId } : {}),
    messageId: messageName,
    text,
    isDm,
    isMention,
    receivedAt: eventTime || createTime || new Date().toISOString(),
    rawEventType: isWorkspaceAddon ? 'WORKSPACE_ADDON_MESSAGE' : 'MESSAGE',
  };

  return {
    event: msgEvent,
    dedupeKey: `msg:${messageName}`,
  };
}

function buildRevisionDialogCard(taskId?: string): Record<string, unknown> {
  return {
    header: {
      title: 'Request Revision',
      subtitle: 'Provide targeted feedback for the next attempt',
    },
    sections: [
      {
        widgets: [
          {
            textInput: {
              name: 'revision_feedback',
              label: 'Revision feedback',
              type: 'MULTIPLE_LINE',
              hintText: 'Describe the exact changes you want applied...',
            },
          },
        ],
      },
    ],
    fixedFooter: {
      primaryButton: {
        text: 'Submit Revision',
        onClick: {
          action: {
            function: 'submit_revision_dialog',
            parameters: taskId ? [{ key: 'taskId', value: taskId }] : [],
          },
        },
      },
    },
  };
}

/**
 * Builds the synchronous Cards v2 revision dialog response branched cleanly on `GOOGLE_CHAT_AUTH_MODE`.
 */
export function buildRevisionDialogOpenResponse(
  authMode: GoogleChatAuthMode,
  taskId?: string,
): Record<string, unknown> {
  const dialogCard = buildRevisionDialogCard(taskId);
  if (authMode === 'legacy_chat_app') {
    return {
      actionResponse: {
        type: 'DIALOG',
        dialogAction: {
          dialog: {
            body: dialogCard,
          },
        },
      },
    };
  }

  return {
    renderActions: {
      action: {
        navigations: [
          {
            pushCard: dialogCard,
          },
        ],
      },
    },
  };
}

/**
 * Builds the synchronous Cards v2 dialog submission ACK branched on `GOOGLE_CHAT_AUTH_MODE`.
 */
export function buildRevisionDialogSubmitResponse(
  authMode: GoogleChatAuthMode,
  outcome: { ok: boolean; message?: string },
): Record<string, unknown> {
  const statusCode = outcome.ok ? 'OK' : 'INVALID_ARGUMENT';
  const userFacingMessage =
    outcome.message ??
    (outcome.ok
      ? 'Revision feedback received. Queuing updated attempt.'
      : 'Revision feedback cannot be empty.');

  if (authMode === 'legacy_chat_app') {
    return {
      actionResponse: {
        type: 'DIALOG',
        dialogAction: {
          actionStatus: {
            statusCode,
            userFacingMessage,
          },
        },
      },
    };
  }

  return {
    renderActions: {
      action: {
        ...(outcome.ok ? { navigations: [{ endNavigation: 'CLOSE_DIALOG' }] } : {}),
        notification: {
          text: userFacingMessage,
        },
      },
    },
  };
}

/**
 * Converts a normalized `ChannelCardPayload` into a Google Chat Cards v2 envelope.
 */
export function buildGoogleChatCardV2(
  card: ChannelCardPayload,
  cardId = 'opencdre-card',
): Record<string, unknown> {
  const widgets: Array<Record<string, unknown>> = [];

  if (card.statusBadge) {
    widgets.push({
      decoratedText: {
        topLabel: 'Status',
        text: card.statusBadge,
      },
    });
  }

  if (card.bodyMarkdown) {
    widgets.push({
      textParagraph: {
        text: card.bodyMarkdown,
      },
    });
  }

  if (card.fields) {
    for (const field of card.fields) {
      widgets.push({
        decoratedText: {
          topLabel: field.label,
          text: field.value,
        },
      });
    }
  }

  if (card.imageUrl) {
    widgets.push({
      image: {
        imageUrl: card.imageUrl,
        altText: card.title,
      },
    });
  }

  const cardButtons: Array<Record<string, unknown>> = [];
  if (card.links) {
    for (const link of card.links) {
      cardButtons.push({
        text: link.label,
        onClick: {
          openLink: {
            url: link.url,
          },
        },
      });
    }
  }

  if (card.buttons) {
    for (const btn of card.buttons) {
      const buttonObj: Record<string, unknown> = {
        text: btn.label,
        onClick: {
          action: {
            function: btn.actionName,
            parameters: Object.entries(btn.parameters ?? {}).map(([key, value]) => ({
              key,
              value,
            })),
            ...(btn.opensDialog ? { interaction: 'OPEN_DIALOG' } : {}),
          },
        },
      };
      if (btn.style === 'primary') {
        buttonObj['color'] = { red: 0.1, green: 0.45, blue: 0.9, alpha: 1 };
      } else if (btn.style === 'danger') {
        buttonObj['color'] = { red: 0.85, green: 0.18, blue: 0.18, alpha: 1 };
      }
      cardButtons.push(buttonObj);
    }
  }

  if (cardButtons.length > 0) {
    widgets.push({
      buttonList: {
        buttons: cardButtons,
      },
    });
  }

  return {
    cardId,
    card: {
      header: {
        title: card.title,
        ...(card.subtitle ? { subtitle: card.subtitle } : {}),
      },
      sections: [
        {
          widgets,
        },
      ],
    },
  };
}

function normalizePem(raw: string): string {
  return raw.includes('\n') ? raw : raw.replace(/\\n/g, '\n');
}

function parseServiceAccount(rawJson: string): GoogleChatServiceAccount {
  if (!rawJson || rawJson.trim().length === 0) {
    throw new Error('GOOGLE_CHAT_SA_JSON is required');
  }
  const parsed = JSON.parse(rawJson) as unknown;
  const rec = asRecord(parsed);
  const clientEmail = asString(rec?.['client_email']);
  const privateKey = asString(rec?.['private_key']);
  if (!clientEmail || !privateKey) {
    throw new Error('GOOGLE_CHAT_SA_JSON must include client_email and private_key');
  }
  return {
    client_email: clientEmail,
    private_key: normalizePem(privateKey),
    token_uri: asString(rec?.['token_uri']) ?? DEFAULT_OAUTH_TOKEN_URI,
    private_key_id: asString(rec?.['private_key_id']),
  };
}

function assertSpaceName(spaceName: string): string {
  const trimmed = spaceName.trim();
  if (!/^spaces\/[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new Error(`Invalid Google Chat space resource name: ${spaceName}`);
  }
  return trimmed;
}

function assertMessageName(messageName: string): string {
  const trimmed = messageName.trim();
  if (!/^spaces\/[A-Za-z0-9._-]+\/messages\/[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new Error(`Invalid Google Chat message resource name: ${messageName}`);
  }
  return trimmed;
}

class GoogleChatAccessTokenProvider {
  private readonly sa: GoogleChatServiceAccount;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private cachedToken: { token: string; expiresAtMs: number } | null = null;
  private inflight: Promise<string> | null = null;

  constructor(
    sa: GoogleChatServiceAccount,
    fetchImpl: typeof fetch,
    requestTimeoutMs: number = DEFAULT_CHAT_REQUEST_TIMEOUT_MS,
  ) {
    this.sa = sa;
    this.fetchImpl = fetchImpl;
    this.requestTimeoutMs = requestTimeoutMs;
  }

  async getAccessToken(): Promise<string> {
    if (this.cachedToken && Date.now() < this.cachedToken.expiresAtMs) {
      return this.cachedToken.token;
    }
    if (this.inflight) {
      return await this.inflight;
    }

    this.inflight = this.refreshAccessToken().finally(() => {
      this.inflight = null;
    });
    return await this.inflight;
  }

  private async refreshAccessToken(): Promise<string> {
    const tokenUri = this.sa.token_uri ?? DEFAULT_OAUTH_TOKEN_URI;
    const nowSec = Math.floor(Date.now() / 1000);
    const privateKey = createPrivateKey(this.sa.private_key);

    const assertion = await new SignJWT({
      scope: GOOGLE_CHAT_BOT_SCOPE,
    })
      .setProtectedHeader({
        alg: 'RS256',
        typ: 'JWT',
        ...(this.sa.private_key_id ? { kid: this.sa.private_key_id } : {}),
      })
      .setIssuer(this.sa.client_email)
      .setSubject(this.sa.client_email)
      .setAudience(tokenUri)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 3600)
      .sign(privateKey);

    const formBody = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });

    const response = await this.fetchImpl(tokenUri, {
      method: 'POST',
      signal: buildTimeoutSignal(this.requestTimeoutMs),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: formBody.toString(),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Google OAuth2 token exchange failed (${response.status}): ${errText}`);
    }

    const data = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof data.access_token !== 'string' || data.access_token.length === 0) {
      throw new Error('Google OAuth2 token response missing access_token');
    }
    const expiresInSec = typeof data.expires_in === 'number' ? data.expires_in : 3600;
    this.cachedToken = {
      token: data.access_token,
      expiresAtMs: Date.now() + Math.max(30, expiresInSec - 60) * 1000,
    };
    return this.cachedToken.token;
  }
}

/**
 * Uploads an image/media buffer natively via Google Chat REST API v1 (`media.upload`).
 */
export async function uploadGoogleChatAttachment(
  config: GoogleChatAdapterConfig,
  input: GoogleChatUploadAttachmentInput,
): Promise<GoogleChatUploadAttachmentResult> {
  const sa = parseServiceAccount(config.serviceAccountJson);
  const fetchImpl = config.fetch ?? config.fetchImpl ?? globalThis.fetch;
  const uploadBaseUrl = (config.uploadBaseUrl ?? DEFAULT_CHAT_UPLOAD_BASE_URL).replace(/\/+$/, '');
  const spaceName = assertSpaceName(input.spaceName);
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_CHAT_REQUEST_TIMEOUT_MS;

  const tokenProvider = new GoogleChatAccessTokenProvider(sa, fetchImpl, requestTimeoutMs);
  const accessToken = await tokenProvider.getAccessToken();

  const url = `${uploadBaseUrl}/${spaceName}/attachments:upload?uploadType=media`;
  const response = await fetchImpl(url, {
    method: 'POST',
    signal: buildTimeoutSignal(requestTimeoutMs),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': input.contentType,
      'X-Goog-Upload-File-Name': input.filename,
    },
    body: new Uint8Array(input.bytes),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Google Chat attachment upload failed (${response.status}): ${errText}`);
  }

  return (await response.json()) as GoogleChatUploadAttachmentResult;
}

/**
 * Creates the outbound Google Chat `ChannelAdapter` backed by `GOOGLE_CHAT_SA_JSON`
 * (`https://www.googleapis.com/auth/chat.bot` OAuth2 JWT assertion + Chat REST API v1).
 */
export function createGoogleChatAdapter(config: GoogleChatAdapterConfig): ChannelAdapter {
  const sa = parseServiceAccount(config.serviceAccountJson);
  const fetchImpl = config.fetch ?? config.fetchImpl ?? globalThis.fetch;
  const apiBaseUrl = (config.apiBaseUrl ?? DEFAULT_CHAT_API_BASE_URL).replace(/\/+$/, '');
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_CHAT_REQUEST_TIMEOUT_MS;
  const tokenProvider = new GoogleChatAccessTokenProvider(sa, fetchImpl, requestTimeoutMs);

  async function createMessage(
    target: { externalChannelId: string; threadId?: string },
    payload: Record<string, unknown>,
  ): Promise<PostedMessageRef> {
    const spaceName = assertSpaceName(target.externalChannelId);
    const accessToken = await tokenProvider.getAccessToken();

    const body: Record<string, unknown> = { ...payload };
    const query = target.threadId
      ? '?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD'
      : '';
    if (target.threadId) {
      body['thread'] = { name: target.threadId };
    }

    const response = await fetchImpl(`${apiBaseUrl}/${spaceName}/messages${query}`, {
      method: 'POST',
      signal: buildTimeoutSignal(requestTimeoutMs),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Google Chat spaces.messages.create failed (${response.status}): ${errText}`);
    }

    const data = (await response.json()) as {
      name?: unknown;
      thread?: { name?: unknown };
    };
    if (typeof data.name !== 'string' || data.name.length === 0) {
      throw new Error('Google Chat spaces.messages.create response missing message name');
    }

    const resolvedThreadId =
      typeof data.thread?.name === 'string' && data.thread.name.length > 0
        ? data.thread.name
        : target.threadId;

    return {
      provider: 'google_chat',
      externalChannelId: spaceName,
      messageId: data.name,
      ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
    };
  }

  return {
    provider: 'google_chat',

    async postText(target, text) {
      return await createMessage(target, { text });
    },

    async postCard(target, card) {
      return await createMessage(target, {
        cardsV2: [buildGoogleChatCardV2(card)],
      });
    },

    async updateCardStatus(target, card) {
      const messageName = assertMessageName(target.messageId);
      const accessToken = await tokenProvider.getAccessToken();

      const response = await fetchImpl(`${apiBaseUrl}/${messageName}?updateMask=cardsV2`, {
        method: 'PATCH',
        signal: buildTimeoutSignal(requestTimeoutMs),
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          cardsV2: [buildGoogleChatCardV2(card)],
        }),
      });

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        throw new Error(`Google Chat spaces.messages.patch failed (${response.status}): ${errText}`);
      }
    },
  };
}
