import { encryptSecret } from '@opencdre/crypto';
import type { ModelTier } from '@opencdre/protocol';
import {
  AdminCliSecurityError,
  AdminCliUsageError,
  assertEnum,
  assertNonEmptyString,
  assertOrgExists,
  assertUuid,
  parseFlagArgs,
  toIsoString,
  type AdminCliDeps,
} from '../context.js';

const ALLOWED_PROVIDERS = [
  'openrouter',
  'qwen',
  'dashscope',
  'deepseek',
  'anthropic',
  'openai',
  'gemini',
] as const;

type KeyProvider = (typeof ALLOWED_PROVIDERS)[number];

const ALLOWED_TIERS: readonly ModelTier[] = ['frontier', 'balanced', 'fast_bulk', 'embeddings'];

export interface KeyAddResult {
  id: string;
  orgId: string;
  provider: KeyProvider;
  tier: ModelTier;
  model: string | null;
  baseUrl: string | null;
  keyId: string;
  aad: string;
  priority: number;
  enabled: boolean;
  createdAt: string;
}

function assertNoBareApiKeyFlag(argv: string[]): void {
  for (const arg of argv) {
    if (arg === '--api-key' || arg.startsWith('--api-key=')) {
      throw new AdminCliSecurityError(
        'Refusing bare --api-key CLI argument (secrets leak to shell history and ps aux). Use --api-key-stdin or --api-key-env <VAR>.',
      );
    }
  }
}

async function readSecretFromStdin(stdin: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
  }
  const secret = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '').trim();
  if (!secret) {
    throw new AdminCliUsageError('No API key received on stdin for --api-key-stdin');
  }
  return secret;
}

function resolveKeyringAndActiveId(
  deps: AdminCliDeps,
  requestedKeyId?: string,
): { keyring: Record<string, string>; activeKeyId: string } {
  const env = deps.env ?? process.env;

  let keyring = deps.vaultMasterKeyring;
  if (!keyring) {
    const rawKeyring = env['VAULT_MASTER_KEYRING']?.trim();
    if (!rawKeyring) {
      throw new AdminCliUsageError(
        'VAULT_MASTER_KEYRING is required to encrypt provider API keys',
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawKeyring);
    } catch {
      throw new AdminCliUsageError('VAULT_MASTER_KEYRING must be valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AdminCliUsageError(
        'VAULT_MASTER_KEYRING must be a JSON object mapping keyId to base64/hex key',
      );
    }
    keyring = parsed as Record<string, string>;
  }

  const keyIds = Object.keys(keyring);
  if (keyIds.length === 0) {
    throw new AdminCliUsageError('VAULT_MASTER_KEYRING must contain at least one key');
  }

  const activeKeyId =
    requestedKeyId?.trim() ||
    deps.activeKeyId?.trim() ||
    env['VAULT_ACTIVE_KEY_ID']?.trim() ||
    env['OPENCDRE_VAULT_ACTIVE_KEY_ID']?.trim() ||
    (keyIds.length === 1 ? keyIds[0]! : '');

  if (!activeKeyId) {
    throw new AdminCliUsageError(
      'Active keyring keyId is required when VAULT_MASTER_KEYRING has multiple keys (pass --key-id or set VAULT_ACTIVE_KEY_ID)',
    );
  }
  if (!keyring[activeKeyId]) {
    throw new AdminCliUsageError(
      `Active keyId "${activeKeyId}" was not found in VAULT_MASTER_KEYRING`,
    );
  }

  return { keyring, activeKeyId };
}

