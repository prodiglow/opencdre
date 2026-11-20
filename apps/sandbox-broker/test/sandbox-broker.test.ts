import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import * as tar from 'tar-stream';
import { describe, expect, it, vi } from 'vitest';
import {
  InvalidBundleArchiveError,
  createSandboxBrokerApp,
  encodeDockerMuxFrame,
  executeSandboxContainer,
  extractSingleBundleFromArchive,
  normalizeWorkspaceTar,
  type DockerContainerLike,
  type DockerLike,
} from '../src/index.js';

async function buildTarBuffer(
  entries: Array<{
    name: string;
    type?:
      | 'file'
      | 'symlink'
      | 'link'
      | 'directory'
      | 'character-device'
      | 'block-device'
      | 'fifo';
    content?: string | Buffer;
    linkname?: string;
    uid?: number;
    gid?: number;
  }>,
): Promise<Buffer> {
  const pack = tar.pack();
  const chunks: Buffer[] = [];
  pack.on('data', (chunk: unknown) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  });

  for (const entry of entries) {
    const contentBuf =
      entry.content === undefined
        ? undefined
        : Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content, 'utf8');
    await new Promise<void>((resolve, reject) => {
      const entryHeader = {
        name: entry.name,
        type: entry.type ?? 'file',
        linkname: entry.linkname,
        uid: entry.uid ?? 0,
        gid: entry.gid ?? 0,
        size: (entry.type ?? 'file') === 'file' ? (contentBuf?.length ?? 0) : 0,
      };
      const doneCb = (err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      };
      if ((entry.type ?? 'file') === 'file') {
        pack.entry(entryHeader, contentBuf ?? Buffer.alloc(0), doneCb);
      } else {
        pack.entry(entryHeader, doneCb);
      }
    });
  }
  pack.finalize();
  await new Promise<void>((resolve) => pack.on('end', resolve));
  return Buffer.concat(chunks);
}

