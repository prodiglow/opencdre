export type SchemaId =
  | 'token-claims'
  | 'task-plan'
  | 'runner-envelope'
  | 'skill-manifest';

export type ModelTier = 'frontier' | 'balanced' | 'fast_bulk' | 'embeddings';

export type TokenPurpose =
  | 'phase1_plan'
  | 'phase2_execute'
  | 'squad_ops'
  | 'embeddings';

export interface TaskTokenClaims {
  iss?: string;
  sub?: string;
  aud?: string;
  jti?: string;
  iat?: number;
  nbf?: number;
  exp: number;
  org_id: string;
  squad_id: string;
  task_id?: string;
  budget_key: string;
  purpose?: TokenPurpose;
  attempt_no?: number;
  lease_epoch?: number;
  max_budget_micro_usd: number;
  allowed_models: string[];
  allowed_tiers?: ModelTier[];
}

export interface TaskPlanStep {
  id: string;
  title: string;
  description: string;
  target_files?: string[];
}

export interface TaskPlan {
  schema_version: '1.0';
  task_id: string;
  skill_name: string;
  summary: string;
  repo: string;
  base_branch: string;
  steps: TaskPlanStep[];
  verification_commands: string[];
  estimated_cost_micro_usd: number;
  risks?: string[];
  acceptance_criteria?: string[];
  memory_ids_used?: string[];
  created_at: string;
}

export interface TaskAssignEnvelope {
  protocol_version: '1.0';
  type: 'task.assign';
  seq: number;
  idempotency_key: string;
  timestamp: string;
  org_id: string;
  squad_id: string;
  task_id: string;
  attempt_no: number;
  lease_epoch: number;
  fencing_token: number;
  runner_mode: 'mode_a_local' | 'mode_b_sandbox';
  repo: string;
  base_sha: string;
  prompt: string;
  context_pack?: string;
  verification_commands: string[];
  max_budget_micro_usd: number;
  allowed_models: string[];
  allow_workflow_edits: boolean;
  task_token?: string;
}

export interface TaskAckEnvelope {
  protocol_version: '1.0';
  type: 'task.ack';
  seq: number;
  idempotency_key: string;
  timestamp: string;
  task_id: string;
  attempt_no: number;
  lease_epoch: number;
  fencing_token: number;
  node_id: string;
}

export interface TaskEventEnvelope {
  protocol_version: '1.0';
  type: 'task.event';
  seq: number;
  idempotency_key: string;
  timestamp: string;
  task_id: string;
  attempt_no: number;
  lease_epoch: number;
  fencing_token: number;
  event_kind: 'progress' | 'log_chunk' | 'verification_step';
  message: string;
  stream?: 'stdout' | 'stderr';
  command?: string;
  exit_code?: number;
}

export interface TaskResultEnvelope {
  protocol_version: '1.0';
  type: 'task.result';
  seq: number;
  idempotency_key: string;
  timestamp: string;
  task_id: string;
  attempt_no: number;
  lease_epoch: number;
  fencing_token: number;
  status: 'succeeded' | 'failed';
  exit_code: number;
  cost_micro_usd: number;
  attempt_branch?: string;
  commit_sha?: string;
  error_summary?: string;
  verification_passed?: boolean;
}

export interface TaskCancelEnvelope {
  protocol_version: '1.0';
  type: 'task.cancel';
  seq: number;
  idempotency_key: string;
  timestamp: string;
  task_id: string;
  lease_epoch: number;
  reason: string;
}

export interface RunnerHeartbeatEnvelope {
  protocol_version: '1.0';
  type: 'runner.heartbeat';
  seq: number;
  idempotency_key: string;
  timestamp: string;
  node_id: string;
  lease_epoch: number;
  active_task_ids: string[];
}

export type RunnerEnvelope =
  | TaskAssignEnvelope
  | TaskAckEnvelope
  | TaskEventEnvelope
  | TaskResultEnvelope
  | TaskCancelEnvelope
  | RunnerHeartbeatEnvelope;

export interface SkillManifest {
  schema_version: '1.0';
  name: string;
  version: string;
  description: string;
  runner_type: 'coding_cli' | 'media_worker';
  default_model_tier: 'frontier' | 'balanced' | 'fast_bulk';
  allowed_models: string[];
  max_budget_micro_usd: number;
  timeout_seconds: number;
  allow_workflow_edits: boolean;
  verification_gates: string[];
  preferred_cli?: 'claude' | 'codex' | 'opencode';
  max_attempts?: number;
  required_capabilities?: string[];
  egress_domains?: string[];
  system_prompt_template?: string;
}
