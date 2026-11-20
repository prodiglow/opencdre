import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { listMemories, proposeMemory } from '@opencdre/brain';
import { decryptSecret } from '@opencdre/crypto';
import { resolveChannelContext } from '@opencdre/db';
import { createTestDb, type TestDb } from '@opencdre/db/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { runAdminCli, nodeApprove, nodeMintToken, type AdminCliDeps } from '../src/index.js';

function makeKeyring() {
  const activeKeyId = 'vault-k1';
  const keyring: Record<string, string> = {
    [activeKeyId]: randomBytes(32).toString('base64'),
  };
  return { activeKeyId, keyring };
}

function makeCaptureStream() {
  let text = '';
  return {
    stream: {
      write(chunk: string) {
        text += chunk;
        return true;
      },
    },
    getText: () => text,
  };
}

describe('@opencdre/admin-cli', () => {
  const activeDbs: TestDb[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeDbs.length > 0) {
      await activeDbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  function makeDeps(
    db: TestDb,
    overrides: Partial<AdminCliDeps> = {},
  ): { deps: AdminCliDeps; getStdout: () => string; getStderr: () => string } {
    const out = makeCaptureStream();
    const err = makeCaptureStream();
    const { activeKeyId, keyring } = makeKeyring();
    return {
      deps: {
        adminPool: db.adminPool,
        appPool: db.appPool,
        vaultMasterKeyring: keyring,
        activeKeyId,
        stdout: out.stream,
        stderr: err.stream,
        env: {},
        ...overrides,
      },
      getStdout: out.getText,
      getStderr: err.getText,
    };
  }

  it('enforces strict package boundary with zero runtime imports from service apps', async () => {
    const pkgRaw = await readFile(new URL('../package.json', import.meta.url), 'utf8');
    const pkg = JSON.parse(pkgRaw) as {
      name: string;
      bin?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    expect(pkg.name).toBe('@opencdre/admin-cli');
    expect(pkg.bin?.['opencdre-admin']).toBeDefined();

    const allDeps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
    };
    const depNames = Object.keys(allDeps);

    for (const forbidden of [
      '@opencdre/token-proxy',
      '@opencdre/control-plane',
      '@opencdre/sandbox-broker',
      '@opencdre/worker',
      '@opencdre/orchestrator',
      '@opencdre/channels',
      '@opencdre/github',
      '@opencdre/sandbox',
      'hono',
      'pg-boss',
    ]) {
      expect(depNames).not.toContain(forbidden);
    }

    expect(depNames).toEqual(
      expect.arrayContaining([
        '@opencdre/db',
        '@opencdre/protocol',
        '@opencdre/crypto',
        '@opencdre/brain',
      ]),
    );
  });

  it('bootstraps org, squad, user binding, and channel binding with contractor isolation', async () => {
    const db = await createTestDb({ migrate: true });
    activeDbs.push(db);
    const { deps } = makeDeps(db);

    const org = (await runAdminCli(['org', 'init', '--name', 'Acme Corp', '--slug', 'acme'], deps)) as {
      id: string;
      name: string;
      slug: string | null;
    };
    expect(org.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(org.name).toBe('Acme Corp');
    expect(org.slug).toBe('acme');

    const squad = (await runAdminCli(
      ['squad', 'create', '--org', org.id, '--name', 'Web Engineering'],
      deps,
    )) as { id: string; orgId: string; name: string };
    expect(squad.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(squad.orgId).toBe(org.id);

    const approver = (await runAdminCli(
      [
        'user',
        'bind',
        '--squad',
        squad.id,
        '--email',
        'approver@acme.dev',
        '--provider',
        'google_chat',
        '--external-id',
        'users/approver-1',
        '--tier',
        'internal',
        '--role',
        'approver',
      ],
      deps,
    )) as { userId: string; accessTier: string; role: string };
    expect(approver.accessTier).toBe('internal');
    expect(approver.role).toBe('approver');

    const contractor = (await runAdminCli(
      [
        'user',
        'bind',
        '--squad',
        squad.id,
        '--email',
        'contractor@acme.dev',
        '--provider',
        'google_chat',
        '--external-id',
        'users/contractor-1',
        '--tier',
        'contractor',
        '--role',
        'member',
      ],
      deps,
    )) as { userId: string; accessTier: string; role: string };
    expect(contractor.accessTier).toBe('contractor');
    expect(contractor.role).toBe('member');

    const binding = (await runAdminCli(
      [
        'channel',
        'bind',
        '--squad',
        squad.id,
        '--provider',
        'google_chat',
        '--channel-id',
        'spaces/internal-room',
        '--max-visibility',
        'internal',
      ],
      deps,
    )) as { channelId: string; maxVisibility: string };
    expect(binding.channelId).toBe('spaces/internal-room');
    expect(binding.maxVisibility).toBe('internal');

    // Contractor in an internal room is still strictly capped to contractor_safe by resolve_channel_context
    const resolvedContractor = await resolveChannelContext(db.appPool, {
      provider: 'google_chat',
      externalChannelId: 'spaces/internal-room',
      externalUserId: 'users/contractor-1',
    });
    expect(resolvedContractor).toMatchObject({
      orgId: org.id,
      squadId: squad.id,
      userId: contractor.userId,
      accessTier: 'contractor',
      role: 'member',
      maxVisibility: 'contractor_safe',
    });

    const resolvedApprover = await resolveChannelContext(db.appPool, {
      provider: 'google_chat',
      externalChannelId: 'spaces/internal-room',
      externalUserId: 'users/approver-1',
    });
    expect(resolvedApprover).toMatchObject({
      orgId: org.id,
      squadId: squad.id,
      userId: approver.userId,
      accessTier: 'internal',
      role: 'approver',
      maxVisibility: 'internal',
    });
  });

  it('refuses bare --api-key, ingests keys strictly via env/stdin without echoing, and encrypts with matching AAD', async () => {
    const db = await createTestDb({ migrate: true });
    activeDbs.push(db);
    const { activeKeyId, keyring } = makeKeyring();
    const secretEnvKey = 'sk-or-secret-env-998877';
    const secretStdinKey = 'sk-openai-secret-stdin-112233';

    const { deps, getStdout, getStderr } = makeDeps(db, {
      vaultMasterKeyring: keyring,
      activeKeyId,
      env: {
        OPENROUTER_KEY: secretEnvKey,
      },
      stdin: Readable.from([`${secretStdinKey}\n`]),
    });

    const org = (await runAdminCli(['org', 'init', '--name', 'Vault Org'], deps)) as { id: string };

    // 1. Refuse bare --api-key and --api-key=...
    await expect(
      runAdminCli(
        [
          'key',
          'add',
          '--org',
          org.id,
          '--provider',
          'openrouter',
          '--tier',
          'balanced',
          '--api-key',
          'sk-leaked-on-argv',
        ],
        deps,
      ),
    ).rejects.toThrow(/--api-key-stdin|--api-key-env/i);

    await expect(
      runAdminCli(
        [
          'key',
          'add',
          '--org',
          org.id,
          '--provider',
          'openrouter',
          '--tier',
          'balanced',
          '--api-key=sk-leaked-equals',
        ],
        deps,
      ),
    ).rejects.toThrow(/--api-key-stdin|--api-key-env/i);

    // 2. Refuse missing source and both sources combined
    await expect(
      runAdminCli(
        ['key', 'add', '--org', org.id, '--provider', 'openrouter', '--tier', 'balanced'],
        deps,
      ),
    ).rejects.toThrow(/--api-key-stdin|--api-key-env/i);

    await expect(
      runAdminCli(
        [
          'key',
          'add',
          '--org',
          org.id,
          '--provider',
          'openrouter',
          '--tier',
          'balanced',
          '--api-key-stdin',
          '--api-key-env',
          'OPENROUTER_KEY',
        ],
        deps,
      ),
    ).rejects.toThrow(/mutually exclusive|either/i);

    // 3. Add via --api-key-env
    const envResult = (await runAdminCli(
      [
        'key',
        'add',
        '--org',
        org.id,
        '--provider',
        'openrouter',
        '--tier',
        'balanced',
        '--base-url',
        'http://127.0.0.1:4999/v1',
        '--api-key-env',
        'OPENROUTER_KEY',
      ],
      deps,
    )) as Record<string, unknown>;

    expect(envResult['provider']).toBe('openrouter');
    expect(envResult['tier']).toBe('balanced');
    expect(JSON.stringify(envResult)).not.toContain(secretEnvKey);

    // 4. Add via --api-key-stdin
    const stdinResult = (await runAdminCli(
      [
        'key',
        'add',
        '--org',
        org.id,
        '--provider',
        'openai',
        '--tier',
        'embeddings',
        '--model',
        'text-embedding-3-small',
        '--api-key-stdin',
      ],
      deps,
    )) as Record<string, unknown>;

    expect(stdinResult['provider']).toBe('openai');
    expect(stdinResult['tier']).toBe('embeddings');
    expect(JSON.stringify(stdinResult)).not.toContain(secretStdinKey);

    // Neither stdout nor stderr ever contains plaintext API keys
    expect(getStdout()).not.toContain(secretEnvKey);
    expect(getStdout()).not.toContain(secretStdinKey);
    expect(getStderr()).not.toContain(secretEnvKey);
    expect(getStderr()).not.toContain(secretStdinKey);

    // Verify encrypted rows in provider_keys match apps/token-proxy AAD format `${orgId}:${provider}:${keyId}`
    const rows = await db.proxyPool.query<{
      org_id: string;
      provider: string;
      tier: string;
      model: string | null;
      base_url: string | null;
      key_id: string;
      ciphertext: string;
      iv: string;
      tag: string;
      aad: string;
    }>(
      `SELECT org_id, provider, tier, model, base_url, key_id, ciphertext, iv, tag, aad
       FROM provider_keys
       WHERE org_id = $1
       ORDER BY provider ASC`,
      [org.id],
    );

    expect(rows.rows).toHaveLength(2);
    const openaiRow = rows.rows.find((r) => r.provider === 'openai')!;
    const openrouterRow = rows.rows.find((r) => r.provider === 'openrouter')!;

    expect(openrouterRow.aad).toBe(`${org.id}:openrouter:${activeKeyId}`);
    expect(openrouterRow.base_url).toBe('http://127.0.0.1:4999/v1');
    expect(
      decryptSecret(keyring, `${org.id}:openrouter:${openrouterRow.key_id}`, {
        keyId: openrouterRow.key_id,
        ciphertext: openrouterRow.ciphertext,
        iv: openrouterRow.iv,
        tag: openrouterRow.tag,
      }),
    ).toBe(secretEnvKey);

    expect(openaiRow.aad).toBe(`${org.id}:openai:${activeKeyId}`);
    expect(openaiRow.model).toBe('text-embedding-3-small');
    expect(
      decryptSecret(keyring, `${org.id}:openai:${openaiRow.key_id}`, {
        keyId: openaiRow.key_id,
        ciphertext: openaiRow.ciphertext,
        iv: openaiRow.iv,
        tag: openaiRow.tag,
      }),
    ).toBe(secretStdinKey);
  });

  it('normalizes uppercase --org UUID to lowercase so AAD matches Postgres org_id in token-proxy', async () => {
    const db = await createTestDb({ migrate: true });
    activeDbs.push(db);
    const { activeKeyId, keyring } = makeKeyring();
    const upperKeySecret = 'sk-ant-uppercase-uuid-test-7744';
    const { deps } = makeDeps(db, {
      vaultMasterKeyring: keyring,
      activeKeyId,
      env: { ANTHROPIC_UPPER_KEY: upperKeySecret },
    });

    const org = (await runAdminCli(['org', 'init', '--name', 'Upper UUID Org'], deps)) as {
      id: string;
    };
    const upperOrgId = org.id.toUpperCase();
    expect(upperOrgId).not.toBe(org.id);

    const upperResult = (await runAdminCli(
      [
        'key',
        'add',
        '--org',
        upperOrgId,
        '--provider',
        'anthropic',
        '--tier',
        'frontier',
        '--api-key-env',
        'ANTHROPIC_UPPER_KEY',
      ],
      deps,
    )) as { orgId: string; aad: string };

    expect(upperResult.orgId).toBe(org.id.toLowerCase());
    expect(upperResult.aad).toBe(`${org.id.toLowerCase()}:anthropic:${activeKeyId}`);

    const antRowRes = await db.proxyPool.query<{
      org_id: string;
      provider: string;
      key_id: string;
      ciphertext: string;
      iv: string;
      tag: string;
      aad: string;
    }>(
      `SELECT org_id, provider, key_id, ciphertext, iv, tag, aad
       FROM provider_keys
       WHERE org_id = $1 AND provider = 'anthropic'`,
      [org.id],
    );
    const antRow = antRowRes.rows[0]!;
    // Exact AAD construction from apps/token-proxy/src/router.ts: `${row.org_id}:${row.provider}:${row.key_id}`
    expect(antRow.org_id).toBe(org.id.toLowerCase());
    expect(antRow.aad).toBe(`${antRow.org_id}:${antRow.provider}:${antRow.key_id}`);
    expect(
      decryptSecret(keyring, `${antRow.org_id}:${antRow.provider}:${antRow.key_id}`, {
        keyId: antRow.key_id,
        ciphertext: antRow.ciphertext,
        iv: antRow.iv,
        tag: antRow.tag,
      }),
    ).toBe(upperKeySecret);
  });

  it('validates skill.yaml strictly against skill-manifest schema before registering', async () => {
    const db = await createTestDb({ migrate: true });
    activeDbs.push(db);
    const { deps } = makeDeps(db);

    const tmpDir = await mkdtemp(path.join(tmpdir(), 'opencdre-cli-skill-'));
    tempDirs.push(tmpDir);

    const org = (await runAdminCli(['org', 'init', '--name', 'Skill Org'], deps)) as { id: string };

    const invalidPath = path.join(tmpDir, 'invalid-skill.yaml');
    await writeFile(
      invalidPath,
      [
        'schema_version: "1.0"',
        'name: web-dev',
        'version: "1.0.0"',
        'description: Missing required fields and extra key',
        'unexpected_field: true',
      ].join('\n'),
      'utf8',
    );

    await expect(
      runAdminCli(['skill', 'register', '--org', org.id, '--file', invalidPath], deps),
    ).rejects.toThrow(/skill-manifest|required|additional/i);

    const countAfterInvalid = await db.adminPool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM skills WHERE org_id = $1',
      [org.id],
    );
    expect(countAfterInvalid.rows[0]?.count).toBe('0');

    const validPath = path.join(tmpDir, 'web-dev.yaml');
    await writeFile(
      validPath,
      [
        'schema_version: "1.0"',
        'name: web-dev',
        'version: "1.0.0"',
        'description: Mode B coding skill',
        'runner_type: coding_cli',
        'default_model_tier: balanced',
        'allowed_models:',
        '  - balanced',
        '  - gpt-4o',
        'max_budget_micro_usd: 2000000',
        'timeout_seconds: 900',
        'allow_workflow_edits: false',
        'verification_gates:',
        '  - pnpm test',
        '  - pnpm typecheck',
        'preferred_cli: claude',
        'max_attempts: 2',
      ].join('\n'),
      'utf8',
    );

    const registered = (await runAdminCli(
      ['skill', 'register', '--org', org.id, '--file', validPath],
      deps,
    )) as { id: string; name: string; version: string; enabled: boolean };

    expect(registered.name).toBe('web-dev');
    expect(registered.version).toBe('1.0.0');
    expect(registered.enabled).toBe(true);

    const skillRow = await db.adminPool.query<{
      name: string;
      version: string;
      manifest_json: { allow_workflow_edits: boolean; verification_gates: string[] };
    }>('SELECT name, version, manifest_json FROM skills WHERE org_id = $1 AND name = $2', [
      org.id,
      'web-dev',
    ]);
    expect(skillRow.rows[0]?.manifest_json.allow_workflow_edits).toBe(false);
    expect(skillRow.rows[0]?.manifest_json.verification_gates).toEqual([
      'pnpm test',
      'pnpm typecheck',
    ]);
  });

  it('lists, confirms, and rejects memories via @opencdre/brain enforcing approver role and RLS', async () => {
    const db = await createTestDb({ migrate: true });
    activeDbs.push(db);
    const { deps } = makeDeps(db);

    const org = (await runAdminCli(['org', 'init', '--name', 'Memory Org'], deps)) as { id: string };
    const squad = (await runAdminCli(
      ['squad', 'create', '--org', org.id, '--name', 'Brand Squad'],
      deps,
    )) as { id: string };

    const approver = (await runAdminCli(
      [
        'user',
        'bind',
        '--squad',
        squad.id,
        '--email',
        'lead@mem.dev',
        '--provider',
        'google_chat',
        '--external-id',
        'users/lead',
        '--tier',
        'internal',
        '--role',
        'approver',
      ],
      deps,
    )) as { userId: string };

    const member = (await runAdminCli(
      [
        'user',
        'bind',
        '--squad',
        squad.id,
        '--email',
        'dev@mem.dev',
        '--provider',
        'google_chat',
        '--external-id',
        'users/dev',
        '--tier',
        'contractor',
        '--role',
        'member',
      ],
      deps,
    )) as { userId: string };

    const proposedInternal = await proposeMemory(
      db.appPool,
      { orgId: org.id, squadId: squad.id, maxVisibility: 'internal' },
      {
        scope: 'squad',
        visibility: 'internal',
        kind: 'architecture_fact',
        content: 'Internal staging URL https://staging.internal',
        createdByUserId: approver.userId,
      },
    );

    const proposedSafe = await proposeMemory(
      db.appPool,
      { orgId: org.id, squadId: squad.id, maxVisibility: 'contractor_safe' },
      {
        scope: 'squad',
        visibility: 'contractor_safe',
        kind: 'brand_rule',
        content: 'Use emerald-600 primary CTA',
        createdByUserId: member.userId,
      },
    );

    const proposedToReject = await proposeMemory(
      db.appPool,
      { orgId: org.id, squadId: squad.id, maxVisibility: 'contractor_safe' },
      {
        scope: 'squad',
        visibility: 'contractor_safe',
        kind: 'fact',
        content: 'Unverified temporary note',
        createdByUserId: member.userId,
      },
    );

    // Non-approver cannot confirm
    await expect(
      runAdminCli(
        [
          'memory',
          'confirm',
          '--org',
          org.id,
          '--squad',
          squad.id,
          '--id',
          proposedSafe.id,
          '--approver',
          member.userId,
        ],
        deps,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Approver confirms both via email and userId
    const confirmedSafe = (await runAdminCli(
      [
        'memory',
        'confirm',
        '--org',
        org.id,
        '--id',
        proposedSafe.id,
        '--approver',
        'lead@mem.dev',
      ],
      deps,
    )) as { status: string; trustLevel: string };
    expect(confirmedSafe.status).toBe('active');
    expect(confirmedSafe.trustLevel).toBe('human_confirmed');

    await runAdminCli(
      [
        'memory',
        'confirm',
        '--org',
        org.id,
        '--squad',
        squad.id,
        '--id',
        proposedInternal.id,
        '--approver',
        approver.userId,
      ],
      deps,
    );

    const rejected = (await runAdminCli(
      [
        'memory',
        'reject',
        '--org',
        org.id,
        '--squad',
        squad.id,
        '--id',
        proposedToReject.id,
        '--approver',
        approver.userId,
      ],
      deps,
    )) as { status: string };
    expect(rejected.status).toBe('rejected');

    const contractorListed = (await runAdminCli(
      [
        'memory',
        'list',
        '--org',
        org.id,
        '--squad',
        squad.id,
        '--status',
        'active',
        '--max-visibility',
        'contractor_safe',
      ],
      deps,
    )) as Array<{ id: string }>;
    expect(contractorListed.map((m) => m.id)).toEqual([proposedSafe.id]);

    const internalListed = await listMemories(
      db.appPool,
      { orgId: org.id, squadId: squad.id, maxVisibility: 'internal' },
      { status: 'active' },
    );
    expect(internalListed).toHaveLength(2);
  });

  it('mints single-use 10m hashed runner enrollment tokens and approves/revokes nodes', async () => {
    const db = await createTestDb({ migrate: true });
    activeDbs.push(db);
    const { deps } = makeDeps(db);

    const org = (await runAdminCli(['org', 'init', '--name', 'Node Org'], deps)) as { id: string };
    const squad = (await runAdminCli(
      ['squad', 'create', '--org', org.id, '--name', 'Runner Squad'],
      deps,
    )) as { id: string };
    const owner = (await runAdminCli(
      [
        'user',
        'bind',
        '--squad',
        squad.id,
        '--email',
        'fte@node.dev',
        '--provider',
        'google_chat',
        '--external-id',
        'users/fte-node',
        '--tier',
        'internal',
        '--role',
        'admin',
      ],
      deps,
    )) as { userId: string };

    const beforeMs = Date.now();
    const minted = (await runAdminCli(
      [
        'node',
        'mint-token',
        '--org',
        org.id,
        '--owner',
        owner.userId,
        '--squads',
        squad.id,
        '--trust-tier',
        'fte_device',
      ],
      deps,
    )) as {
      token: string;
      tokenHash: string;
      expiresAt: string;
      trustTier: string;
      allowedSquadIds: string[];
    };

    expect(minted.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const expectedHash = createHash('sha256').update(minted.token, 'utf8').digest('hex');
    expect(minted.tokenHash).toBe(expectedHash);
    expect(minted.trustTier).toBe('fte_device');
    expect(minted.allowedSquadIds).toEqual([squad.id]);

    // DB stores ONLY token_hash (never plaintext token), expiring in ~10 minutes
    const tokenRows = await db.adminPool.query<{
      token_hash: string;
      expires_at: Date | string;
      consumed_at: Date | string | null;
      trust_tier: string;
    }>('SELECT token_hash, expires_at, consumed_at, trust_tier FROM runner_enrollment_tokens WHERE org_id = $1', [
      org.id,
    ]);
    expect(tokenRows.rows).toHaveLength(1);
    expect(tokenRows.rows[0]!.token_hash).toBe(expectedHash);
    expect(tokenRows.rows[0]!.token_hash).not.toBe(minted.token);
    expect(tokenRows.rows[0]!.consumed_at).toBeNull();

    const expiresMs = new Date(tokenRows.rows[0]!.expires_at).getTime();
    const deltaMs = expiresMs - beforeMs;
    expect(deltaMs).toBeGreaterThanOrEqual(9 * 60 * 1000);
    expect(deltaMs).toBeLessThanOrEqual(11 * 60 * 1000);

    // Seed a pending runner_nodes row (Phase 1B enrollment) and test approve + revoke
    const nodeId = `node-${randomUUID().slice(0, 8)}`;
    await db.adminPool.query(
      `INSERT INTO runner_nodes (node_id, org_id, owner_user_id, trust_tier, allowed_squad_ids, capabilities, auth_mode)
       VALUES ($1, $2, $3, 'fte_device', $4::uuid[], ARRAY['claude'], 'local_quota')`,
      [nodeId, org.id, owner.userId, [squad.id]],
    );

    const approved = (await runAdminCli(
      ['node', 'approve', '--org', org.id, '--node', nodeId],
      deps,
    )) as { nodeId: string; approvedAt: string | null; revokedAt: string | null };
    expect(approved.nodeId).toBe(nodeId);
    expect(approved.approvedAt).toBeTruthy();
    expect(approved.revokedAt).toBeNull();

    const revoked = (await runAdminCli(
      ['node', 'revoke', '--org', org.id, '--node', nodeId],
      deps,
    )) as { nodeId: string; revokedAt: string | null };
    expect(revoked.nodeId).toBe(nodeId);
    expect(revoked.revokedAt).toBeTruthy();
  });

  it('Important #8: nodeApprove rejects cross-org squads and nodeMintToken dedupes duplicate squad UUIDs', async () => {
    const db = await createTestDb({ migrate: true });
    activeDbs.push(db);
    const { deps } = makeDeps(db);

    const orgA = (await runAdminCli(['org', 'init', '--name', 'Org A'], deps)) as { id: string };
    const orgB = (await runAdminCli(['org', 'init', '--name', 'Org B'], deps)) as { id: string };
    const squadA = (await runAdminCli(
      ['squad', 'create', '--org', orgA.id, '--name', 'Squad A'],
      deps,
    )) as { id: string };
    const squadB = (await runAdminCli(
      ['squad', 'create', '--org', orgB.id, '--name', 'Squad B'],
      deps,
    )) as { id: string };

    const ownerA = (await runAdminCli(
      [
        'user',
        'bind',
        '--squad',
        squadA.id,
        '--email',
        'owner@orga.dev',
        '--provider',
        'google_chat',
        '--external-id',
        'users/owner-a',
        '--tier',
        'internal',
        '--role',
        'admin',
      ],
      deps,
    )) as { userId: string };

    // Programmatic duplicate squad UUIDs (including uppercase variant) must dedupe & succeed
    const minted = await nodeMintToken(deps, {
      orgId: orgA.id,
      owner: ownerA.userId,
      allowedSquadIds: [squadA.id, squadA.id.toUpperCase()],
      trustTier: 'fte_device',
    });
    expect(minted.allowedSquadIds).toEqual([squadA.id]);

    const nodeId = `node-${randomUUID().slice(0, 8)}`;
    await db.adminPool.query(
      `INSERT INTO runner_nodes (node_id, org_id, owner_user_id, trust_tier, allowed_squad_ids, capabilities, auth_mode)
       VALUES ($1, $2, $3, 'fte_device', $4::uuid[], ARRAY['claude'], 'local_quota')`,
      [nodeId, orgA.id, ownerA.userId, [squadA.id]],
    );

    // nodeApprove must reject squad belonging to orgB
    await expect(
      nodeApprove(deps, {
        orgId: orgA.id,
        node: nodeId,
        allowedSquadIds: [squadA.id, squadB.id],
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('Important #9: db migrate runs migrations idempotently via runAdminCli', async () => {
    const db = await createTestDb({ migrate: false });
    activeDbs.push(db);
    const { deps } = makeDeps(db);

    const first = (await runAdminCli(['db', 'migrate'], deps)) as {
      applied: string[];
      appliedCount: number;
    };
    expect(first.appliedCount).toBeGreaterThanOrEqual(4);
    expect(first.applied).toContain('001_identity_rls.sql');
    expect(first.applied).toContain('004_token_proxy_ledger.sql');

    const second = (await runAdminCli(['db', 'migrate'], deps)) as {
      applied: string[];
      appliedCount: number;
    };
    expect(second).toEqual({ applied: [], appliedCount: 0 });
  });
});
