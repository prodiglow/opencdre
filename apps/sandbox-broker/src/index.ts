import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import Dockerode from 'dockerode';
import { createDockerodeAdapter } from './docker-exec.js';
import { createSandboxBrokerApp } from './server.js';

export {
  BUNDLE_ARCHIVE_ENTRY_NAME,
  BUNDLE_CONTAINER_PATH,
  DEFAULT_MAX_BUNDLE_BYTES,
  DEFAULT_RUN_TIMEOUT_MS,
  InvalidBundleArchiveError,
  createDockerodeAdapter,
  encodeDockerMuxFrame,
  executeSandboxContainer,
  extractSingleBundleFromArchive,
  normalizeWorkspaceTar,
  reapManagedContainers,
  type DockerContainerLike,
  type DockerContainerSummary,
  type DockerLike,
  type ExecuteSandboxContainerOptions,
  type ExecuteSandboxContainerResult,
} from './docker-exec.js';

export {
  createSandboxBrokerApp,
  verifyBearerSecret,
  type SandboxBrokerAppOptions,
} from './server.js';

function createDockerClientFromEnv(): Dockerode {
  const dockerHost = process.env['DOCKER_HOST']?.trim();
  if (!dockerHost || dockerHost.startsWith('unix://')) {
    const socketPath = dockerHost
      ? dockerHost.replace(/^unix:\/\//, '')
      : '/var/run/docker.sock';
    return new Dockerode({ socketPath });
  }

  if (dockerHost.startsWith('tcp://') || dockerHost.startsWith('http://')) {
    const parsed = new URL(dockerHost.replace(/^tcp:\/\//, 'http://'));
    return new Dockerode({
      protocol: 'http',
      host: parsed.hostname,
      port: parsed.port ? Number.parseInt(parsed.port, 10) : 2375,
    });
  }

  return new Dockerode({ socketPath: dockerHost });
}

function isMainEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) {
    return false;
  }
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function startStandaloneServer(): Promise<void> {
  const port = Number.parseInt(process.env['PORT'] ?? '8090', 10);
  const secret = process.env['SANDBOX_BROKER_SECRET'];
  if (!secret || secret.trim().length === 0) {
    throw new Error('SANDBOX_BROKER_SECRET environment variable is required');
  }

  const docker = createDockerodeAdapter(createDockerClientFromEnv());
  const app = createSandboxBrokerApp({
    secret,
    docker,
    sandboxImage: process.env['SANDBOX_IMAGE'] || undefined,
    sandboxNetwork: process.env['SANDBOX_NETWORK'] || undefined,
    tokenProxyUrl: process.env['TOKEN_PROXY_URL'] || undefined,
    egressProxyUrl: process.env['EGRESS_PROXY_URL'] || undefined,
  });

  const server = serve({
    fetch: app.fetch,
    port: Number.isFinite(port) ? port : 8090,
  });

  const shutdown = () => {
    server.close(() => {
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (isMainEntrypoint()) {
  void startStandaloneServer().catch((err) => {
    console.error('[sandbox-broker] fatal startup error:', err);
    process.exit(1);
  });
}
