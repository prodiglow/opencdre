import { readFile } from 'node:fs/promises';
import { validateSchema, type SkillManifest } from '@opencdre/protocol';
import { parse as parseYaml } from 'yaml';
import {
  AdminCliUsageError,
  assertNonEmptyString,
  assertOrgExists,
  assertUuid,
  parseFlagArgs,
  toIsoString,
  type AdminCliDeps,
} from '../context.js';

export interface SkillRegisterResult {
  id: string;
  orgId: string;
  name: string;
  version: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * Parses a YAML or JSON skill file, validates strictly against the Draft 2020-12
 * `'skill-manifest'` schema, and registers/updates it in `skills` (`opencdre-admin skill register`).
 */
export async function skillRegister(
  deps: AdminCliDeps,
  input: { orgId: string; filePath: string; enabled?: boolean },
): Promise<SkillRegisterResult> {
  const orgId = assertUuid(input.orgId, '--org');
  const filePath = assertNonEmptyString(input.filePath, '--file');
  const enabled = input.enabled ?? true;

  let rawContent: string;
  try {
    rawContent = await readFile(filePath, 'utf8');
  } catch (err) {
    throw new AdminCliUsageError(
      `Failed to read skill manifest file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(rawContent);
  } catch (err) {
    throw new AdminCliUsageError(
      `Failed to parse YAML/JSON skill manifest "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AdminCliUsageError(`Skill manifest "${filePath}" must parse to a YAML/JSON object`);
  }

  const checked = validateSchema<SkillManifest>('skill-manifest', parsed);
  if (!checked.ok) {
    throw new AdminCliUsageError(
      `Invalid skill-manifest in "${filePath}": ${checked.errors.join('; ')}`,
    );
  }

  await assertOrgExists(deps.adminPool, orgId);
  const manifest = checked.data;

  const res = await deps.adminPool.query<{
    id: string;
    org_id: string;
    name: string;
    version: string;
    enabled: boolean;
    created_at: Date | string;
    updated_at: Date | string;
  }>(
    `INSERT INTO skills (org_id, name, version, manifest_json, enabled)
     VALUES ($1, $2, $3, $4::jsonb, $5)
     ON CONFLICT (org_id, name) DO UPDATE SET
       version = EXCLUDED.version,
       manifest_json = EXCLUDED.manifest_json,
       enabled = EXCLUDED.enabled,
       updated_at = now()
     RETURNING id, org_id, name, version, enabled, created_at, updated_at`,
    [orgId, manifest.name, manifest.version, JSON.stringify(manifest), enabled],
  );

  const row = res.rows[0]!;
  return {
    id: String(row.id),
    orgId: String(row.org_id),
    name: row.name,
    version: row.version,
    enabled: Boolean(row.enabled),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

export async function handleSkillCommand(
  subcommand: string | undefined,
  argv: string[],
  deps: AdminCliDeps,
): Promise<SkillRegisterResult> {
  if (subcommand !== 'register') {
    throw new AdminCliUsageError(
      `Unknown skill subcommand "${subcommand ?? ''}". Usage: opencdre-admin skill register --org <id> --file <skill.yaml> [--enabled <true|false>]`,
    );
  }

  const values = parseFlagArgs(argv, {
    org: { type: 'string' },
    file: { type: 'string' },
    enabled: { type: 'string' },
  });

  let enabled = true;
  if (values.enabled !== undefined) {
    const normalized = values.enabled.trim().toLowerCase();
    if (normalized === 'true') {
      enabled = true;
    } else if (normalized === 'false') {
      enabled = false;
    } else {
      throw new AdminCliUsageError('--enabled must be "true" or "false"');
    }
  }

  return await skillRegister(deps, {
    orgId: assertUuid(values.org, '--org'),
    filePath: assertNonEmptyString(values.file, '--file'),
    enabled,
  });
}
