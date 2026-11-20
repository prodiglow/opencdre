import {
  AdminCliUsageError,
  assertNonEmptyString,
  assertOrgExists,
  assertUuid,
  parseFlagArgs,
  toIsoString,
  type AdminCliDeps,
} from '../context.js';

export interface SquadCreateResult {
  id: string;
  orgId: string;
  name: string;
  createdAt: string;
}

/**
 * Creates a new squad within an organization (`opencdre-admin squad create --org <id> --name <name>`).
 */
export async function squadCreate(
  deps: AdminCliDeps,
  input: { orgId: string; name: string },
): Promise<SquadCreateResult> {
  const orgId = assertUuid(input.orgId, '--org');
  const name = assertNonEmptyString(input.name, '--name');

  await assertOrgExists(deps.adminPool, orgId);

  const res = await deps.adminPool.query<{
    id: string;
    org_id: string;
    name: string;
    created_at: Date | string;
  }>(
    `INSERT INTO squads (org_id, name)
     VALUES ($1, $2)
     RETURNING id, org_id, name, created_at`,
    [orgId, name],
  );

  const row = res.rows[0]!;
  return {
    id: String(row.id),
    orgId: String(row.org_id),
    name: row.name,
    createdAt: toIsoString(row.created_at),
  };
}

export async function handleSquadCommand(
  subcommand: string | undefined,
  argv: string[],
  deps: AdminCliDeps,
): Promise<SquadCreateResult> {
  if (subcommand !== 'create') {
    throw new AdminCliUsageError(
      `Unknown squad subcommand "${subcommand ?? ''}". Usage: opencdre-admin squad create --org <id> --name <name>`,
    );
  }

  const values = parseFlagArgs(argv, {
    org: { type: 'string' },
    name: { type: 'string' },
  });

  return await squadCreate(deps, {
    orgId: assertUuid(values.org, '--org'),
    name: assertNonEmptyString(values.name, '--name'),
  });
}
