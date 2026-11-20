import { PGlite, type Results } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import type { QueryConfig, QueryResultRow } from 'pg';
import { runMigrations } from './migrate.js';
import { createPools } from './pools.js';
import type { PoolClientLike, PoolLike, QueryResultLike } from './types.js';

export interface TestDbOptions {
  migrate?: boolean;
  appPoolMax?: number;
  adminUrl?: string;
  appUrl?: string;
  proxyUrl?: string;
}

export interface TestDb {
  mode: 'postgres' | 'pglite';
  adminPool: PoolLike;
  appPool: PoolLike;
  proxyPool: PoolLike;
  close(): Promise<void>;
}

class SerializedMutex {
  private tail: Promise<void> = Promise.resolve();

  acquire(): Promise<() => void> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waitFor = this.tail;
    this.tail = this.tail.then(
      () => gate,
      () => gate,
    );
    return waitFor.then(() => release);
  }
}

function normalizeResult<R extends QueryResultRow>(res: Results<R>): QueryResultLike<R> {
  return {
    rows: res.rows,
    rowCount: res.rowCount ?? res.affectedRows ?? res.rows.length,
    command: res.command,
  };
}

class PGlitePoolClient implements PoolClientLike {
  private released = false;
  private inTx = false;

  constructor(
    private readonly pglite: PGlite,
    private readonly role: string | null,
    private readonly releaseLock: () => void,
  ) {}

  async query<R extends QueryResultRow = any, I extends any[] = any[]>(
    queryTextOrConfig: string | QueryConfig<I>,
    values?: I,
  ): Promise<QueryResultLike<R>> {
    if (this.released) {
      throw new Error('PoolClient has already been released');
    }

    const text =
      typeof queryTextOrConfig === 'string' ? queryTextOrConfig : queryTextOrConfig.text;
    const params =
      values ?? (typeof queryTextOrConfig === 'string' ? undefined : queryTextOrConfig.values);

    const trimmed = text.trim();
    const isBegin = /^(BEGIN|START\s+TRANSACTION)\b/i.test(trimmed);
    const isEndTx = /^(COMMIT|END|ROLLBACK)\b/i.test(trimmed);

    if (isBegin) {
      this.inTx = true;
    }

    try {
      if (!params || params.length === 0) {
        if (params && params.length === 0 && /\$\d+/.test(text)) {
          const res = await this.pglite.query<R>(text, params);
          if (isEndTx) {
            this.inTx = false;
          }
          return normalizeResult(res);
        }

        const results = await this.pglite.exec(text);
        if (isEndTx) {
          this.inTx = false;
        }
        const last = results[results.length - 1] as Results<R> | undefined;
        return last ? normalizeResult(last) : { rows: [], rowCount: 0, command: '' };
      }

      const res = await this.pglite.query<R>(text, params);
      if (isEndTx) {
        this.inTx = false;
      }
      return normalizeResult(res);
    } catch (err) {
      if (isEndTx) {
        this.inTx = false;
      }
      throw err;
    }
  }

  release(): void {
    if (this.released) {
      return;
    }
    this.released = true;

    void (async () => {
      try {
        if (this.inTx) {
          await this.pglite.exec('ROLLBACK');
          this.inTx = false;
        }
        if (this.role) {
          await this.pglite.exec('RESET ROLE');
        }
      } catch {
        // Best-effort cleanup before returning backend to the serialized pool
      } finally {
        this.releaseLock();
      }
    })();
  }
}

class PGlitePoolAdapter implements PoolLike {
  private ended = false;

  constructor(
    private readonly pglite: PGlite,
    private readonly mutex: SerializedMutex,
    private readonly role: string | null,
  ) {}

  async connect(): Promise<PoolClientLike> {
    if (this.ended) {
      throw new Error('Cannot connect to a closed pool');
    }

    const releaseLock = await this.mutex.acquire();
    try {
      if (this.role) {
        await this.pglite.exec(`SET ROLE ${this.role}`);
      }
      return new PGlitePoolClient(this.pglite, this.role, releaseLock);
    } catch (err) {
      try {
        await this.pglite.exec('RESET ROLE');
      } catch {
        // Ignore cleanup failure
      }
      releaseLock();
      throw err;
    }
  }

  async query<R extends QueryResultRow = any, I extends any[] = any[]>(
    queryTextOrConfig: string | QueryConfig<I>,
    values?: I,
  ): Promise<QueryResultLike<R>> {
    const client = await this.connect();
    try {
      return await client.query<R, I>(queryTextOrConfig, values);
    } finally {
      client.release();
    }
  }

  async end(): Promise<void> {
    this.ended = true;
  }
}

/**
 * Creates an isolated test database backed by real PostgreSQL (`pg.Pool`) when
 * `OPENCDRE_TEST_ADMIN_URL`, `OPENCDRE_TEST_APP_URL`, and `OPENCDRE_TEST_PROXY_URL`
 * are configured, or an in-process PGlite instance (with pgvector + serialized role pools).
 */
export async function createTestDb(options: TestDbOptions = {}): Promise<TestDb> {
  const adminUrl = options.adminUrl ?? process.env['OPENCDRE_TEST_ADMIN_URL'];
  const appUrl = options.appUrl ?? process.env['OPENCDRE_TEST_APP_URL'];
  const proxyUrl = options.proxyUrl ?? process.env['OPENCDRE_TEST_PROXY_URL'];

  if (adminUrl || appUrl || proxyUrl) {
    if (!adminUrl || !appUrl || !proxyUrl) {
      throw new Error(
        'External Postgres test mode requires all three URLs: OPENCDRE_TEST_ADMIN_URL, OPENCDRE_TEST_APP_URL, and OPENCDRE_TEST_PROXY_URL',
      );
    }

    const { adminPool } = createPools({ adminUrl });
    const { appPool } = createPools({ appUrl, max: options.appPoolMax });
    const { proxyPool } = createPools({ proxyUrl });

    if (!adminPool || !appPool || !proxyPool) {
      throw new Error('Failed to initialize external test Postgres pools');
    }

    if (options.migrate) {
      await runMigrations(adminPool);
    }

    return {
      mode: 'postgres',
      adminPool,
      appPool,
      proxyPool,
      async close() {
        await Promise.all([adminPool.end(), appPool.end(), proxyPool.end()]);
      },
    };
  }

  const pglite = new PGlite({ extensions: { vector } });
  const mutex = new SerializedMutex();

  const adminPool = new PGlitePoolAdapter(pglite, mutex, null);
  const appPool = new PGlitePoolAdapter(pglite, mutex, 'opencdre_app');
  const proxyPool = new PGlitePoolAdapter(pglite, mutex, 'opencdre_proxy');

  if (options.migrate) {
    await runMigrations(adminPool);
  }

  return {
    mode: 'pglite',
    adminPool,
    appPool,
    proxyPool,
    async close() {
      const releaseLock = await mutex.acquire();
      try {
        await pglite.close();
      } finally {
        releaseLock();
      }
    },
  };
}
