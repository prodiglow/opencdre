import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimExpiredTaskLeases,
  createPools,
  createTestDb as createTestDbFromIndex,
  resolveChannelContext,
  runMigrations,
  withScopedContext,
  type PoolClientLike,
  type PoolLike,
  type SqlQueryable,
} from '../src/index.js';
import { createTestDb, type TestDb } from '../src/test-db.js';

describe('@opencdre/db RLS, pooled empty-GUC, migrations & role isolation', () => {
  const activeDbs: TestDb[] = [];

  async function setupDb(options?: { migrate?: boolean; appPoolMax?: number }): Promise<TestDb> {
    const db = await createTestDb({
      migrate: options?.migrate ?? false,
      appPoolMax: options?.appPoolMax,
    });
    activeDbs.push(db);
    return db;
  }

  afterEach(async () => {
    while (activeDbs.length > 0) {
      const db = activeDbs.pop();
      if (db) {
        await db.close();
      }
    }
  });

  it('test_migrations_idempotent_under_concurrent_advisory_lock', async () => {
    const db = await setupDb({ migrate: false });

    const [first, second] = await Promise.all([
      runMigrations(db.adminPool),
      runMigrations(db.adminPool),
    ]);

    const appliedTotal = [...first, ...second];
    expect(appliedTotal).toEqual([
      '001_identity_rls.sql',
      '002_memory_pgvector.sql',
      '003_skills_tasks_leases.sql',
      '004_token_proxy_ledger.sql',
    ]);

    const recorded = await db.adminPool.query<{ filename: string; checksum: string }>(
      'SELECT filename, checksum FROM schema_migrations ORDER BY filename ASC',
    );
    expect(recorded.rows).toHaveLength(4);
    expect(recorded.rows.map((r) => r.filename)).toEqual([
      '001_identity_rls.sql',
      '002_memory_pgvector.sql',
      '003_skills_tasks_leases.sql',
      '004_token_proxy_ledger.sql',
    ]);
    for (const row of recorded.rows) {
      expect(row.checksum).toMatch(/^[0-9a-f]{64}$/);
    }

    const third = await runMigrations(db.adminPool);
    expect(third).toEqual([]);
  });

  it('test_contractor_safe_context_hides_internal_memories_and_other_squads', async () => {
    const db = await setupDb({ migrate: true });

    const orgId = randomUUID();
    const squadA = randomUUID();
    const squadB = randomUUID();

    await db.adminPool.query('INSERT INTO orgs (id, name) VALUES ($1, $2)', [orgId, 'Acme Corp']);
    await db.adminPool.query('INSERT INTO squads (id, org_id, name) VALUES ($1, $2, $3), ($4, $2, $5)', [
      squadA,
      orgId,
      'Squad A',
      squadB,
      'Squad B',
    ]);

    const internalMemId = randomUUID();
    const contractorSafeMemId = randomUUID();
    const squadBMemId = randomUUID();

    await db.adminPool.query(
      `INSERT INTO memories (id, org_id, squad_id, scope, visibility, trust_level, status, kind, content)
       VALUES
         ($1, $4, $5, 'squad', 'internal', 'human_confirmed', 'active', 'decision', 'Internal secret roadmap'),
         ($2, $4, $5, 'squad', 'contractor_safe', 'human_confirmed', 'active', 'decision', 'Public API style guide'),
         ($3, $4, $6, 'squad', 'contractor_safe', 'human_confirmed', 'active', 'decision', 'Squad B private spec')`,
      [internalMemId, contractorSafeMemId, squadBMemId, orgId, squadA, squadB],
    );

    const contractorView = await withScopedContext(
      db.appPool,
      { orgId, squadId: squadA, maxVisibility: 'contractor_safe' },
      async (client) => {
        const res = await client.query<{ id: string; visibility: string; content: string }>(
          'SELECT id, visibility, content FROM memories ORDER BY id',
        );
        return res.rows;
      },
    );

    expect(contractorView).toEqual([
      {
        id: contractorSafeMemId,
        visibility: 'contractor_safe',
        content: 'Public API style guide',
      },
    ]);

    const squadBView = await withScopedContext(
      db.appPool,
      { orgId, squadId: squadB, maxVisibility: 'internal' },
      async (client) => {
        const res = await client.query<{ id: string }>('SELECT id FROM memories');
        return res.rows;
      },
    );

    expect(squadBView.map((r) => r.id)).toEqual([squadBMemId]);

    // Also verify Squad B sees 0 Squad A rows when Squad B has no memories of its own
    await db.adminPool.query('DELETE FROM memories WHERE id = $1', [squadBMemId]);
    const squadBEmpty = await withScopedContext(
      db.appPool,
      { orgId, squadId: squadB, maxVisibility: 'internal' },
      async (client) => {
        const res = await client.query<{ id: string }>('SELECT id FROM memories');
        return res.rows;
      },
    );
    expect(squadBEmpty).toEqual([]);

    // WITH CHECK blocks inserting an internal memory inside contractor_safe context
    await expect(
      withScopedContext(
        db.appPool,
        { orgId, squadId: squadA, maxVisibility: 'contractor_safe' },
        async (client) => {
          await client.query(
            `INSERT INTO memories (org_id, squad_id, scope, visibility, trust_level, status, kind, content)
             VALUES ($1, $2, 'squad', 'internal', 'human_confirmed', 'active', 'decision', 'Bypass attempt')`,
            [orgId, squadA],
          );
        },
      ),
    ).rejects.toThrow();
  });

  it('test_pooled_connection_reuse_without_org_id_or_squad_id_returns_zero_rows_not_22P02', async () => {
    const db = await setupDb({ migrate: true, appPoolMax: 1 });

    const orgId = randomUUID();
    const squadA = randomUUID();
    const squadMemId = randomUUID();
    const orgMemId = randomUUID();

    await db.adminPool.query('INSERT INTO orgs (id, name) VALUES ($1, $2)', [orgId, 'Pool Reuse Org']);
    await db.adminPool.query('INSERT INTO squads (id, org_id, name) VALUES ($1, $2, $3)', [
      squadA,
      orgId,
      'Alpha',
    ]);
    await db.adminPool.query(
      `INSERT INTO memories (id, org_id, squad_id, scope, visibility, trust_level, status, kind, content)
       VALUES
         ($1, $3, $4, 'squad', 'contractor_safe', 'human_confirmed', 'active', 'fact', 'Squad memory'),
         ($2, $3, NULL, 'org', 'contractor_safe', 'human_confirmed', 'active', 'fact', 'Org-wide memory')`,
      [squadMemId, orgMemId, orgId, squadA],
    );

    // 1. Prime the single pooled connection with SET LOCAL app.org_id / app.squad_id
    const scopedRows = await withScopedContext(
      db.appPool,
      { orgId, squadId: squadA, maxVisibility: 'internal' },
      async (client) => {
        const res = await client.query<{ id: string }>('SELECT id FROM memories ORDER BY id');
        return res.rows;
      },
    );
    expect(scopedRows).toHaveLength(2);

    // 2. Reuse the SAME pooled connection without scoping (GUCs are now '')
    const gucAfterCommit = await db.appPool.query<{ org_guc: string | null; squad_guc: string | null }>(
      `SELECT current_setting('app.org_id', true) AS org_guc, current_setting('app.squad_id', true) AS squad_guc`,
    );
    expect(gucAfterCommit.rows[0]?.org_guc).toBe('');
    expect(gucAfterCommit.rows[0]?.squad_guc).toBe('');

    const unscopedRes = await db.appPool.query<{ id: string }>('SELECT id FROM memories');
    expect(unscopedRes.rows).toEqual([]);

    // 3. Run org-scoped withScopedContext with squadId: undefined -> returns org memory, 0 squad memories, no 22P02
    const orgScopedRows = await withScopedContext(
      db.appPool,
      { orgId, squadId: undefined, maxVisibility: 'internal' },
      async (client) => {
        const res = await client.query<{ id: string; scope: string }>('SELECT id, scope FROM memories');
        return res.rows;
      },
    );
    expect(orgScopedRows).toEqual([{ id: orgMemId, scope: 'org' }]);
  });

  it('test_resolve_channel_context_works_pre_tenant_and_blocks_revoked_users', async () => {
    const db = await setupDb({ migrate: true });

    const orgId = randomUUID();
    const squadId = randomUUID();
    const contractorUserId = randomUUID();
    const fteUserId = randomUUID();

    await db.adminPool.query('INSERT INTO orgs (id, name) VALUES ($1, $2)', [orgId, 'Channel Org']);
    await db.adminPool.query('INSERT INTO squads (id, org_id, name) VALUES ($1, $2, $3)', [
      squadId,
      orgId,
      'Core Delivery',
    ]);
    await db.adminPool.query('INSERT INTO users (id, org_id, email, display_name) VALUES ($1, $2, $3, $4), ($5, $2, $6, $7)', [
      contractorUserId,
      orgId,
      'contractor@example.com',
      'Contractor User',
      fteUserId,
      'fte@example.com',
      'FTE User',
    ]);
    await db.adminPool.query(
      `INSERT INTO external_identities (org_id, user_id, provider, external_id)
       VALUES ($1, $2, 'google_chat', 'users/contractor-1'), ($1, $3, 'google_chat', 'users/fte-1')`,
      [orgId, contractorUserId, fteUserId],
    );
    await db.adminPool.query(
      `INSERT INTO squad_memberships (org_id, squad_id, user_id, access_tier, role)
       VALUES ($1, $2, $3, 'contractor', 'member'), ($1, $2, $4, 'internal', 'approver')`,
      [orgId, squadId, contractorUserId, fteUserId],
    );
    await db.adminPool.query(
      `INSERT INTO channel_bindings (org_id, squad_id, provider, external_channel_id, max_visibility)
       VALUES ($1, $2, 'google_chat', 'spaces/internal-room', 'internal')`,
      [orgId, squadId],
    );

    // Pre-tenant resolution without setting app.org_id:
    // Contractor in an 'internal' room is strictly capped to 'contractor_safe'
    const contractorCtx = await resolveChannelContext(db.appPool, {
      provider: 'google_chat',
      externalChannelId: 'spaces/internal-room',
      externalUserId: 'users/contractor-1',
    });
    expect(contractorCtx).toEqual({
      orgId,
      squadId,
      userId: contractorUserId,
      accessTier: 'contractor',
      role: 'member',
      maxVisibility: 'contractor_safe',
    });

    // FTE in 1:1 DM (unbound DM space) resolves via external_identities + active membership
    const dmCtx = await resolveChannelContext(db.appPool, {
      provider: 'google_chat',
      externalChannelId: 'spaces/dm-fte-1',
      externalUserId: 'users/fte-1',
      isDm: true,
    });
    expect(dmCtx).toEqual({
      orgId,
      squadId,
      userId: fteUserId,
      accessTier: 'internal',
      role: 'approver',
      maxVisibility: 'internal',
    });

    // Contractor in 1:1 DM is STILL capped to 'contractor_safe'
    const contractorDmCtx = await resolveChannelContext(db.appPool, {
      provider: 'google_chat',
      externalChannelId: 'spaces/dm-contractor-1',
      externalUserId: 'users/contractor-1',
      isDm: true,
    });
    expect(contractorDmCtx?.maxVisibility).toBe('contractor_safe');

    // Revoking membership immediately returns null for both bound space and DM
    await db.adminPool.query(
      'UPDATE squad_memberships SET revoked_at = now() WHERE squad_id = $1 AND user_id = $2',
      [squadId, contractorUserId],
    );

    expect(
      await resolveChannelContext(db.appPool, {
        provider: 'google_chat',
        externalChannelId: 'spaces/internal-room',
        externalUserId: 'users/contractor-1',
      }),
    ).toBeNull();
    expect(
      await resolveChannelContext(db.appPool, {
        provider: 'google_chat',
        externalChannelId: 'spaces/dm-contractor-1',
        externalUserId: 'users/contractor-1',
        isDm: true,
      }),
    ).toBeNull();
  });

  it('test_role_isolation_between_app_and_proxy', async () => {
    const db = await setupDb({ migrate: true });

    // opencdre_app CANNOT query token-proxy ledger tables
    await expect(db.appPool.query('SELECT * FROM provider_keys')).rejects.toThrow(/permission denied/i);
    await expect(db.appPool.query('SELECT * FROM budgets')).rejects.toThrow(/permission denied/i);

    // opencdre_app CAN create tables in schema pgboss, NOT in schema public
    await db.appPool.query('CREATE TABLE pgboss.test_queue_probe (id INT PRIMARY KEY)');
    await expect(
      db.appPool.query('CREATE TABLE public.should_fail_probe (id INT PRIMARY KEY)'),
    ).rejects.toThrow(/permission denied/i);

    // opencdre_proxy CANNOT query app tables or invoke app SECURITY DEFINER functions
    await expect(db.proxyPool.query('SELECT * FROM memories')).rejects.toThrow(/permission denied/i);
    await expect(db.proxyPool.query('SELECT * FROM tasks')).rejects.toThrow(/permission denied/i);
    await expect(db.proxyPool.query('SELECT * FROM orgs')).rejects.toThrow(/permission denied/i);
    await expect(
      db.proxyPool.query("SELECT * FROM resolve_channel_context('google_chat', 'spaces/x', 'users/y', false)"),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      db.proxyPool.query('SELECT * FROM claim_expired_task_leases()'),
    ).rejects.toThrow(/permission denied/i);

    // opencdre_proxy CAN operate on its 5 plain SQL ledger tables
    const orgId = randomUUID();
    await db.proxyPool.query(
      `INSERT INTO budgets (budget_key, org_id, max_budget_micro_usd, spent_micro_usd, reserved_micro_usd)
       VALUES ('task:probe-1', $1, 500000, 0, 0)`,
      [orgId],
    );
    const budgetRes = await db.proxyPool.query<{ budget_key: string }>(
      'SELECT budget_key FROM budgets WHERE budget_key = $1',
      ['task:probe-1'],
    );
    expect(budgetRes.rows).toEqual([{ budget_key: 'task:probe-1' }]);
  });

  it('test_claim_expired_task_leases_expires_attempts_and_bumps_epoch', async () => {
    const db = await setupDb({ migrate: true });

    const orgId = randomUUID();
    const squadId = randomUUID();
    const expiredTaskId = randomUUID();
    const activeTaskId = randomUUID();

    await db.adminPool.query('INSERT INTO orgs (id, name) VALUES ($1, $2)', [orgId, 'Lease Org']);
    await db.adminPool.query('INSERT INTO squads (id, org_id, name) VALUES ($1, $2, $3)', [
      squadId,
      orgId,
      'Lease Squad',
    ]);
    await db.adminPool.query(
      `INSERT INTO tasks (id, org_id, squad_id, skill_name, prompt, status, current_lease_epoch, max_budget_micro_usd)
       VALUES
         ($1, $3, $4, 'web-dev', 'Fix navbar', 'running', 1, 1000000),
         ($2, $3, $4, 'web-dev', 'Update footer', 'running', 1, 1000000)`,
      [expiredTaskId, activeTaskId, orgId, squadId],
    );
    await db.adminPool.query(
      `INSERT INTO task_attempts (org_id, squad_id, task_id, attempt_no, status, lease_epoch, lease_expires_at)
       VALUES
         ($1, $2, $3, 1, 'running', 1, now() - interval '5 minutes'),
         ($1, $2, $4, 1, 'running', 1, now() + interval '10 minutes')`,
      [orgId, squadId, expiredTaskId, activeTaskId],
    );

    const claims = await claimExpiredTaskLeases(db.appPool);
    expect(claims).toEqual([
      {
        orgId,
        squadId,
        taskId: expiredTaskId,
        expiredAttemptNo: 1,
        expiredLeaseEpoch: 1,
        nextLeaseEpoch: 2,
      },
    ]);

    const checkTask = await db.adminPool.query<{ current_lease_epoch: number }>(
      'SELECT current_lease_epoch FROM tasks WHERE id = $1',
      [expiredTaskId],
    );
    expect(checkTask.rows[0]?.current_lease_epoch).toBe(2);

    const checkAttempt = await db.adminPool.query<{ status: string }>(
      'SELECT status FROM task_attempts WHERE task_id = $1 AND attempt_no = 1',
      [expiredTaskId],
    );
    expect(checkAttempt.rows[0]?.status).toBe('expired');
  });

  it('test_claim_expired_task_leases_ignores_stale_epoch_attempts_without_partial_split', async () => {
    const db = await setupDb({ migrate: true });

    const orgId = randomUUID();
    const squadId = randomUUID();
    const staleTaskId = randomUUID();
    const matchingTaskId = randomUUID();

    await db.adminPool.query('INSERT INTO orgs (id, name) VALUES ($1, $2)', [orgId, 'Stale Epoch Org']);
    await db.adminPool.query('INSERT INTO squads (id, org_id, name) VALUES ($1, $2, $3)', [
      squadId,
      orgId,
      'Stale Epoch Squad',
    ]);
    await db.adminPool.query(
      `INSERT INTO tasks (id, org_id, squad_id, skill_name, prompt, status, current_lease_epoch, max_budget_micro_usd)
       VALUES
         ($1, $3, $4, 'web-dev', 'Already advanced epoch', 'running', 2, 1000000),
         ($2, $3, $4, 'web-dev', 'Matching expired epoch', 'running', 1, 1000000)`,
      [staleTaskId, matchingTaskId, orgId, squadId],
    );
    await db.adminPool.query(
      `INSERT INTO task_attempts (org_id, squad_id, task_id, attempt_no, status, lease_epoch, lease_expires_at)
       VALUES
         ($1, $2, $3, 1, 'running', 1, now() - interval '5 minutes'),
         ($1, $2, $4, 1, 'running', 1, now() - interval '5 minutes')`,
      [orgId, squadId, staleTaskId, matchingTaskId],
    );

    const claims = await claimExpiredTaskLeases(db.appPool);
    expect(claims).toEqual([
      {
        orgId,
        squadId,
        taskId: matchingTaskId,
        expiredAttemptNo: 1,
        expiredLeaseEpoch: 1,
        nextLeaseEpoch: 2,
      },
    ]);

    const staleTaskRow = await db.adminPool.query<{ current_lease_epoch: number }>(
      'SELECT current_lease_epoch FROM tasks WHERE id = $1',
      [staleTaskId],
    );
    expect(staleTaskRow.rows[0]?.current_lease_epoch).toBe(2);

    const staleAttemptRow = await db.adminPool.query<{ status: string }>(
      'SELECT status FROM task_attempts WHERE task_id = $1 AND attempt_no = 1',
      [staleTaskId],
    );
    expect(staleAttemptRow.rows[0]?.status).toBe('running');
  });

  it('destroys pooled client via release(true) when ROLLBACK or advisory unlock fails', async () => {
    const orgId = randomUUID();

    // 1. withScopedContext: ROLLBACK throws -> release(true) is called and original error propagates
    const failingRollbackRelease = vi.fn();
    const failingRollbackClient: PoolClientLike = {
      async query(queryTextOrConfig) {
        const text = typeof queryTextOrConfig === 'string' ? queryTextOrConfig : queryTextOrConfig.text;
        if (text === 'ROLLBACK') {
          throw new Error('rollback transport error');
        }
        return { rows: [], rowCount: 0, command: '' };
      },
      release: failingRollbackRelease,
    };
    const scopedPoolFailRollback: PoolLike = {
      async connect() {
        return failingRollbackClient;
      },
      async query() {
        return { rows: [], rowCount: 0, command: '' };
      },
      async end() {},
    };

    await expect(
      withScopedContext(scopedPoolFailRollback, { orgId, maxVisibility: 'internal' }, async () => {
        throw new Error('callback failure');
      }),
    ).rejects.toThrow('callback failure');
    expect(failingRollbackRelease).toHaveBeenCalledTimes(1);
    expect(failingRollbackRelease).toHaveBeenCalledWith(true);

    // 2. withScopedContext: ROLLBACK succeeds -> clean release() without true
    const cleanRollbackRelease = vi.fn();
    const cleanRollbackClient: PoolClientLike = {
      async query() {
        return { rows: [], rowCount: 0, command: '' };
      },
      release: cleanRollbackRelease,
    };
    const scopedPoolCleanRollback: PoolLike = {
      async connect() {
        return cleanRollbackClient;
      },
      async query() {
        return { rows: [], rowCount: 0, command: '' };
      },
      async end() {},
    };

    await expect(
      withScopedContext(scopedPoolCleanRollback, { orgId, maxVisibility: 'internal' }, async () => {
        throw new Error('callback failure');
      }),
    ).rejects.toThrow('callback failure');
    expect(cleanRollbackRelease).toHaveBeenCalledTimes(1);
    expect(cleanRollbackRelease).toHaveBeenCalledWith();

    // 3. runMigrations: ROLLBACK throws and advisory unlock throws -> release(true)
    const tempDir = await mkdtemp(path.join(tmpdir(), 'opencdre-mig-fail-'));
    try {
      await writeFile(path.join(tempDir, '001_fail.sql'), 'CREATE TABLE dummy_fail (id INT);\n', 'utf8');

      const migRollbackRelease = vi.fn();
      const migRollbackClient: PoolClientLike = {
        async query(queryTextOrConfig) {
          const text = typeof queryTextOrConfig === 'string' ? queryTextOrConfig : queryTextOrConfig.text;
          if (text.includes('CREATE TABLE dummy_fail')) {
            throw new Error('migration sql failure');
          }
          if (text === 'ROLLBACK') {
            throw new Error('rollback failed');
          }
          return { rows: [], rowCount: 0, command: '' };
        },
        release: migRollbackRelease,
      };
      const migPoolFailRollback: PoolLike = {
        async connect() {
          return migRollbackClient;
        },
        async query() {
          return { rows: [], rowCount: 0, command: '' };
        },
        async end() {},
      };

      await expect(runMigrations(migPoolFailRollback, tempDir)).rejects.toThrow('migration sql failure');
      expect(migRollbackRelease).toHaveBeenCalledTimes(1);
      expect(migRollbackRelease).toHaveBeenCalledWith(true);

      const migUnlockRelease = vi.fn();
      const migUnlockClient: PoolClientLike = {
        async query(queryTextOrConfig) {
          const text = typeof queryTextOrConfig === 'string' ? queryTextOrConfig : queryTextOrConfig.text;
          if (text.includes('pg_advisory_unlock')) {
            throw new Error('unlock failed');
          }
          return { rows: [], rowCount: 0, command: '' };
        },
        release: migUnlockRelease,
      };
      const migPoolFailUnlock: PoolLike = {
        async connect() {
          return migUnlockClient;
        },
        async query() {
          return { rows: [], rowCount: 0, command: '' };
        },
        async end() {},
      };

      await expect(runMigrations(migPoolFailUnlock, tempDir)).resolves.toEqual(['001_fail.sql']);
      expect(migUnlockRelease).toHaveBeenCalledTimes(1);
      expect(migUnlockRelease).toHaveBeenCalledWith(true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('supports createPools optional URL config, PoolLike assignability, and index createTestDb export', async () => {
    const emptyPools = createPools({});
    expect(emptyPools).toEqual({});

    const configuredPools = createPools({
      adminUrl: 'postgres://opencdre:pw@127.0.0.1:5432/opencdre',
      appUrl: 'postgres://opencdre_app:pw@127.0.0.1:5432/opencdre',
      proxyUrl: 'postgres://opencdre_proxy:pw@127.0.0.1:5432/opencdre',
      max: 1,
    });
    expect(configuredPools.adminPool).toBeDefined();
    expect(configuredPools.appPool).toBeDefined();
    expect(configuredPools.proxyPool).toBeDefined();

    // Compile-time check: real pg.Pool satisfies PoolLike & SqlQueryable
    const adminPoolLike: PoolLike | undefined = configuredPools.adminPool;
    const appPoolQueryable: SqlQueryable | undefined = configuredPools.appPool;
    expect(adminPoolLike).toBe(configuredPools.adminPool);
    expect(appPoolQueryable).toBe(configuredPools.appPool);

    await Promise.all([
      configuredPools.adminPool?.end(),
      configuredPools.appPool?.end(),
      configuredPools.proxyPool?.end(),
    ]);

    const db = await createTestDbFromIndex({ migrate: true });
    activeDbs.push(db);
    expect(db.mode).toBe('pglite');
  });
});
