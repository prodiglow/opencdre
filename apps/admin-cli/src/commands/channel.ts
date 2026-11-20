import type { Visibility } from '@opencdre/db';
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
  toIsoString,
  type AdminCliDeps,
} from '../context.js';

const ALLOWED_PROVIDERS: readonly ChannelProvider[] = ['google_chat', 'microsoft_teams'];
const ALLOWED_VISIBILITIES: readonly Visibility[] = ['internal', 'contractor_safe'];

export interface ChannelBindResult {
  id: string;
  orgId: string;
  squadId: string;
  provider: ChannelProvider;
  channelId: string;
  maxVisibility: Visibility;
  createdAt: string;
}

/**
 * Binds an external chat channel/space to a squad with a maximum visibility ceiling
 * (`opencdre-admin channel bind ...`).
 */
export async function channelBind(
  deps: AdminCliDeps,
  input: {
    squadId: string;
    provider: ChannelProvider;
    channelId: string;
    maxVisibility: Visibility;
  },
): Promise<ChannelBindResult> {
  const squadId = assertUuid(input.squadId, '--squad');
  const provider = assertEnum(input.provider, ALLOWED_PROVIDERS, '--provider');
  const channelId = assertNonEmptyString(input.channelId, '--channel-id');
  const maxVisibility = assertEnum(input.maxVisibility, ALLOWED_VISIBILITIES, '--max-visibility');

  return await runAdminTx(deps.adminPool, async (client) => {
    const orgId = await lookupSquadOrgId(client, squadId);

    const existing = await client.query<{ org_id: string }>(
      `SELECT org_id
       FROM channel_bindings
       WHERE provider = $1 AND external_channel_id = $2
       FOR UPDATE`,
      [provider, channelId],
    );
    if (existing.rows[0] && String(existing.rows[0].org_id) !== orgId) {
      throw new AdminCliConflictError(
        `Channel (${provider}, ${channelId}) is already bound to another organization`,
      );
    }

    const res = await client.query<{
      id: string;
      org_id: string;
      squad_id: string;
      provider: ChannelProvider;
      external_channel_id: string;
      max_visibility: Visibility;
      created_at: Date | string;
    }>(
      `INSERT INTO channel_bindings (org_id, squad_id, provider, external_channel_id, max_visibility)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (provider, external_channel_id) DO UPDATE SET
         squad_id = EXCLUDED.squad_id,
         max_visibility = EXCLUDED.max_visibility
       RETURNING id, org_id, squad_id, provider, external_channel_id, max_visibility, created_at`,
      [orgId, squadId, provider, channelId, maxVisibility],
    );

    const row = res.rows[0]!;
    return {
      id: String(row.id),
      orgId: String(row.org_id),
      squadId: String(row.squad_id),
      provider: row.provider,
      channelId: row.external_channel_id,
      maxVisibility: row.max_visibility,
      createdAt: toIsoString(row.created_at),
    };
  });
}

export async function handleChannelCommand(
  subcommand: string | undefined,
  argv: string[],
  deps: AdminCliDeps,
): Promise<ChannelBindResult> {
  if (subcommand !== 'bind') {
    throw new AdminCliUsageError(
      `Unknown channel subcommand "${subcommand ?? ''}". Usage: opencdre-admin channel bind --squad <id> --provider <google_chat|microsoft_teams> --channel-id <space> --max-visibility <internal|contractor_safe>`,
    );
  }

  const values = parseFlagArgs(argv, {
    squad: { type: 'string' },
    provider: { type: 'string' },
    'channel-id': { type: 'string' },
    'max-visibility': { type: 'string' },
  });

  return await channelBind(deps, {
    squadId: assertUuid(values.squad, '--squad'),
    provider: assertEnum(values.provider, ALLOWED_PROVIDERS, '--provider'),
    channelId: assertNonEmptyString(values['channel-id'], '--channel-id'),
    maxVisibility: assertEnum(values['max-visibility'], ALLOWED_VISIBILITIES, '--max-visibility'),
  });
}
