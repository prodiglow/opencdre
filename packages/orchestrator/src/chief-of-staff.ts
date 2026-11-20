import {
  confirmMemory,
  proposeMemory,
  rejectMemory,
  type MemoryRecord,
} from '@opencdre/brain';
import {
  resolveChannelContext,
  withScopedContext,
  type ResolvedChannelContext,
  type ScopeContext,
  type Visibility,
} from '@opencdre/db';
import { markPrReadyForReview } from '@opencdre/github';
import type {
  ChannelAdapter,
  ChannelCardPayload,
  NormalizedCardActionEvent,
  NormalizedChannelEvent,
  NormalizedMessageEvent,
  PostedMessageRef,
} from '@opencdre/protocol';
import {
  QUEUE_NAMES,
  channelTargetFromRef,
  loadSkillManifestInTx,
  parseChannelRef,
  resolveChannelAdapter,
  resolveGitHubClient,
  type OrchestratorDeps,
  type Phase1PlanJobData,
  type Phase2ExecuteJobData,
  type StoredChannelRef,
} from './queues.js';

const FILE_EXT_SUFFIX_RE = /\.(ts|tsx|js|jsx|mjs|cjs|css|scss|json|md|html|yml|yaml|sql|py|go|rs)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUuid(value: string | undefined): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isApproverRole(role: ResolvedChannelContext['role']): boolean {
  return role === 'admin' || role === 'approver';
}

