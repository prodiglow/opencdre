import {
  AdminCliUsageError,
  assertNonEmptyString,
  parseFlagArgs,
  toIsoString,
  type AdminCliDeps,
} from '../context.js';

export interface OrgInitResult {
  id: string;
  name: string;
  slug: string | null;
  createdAt: string;
}

/**
 * Creates a new organization tenant row (`opencdre-admin org init --name <name>`).
 */
export async function orgInit(
  deps: AdminCliDeps,
  input: { name: string; slug?: string },
): Promise<OrgInitResult> {
  const name = assertNonEmptyString(input.name, '--name');
  const slug = input.slug?.trim() || null;

  const res = await deps.adminPool.query<{
    id: string;
    name: string;
    slug: string | null;
    created_at: Date | string;
  }>(
    `INSERT INTO orgs (name, slug)
     VALUES ($1, $2)
     RETURNING id, name, slug, created_at`,
    [name, slug],
  );

  const row = res.rows[0]!;
  return {
    id: String(row.id),
    name: row.name,
    slug: row.slug ?? null,
    createdAt: toIsoString(row.created_at),
  };
}

export async function handleOrgCommand(
  subcommand: string | undefined,
  argv: string[],
  deps: AdminCliDeps,
): Promise<OrgInitResult> {
  if (subcommand !== 'init') {
    throw new AdminCliUsageError(
      `Unknown org subcommand "${subcommand ?? ''}". Usage: opencdre-admin org init --name <name> [--slug <slug>]`,
    );
  }

  const values = parseFlagArgs(argv, {
    name: { type: 'string' },
    slug: { type: 'string' },
  });

  return await orgInit(deps, {
    name: assertNonEmptyString(values.name, '--name'),
    ...(values.slug !== undefined ? { slug: values.slug } : {}),
  });
}
