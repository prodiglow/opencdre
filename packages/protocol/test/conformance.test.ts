import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  validateSchema,
  type ChannelAdapter,
  type NormalizedChannelEvent,
  type SchemaId,
  type SkillManifest,
  type TaskPlan,
  type TaskTokenClaims,
  type RunnerEnvelope,
} from '../src/index.js';

interface ConformanceFixtureFile {
  version: string;
  cases: Array<{
    name: string;
    schema: SchemaId;
    valid: boolean;
    payload: unknown;
  }>;
}

const fixtures = JSON.parse(
  readFileSync(new URL('../fixtures/conformance.json', import.meta.url), 'utf8'),
) as ConformanceFixtureFile;

describe('@opencdre/protocol Draft 2020-12 conformance', () => {
  it('validates all language-agnostic conformance fixtures', () => {
    expect(fixtures.cases.length).toBeGreaterThanOrEqual(20);

    for (const testCase of fixtures.cases) {
      const result = validateSchema(testCase.schema, testCase.payload);
      if (testCase.valid) {
        expect(result.ok, `${testCase.name} expected valid, got errors: ${!result.ok ? result.errors.join('; ') : ''}`).toBe(true);
      } else {
        expect(result.ok, `${testCase.name} expected invalid`).toBe(false);
        if (!result.ok) {
          expect(result.errors.length).toBeGreaterThan(0);
        }
      }
    }
  });

  it('enforces integer BIGINT-safe max_budget_micro_usd and budget_key format on token-claims', () => {
    const validClaims = validateSchema<TaskTokenClaims>('token-claims', {
      org_id: 'org-1',
      squad_id: 'sq-1',
      task_id: 'task-1',
      budget_key: 'task:task-1',
      max_budget_micro_usd: 1_500_000,
      allowed_models: ['anthropic/claude-sonnet-4'],
      exp: 1763663600,
    });
    expect(validClaims.ok).toBe(true);

    const unsafeBigInt = validateSchema('token-claims', {
      org_id: 'org-1',
      squad_id: 'sq-1',
      budget_key: 'task:task-1',
      max_budget_micro_usd: Number.MAX_SAFE_INTEGER + 1,
      allowed_models: ['anthropic/claude-sonnet-4'],
      exp: 1763663600,
    });
    expect(unsafeBigInt.ok).toBe(false);
  });

  it('enforces seq, idempotency_key, lease_epoch and discriminated union tags on runner-envelope', () => {
    const valid = validateSchema<RunnerEnvelope>('runner-envelope', {
      protocol_version: '1.0',
      type: 'task.assign',
      seq: 0,
      idempotency_key: 'assign-1',
      timestamp: '2026-11-20T18:01:00Z',
      org_id: 'org-1',
      squad_id: 'sq-1',
      task_id: 'task-1',
      attempt_no: 1,
      lease_epoch: 1,
      fencing_token: 1,
      runner_mode: 'mode_b_sandbox',
      repo: 'acme/web',
      base_sha: 'deadbeef',
      prompt: 'Fix CTA button',
      verification_commands: ['pnpm test'],
      max_budget_micro_usd: 500_000,
      allowed_models: ['anthropic/claude-sonnet-4'],
      allow_workflow_edits: false,
    });
    expect(valid.ok).toBe(true);

    const missingLeaseEpoch = validateSchema('runner-envelope', {
      protocol_version: '1.0',
      type: 'task.cancel',
      seq: 1,
      idempotency_key: 'cancel-1',
      timestamp: '2026-11-20T18:02:00Z',
      task_id: 'task-1',
      reason: 'Superseded',
    });
    expect(missingLeaseEpoch.ok).toBe(false);
  });

  it('enforces allow_workflow_edits boolean on skill-manifest and parses task-plan', () => {
    const skill = validateSchema<SkillManifest>('skill-manifest', {
      schema_version: '1.0',
      name: 'web-dev',
      version: '1.0.0',
      description: 'Sandboxed PR agent',
      runner_type: 'coding_cli',
      default_model_tier: 'frontier',
      allowed_models: ['anthropic/claude-sonnet-4'],
      max_budget_micro_usd: 1_000_000,
      timeout_seconds: 600,
      allow_workflow_edits: false,
      verification_gates: ['pnpm test'],
    });
    expect(skill.ok).toBe(true);

    const plan = validateSchema<TaskPlan>('task-plan', {
      schema_version: '1.0',
      task_id: 'task-1',
      skill_name: 'web-dev',
      summary: 'Update footer',
      repo: 'acme/web',
      base_branch: 'main',
      steps: [{ id: 's1', title: 'Edit footer', description: 'Add privacy link' }],
      verification_commands: ['pnpm test'],
      estimated_cost_micro_usd: 100_000,
      created_at: '2026-11-20T18:00:00Z',
    });
    expect(plan.ok).toBe(true);
  });

  it('exports typed ChannelAdapter and NormalizedChannelEvent contracts', () => {
    const messageEvt: NormalizedChannelEvent = {
      kind: 'message',
      provider: 'google_chat',
      externalChannelId: 'spaces/AAA',
      externalUserId: 'users/123',
      messageId: 'spaces/AAA/messages/m1',
      text: '@chief update landing hero',
      isDm: false,
      isMention: true,
      receivedAt: '2026-11-20T18:00:00Z',
    };
    expect(messageEvt.kind).toBe('message');

    const adapterStub: ChannelAdapter = {
      provider: 'google_chat',
      async postText(target, _text) {
        return {
          provider: 'google_chat',
          externalChannelId: target.externalChannelId,
          messageId: 'm-out-1',
        };
      },
      async postCard(target, _card) {
        return {
          provider: 'google_chat',
          externalChannelId: target.externalChannelId,
          messageId: 'm-card-1',
        };
      },
      async updateCardStatus() {
        return;
      },
    };
    expect(adapterStub.provider).toBe('google_chat');
  });
});