function stripBotMention(rawText: string): string {
  return rawText
    .replace(/<users\/[^>]+>/gi, ' ')
    .replace(/(^|\s)@chief\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractRepoSlug(text: string, fallbackRepo?: string): string | null {
  const ghUrlMatch = /https?:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?(?:[/?#]|$)/i.exec(
    text,
  );
  if (ghUrlMatch?.[1]) {
    return ghUrlMatch[1];
  }

  const explicitMatch = /\b(?:in|on|for|repo[:=]?)\s+([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\b/i.exec(
    text,
  );
  if (explicitMatch?.[1] && !FILE_EXT_SUFFIX_RE.test(explicitMatch[1])) {
    return explicitMatch[1];
  }

  const matches = text.matchAll(/(?:^|[\s(])([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(?=$|[\s),.!?:;])/g);
  for (const m of matches) {
    const candidate = m[1];
    if (
      candidate &&
      !candidate.startsWith('.') &&
      !FILE_EXT_SUFFIX_RE.test(candidate) &&
      !candidate.includes('..')
    ) {
      return candidate;
    }
  }

  return fallbackRepo ?? null;
}

function extractBaseBranch(text: string, fallbackBranch = 'main'): string {
  const match = /\b(?:branch|base)[:=\s]+([A-Za-z0-9._/-]+)\b/i.exec(text);
  const candidate = match?.[1];
  if (
    candidate &&
    !candidate.startsWith('-') &&
    !candidate.startsWith('/') &&
    !candidate.startsWith('.') &&
    !candidate.includes('..') &&
    !candidate.includes('//')
  ) {
    return candidate;
  }
  return fallbackBranch;
}

function deriveTaskTitle(prompt: string): string {
  const firstLine = prompt.split(/\r?\n/)[0]?.trim() ?? prompt;
  if (firstLine.length <= 80) {
    return firstLine;
  }
  return `${firstLine.slice(0, 77)}...`;
}

function buildTargetFromEvent(evt: {
  externalChannelId: string;
  threadId?: string;
}): { externalChannelId: string; threadId?: string } {
  return {
    externalChannelId: evt.externalChannelId,
    ...(evt.threadId ? { threadId: evt.threadId } : {}),
  };
}

function buildPostedRefFromCardAction(evt: NormalizedCardActionEvent): PostedMessageRef | null {
  if (!evt.messageId) {
    return null;
  }
  return {
    provider: evt.provider,
    externalChannelId: evt.externalChannelId,
    messageId: evt.messageId,
    ...(evt.threadId ? { threadId: evt.threadId } : {}),
  };
}

async function postOrUpdateCard(
  adapter: ChannelAdapter | undefined,
  evt: NormalizedCardActionEvent,
  card: ChannelCardPayload,
): Promise<void> {
  if (!adapter) {
    return;
  }
  const ref = buildPostedRefFromCardAction(evt);
  if (ref) {
    await adapter.updateCardStatus(ref, card);
    return;
  }
  await adapter.postCard(buildTargetFromEvent(evt), card);
}

function buildMemoryProposalCard(memory: MemoryRecord, taskId?: string): ChannelCardPayload {
  const params: Record<string, string> = { memoryId: memory.id };
  if (taskId) {
    params['taskId'] = taskId;
  }

  return {
    title: 'Confirm Shared Memory Proposal',
    subtitle: `Trust: ${memory.trustLevel} • Visibility: ${memory.visibility}`,
    bodyMarkdown: `Proposed rule recorded from feedback:\n> ${memory.content}\n\nConfirming promotes this entry to \`active\` (\`human_confirmed\`) for future Context Packs.`,
    statusBadge: 'PROPOSED',
    fields: [
      { label: 'Memory ID', value: memory.id },
      { label: 'Kind', value: memory.kind },
      { label: 'Visibility', value: memory.visibility },
    ],
    buttons: [
      {
        label: 'Confirm Memory',
        actionName: 'confirm_memory',
        parameters: params,
        style: 'primary',
      },
      {
        label: 'Reject',
        actionName: 'reject_memory',
        parameters: params,
        style: 'danger',
      },
    ],
  };
}

function extractRevisionFeedback(evt: NormalizedCardActionEvent): string {
  const fromNamedField = evt.formInputs['revision_feedback']?.[0];
  if (typeof fromNamedField === 'string' && fromNamedField.trim().length > 0) {
    return fromNamedField.trim();
  }
  for (const values of Object.values(evt.formInputs)) {
    const first = values[0];
    if (typeof first === 'string' && first.trim().length > 0) {
      return first.trim();
    }
  }
  const fromParams =
    evt.parameters['revision_feedback'] ?? evt.parameters['feedback'] ?? evt.parameters['text'];
  return typeof fromParams === 'string' ? fromParams.trim() : '';
}

async function handleInboundMessage(
  deps: OrchestratorDeps,
  ctx: ResolvedChannelContext,
  scopeCtx: ScopeContext,
  adapter: ChannelAdapter | undefined,
  evt: NormalizedMessageEvent,
): Promise<void> {
  const cleaned = stripBotMention(evt.text);
  const target = buildTargetFromEvent(evt);

  if (!cleaned) {
    await adapter?.postText(
      target,
      'Tell me what to build or update, e.g. `@chief Fix CTA button in owner/repo`.',
    );
    return;
  }

  const rememberMatch = /^remember\s+(.+)$/is.exec(cleaned);
  if (rememberMatch?.[1]) {
    const content = rememberMatch[1].trim();
    const proposed = await proposeMemory(deps.appPool, scopeCtx, {
      scope: 'squad',
      visibility: ctx.maxVisibility,
      trustLevel: 'ai_distilled_unverified',
      kind: 'brand_rule',
      title: deriveTaskTitle(content),
      content,
      sourceRef: `${evt.provider}:${evt.messageId}`,
      createdByUserId: ctx.userId,
    });
    await adapter?.postCard(target, buildMemoryProposalCard(proposed));
    return;
  }

  const repo = extractRepoSlug(cleaned, deps.defaultRepo);
  const baseBranch = extractBaseBranch(cleaned, deps.defaultBaseBranch ?? 'main');
  const title = deriveTaskTitle(cleaned);

  const created = await withScopedContext(deps.appPool, scopeCtx, async (client) => {
    const skill = await loadSkillManifestInTx(client, 'web-dev');
    const maxAttempts = skill?.max_attempts ?? 2;
    const maxBudget =
      skill?.max_budget_micro_usd ?? deps.defaultMaxBudgetMicroUsd ?? 2_000_000;

    const initialRef: StoredChannelRef = {
      provider: evt.provider,
      externalChannelId: evt.externalChannelId,
      ...(evt.threadId ? { threadId: evt.threadId } : {}),
      ...(evt.messageId ? { messageId: evt.messageId } : {}),
      maxVisibility: ctx.maxVisibility,
    };

    const insertRes = await client.query<{
      id: string;
      repo: string | null;
      base_branch: string;
      max_budget_micro_usd: string | number;
    }>(
      `INSERT INTO tasks (
         org_id, squad_id, skill_name, requested_by_user_id, title, prompt, repo, base_branch,
         status, current_lease_epoch, max_attempts, max_budget_micro_usd, channel_ref
       ) VALUES (
         $1, $2, 'web-dev', $3, $4, $5, $6, $7,
         'awaiting_confirmation', 0, $8, $9, $10::jsonb
       )
       RETURNING id, repo, base_branch, max_budget_micro_usd`,
      [
        ctx.orgId,
        ctx.squadId,
        ctx.userId,
        title,
        cleaned,
        repo,
        baseBranch,
        maxAttempts,
        maxBudget,
        JSON.stringify(initialRef),
      ],
    );

    const row = insertRes.rows[0];
    if (!row) {
      throw new Error('Failed to insert task row');
    }

    return {
      taskId: String(row.id),
      repo: row.repo,
      baseBranch: row.base_branch,
      maxBudgetMicroUsd: Number(row.max_budget_micro_usd),
      initialRef,
    };
  });

  if (!adapter) {
    return;
  }

  const cardRef = await adapter.postCard(target, {
    title: `Confirm Task Dispatch: ${title}`,
    subtitle: created.repo ? `${created.repo} (${created.baseBranch})` : 'Repository pending',
    bodyMarkdown: cleaned,
    statusBadge: 'AWAITING_CONFIRMATION',
    fields: [
      { label: 'Skill', value: 'web-dev' },
      { label: 'Repository', value: created.repo ?? 'unspecified' },
      { label: 'Visibility', value: ctx.maxVisibility },
    ],
    buttons: [
      {
        label: 'Approve & Dispatch',
        actionName: 'approve_dispatch',
        parameters: { taskId: created.taskId },
        style: 'primary',
      },
      {
        label: 'Cancel',
        actionName: 'cancel_task',
        parameters: { taskId: created.taskId },
        style: 'danger',
      },
    ],
  });

  const mergedThreadId = cardRef.threadId ?? created.initialRef.threadId;
  if (mergedThreadId && mergedThreadId !== created.initialRef.threadId) {
    const updatedRef: StoredChannelRef = {
      ...created.initialRef,
      threadId: mergedThreadId,
      messageId: cardRef.messageId,
    };
    await withScopedContext(deps.appPool, scopeCtx, async (client) => {
      await client.query(
        `UPDATE tasks
         SET channel_ref = $2::jsonb,
             updated_at = now()
         WHERE id = $1`,
        [created.taskId, JSON.stringify(updatedRef)],
      );
    });
  }
}

async function handleApproveDispatch(
  deps: OrchestratorDeps,
  ctx: ResolvedChannelContext,
  scopeCtx: ScopeContext,
  adapter: ChannelAdapter | undefined,
  evt: NormalizedCardActionEvent,
): Promise<void> {
  const taskId = evt.parameters['taskId'] ?? evt.parameters['task_id'];
  if (!isValidUuid(taskId)) {
    return;
  }

  const claimed = await withScopedContext(deps.appPool, scopeCtx, async (client) => {
    const res = await client.query<{
      id: string;
      title: string | null;
      repo: string | null;
      base_branch: string | null;
      current_lease_epoch: number;
      channel_ref: unknown;
    }>(
      `UPDATE tasks
       SET status = 'planning',
           current_lease_epoch = current_lease_epoch + 1,
           updated_at = now()
       WHERE id = $1
         AND status = 'awaiting_confirmation'
       RETURNING id, title, repo, base_branch, current_lease_epoch, channel_ref`,
      [taskId],
    );
    return res.rows[0] ?? null;
  });

  if (!claimed) {
    // Atomic CAS loser or task already transitioned — never enqueue duplicate jobs or clobber card.
    return;
  }

  const storedChannelRef = parseChannelRef(claimed.channel_ref);
  const effectiveMaxVisibility: Visibility =
    storedChannelRef?.maxVisibility === 'contractor_safe' ||
    ctx.maxVisibility === 'contractor_safe'
      ? 'contractor_safe'
      : 'internal';

  const leaseEpoch = Number(claimed.current_lease_epoch);
  await deps.boss.send(QUEUE_NAMES.PHASE1_PLAN, {
    orgId: ctx.orgId,
    squadId: ctx.squadId,
    taskId: String(claimed.id),
    leaseEpoch,
    maxVisibility: effectiveMaxVisibility,
    attemptNo: 1,
    requestedByUserId: ctx.userId,
  } satisfies Phase1PlanJobData);

  await postOrUpdateCard(adapter, evt, {
    title: claimed.title ? `Planning: ${claimed.title}` : `Planning Task ${claimed.id}`,
    subtitle: claimed.repo ? `${claimed.repo} (${claimed.base_branch ?? 'main'})` : undefined,
    bodyMarkdown: `Dispatch approved. Preparing Context Pack and execution plan (lease epoch ${leaseEpoch}).`,
    statusBadge: 'PLANNING',
    fields: [
      { label: 'Task ID', value: String(claimed.id) },
      { label: 'Lease Epoch', value: String(leaseEpoch) },
    ],
  });
}

async function handleCancelTask(
  deps: OrchestratorDeps,
  scopeCtx: ScopeContext,
  adapter: ChannelAdapter | undefined,
  evt: NormalizedCardActionEvent,
): Promise<void> {
  const taskId = evt.parameters['taskId'] ?? evt.parameters['task_id'];
  if (!isValidUuid(taskId)) {
    return;
  }

  const cancelled = await withScopedContext(deps.appPool, scopeCtx, async (client) => {
    const res = await client.query<{ id: string; title: string | null }>(
      `UPDATE tasks
       SET status = 'cancelled',
           current_lease_epoch = current_lease_epoch + 1,
           updated_at = now()
       WHERE id = $1
         AND status IN ('awaiting_confirmation', 'planning')
       RETURNING id, title`,
      [taskId],
    );
    return res.rows[0] ?? null;
  });

  if (!cancelled) {
    return;
  }

  await postOrUpdateCard(adapter, evt, {
    title: cancelled.title ? `Cancelled: ${cancelled.title}` : `Cancelled Task ${cancelled.id}`,
    bodyMarkdown: 'Task dispatch was cancelled before execution.',
    statusBadge: 'CANCELLED',
  });
}

async function handleApprovePr(
  deps: OrchestratorDeps,
  ctx: ResolvedChannelContext,
  scopeCtx: ScopeContext,
  adapter: ChannelAdapter | undefined,
  evt: NormalizedCardActionEvent,
): Promise<void> {
  if (!isApproverRole(ctx.role)) {
    await adapter?.postText(
      buildTargetFromEvent(evt),
      'Permission denied: only squad admins or approvers can mark a PR ready for review.',
    );
    return;
  }

  const taskId = evt.parameters['taskId'] ?? evt.parameters['task_id'];
  if (!isValidUuid(taskId)) {
    return;
  }

  const claimResult = await withScopedContext(deps.appPool, scopeCtx, async (client) => {
    const res = await client.query<{
      id: string;
      title: string | null;
      repo: string | null;
      base_branch: string | null;
      pr_number: number | null;
      pr_url: string | null;
      status: string;
    }>(
      `SELECT id, title, repo, base_branch, pr_number, pr_url, status
       FROM tasks
       WHERE id = $1
       FOR UPDATE`,
      [taskId],
    );
    const row = res.rows[0];
    if (!row) {
      return { kind: 'missing' as const };
    }
    if (row.status !== 'awaiting_review') {
      return { kind: 'not_awaiting_review' as const, status: row.status };
    }
    if (!row.repo || row.pr_number === null || row.pr_number === undefined) {
      return { kind: 'missing_pr' as const };
    }

    await client.query(
      `UPDATE tasks
       SET status = 'completing',
           updated_at = now()
       WHERE id = $1
         AND status = 'awaiting_review'`,
      [taskId],
    );

    return {
      kind: 'claimed' as const,
      task: {
        id: String(row.id),
        title: row.title,
        repo: row.repo,
        baseBranch: row.base_branch,
        prNumber: Number(row.pr_number),
        prUrl: row.pr_url,
      },
    };
  });

  if (claimResult.kind === 'missing' || claimResult.kind === 'missing_pr') {
    await adapter?.postText(
      buildTargetFromEvent(evt),
      `Cannot approve PR: task ${taskId} does not have an open pull request.`,
    );
    return;
  }

  if (claimResult.kind === 'not_awaiting_review') {
    if (claimResult.status !== 'completing' && claimResult.status !== 'completed') {
      await adapter?.postText(
        buildTargetFromEvent(evt),
        `Cannot approve PR: task ${taskId} is currently in status "${claimResult.status}".`,
      );
    }
    return;
  }

  const taskRow = claimResult.task;
  try {
    const gh = await resolveGitHubClient(deps, taskRow.repo);
    await markPrReadyForReview(gh, {
      repo: taskRow.repo,
      prNumber: taskRow.prNumber,
    });
  } catch (err) {
    await withScopedContext(deps.appPool, scopeCtx, async (client) => {
      await client.query(
        `UPDATE tasks
         SET status = 'awaiting_review',
             updated_at = now()
         WHERE id = $1
           AND status = 'completing'`,
        [taskId],
      );
    }).catch((revertErr) => {
      deps.onError?.(revertErr, `handleApprovePr revert(${taskId})`);
    });
    throw err;
  }

  await withScopedContext(deps.appPool, scopeCtx, async (client) => {
    await client.query(
      `UPDATE tasks
       SET status = 'completed',
           updated_at = now()
       WHERE id = $1
         AND status = 'completing'`,
      [taskId],
    );
  });

  await postOrUpdateCard(adapter, evt, {
    title: taskRow.title
      ? `${taskRow.title} — PR #${taskRow.prNumber} Ready for Review`
      : `PR #${taskRow.prNumber} Ready for Review`,
    subtitle: `${taskRow.repo} (${taskRow.baseBranch ?? 'main'})`,
    bodyMarkdown: `Draft PR #${taskRow.prNumber} marked **Ready for Review** (never auto-merged).`,
    statusBadge: 'READY_FOR_REVIEW',
    links: taskRow.prUrl
      ? [{ label: `PR #${taskRow.prNumber}`, url: taskRow.prUrl }]
      : undefined,
  });
}

async function handleConfirmOrRejectMemory(
  deps: OrchestratorDeps,
  ctx: ResolvedChannelContext,
  scopeCtx: ScopeContext,
  adapter: ChannelAdapter | undefined,
  evt: NormalizedCardActionEvent,
  mode: 'confirm' | 'reject',
): Promise<void> {
  if (!isApproverRole(ctx.role)) {
    await adapter?.postText(
      buildTargetFromEvent(evt),
      `Permission denied: only squad admins or approvers can ${mode} corporate memories.`,
    );
    return;
  }

  const memoryId = evt.parameters['memoryId'] ?? evt.parameters['memory_id'];
  if (!isValidUuid(memoryId)) {
    return;
  }

  if (mode === 'confirm') {
    const confirmed = await confirmMemory(deps.appPool, scopeCtx, {
      memoryId,
      approverUserId: ctx.userId,
    });
    await postOrUpdateCard(adapter, evt, {
      title: 'Shared Memory Confirmed',
      subtitle: `Trust: ${confirmed.trustLevel} • Visibility: ${confirmed.visibility}`,
      bodyMarkdown: `Confirmed and active for future Context Packs:\n> ${confirmed.content}`,
      statusBadge: 'ACTIVE',
      fields: [{ label: 'Memory ID', value: confirmed.id }],
    });
  } else {
    await rejectMemory(deps.appPool, scopeCtx, {
      memoryId,
      approverUserId: ctx.userId,
    });
    await postOrUpdateCard(adapter, evt, {
      title: 'Shared Memory Proposal Rejected',
      bodyMarkdown: `Memory proposal \`${memoryId}\` was rejected and will not be injected into future runs.`,
      statusBadge: 'REJECTED',
      fields: [{ label: 'Memory ID', value: memoryId }],
    });
  }
}

async function handleRevisionSubmit(
  deps: OrchestratorDeps,
  ctx: ResolvedChannelContext,
  scopeCtx: ScopeContext,
  adapter: ChannelAdapter | undefined,
  evt: NormalizedCardActionEvent,
): Promise<void> {
  const taskId = evt.parameters['taskId'] ?? evt.parameters['task_id'];
  const feedback = extractRevisionFeedback(evt);
  if (!isValidUuid(taskId) || !feedback) {
    await adapter?.postText(
      buildTargetFromEvent(evt),
      'Revision feedback cannot be empty. Please provide specific revision instructions.',
    );
    return;
  }

  const dispatchInfo = await withScopedContext(deps.appPool, scopeCtx, async (client) => {
    const taskRes = await client.query<{
      id: string;
      prompt: string;
      status: string;
      current_lease_epoch: number;
      max_attempts: number;
      plan_json: unknown;
      channel_ref: unknown;
    }>(
      `SELECT id, prompt, status, current_lease_epoch, max_attempts, plan_json, channel_ref
       FROM tasks
       WHERE id = $1
       FOR UPDATE`,
      [taskId],
    );

    const taskRow = taskRes.rows[0];
    if (!taskRow || taskRow.status === 'cancelled') {
      return null;
    }

    const attemptMaxRes = await client.query<{ max_attempt_no: number }>(
      `SELECT COALESCE(MAX(attempt_no), 0)::int AS max_attempt_no
       FROM task_attempts
       WHERE task_id = $1`,
      [taskId],
    );
    const nextAttemptNo = Number(attemptMaxRes.rows[0]?.max_attempt_no ?? 0) + 1;
    const hasPlan = taskRow.plan_json !== null && taskRow.plan_json !== undefined;
    const nextStatus = hasPlan ? 'running' : 'planning';
    const updatedPrompt = `${taskRow.prompt}\n\n[Revision feedback]: ${feedback}`;

    // Fence any active running attempt before bumping epoch so idx_task_attempts_single_running stays clean.
    await client.query(
      `UPDATE task_attempts
       SET status = 'expired',
           updated_at = now()
       WHERE task_id = $1
         AND status = 'running'`,
      [taskId],
    );

    const updateRes = await client.query<{ current_lease_epoch: number }>(
      `UPDATE tasks
       SET prompt = $2,
           status = $3,
           current_lease_epoch = current_lease_epoch + 1,
           max_attempts = GREATEST(max_attempts, $4),
           updated_at = now()
       WHERE id = $1
       RETURNING current_lease_epoch`,
      [taskId, updatedPrompt, nextStatus, nextAttemptNo],
    );

    const newEpoch = Number(updateRes.rows[0]!.current_lease_epoch);
    return {
      nextAttemptNo,
      newEpoch,
      hasPlan,
      channelRef: parseChannelRef(taskRow.channel_ref),
    };
  });

  if (!dispatchInfo) {
    await adapter?.postText(buildTargetFromEvent(evt), `Task ${taskId} was not found or is cancelled.`);
    return;
  }

  // Enqueue the revision job immediately after committing tasks so external memory/chat API flakes cannot strand dispatch.
  if (dispatchInfo.hasPlan) {
    await deps.boss.send(QUEUE_NAMES.PHASE2_EXEC, {
      orgId: ctx.orgId,
      squadId: ctx.squadId,
      taskId,
      attemptNo: dispatchInfo.nextAttemptNo,
      leaseEpoch: dispatchInfo.newEpoch,
      maxVisibility: ctx.maxVisibility,
      revisionFeedback: feedback,
    } satisfies Phase2ExecuteJobData);
  } else {
    await deps.boss.send(QUEUE_NAMES.PHASE1_PLAN, {
      orgId: ctx.orgId,
      squadId: ctx.squadId,
      taskId,
      leaseEpoch: dispatchInfo.newEpoch,
      maxVisibility: ctx.maxVisibility,
      attemptNo: dispatchInfo.nextAttemptNo,
      revisionFeedback: feedback,
      requestedByUserId: ctx.userId,
    } satisfies Phase1PlanJobData);
  }

  let proposed: MemoryRecord | null = null;
  try {
    proposed = await proposeMemory(deps.appPool, scopeCtx, {
      scope: 'squad',
      visibility: ctx.maxVisibility,
      trustLevel: 'ai_distilled_unverified',
      kind: 'brand_rule',
      title: `Revision rule for task ${taskId}`,
      content: feedback,
      sourceRef: `task:${taskId}`,
      createdByUserId: ctx.userId,
    });
  } catch (err) {
    deps.onError?.(err, `handleRevisionSubmit proposeMemory(${taskId})`);
  }

  if (proposed && adapter) {
    const cardTarget = dispatchInfo.channelRef
      ? channelTargetFromRef(dispatchInfo.channelRef)
      : buildTargetFromEvent(evt);
    try {
      await adapter.postCard(cardTarget, buildMemoryProposalCard(proposed, taskId));
    } catch (err) {
      deps.onError?.(err, `handleRevisionSubmit postCard(${taskId})`);
    }
  }
}

/**
 * Chief of Staff async inbound event handler (`cos.inbound` queue worker).
 * Resolves identity/squad/visibility pre-tenant via `resolveChannelContext`,
 * blocks unbound or revoked users cleanly, and routes messages + interactive card actions.
 */
export async function handleInboundEvent(
  deps: OrchestratorDeps,
  evt: NormalizedChannelEvent,
): Promise<void> {
  const ctx = await resolveChannelContext(deps.appPool, {
    provider: evt.provider,
    externalChannelId: evt.externalChannelId,
    externalUserId: evt.externalUserId,
    isDm: evt.isDm,
  });

  const adapter = resolveChannelAdapter(deps, evt.provider);

  if (!ctx) {
    await adapter?.postText(
      buildTargetFromEvent(evt),
      'Access denied: your account is not bound or membership has been revoked for this squad.',
    );
    return;
  }

  const scopeCtx: ScopeContext = {
    orgId: ctx.orgId,
    squadId: ctx.squadId,
    maxVisibility: ctx.maxVisibility,
  };

  if (evt.kind === 'message') {
    await handleInboundMessage(deps, ctx, scopeCtx, adapter, evt);
    return;
  }

  switch (evt.actionName) {
    case 'approve_dispatch':
      await handleApproveDispatch(deps, ctx, scopeCtx, adapter, evt);
      break;
    case 'cancel_task':
      await handleCancelTask(deps, scopeCtx, adapter, evt);
      break;
    case 'approve_pr':
      await handleApprovePr(deps, ctx, scopeCtx, adapter, evt);
      break;
    case 'confirm_memory':
      await handleConfirmOrRejectMemory(deps, ctx, scopeCtx, adapter, evt, 'confirm');
      break;
    case 'reject_memory':
      await handleConfirmOrRejectMemory(deps, ctx, scopeCtx, adapter, evt, 'reject');
      break;
    case 'submit_revision_dialog':
    case 'request_revision':
      await handleRevisionSubmit(deps, ctx, scopeCtx, adapter, evt);
      break;
    default:
      await adapter?.postText(
        buildTargetFromEvent(evt),
        `Unsupported card action: ${evt.actionName}`,
      );
      break;
  }
}
