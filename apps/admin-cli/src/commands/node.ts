import { createHash, randomBytes } from 'node:crypto';
import {
  AdminCliNotFoundError,
  AdminCliUsageError,
  assertEnum,
  assertNonEmptyString,
  assertOrgExists,
  assertUuid,
  parseFlagArgs,
  resolveUserIdInOrg,
  toIsoString,
  type AdminCliDeps,
} from '../context.js';

const ALLOWED_TRUST_TIERS = ['org_sandbox', 'fte_device', 'contractor_device'] as const;
const ALLOWED_AUTH_MODES = ['local_quota', 'org_proxy'] as const;

export type RunnerTrustTier = (typeof ALLOWED_TRUST_TIERS)[number];
export type RunnerAuthMode = (typeof ALLOWED_AUTH_MODES)[number];

export interface MintNodeTokenResult {
  token: string;
  tokenHash: string;
  orgId: string;
  ownerUserId: string;
  allowedSquadIds: string[];
  trustTier: RunnerTrustTier;
  expiresAt: string;
  createdAt: string;
}

export interface NodeStatusResult {
  id: string;
  nodeId: string;
  orgId: string;
  ownerUserId: string;
  trustTier: RunnerTrustTier;
  allowedSquadIds: string[];
  enrolledRepos: string[];
  authMode: RunnerAuthMode | null;
  approvedAt: string | null;
  revokedAt: string | null;
}

function parseSquadIdList(
  singleValues: string[] | undefined,
  commaList: string | undefined,
): string[] {
  const combined: string[] = [];
  for (const val of singleValues ?? []) {
    if (val.trim().length > 0) {
      combined.push(val.trim());
    }
  }
  if (commaList) {
    for (const part of commaList.split(',')) {
      if (part.trim().length > 0) {
        combined.push(part.trim());
      }
    }
  }

  const deduped = Array.from(new Set(combined.map((id) => assertUuid(id, '--squad'))));
  if (deduped.length === 0) {
    throw new AdminCliUsageError('At least one squad UUID must be provided via --squad or --squads');
  }
  return deduped;
}

