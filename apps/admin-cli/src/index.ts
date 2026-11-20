#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPools } from '@opencdre/db';
import { handleChannelCommand, channelBind, type ChannelBindResult } from './commands/channel.js';
import { handleDbCommand, dbMigrate, type DbMigrateResult } from './commands/db.js';
import { handleKeyCommand, keyAdd, type KeyAddResult } from './commands/key.js';
import {
  handleMemoryCommand,
  memoryConfirm,
  memoryList,
  memoryReject,
} from './commands/memory.js';
import {
  handleNodeCommand,
  nodeApprove,
  nodeMintToken,
  nodeRevoke,
  type MintNodeTokenResult,
  type NodeStatusResult,
  type RunnerAuthMode,
  type RunnerTrustTier,
} from './commands/node.js';
import { handleOrgCommand, orgInit, type OrgInitResult } from './commands/org.js';
import { handleSkillCommand, skillRegister, type SkillRegisterResult } from './commands/skill.js';
import { handleSquadCommand, squadCreate, type SquadCreateResult } from './commands/squad.js';
import { handleUserCommand, userBind, type UserBindResult } from './commands/user.js';
import {
  AdminCliConflictError,
  AdminCliError,
  AdminCliNotFoundError,
  AdminCliSecurityError,
  AdminCliUsageError,
  type AdminCliDeps,
  type WritableOutput,
} from './context.js';

export {
  AdminCliConflictError,
  AdminCliError,
  AdminCliNotFoundError,
  AdminCliSecurityError,
  AdminCliUsageError,
  channelBind,
  dbMigrate,
  keyAdd,
  memoryConfirm,
  memoryList,
  memoryReject,
  nodeApprove,
  nodeMintToken,
  nodeRevoke,
  orgInit,
  skillRegister,
  squadCreate,
  userBind,
  type AdminCliDeps,
  type ChannelBindResult,
  type DbMigrateResult,
  type KeyAddResult,
  type MintNodeTokenResult,
  type NodeStatusResult,
  type OrgInitResult,
  type RunnerAuthMode,
  type RunnerTrustTier,
  type SkillRegisterResult,
  type SquadCreateResult,
  type UserBindResult,
  type WritableOutput,
};

const HELP_TEXT = `opencdre-admin — OpenCadre Control Plane Administration CLI

Commands:
  db migrate
  org init --name <name> [--slug <slug>]
  squad create --org <id> --name <name>
  user bind --squad <id> --email <email> --provider <google_chat|microsoft_teams> --external-id <id> --tier <internal|contractor> [--role <admin|approver|member>] [--display-name <name>]
  channel bind --squad <id> --provider <google_chat|microsoft_teams> --channel-id <space> --max-visibility <internal|contractor_safe>
  key add --org <id> --provider <openrouter|qwen|dashscope|deepseek|anthropic|openai|gemini> --tier <frontier|balanced|fast_bulk|embeddings> (--api-key-stdin | --api-key-env <VAR>) [--model <model>] [--base-url <url>] [--key-id <id>] [--priority <int>]
  skill register --org <id> --file <skill.yaml> [--enabled <true|false>]
  memory list --org <id> [--squad <id>] [--status <proposed|active|superseded|rejected>] [--visibility <internal|contractor_safe>] [--max-visibility <internal|contractor_safe>] [--trust-level <untrusted_raw|ai_distilled_unverified|human_confirmed>] [--kind <kind>] [--limit <n>]
  memory confirm --org <id> --id <memoryId> --approver <userId|email> [--squad <id>]
  memory reject --org <id> --id <memoryId> --approver <userId|email> [--squad <id>]
  node mint-token --org <id> --owner <userId|email> (--squad <id> | --squads <id1,id2>) --trust-tier <org_sandbox|fte_device|contractor_device>
  node approve --org <id> --node <nodeId|id> [--auth-mode <local_quota|org_proxy>] [--repos <r1,r2>] [--squads <id1,id2>]
  node revoke --org <id> --node <nodeId|id>
`;

/**
 * Parses and executes an `opencdre-admin` command against the supplied database pools
 * and returns the structured command result.
 */
export async function runAdminCli(argv: string[], deps: AdminCliDeps): Promise<unknown> {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    deps.stdout?.write(HELP_TEXT);
    return { help: true };
  }

  const [group, subcommand, ...rest] = argv;
  let result: unknown;

  switch (group) {
    case 'db':
      result = await handleDbCommand(subcommand, rest, deps);
      break;
    case 'org':
      result = await handleOrgCommand(subcommand, rest, deps);
      break;
    case 'squad':
      result = await handleSquadCommand(subcommand, rest, deps);
      break;
    case 'user':
      result = await handleUserCommand(subcommand, rest, deps);
      break;
    case 'channel':
      result = await handleChannelCommand(subcommand, rest, deps);
      break;
    case 'key':
      result = await handleKeyCommand(subcommand, rest, deps);
      break;
    case 'skill':
      result = await handleSkillCommand(subcommand, rest, deps);
      break;
    case 'memory':
      result = await handleMemoryCommand(subcommand, rest, deps);
      break;
    case 'node':
      result = await handleNodeCommand(subcommand, rest, deps);
      break;
    default:
      throw new AdminCliUsageError(
        `Unknown command group "${group ?? ''}". Run "opencdre-admin --help" for usage.`,
      );
  }

  deps.stdout?.write(`${JSON.stringify(result, null, 2)}\n`);
  return result;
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

async function runCliProcess(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const adminUrl = process.env['ADMIN_DATABASE_URL']?.trim() || process.env['DATABASE_URL']?.trim();
  if (!adminUrl) {
    throw new AdminCliUsageError(
      'ADMIN_DATABASE_URL or DATABASE_URL environment variable is required',
    );
  }
  const appUrl = process.env['APP_DATABASE_URL']?.trim();

  const { adminPool, appPool } = createPools({
    adminUrl,
    ...(appUrl ? { appUrl } : {}),
  });
  if (!adminPool) {
    throw new AdminCliError('DB_ERROR', 'Failed to initialize Postgres admin pool');
  }

  try {
    await runAdminCli(argv, {
      adminPool,
      appPool: appPool ?? adminPool,
      env: process.env,
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
    });
  } finally {
    await Promise.all([adminPool.end(), appPool?.end()]);
  }
}

if (isMainEntrypoint()) {
  void runCliProcess().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[opencdre-admin] ${message}\n`);
    process.exit(1);
  });
}
