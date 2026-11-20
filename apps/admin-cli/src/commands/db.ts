import { runMigrations } from '@opencdre/db';
import { AdminCliUsageError, type AdminCliDeps } from '../context.js';

export interface DbMigrateResult {
  applied: string[];
  appliedCount: number;
}

/**
 * Applies pending PostgreSQL schema migrations idempotently (`opencdre-admin db migrate`).
 */
export async function dbMigrate(deps: AdminCliDeps): Promise<DbMigrateResult> {
  const applied = await runMigrations(deps.adminPool);
  return {
    applied,
    appliedCount: applied.length,
  };
}

export async function handleDbCommand(
  subcommand: string | undefined,
  argv: string[],
  deps: AdminCliDeps,
): Promise<DbMigrateResult> {
  if (subcommand !== 'migrate') {
    throw new AdminCliUsageError(
      `Unknown db subcommand "${subcommand ?? ''}". Usage: opencdre-admin db migrate`,
    );
  }
  if (argv.length > 0) {
    throw new AdminCliUsageError(`Unexpected arguments for "db migrate": ${argv.join(' ')}`);
  }
  return await dbMigrate(deps);
}