function parseCommaStrings(raw: string | undefined): string[] | null {
  if (raw === undefined) {
    return null;
  }
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Generates a cryptographically random enrollment token, stores strictly its SHA-256 hash
 * in `runner_enrollment_tokens` with a 10-minute TTL, and returns the one-time token.
 */
export async function nodeMintToken(
  deps: AdminCliDeps,
  input: {
    orgId: string;
    owner: string;
    allowedSquadIds: string[];
    trustTier: RunnerTrustTier;
  },
): Promise<MintNodeTokenResult> {
  const orgId = assertUuid(input.orgId, '--org');
  const trustTier = assertEnum(input.trustTier, ALLOWED_TRUST_TIERS, '--trust-tier');
  const allowedSquadIds = Array.from(
    new Set(input.allowedSquadIds.map((id) => assertUuid(id, '--squad'))),
  );
  if (allowedSquadIds.length === 0) {
    throw new AdminCliUsageError('At least one squad ID is required');
  }

  await assertOrgExists(deps.adminPool, orgId);
  const ownerUserId = await resolveUserIdInOrg(deps.adminPool, orgId, input.owner);

  const squadCheck = await deps.adminPool.query<{ id: string }>(
    'SELECT id FROM squads WHERE org_id = $1 AND id = ANY($2::uuid[])',
    [orgId, allowedSquadIds],
  );
  if (squadCheck.rows.length !== allowedSquadIds.length) {
    throw new AdminCliNotFoundError(
      'One or more squad IDs were not found in the target organization',
    );
  }

  const token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex');

  const res = await deps.adminPool.query<{
    token_hash: string;
    org_id: string;
    owner_user_id: string;
    allowed_squad_ids: string[];
    trust_tier: RunnerTrustTier;
    expires_at: Date | string;
    created_at: Date | string;
  }>(
    `INSERT INTO runner_enrollment_tokens (
       token_hash, org_id, owner_user_id, allowed_squad_ids, trust_tier, expires_at
     ) VALUES (
       $1, $2, $3, $4::uuid[], $5, now() + interval '10 minutes'
     )
     RETURNING token_hash, org_id, owner_user_id, allowed_squad_ids, trust_tier, expires_at, created_at`,
    [tokenHash, orgId, ownerUserId, allowedSquadIds, trustTier],
  );

  const row = res.rows[0]!;
  return {
    token,
    tokenHash: row.token_hash,
    orgId: String(row.org_id),
    ownerUserId: String(row.owner_user_id),
    allowedSquadIds: row.allowed_squad_ids.map(String),
    trustTier: row.trust_tier,
    expiresAt: toIsoString(row.expires_at),
    createdAt: toIsoString(row.created_at),
  };
}

interface RawNodeRow {
  id: string;
  node_id: string;
  org_id: string;
  owner_user_id: string;
  trust_tier: RunnerTrustTier;
  allowed_squad_ids: string[];
  enrolled_repos: string[];
  auth_mode: RunnerAuthMode | null;
  approved_at: Date | string | null;
  revoked_at: Date | string | null;
}

function mapNodeStatusRow(row: RawNodeRow): NodeStatusResult {
  return {
    id: String(row.id),
    nodeId: row.node_id,
    orgId: String(row.org_id),
    ownerUserId: String(row.owner_user_id),
    trustTier: row.trust_tier,
    allowedSquadIds: row.allowed_squad_ids.map(String),
    enrolledRepos: row.enrolled_repos,
    authMode: row.auth_mode ?? null,
    approvedAt: row.approved_at ? toIsoString(row.approved_at) : null,
    revokedAt: row.revoked_at ? toIsoString(row.revoked_at) : null,
  };
}

/**
 * Approves an enrolled `runner_nodes` entry (`opencdre-admin node approve`).
 */
export async function nodeApprove(
  deps: AdminCliDeps,
  input: {
    orgId: string;
    node: string;
    authMode?: RunnerAuthMode;
    enrolledRepos?: string[];
    allowedSquadIds?: string[];
  },
): Promise<NodeStatusResult> {
  const orgId = assertUuid(input.orgId, '--org');
  const node = assertNonEmptyString(input.node, '--node');
  const authMode = input.authMode
    ? assertEnum(input.authMode, ALLOWED_AUTH_MODES, '--auth-mode')
    : null;
  const enrolledRepos = input.enrolledRepos ?? null;
  let allowedSquadIds: string[] | null = null;
  if (input.allowedSquadIds !== undefined) {
    allowedSquadIds = Array.from(
      new Set(input.allowedSquadIds.map((id) => assertUuid(id, '--squad'))),
    );
    if (allowedSquadIds.length === 0) {
      throw new AdminCliUsageError('At least one squad ID must be provided when specifying --squads');
    }
    const squadCheck = await deps.adminPool.query<{ id: string }>(
      'SELECT id FROM squads WHERE org_id = $1 AND id = ANY($2::uuid[])',
      [orgId, allowedSquadIds],
    );
    if (squadCheck.rows.length !== allowedSquadIds.length) {
      throw new AdminCliNotFoundError(
        'One or more squad IDs were not found in the target organization',
      );
    }
  }

  const res = await deps.adminPool.query<RawNodeRow>(
    `UPDATE runner_nodes
     SET approved_at = COALESCE(approved_at, now()),
         revoked_at = NULL,
         auth_mode = COALESCE($3, auth_mode),
         enrolled_repos = COALESCE($4::text[], enrolled_repos),
         allowed_squad_ids = COALESCE($5::uuid[], allowed_squad_ids)
     WHERE org_id = $1
       AND (node_id = $2 OR id::text = $2)
     RETURNING id, node_id, org_id, owner_user_id, trust_tier, allowed_squad_ids,
               enrolled_repos, auth_mode, approved_at, revoked_at`,
    [orgId, node, authMode, enrolledRepos, allowedSquadIds],
  );

  const row = res.rows[0];
  if (!row) {
    throw new AdminCliNotFoundError(`Runner node "${node}" not found in organization ${orgId}`);
  }

  return mapNodeStatusRow(row);
}

/**
 * Revokes an enrolled `runner_nodes` entry (`opencdre-admin node revoke`).
 */
export async function nodeRevoke(
  deps: AdminCliDeps,
  input: { orgId: string; node: string },
): Promise<NodeStatusResult> {
  const orgId = assertUuid(input.orgId, '--org');
  const node = assertNonEmptyString(input.node, '--node');

  const res = await deps.adminPool.query<RawNodeRow>(
    `UPDATE runner_nodes
     SET revoked_at = now()
     WHERE org_id = $1
       AND (node_id = $2 OR id::text = $2)
     RETURNING id, node_id, org_id, owner_user_id, trust_tier, allowed_squad_ids,
               enrolled_repos, auth_mode, approved_at, revoked_at`,
    [orgId, node],
  );

  const row = res.rows[0];
  if (!row) {
    throw new AdminCliNotFoundError(`Runner node "${node}" not found in organization ${orgId}`);
  }

  return mapNodeStatusRow(row);
}

export async function handleNodeCommand(
  subcommand: string | undefined,
  argv: string[],
  deps: AdminCliDeps,
): Promise<MintNodeTokenResult | NodeStatusResult> {
  if (subcommand === 'mint-token') {
    const values = parseFlagArgs(argv, {
      org: { type: 'string' },
      owner: { type: 'string' },
      'owner-user': { type: 'string' },
      squad: { type: 'string', multiple: true },
      squads: { type: 'string' },
      'trust-tier': { type: 'string' },
    });

    return await nodeMintToken(deps, {
      orgId: assertUuid(values.org, '--org'),
      owner: assertNonEmptyString(values.owner ?? values['owner-user'], '--owner'),
      allowedSquadIds: parseSquadIdList(values.squad, values.squads),
      trustTier: assertEnum(values['trust-tier'], ALLOWED_TRUST_TIERS, '--trust-tier'),
    });
  }

  if (subcommand === 'approve') {
    const values = parseFlagArgs(argv, {
      org: { type: 'string' },
      node: { type: 'string' },
      'node-id': { type: 'string' },
      id: { type: 'string' },
      'auth-mode': { type: 'string' },
      repos: { type: 'string' },
      squads: { type: 'string' },
    });

    const enrolledRepos = parseCommaStrings(values.repos);
    const allowedSquadIds = values.squads ? parseSquadIdList(undefined, values.squads) : undefined;

    return await nodeApprove(deps, {
      orgId: assertUuid(values.org, '--org'),
      node: assertNonEmptyString(values.node ?? values['node-id'] ?? values.id, '--node'),
      ...(values['auth-mode'] !== undefined
        ? { authMode: assertEnum(values['auth-mode'], ALLOWED_AUTH_MODES, '--auth-mode') }
        : {}),
      ...(enrolledRepos ? { enrolledRepos } : {}),
      ...(allowedSquadIds ? { allowedSquadIds } : {}),
    });
  }

  if (subcommand === 'revoke') {
    const values = parseFlagArgs(argv, {
      org: { type: 'string' },
      node: { type: 'string' },
      'node-id': { type: 'string' },
      id: { type: 'string' },
    });

    return await nodeRevoke(deps, {
      orgId: assertUuid(values.org, '--org'),
      node: assertNonEmptyString(values.node ?? values['node-id'] ?? values.id, '--node'),
    });
  }

  throw new AdminCliUsageError(
    `Unknown node subcommand "${subcommand ?? ''}". Usage: opencdre-admin node <mint-token|approve|revoke> ...`,
  );
}
