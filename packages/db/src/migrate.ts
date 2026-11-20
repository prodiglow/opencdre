import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PoolLike } from './types.js';

const MIGRATION_ADVISORY_LOCK_ID = 849201742;

const DEFAULT_MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../migrations',
);

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Applies pending `.sql` migrations atomically under a PostgreSQL session advisory lock,
 * recording filename and SHA-256 checksum in `schema_migrations`.
 */
export async function runMigrations(
  adminPool: PoolLike,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<string[]> {
  const files = (await readdir(migrationsDir))
    .filter((file) => file.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  const client = await adminPool.connect();
  const applied: string[] = [];
  let lockHeld = false;
  let destroyConnection = false;

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_ID]);
    lockHeld = true;

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const existingResult = await client.query<{ filename: string; checksum: string }>(
      'SELECT filename, checksum FROM schema_migrations',
    );
    const existingChecksums = new Map<string, string>(
      existingResult.rows.map((row) => [row.filename, row.checksum]),
    );

    for (const filename of files) {
      const fullPath = path.join(migrationsDir, filename);
      const sql = await readFile(fullPath, 'utf8');
      const checksum = sha256Hex(sql);

      const recordedChecksum = existingChecksums.get(filename);
      if (recordedChecksum !== undefined) {
        if (recordedChecksum !== checksum) {
          throw new Error(
            `Migration checksum mismatch for "${filename}": recorded ${recordedChecksum}, found ${checksum}`,
          );
        }
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
          [filename, checksum],
        );
        await client.query('COMMIT');
        applied.push(filename);
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          destroyConnection = true;
        }
        throw err;
      }
    }

    return applied;
  } finally {
    if (lockHeld) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_ID]);
      } catch {
        destroyConnection = true;
      }
    }
    if (destroyConnection) {
      client.release(true);
    } else {
      client.release();
    }
  }
}