describe('@opencdre/sandbox-broker Security & Container Lifecycle', () => {
  it('normalizes workspace tar uid/gid to 1000:1000 and rejects path traversal', async () => {
    const rawTar = await buildTarBuffer([
      { name: 'src/app.ts', content: 'console.log(1);\n', uid: 0, gid: 0 },
      { name: '.git/HEAD', content: 'ref: refs/heads/main\n', uid: 501, gid: 20 },
    ]);

    const normalized = await normalizeWorkspaceTar(rawTar);
    const extract = tar.extract();
    const seen: Array<{ name: string; uid?: number; gid?: number }> = [];

    await new Promise<void>((resolve, reject) => {
      extract.on('entry', (header, stream, next) => {
        seen.push({ name: header.name, uid: header.uid, gid: header.gid });
        stream.resume();
        stream.on('end', next);
      });
      extract.on('finish', resolve);
      extract.on('error', reject);
      Readable.from(normalized).pipe(extract);
    });

    expect(seen).toEqual([
      { name: 'src/app.ts', uid: 1000, gid: 1000 },
      { name: '.git/HEAD', uid: 1000, gid: 1000 },
    ]);

    const traversalTar = await buildTarBuffer([{ name: '../../etc/passwd', content: 'root:x:0:0' }]);
    await expect(normalizeWorkspaceTar(traversalTar)).rejects.toThrow(InvalidBundleArchiveError);
  });

  it('rejects symlinks, hardlinks, multi-file archives, and traversal in getArchive', async () => {
    const symlinkTar = await buildTarBuffer([
      { name: '.opencdre-attempt.bundle', type: 'symlink', linkname: '/etc/shadow' },
    ]);
    await expect(extractSingleBundleFromArchive(Readable.from(symlinkTar))).rejects.toThrow(
      InvalidBundleArchiveError,
    );

    const multiFileTar = await buildTarBuffer([
      { name: '.opencdre-attempt.bundle', content: 'a' },
      { name: 'extra-file.txt', content: 'b' },
    ]);
    await expect(extractSingleBundleFromArchive(Readable.from(multiFileTar))).rejects.toThrow(
      InvalidBundleArchiveError,
    );

    const wrongNameTar = await buildTarBuffer([{ name: '../secret.txt', content: 'secret' }]);
    await expect(extractSingleBundleFromArchive(Readable.from(wrongNameTar))).rejects.toThrow(
      InvalidBundleArchiveError,
    );
  });

  it('streams SSE logs, pins security config ignoring hostile overrides, and always removes container in finally', async () => {
    let createdConfig: any;
    let putArchivePayload: Buffer | undefined;
    const removeMock = vi.fn(async () => {});

    const muxStream = new PassThrough();
    const bundleTar = await buildTarBuffer([
      { name: '.opencdre-attempt.bundle', content: 'BUNDLE_BYTES_OK' },
    ]);

    const fakeContainer: DockerContainerLike = {
      id: 'ctr-1',
      putArchive: vi.fn(async (buf: Buffer) => {
        putArchivePayload = buf;
      }),
      attach: vi.fn(async () => muxStream),
      start: vi.fn(async () => {
        muxStream.write(encodeDockerMuxFrame(1, Buffer.from('hello stdout\n')));
        muxStream.write(encodeDockerMuxFrame(2, Buffer.from('hello stderr\n')));
        muxStream.end();
      }),
      wait: vi.fn(async () => ({ StatusCode: 0 })),
      getArchive: vi.fn(async () => Readable.from(bundleTar)),
      remove: removeMock,
    };

    const dockerMock: DockerLike = {
      ping: async () => 'OK',
      createContainer: vi.fn(async (opts) => {
        createdConfig = opts;
        return fakeContainer;
      }),
      listContainers: vi.fn(async () => [
        { Id: 'old-1', Labels: { 'opencdre.managed': 'true', 'opencdre.task_id': 't1', 'opencdre.lease_epoch': '1' } },
        { Id: 'old-2', Labels: { 'opencdre.managed': 'true', 'opencdre.task_id': 't1', 'opencdre.lease_epoch': '2' } },
        { Id: 'cur-3', Labels: { 'opencdre.managed': 'true', 'opencdre.task_id': 't1', 'opencdre.lease_epoch': '3' } },
      ]),
      getContainer: vi.fn((id: string) => ({
        ...fakeContainer,
        id,
        remove: removeMock,
      })),
    };

    const app = createSandboxBrokerApp({
      secret: 'top-secret',
      docker: dockerMock,
    });

    const workspaceTar = await buildTarBuffer([{ name: 'README.md', content: '# hi\n', uid: 0, gid: 0 }]);

    const res = await app.request('/runs', {
      method: 'POST',
      headers: {
        authorization: 'Bearer top-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        taskId: 't1',
        attemptNo: 1,
        leaseEpoch: 1,
        baseSha: 'd'.repeat(40),
        taskToken: 'jwt-1',
        // Hostile override attempts that MUST be ignored by broker:
        image: 'evil/image:latest',
        networkMode: 'host',
        Env: ['GITHUB_TOKEN=leaked'],
        workspaceTarBase64: workspaceTar.toString('base64'),
      }),
    });

    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).toContain('hello stdout');
    expect(bodyText).toContain('hello stderr');
    expect(bodyText).toContain(Buffer.from('BUNDLE_BYTES_OK').toString('base64'));

    expect(createdConfig.Image).toBe('opencdre-sandbox:latest');
    expect(createdConfig.HostConfig.NetworkMode).toBe('opencdre-sandbox-egress');
    expect(createdConfig.Env.join('\n')).not.toContain('GITHUB_TOKEN');
    expect(putArchivePayload).toBeDefined();
    expect(removeMock).toHaveBeenCalledWith({ force: true, v: true });

    // Also verify symlink rejection in /runs still invokes container.remove({ force: true, v: true })
    removeMock.mockClear();
    const symlinkTar = await buildTarBuffer([
      { name: '.opencdre-attempt.bundle', type: 'symlink', linkname: '/etc/passwd' },
    ]);
    fakeContainer.getArchive = vi.fn(async () => Readable.from(symlinkTar));
    const muxStream2 = new PassThrough();
    fakeContainer.attach = vi.fn(async () => muxStream2);
    fakeContainer.start = vi.fn(async () => {
      muxStream2.end();
    });

    const symlinkRes = await app.request('/runs', {
      method: 'POST',
      headers: {
        authorization: 'Bearer top-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        taskId: 't1',
        attemptNo: 2,
        leaseEpoch: 1,
        baseSha: 'd'.repeat(40),
        taskToken: 'jwt-1',
      }),
    });
    const symlinkBody = await symlinkRes.text();
    expect(symlinkBody).toContain('event: error');
    expect(symlinkBody).toContain('REJECTED_NON_REGULAR_FILE');
    expect(removeMock).toHaveBeenCalledWith({ force: true, v: true });

    // Verify DELETE /containers?taskId=t1&maxLeaseEpoch=2 only removes epochs <= 2
    removeMock.mockClear();
    const deleteRes = await app.request('/containers?taskId=t1&maxLeaseEpoch=2', {
      method: 'DELETE',
      headers: { authorization: 'Bearer top-secret' },
    });
    expect(deleteRes.status).toBe(200);
    const deleteJson = (await deleteRes.json()) as { killedCount: number; containerIds: string[] };
    expect(deleteJson.killedCount).toBe(2);
    expect(deleteJson.containerIds).toEqual(['old-1', 'old-2']);
    expect(removeMock).toHaveBeenCalledTimes(2);
  });

  it('cleans up container on timeout and isolates broker package from DB/GitHub/crypto secrets', async () => {
    const pkgJson = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    const deps = Object.keys(pkgJson.dependencies ?? {});
    expect(deps).not.toContain('@opencdre/db');
    expect(deps).not.toContain('pg');
    expect(deps).not.toContain('@opencdre/crypto');
    expect(deps).not.toContain('@opencdre/github');

    const removeMock = vi.fn(async () => {});
    const neverEndingMux = new PassThrough();
    const slowContainer: DockerContainerLike = {
      id: 'ctr-timeout',
      putArchive: vi.fn(async () => {}),
      attach: vi.fn(async () => neverEndingMux),
      start: vi.fn(async () => {}),
      wait: vi.fn((): Promise<{ StatusCode?: number }> => new Promise(() => {})),
      getArchive: vi.fn(async () => Readable.from(Buffer.alloc(0))),
      remove: removeMock,
    };

    const app = createSandboxBrokerApp({
      secret: 'top-secret',
      docker: {
        ping: async () => 'OK',
        createContainer: vi.fn(async () => slowContainer),
        listContainers: vi.fn(async () => []),
        getContainer: vi.fn(() => slowContainer),
      },
    });

    const res = await app.request('/runs', {
      method: 'POST',
      headers: {
        authorization: 'Bearer top-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        taskId: 't-timeout',
        attemptNo: 1,
        leaseEpoch: 1,
        baseSha: 'e'.repeat(40),
        taskToken: 'jwt-timeout',
        timeoutMs: 30,
      }),
    });

    expect(res.status).toBe(200);
    const sseText = await res.text();
    expect(sseText).toContain('event: error');
    expect(sseText).toContain('timed out');
    expect(removeMock).toHaveBeenCalledWith({ force: true, v: true });
  });

  it('does not swallow InvalidBundleArchiveError when archive entry is named 404.txt', async () => {
    const removeMock = vi.fn(async () => {});
    const muxStream = new PassThrough();
    const evil404Tar = await buildTarBuffer([{ name: '404.txt', content: 'spoofed 404 entry' }]);

    const container: DockerContainerLike = {
      id: 'ctr-404-entry',
      putArchive: vi.fn(async () => {}),
      attach: vi.fn(async () => muxStream),
      start: vi.fn(async () => {
        muxStream.end();
      }),
      wait: vi.fn(async () => ({ StatusCode: 0 })),
      getArchive: vi.fn(async () => Readable.from(evil404Tar)),
      remove: removeMock,
    };

    await expect(
      executeSandboxContainer({
        docker: {
          ping: async () => 'OK',
          createContainer: vi.fn(async () => container),
          listContainers: vi.fn(async () => []),
          getContainer: vi.fn(() => container),
        },
        job: {
          taskId: 't-404',
          attemptNo: 1,
          leaseEpoch: 1,
          baseSha: 'a'.repeat(40),
          taskToken: 'jwt-404',
        },
      }),
    ).rejects.toThrow(InvalidBundleArchiveError);

    expect(removeMock).toHaveBeenCalledWith({ force: true, v: true });
  });

  it('handles stream error on destroy without unhandledRejection when container.start() fails', async () => {
    const removeMock = vi.fn(async () => {});
    const attachedStream = new PassThrough();
    const originalDestroy = attachedStream.destroy.bind(attachedStream);
    attachedStream.destroy = ((_err?: Error) => {
      return originalDestroy(new Error('stream aborted during cleanup'));
    }) as typeof attachedStream.destroy;

    const container: DockerContainerLike = {
      id: 'ctr-start-fail',
      putArchive: vi.fn(async () => {}),
      attach: vi.fn(async () => attachedStream),
      start: vi.fn(async () => {
        throw new Error('OCI runtime start failed');
      }),
      wait: vi.fn(async () => ({ StatusCode: 0 })),
      getArchive: vi.fn(async () => Readable.from(Buffer.alloc(0))),
      remove: removeMock,
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      await expect(
        executeSandboxContainer({
          docker: {
            ping: async () => 'OK',
            createContainer: vi.fn(async () => container),
            listContainers: vi.fn(async () => []),
            getContainer: vi.fn(() => container),
          },
          job: {
            taskId: 't-start-fail',
            attemptNo: 1,
            leaseEpoch: 1,
            baseSha: 'b'.repeat(40),
            taskToken: 'jwt-start-fail',
          },
        }),
      ).rejects.toThrow('OCI runtime start failed');

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toHaveLength(0);
      expect(removeMock).toHaveBeenCalledWith({ force: true, v: true });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('Important #3: allows intra-repo relative symlinks while rejecting escaping symlinks, hostile hardlinks, and exotic tar entries', async () => {
    // 1. Benign intra-repo relative symlink and intra-repo hardlink are ACCEPTED
    const benignSymlinkTar = await buildTarBuffer([
      { name: 'tsconfig.base.json', content: '{}\n' },
      { name: 'packages/app/tsconfig.json', type: 'symlink', linkname: '../../tsconfig.base.json' },
      { name: 'packages/app/tsconfig.hardlink.json', type: 'link', linkname: 'tsconfig.base.json' },
    ]);
    const normalized = await normalizeWorkspaceTar(benignSymlinkTar);
    expect(normalized.length).toBeGreaterThan(0);

    // 2. Escaping relative symlink is REJECTED (422 INVALID_WORKSPACE_TAR)
    const escapingSymlinkTar = await buildTarBuffer([
      { name: 'packages/app/leak', type: 'symlink', linkname: '../../../etc/passwd' },
    ]);
    await expect(normalizeWorkspaceTar(escapingSymlinkTar)).rejects.toMatchObject({
      statusCode: 422,
      code: 'INVALID_WORKSPACE_TAR',
    });

    // 3. Hostile hardlinks (relative traversal & absolute) are REJECTED (422 INVALID_WORKSPACE_TAR)
    const escapingHardlinkTar = await buildTarBuffer([
      { name: 'leak-hardlink', type: 'link', linkname: '../../../etc/passwd' },
    ]);
    await expect(normalizeWorkspaceTar(escapingHardlinkTar)).rejects.toMatchObject({
      statusCode: 422,
      code: 'INVALID_WORKSPACE_TAR',
    });

    const absHardlinkTar = await buildTarBuffer([
      { name: 'abs-hardlink', type: 'link', linkname: '/etc/passwd' },
    ]);
    await expect(normalizeWorkspaceTar(absHardlinkTar)).rejects.toMatchObject({
      statusCode: 422,
      code: 'INVALID_WORKSPACE_TAR',
    });

    // 4. Exotic entry types (character-device, fifo) are REJECTED (422 INVALID_WORKSPACE_TAR)
    const charDevTar = await buildTarBuffer([{ name: 'dev-null', type: 'character-device' }]);
    await expect(normalizeWorkspaceTar(charDevTar)).rejects.toMatchObject({
      statusCode: 422,
      code: 'INVALID_WORKSPACE_TAR',
    });

    const fifoTar = await buildTarBuffer([{ name: 'named-pipe', type: 'fifo' }]);
    await expect(normalizeWorkspaceTar(fifoTar)).rejects.toMatchObject({
      statusCode: 422,
      code: 'INVALID_WORKSPACE_TAR',
    });
  });
});
