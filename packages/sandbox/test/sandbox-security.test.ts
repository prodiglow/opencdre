import { gunzipSync } from 'node:zlib';
import type { PutObjectCommand } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import { createSandboxBrokerApp } from '../../../apps/sandbox-broker/src/index.js';
import {
  buildSandboxContainerConfig,
  createSandboxBrokerClient,
  killExpiredContainers,
  runSandboxedWebDev,
  uploadCompressedRunLog,
  type S3ClientLike,
} from '../src/index.js';

describe('@opencdre/sandbox Security & Log Store', () => {
  it('test_container_spec_hard_isolation_tmpfs_and_zero_github_or_db_secrets', async () => {
    const prevEnv = {
      DATABASE_URL: process.env['DATABASE_URL'],
      VAULT_MASTER_KEYRING: process.env['VAULT_MASTER_KEYRING'],
      GITHUB_TOKEN: process.env['GITHUB_TOKEN'],
      GITHUB_APP_PRIVATE_KEY_PEM: process.env['GITHUB_APP_PRIVATE_KEY_PEM'],
      TASK_TOKEN_PRIVATE_KEY_PEM: process.env['TASK_TOKEN_PRIVATE_KEY_PEM'],
    };

    process.env['DATABASE_URL'] = 'postgres://opencdre_app:secret@postgres:5432/opencdre';
    process.env['VAULT_MASTER_KEYRING'] = '{"k1":"super-secret-master-key"}';
    process.env['GITHUB_TOKEN'] = 'ghp_super_secret_write_token';
    process.env['GITHUB_APP_PRIVATE_KEY_PEM'] = '-----BEGIN RSA PRIVATE KEY-----\nSECRET';
    process.env['TASK_TOKEN_PRIVATE_KEY_PEM'] = '-----BEGIN PRIVATE KEY-----\nSECRET';

    try {
      const spec = buildSandboxContainerConfig({
        taskId: 'task-123',
        attemptNo: 1,
        leaseEpoch: 3,
        baseSha: 'a'.repeat(40),
        taskToken: 'ed25519-scoped-task-token',
        tokenProxyUrl: 'http://token-proxy:8080',
        egressProxyUrl: 'http://egress-proxy:3128',
      });

      expect(spec.Image).toBe('opencdre-sandbox:latest');
      expect(spec.User).toBe('1000:1000');
      expect(spec.HostConfig.ReadonlyRootfs).toBe(true);
      expect(spec.HostConfig.CapDrop).toContain('ALL');
      expect(spec.HostConfig.SecurityOpt).toContain('no-new-privileges:true');
      expect(spec.HostConfig.NetworkMode).toBe('opencdre-sandbox-egress');
      expect(spec.HostConfig.Memory).toBeGreaterThan(0);
      expect(spec.HostConfig.MemorySwap).toBe(spec.HostConfig.Memory);
      expect(spec.HostConfig.NanoCpus).toBeGreaterThan(0);
      expect(spec.HostConfig.PidsLimit).toBeGreaterThan(0);
      expect(spec.HostConfig.AutoRemove).toBe(false);

      expect(spec.Labels['opencdre.managed']).toBe('true');
      expect(spec.Labels['opencdre.task_id']).toBe('task-123');
      expect(spec.Labels['opencdre.lease_epoch']).toBe('3');

      expect(spec.HostConfig.Tmpfs['/tmp']).toMatch(/^rw,noexec,nosuid,nodev,uid=1000,gid=1000/);
      expect(spec.HostConfig.Tmpfs['/home/sandbox']).toMatch(
        /^rw,noexec,nosuid,nodev,uid=1000,gid=1000/,
      );
      expect(spec.HostConfig.Tmpfs['/workspace']).toBeUndefined();
      expect(spec.Volumes).toEqual({ '/workspace': {} });

      expect(spec.Env).toEqual([
        'HOME=/home/sandbox',
        'TOKEN_PROXY_URL=http://token-proxy:8080',
        'OPENCDRE_TASK_TOKEN=ed25519-scoped-task-token',
        'HTTP_PROXY=http://egress-proxy:3128',
        'HTTPS_PROXY=http://egress-proxy:3128',
        'NO_PROXY=token-proxy,localhost,127.0.0.1',
        'no_proxy=token-proxy,localhost,127.0.0.1',
        `BASE_SHA=${'a'.repeat(40)}`,
      ]);

      const joinedEnv = spec.Env.join('\n');
      expect(joinedEnv).not.toContain('GITHUB_TOKEN');
      expect(joinedEnv).not.toContain('DATABASE_URL');
      expect(joinedEnv).not.toContain('VAULT_MASTER_KEYRING');
      expect(joinedEnv).not.toContain('ghp_super_secret_write_token');
      expect(joinedEnv).not.toContain('super-secret-master-key');
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }

    // Also verify apps/sandbox-broker rejects missing/wrong/different-length Bearer auth via timingSafeEqual
    const brokerSecret = 'broker-secret-value-0123456789';
    const brokerApp = createSandboxBrokerApp({
      secret: brokerSecret,
      docker: {
        ping: async () => 'OK',
        createContainer: vi.fn(),
        listContainers: vi.fn(async () => []),
        getContainer: vi.fn(),
      } as any,
    });

    const healthRes = await brokerApp.request('/healthz');
    expect(healthRes.status).toBe(200);

    const noAuthRuns = await brokerApp.request('/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(noAuthRuns.status).toBe(401);

    const wrongLenRuns = await brokerApp.request('/runs', {
      method: 'POST',
      headers: {
        authorization: 'Bearer short',
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(wrongLenRuns.status).toBe(401);

    const wrongSameLenReap = await brokerApp.request('/containers?taskId=t1&maxLeaseEpoch=1', {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${'x'.repeat(brokerSecret.length)}`,
      },
    });
    expect(wrongSameLenReap.status).toBe(401);

    const validReap = await brokerApp.request('/containers?taskId=t1&maxLeaseEpoch=1', {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${brokerSecret}`,
      },
    });
    expect(validReap.status).toBe(200);
  });

  it('test_log_store_gzips_to_s3', async () => {
    const sentCommands: PutObjectCommand[] = [];
    const s3Mock: S3ClientLike = {
      async send(command: PutObjectCommand) {
        sentCommands.push(command);
        return {};
      },
    };

    const result = await uploadCompressedRunLog(s3Mock, {
      bucket: 'opencdre-artifacts',
      key: 'logs/org1/task1/attempt-1.log.gz',
      lines: ['[stdout] running tests', '[stderr] warning: none', '[stdout] all green'],
    });

    expect(result.logKey).toBe('logs/org1/task1/attempt-1.log.gz');
    expect(sentCommands).toHaveLength(1);
    const input = sentCommands[0]!.input;
    expect(input.Bucket).toBe('opencdre-artifacts');
    expect(input.Key).toBe('logs/org1/task1/attempt-1.log.gz');
    expect(input.ContentEncoding).toBe('gzip');
    expect(Buffer.isBuffer(input.Body)).toBe(true);

    const decompressed = gunzipSync(input.Body as Buffer).toString('utf8');
    expect(decompressed).toBe(
      '[stdout] running tests\n[stderr] warning: none\n[stdout] all green\n',
    );
  });

  it('test_run_sandboxed_web_dev_and_kill_expired_containers_via_broker', async () => {
    const sentCommands: PutObjectCommand[] = [];
    const s3Mock: S3ClientLike = {
      async send(command: PutObjectCommand) {
        sentCommands.push(command);
        return {};
      },
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      if (parsed.pathname === '/runs') {
        const sse = [
          'event: log',
          'data: {"stream":"stdout","chunk":"building...\\n"}',
          '',
          'event: log',
          'data: {"stream":"stderr","chunk":"lint ok\\n"}',
          '',
          'event: result',
          `data: ${JSON.stringify({
            exitCode: 0,
            bundleBase64: Buffer.from('FAKE_BUNDLE_BYTES').toString('base64'),
          })}`,
          '',
          '',
        ].join('\n');
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (parsed.pathname === '/containers' && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ killedCount: 2, containerIds: ['c1', 'c2'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const broker = createSandboxBrokerClient({
      baseUrl: 'http://sandbox-broker:8090',
      secret: 'secret-token',
      fetchImpl: mockFetch,
    });

    const runResult = await runSandboxedWebDev(broker, s3Mock, {
      orgId: 'org1',
      taskId: 'task1',
      attemptNo: 1,
      leaseEpoch: 1,
      baseSha: 'c'.repeat(40),
      taskToken: 'task-jwt',
      logBucket: 'opencdre-artifacts',
    });

    expect(runResult.exitCode).toBe(0);
    expect(runResult.logKey).toBe('logs/org1/task1/attempt-1.log.gz');
    expect(runResult.bundleBytes.toString('utf8')).toBe('FAKE_BUNDLE_BYTES');
    expect(sentCommands).toHaveLength(1);
    expect(gunzipSync(sentCommands[0]!.input.Body as Buffer).toString('utf8')).toContain(
      'building...',
    );

    const killed = await killExpiredContainers(broker, 'task1', 1);
    expect(killed).toBe(2);
  });
});