function normalizeOptionalBaseUrl(raw: string | undefined): string | null {
  if (!raw || raw.trim().length === 0) {
    return null;
  }
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AdminCliUsageError(`Invalid --base-url: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AdminCliUsageError(`--base-url must use http or https protocol: ${trimmed}`);
  }
  return trimmed;
}

/**
 * Encrypts a provider API key with AES-256-GCM bound to AAD `${orgId}:${provider}:${keyId}`
 * and stores it in `provider_keys` without ever echoing plaintext (`opencdre-admin key add ...`).
 */
export async function keyAdd(
  deps: AdminCliDeps,
  input: {
    orgId: string;
    provider: KeyProvider;
    tier: ModelTier;
    apiKey: string;
    model?: string;
    baseUrl?: string;
    keyId?: string;
    priority?: number;
  },
): Promise<KeyAddResult> {
  const orgId = assertUuid(input.orgId, '--org');
  const provider = assertEnum(input.provider.toLowerCase(), ALLOWED_PROVIDERS, '--provider');
  const tier = assertEnum(input.tier, ALLOWED_TIERS, '--tier');
  const plaintext = input.apiKey.trim();
  if (!plaintext) {
    throw new AdminCliUsageError('API key cannot be empty');
  }

  const model = input.model?.trim() || null;
  const baseUrl = normalizeOptionalBaseUrl(input.baseUrl);
  const priority = input.priority ?? 100;
  if (!Number.isInteger(priority)) {
    throw new AdminCliUsageError('--priority must be an integer');
  }

  const { keyring, activeKeyId } = resolveKeyringAndActiveId(deps, input.keyId);
  await assertOrgExists(deps.adminPool, orgId);

  const aad = `${orgId}:${provider}:${activeKeyId}`;
  const encrypted = encryptSecret(keyring, activeKeyId, aad, plaintext);

  const res = await deps.adminPool.query<{
    id: string;
    org_id: string;
    provider: KeyProvider;
    tier: ModelTier;
    model: string | null;
    base_url: string | null;
    key_id: string;
    aad: string;
    priority: number;
    enabled: boolean;
    created_at: Date | string;
  }>(
    `INSERT INTO provider_keys (
       org_id, provider, tier, model, base_url, key_id, ciphertext, iv, tag, aad, priority, enabled
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true)
     RETURNING id, org_id, provider, tier, model, base_url, key_id, aad, priority, enabled, created_at`,
    [
      orgId,
      provider,
      tier,
      model,
      baseUrl,
      encrypted.keyId,
      encrypted.ciphertext,
      encrypted.iv,
      encrypted.tag,
      aad,
      priority,
    ],
  );

  const row = res.rows[0]!;
  return {
    id: String(row.id),
    orgId: String(row.org_id),
    provider: row.provider,
    tier: row.tier,
    model: row.model ?? null,
    baseUrl: row.base_url ?? null,
    keyId: row.key_id,
    aad: row.aad,
    priority: Number(row.priority),
    enabled: Boolean(row.enabled),
    createdAt: toIsoString(row.created_at),
  };
}

export async function handleKeyCommand(
  subcommand: string | undefined,
  argv: string[],
  deps: AdminCliDeps,
): Promise<KeyAddResult> {
  if (subcommand !== 'add') {
    throw new AdminCliUsageError(
      `Unknown key subcommand "${subcommand ?? ''}". Usage: opencdre-admin key add --org <id> --provider <openrouter|qwen|deepseek|anthropic|openai|gemini> --tier <frontier|balanced|fast_bulk|embeddings> (--api-key-stdin | --api-key-env <VAR>)`,
    );
  }

  assertNoBareApiKeyFlag(argv);

  const values = parseFlagArgs(argv, {
    org: { type: 'string' },
    provider: { type: 'string' },
    tier: { type: 'string' },
    'api-key-stdin': { type: 'boolean', default: false },
    'api-key-env': { type: 'string' },
    model: { type: 'string' },
    'base-url': { type: 'string' },
    'key-id': { type: 'string' },
    priority: { type: 'string' },
  });

  const useStdin = values['api-key-stdin'] === true;
  const envVarName = values['api-key-env']?.trim();

  if (useStdin && envVarName) {
    throw new AdminCliUsageError(
      '--api-key-stdin and --api-key-env are mutually exclusive; specify either one',
    );
  }
  if (!useStdin && !envVarName) {
    throw new AdminCliUsageError(
      'An API key source is required: pass either --api-key-stdin or --api-key-env <VAR>',
    );
  }

  let apiKey: string;
  if (useStdin) {
    const stdin = deps.stdin ?? process.stdin;
    apiKey = await readSecretFromStdin(stdin);
  } else {
    const varName = assertNonEmptyString(envVarName, '--api-key-env');
    const env = deps.env ?? process.env;
    const rawVal = env[varName]?.trim();
    if (!rawVal) {
      throw new AdminCliUsageError(
        `Environment variable "${varName}" referenced by --api-key-env is unset or empty`,
      );
    }
    apiKey = rawVal;
  }

  let priority: number | undefined;
  if (values.priority !== undefined) {
    if (!/^-?\d+$/.test(values.priority.trim())) {
      throw new AdminCliUsageError('--priority must be an integer');
    }
    priority = Number.parseInt(values.priority.trim(), 10);
  }

  return await keyAdd(deps, {
    orgId: assertUuid(values.org, '--org'),
    provider: assertEnum(
      values.provider?.toLowerCase(),
      ALLOWED_PROVIDERS,
      '--provider',
    ),
    tier: assertEnum(values.tier, ALLOWED_TIERS, '--tier'),
    apiKey,
    ...(values.model !== undefined ? { model: values.model } : {}),
    ...(values['base-url'] !== undefined ? { baseUrl: values['base-url'] } : {}),
    ...(values['key-id'] !== undefined ? { keyId: values['key-id'] } : {}),
    ...(priority !== undefined ? { priority } : {}),
  });
}
