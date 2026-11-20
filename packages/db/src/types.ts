import type { Pool, QueryConfig, QueryResultRow } from 'pg';

export type Visibility = 'internal' | 'contractor_safe';
export type AccessTier = 'internal' | 'contractor';
export type SquadRole = 'admin' | 'approver' | 'member';

export interface QueryResultLike<R extends QueryResultRow = any> {
  rows: R[];
  rowCount: number | null;
  command?: string;
}

export interface SqlQueryable {
  query<R extends QueryResultRow = any, I extends any[] = any[]>(
    queryTextOrConfig: string | QueryConfig<I>,
    values?: I,
  ): Promise<QueryResultLike<R>>;
}

export interface PoolClientLike extends SqlQueryable {
  release(err?: Error | boolean): void;
}

export interface PoolLike extends SqlQueryable {
  connect(): Promise<PoolClientLike>;
  end(): Promise<void>;
}

export interface ScopeContext {
  orgId: string;
  squadId?: string;
  maxVisibility: Visibility;
}

export interface ResolvedChannelContext {
  orgId: string;
  squadId: string;
  userId: string;
  accessTier: AccessTier;
  role: SquadRole;
  maxVisibility: Visibility;
}

export interface ExpiredLeaseClaim {
  orgId: string;
  squadId: string;
  taskId: string;
  expiredAttemptNo: number;
  expiredLeaseEpoch: number;
  nextLeaseEpoch: number;
}

export interface CreatePoolsConfig {
  adminUrl?: string;
  appUrl?: string;
  proxyUrl?: string;
  max?: number;
}

export interface CreatedPools {
  adminPool?: Pool;
  appPool?: Pool;
  proxyPool?: Pool;
}
