export const SANDBOX_IMAGE = 'opencdre-sandbox:latest';
export const SANDBOX_NETWORK = 'opencdre-sandbox-egress';
export const SANDBOX_HOME = '/home/sandbox';
export const SANDBOX_USER = '1000:1000';
export const DEFAULT_TOKEN_PROXY_URL = 'http://token-proxy:8080';
export const DEFAULT_EGRESS_PROXY_URL = 'http://egress-proxy:3128';
export const DEFAULT_NO_PROXY = 'token-proxy,localhost,127.0.0.1';
export const DEFAULT_SANDBOX_MEMORY_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_SANDBOX_NANO_CPUS = 2_000_000_000;
export const DEFAULT_SANDBOX_PIDS_LIMIT = 256;

export interface SandboxJobInput {
  taskId: string;
  attemptNo: number;
  leaseEpoch: number;
  orgId?: string;
  baseSha: string;
  taskToken: string;
  tokenProxyUrl?: string;
  egressProxyUrl?: string;
  cmd?: string[];
  workspaceTar?: Buffer;
  logBucket?: string;
  logKey?: string;
  memoryBytes?: number;
  nanoCpus?: number;
  pidsLimit?: number;
  timeoutMs?: number;
  preferredCli?: 'claude' | 'codex' | 'opencode';
  prompt?: string;
  verificationCommands?: string[];
}

export interface SandboxHostConfig {
  ReadonlyRootfs: true;
  CapDrop: string[];
  SecurityOpt: string[];
  NetworkMode: string;
  Memory: number;
  MemorySwap: number;
  NanoCpus: number;
  PidsLimit: number;
  Tmpfs: Record<string, string>;
  AutoRemove: false;
}

export interface ContainerCreateOptions {
  Image: string;
  User: string;
  WorkingDir: string;
  Env: string[];
  Cmd?: string[];
  AttachStdout: boolean;
  AttachStderr: boolean;
  Tty: boolean;
  Labels: Record<string, string>;
  Volumes: Record<string, Record<string, never>>;
  HostConfig: SandboxHostConfig;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function positiveIntOrDefault(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive finite number`);
  }
  return Math.floor(value);
}

function assertSingleLineEnvValue(value: string, label: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`${label} must not contain newline or NUL characters`);
  }
  return value;
}

function buildSandboxCmd(input: SandboxJobInput): string[] | undefined {
  if (input.cmd && input.cmd.length > 0) {
    return [...input.cmd];
  }

  const segments: string[] = [];
  if (input.prompt && input.prompt.trim().length > 0) {
    const quotedPrompt = shellSingleQuote(input.prompt);
    const cli = input.preferredCli ?? 'claude';
    if (cli === 'codex') {
      segments.push(`codex exec ${quotedPrompt}`);
    } else if (cli === 'opencode') {
      segments.push(`opencode run ${quotedPrompt}`);
    } else {
      segments.push(`claude -p ${quotedPrompt} --dangerously-skip-permissions`);
    }
  }

  for (const verifyCmd of input.verificationCommands ?? []) {
    if (verifyCmd.trim().length > 0) {
      segments.push(verifyCmd.trim());
    }
  }

  if (segments.length === 0) {
    return undefined;
  }

  return ['bash', '-lc', segments.join(' && ')];
}

/**
 * Builds hardened Docker `ContainerCreateOptions` for Mode B `web-dev` sandboxes.
 * Strictly allowlists only the 8 proxy/git environment variables and never reads host secrets.
 */
export function buildSandboxContainerConfig(input: SandboxJobInput): ContainerCreateOptions {
  if (!input.taskId || input.taskId.trim().length === 0) {
    throw new Error('SandboxJobInput.taskId is required');
  }
  if (!Number.isInteger(input.attemptNo) || input.attemptNo < 1) {
    throw new Error('SandboxJobInput.attemptNo must be a positive integer');
  }
  if (!Number.isInteger(input.leaseEpoch) || input.leaseEpoch < 0) {
    throw new Error('SandboxJobInput.leaseEpoch must be a non-negative integer');
  }
  if (!input.baseSha || !/^[0-9a-f]{40,64}$/i.test(input.baseSha)) {
    throw new Error('SandboxJobInput.baseSha must be a 40-64 char hex commit SHA');
  }
  if (!input.taskToken || input.taskToken.trim().length === 0) {
    throw new Error('SandboxJobInput.taskToken is required');
  }

  const memory = positiveIntOrDefault(
    input.memoryBytes,
    DEFAULT_SANDBOX_MEMORY_BYTES,
    'memoryBytes',
  );
  const nanoCpus = positiveIntOrDefault(
    input.nanoCpus,
    DEFAULT_SANDBOX_NANO_CPUS,
    'nanoCpus',
  );
  const pidsLimit = positiveIntOrDefault(
    input.pidsLimit,
    DEFAULT_SANDBOX_PIDS_LIMIT,
    'pidsLimit',
  );

  const tokenProxyUrl = assertSingleLineEnvValue(
    input.tokenProxyUrl ?? DEFAULT_TOKEN_PROXY_URL,
    'tokenProxyUrl',
  );
  const egressProxyUrl = assertSingleLineEnvValue(
    input.egressProxyUrl ?? DEFAULT_EGRESS_PROXY_URL,
    'egressProxyUrl',
  );
  const taskToken = assertSingleLineEnvValue(input.taskToken, 'taskToken');
  const baseSha = assertSingleLineEnvValue(input.baseSha, 'baseSha');
  const resolvedCmd = buildSandboxCmd(input);

  return {
    Image: SANDBOX_IMAGE,
    User: SANDBOX_USER,
    WorkingDir: '/workspace',
    Env: [
      `HOME=${SANDBOX_HOME}`,
      `TOKEN_PROXY_URL=${tokenProxyUrl}`,
      `OPENCDRE_TASK_TOKEN=${taskToken}`,
      `HTTP_PROXY=${egressProxyUrl}`,
      `HTTPS_PROXY=${egressProxyUrl}`,
      `NO_PROXY=${DEFAULT_NO_PROXY}`,
      `no_proxy=${DEFAULT_NO_PROXY}`,
      `BASE_SHA=${baseSha}`,
    ],
    ...(resolvedCmd ? { Cmd: resolvedCmd } : {}),
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    Labels: {
      'opencdre.managed': 'true',
      'opencdre.task_id': input.taskId,
      'opencdre.lease_epoch': String(input.leaseEpoch),
      'opencdre.attempt_no': String(input.attemptNo),
    },
    Volumes: {
      '/workspace': {},
    },
    HostConfig: {
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      NetworkMode: SANDBOX_NETWORK,
      Memory: memory,
      MemorySwap: memory,
      NanoCpus: nanoCpus,
      PidsLimit: pidsLimit,
      Tmpfs: {
        '/tmp': 'rw,noexec,nosuid,nodev,uid=1000,gid=1000,size=512m',
        '/home/sandbox': 'rw,noexec,nosuid,nodev,uid=1000,gid=1000,size=256m',
      },
      AutoRemove: false,
    },
  };
}
