import { parseArgs } from 'node:util';
import type { PoolClientLike, PoolLike, SqlQueryable } from '@opencdre/db';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WritableOutput {
  write(chunk: string): unknown;
}

export interface AdminCliDeps {
  adminPool: PoolLike;
  appPool?: PoolLike;
  vaultMasterKeyring?: Record<string, string>;
  activeKeyId?: string;
  env?: Record<string, string | undefined>;
  stdin?: AsyncIterable<Buffer | string>;
  stdout?: WritableOutput;
  stderr?: WritableOutput;
}

export class AdminCliError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AdminCliError';
    this.code = code;
  }
}

export class AdminCliUsageError extends AdminCliError {
  constructor(message: string) {
    super('USAGE_ERROR', message);
    this.name = 'AdminCliUsageError';
  }
}

export class AdminCliSecurityError extends AdminCliError {
  constructor(message: string) {
    super('SECURITY_ERROR', message);
    this.name = 'AdminCliSecurityError';
  }
}

export class AdminCliNotFoundError extends AdminCliError {
  constructor(message: string) {
    super('NOT_FOUND', message);
    this.name = 'AdminCliNotFoundError';
  }
}

export class AdminCliConflictError extends AdminCliError {
  constructor(message: string) {
    super('CONFLICT', message);
    this.name = 'AdminCliConflictError';
  }
}

export function isUuid(value: string | undefined): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

export function assertUuid(value: string | undefined, label: string): string {
  const trimmed = value?.trim();
  if (!trimmed || !UUID_RE.test(trimmed)) {
    throw new AdminCliUsageError(`${label} must be a valid UUID`);
  }
  return trimmed.toLowerCase();
}

export function assertNonEmptyString(value: string | undefined, label: string): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new AdminCliUsageError(`${label} is required and cannot be empty`);
  }
  return trimmed;
}

export function assertEnum<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  label: string,
): T {
  const trimmed = value?.trim();
  if (!trimmed || !allowed.includes(trimmed as T)) {
    throw new AdminCliUsageError(`${label} must be one of: ${allowed.join(', ')}`);
  }
  return trimmed as T;
}

export function parseFlagArgs<
  T extends NonNullable<Parameters<typeof parseArgs>[0]>['options'],
>(argv: string[], options: T) {
  try {
    const parsed = parseArgs({
      args: argv,
      options,
      strict: true,
      allowPositionals: false,
    });
    return parsed.values;
  } catch (err) {
    throw new AdminCliUsageError(err instanceof Error ? err.message : String(err));
  }
}

export async function runAdminTx<T>(
  pool: PoolLike,
  fn: (client: PoolClientLike) => Promise<T>,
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

export async function assertOrgExists(pool: PoolLike, orgId: string): Promise<void> {
  const res = await pool.query<{ id: string }>('SELECT id FROM orgs WHERE id = $1 LIMIT 1', [orgId]);
  if (res.rows.length === 0) {
    throw new AdminCliNotFoundError(`Organization not found: ${orgId}`);
  }
}

export async function lookupSquadOrgId(db: SqlQueryable, squadId: string): Promise<string> {
  const res = await db.query<{ org_id: string }>(
    'SELECT org_id FROM squads WHERE id = $1 LIMIT 1',
    [squadId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new AdminCliNotFoundError(`Squad not found: ${squadId}`);
  }
  return String(row.org_id);
}

export async function resolveUserIdInOrg(
  pool: PoolLike,
  orgId: string,
  identifier: string,
): Promise<string> {
  const trimmed = assertNonEmptyString(identifier, 'user identifier');
  if (isUuid(trimmed)) {
    const res = await pool.query<{ id: string }>(
      'SELECT id FROM users WHERE org_id = $1 AND id = $2 LIMIT 1',
      [orgId, trimmed],
    );
    if (res.rows.length === 0) {
      throw new AdminCliNotFoundError(`User ${trimmed} not found in organization ${orgId}`);
    }
    return String(res.rows[0]!.id);
  }

  const res = await pool.query<{ id: string }>(
    'SELECT id FROM users WHERE org_id = $1 AND lower(email) = lower($2) LIMIT 1',
    [orgId, trimmed],
  );
  if (res.rows.length === 0) {
    throw new AdminCliNotFoundError(`User with email "${trimmed}" not found in organization ${orgId}`);
  }
  return String(res.rows[0]!.id);
}

export function toIsoString(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}
