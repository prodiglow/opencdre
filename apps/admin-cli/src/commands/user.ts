import type { AccessTier, SquadRole } from '@opencdre/db';
import type { ChannelProvider } from '@opencdre/protocol';
import {
  AdminCliConflictError,
  AdminCliUsageError,
  assertEnum,
  assertNonEmptyString,
  assertUuid,
  lookupSquadOrgId,
  parseFlagArgs,
  runAdminTx,
  type AdminCliDeps,
} from '../context.js';

const ALLOWED_PROVIDERS: readonly ChannelProvider[] = ['google_chat', 'microsoft_teams'];
const ALLOWED_TIERS: readonly AccessTier[] = ['internal', 'contractor'];
const ALLOWED_ROLES: readonly SquadRole[] = ['admin', 'approver', 'member'];

export interface UserBindResult {
  userId: string;
  orgId: string;
  squadId: string;
  email: string;
  displayName: string | null;
  provider: ChannelProvider;
  externalId: string;
  accessTier: AccessTier;
  role: SquadRole;
}

/**
 * Upserts a canonical user, external identity mapping, and active squad membership
 * (`opencdre-admin user bind ...`).
 */
export async function userBind(
  deps: AdminCliDeps,
  input: {
    squadId: string;
    email: string;
    provider: ChannelProvider;
    externalId: string;
    accessTier: AccessTier;
    role?: SquadRole;
    displayName?: string;
  },
): Promise<UserBindResult> {
  const squadId = assertUuid(input.squadId, '--squad');
  const email = assertNonEmptyString(input.email, '--email').toLowerCase();
  const provider = assertEnum(input.provider, ALLOWED_PROVIDERS, '--provider');
  const externalId = assertNonEmptyString(input.externalId, '--external-id');
  const accessTier = assertEnum(input.accessTier, ALLOWED_TIERS, '--tier');
  const role = input.role ? assertEnum(input.role, ALLOWED_ROLES, '--role') : 'member';
  const displayName = input.displayName?.trim() || null;

  return await runAdminTx(deps.adminPool, async (client) => {
    const orgId = await lookupSquadOrgId(client, squadId);

    const userRes = await client.query<{
      id: string;
      email: string;
      display_name: string | null;
    }>(
      `INSERT INTO users (org_id, email, display_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id, email) DO UPDATE SET
         display_name = COALESCE(EXCLUDED.display_name, users.display_name),
         updated_at = now()
       RETURNING id, email, display_name`,
      [orgId, email, displayName],
    );
    const userRow = userRes.rows[0]!;
    const userId = String(userRow.id);

    const existingExt = await client.query<{ user_id: string }>(
      `SELECT user_id
       FROM external_identities
       WHERE org_id = $1 AND provider = $2 AND external_id = $3
       FOR UPDATE`,
      [orgId, provider, externalId],
    );
    if (existingExt.rows[0] && String(existingExt.rows[0].user_id) !== userId) {
      throw new AdminCliConflictError(
        `External identity (${provider}, ${externalId}) is already bound to a different user`,
      );
    }

    await client.query(
      `INSERT INTO external_identities (org_id, user_id, provider, external_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (org_id, provider, external_id) DO NOTHING`,
      [orgId, userId, provider, externalId],
    );

    const membershipRes = await client.query<{ access_tier: AccessTier; role: SquadRole }>(
      `INSERT INTO squad_memberships (org_id, squad_id, user_id, access_tier, role, revoked_at)
       VALUES ($1, $2, $3, $4, $5, NULL)
       ON CONFLICT (squad_id, user_id) DO UPDATE SET
         access_tier = EXCLUDED.access_tier,
         role = EXCLUDED.role,
         revoked_at = NULL
       RETURNING access_tier, role`,
      [orgId, squadId, userId, accessTier, role],
    );

    return {
      userId,
      orgId,
      squadId,
      email: userRow.email,
      displayName: userRow.display_name ?? null,
      provider,
      externalId,
      accessTier: membershipRes.rows[0]!.access_tier,
      role: membershipRes.rows[0]!.role,
    };
  });
}

export async function handleUserCommand(
  subcommand: string | undefined,
  argv: string[],
  deps: AdminCliDeps,
): Promise<UserBindResult> {
  if (subcommand !== 'bind') {
    throw new AdminCliUsageError(
      `Unknown user subcommand "${subcommand ?? ''}". Usage: opencdre-admin user bind --squad <id> --email <email> --provider <google_chat|microsoft_teams> --external-id <id> --tier <internal|contractor> --role <admin|approver|member>`,
    );
  }

  const values = parseFlagArgs(argv, {
    squad: { type: 'string' },
    email: { type: 'string' },
    provider: { type: 'string' },
    'external-id': { type: 'string' },
    tier: { type: 'string' },
    role: { type: 'string' },
    'display-name': { type: 'string' },
  });

  return await userBind(deps, {
    squadId: assertUuid(values.squad, '--squad'),
    email: assertNonEmptyString(values.email, '--email'),
    provider: assertEnum(values.provider, ALLOWED_PROVIDERS, '--provider'),
    externalId: assertNonEmptyString(values['external-id'], '--external-id'),
    accessTier: assertEnum(values.tier, ALLOWED_TIERS, '--tier'),
    ...(values.role !== undefined
      ? { role: assertEnum(values.role, ALLOWED_ROLES, '--role') }
      : {}),
    ...(values['display-name'] !== undefined ? { displayName: values['display-name'] } : {}),
  });
}
