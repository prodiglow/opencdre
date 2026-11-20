import { withScopedContext, type PoolLike, type ScopeContext } from '@opencdre/db';
import { embedText, formatPgVector, type EmbedTextOptions } from './embeddings.js';
import { mapMemoryRow, type MemoryRecord, type RawMemoryRow } from './memory-service.js';

export const MAX_CONTEXT_PACK_TOKENS = 4000;
export const MAX_PINNED_RULES_TOKENS = 2000;
export const MAX_SEMANTIC_HITS_TOKENS = 2000;
export const PINNED_MEMORY_KINDS = ['brand_rule', 'architecture_fact'] as const;

const DEFAULT_SEMANTIC_TOP_K = 25;
const DEFAULT_PINNED_FETCH_LIMIT = 50;

export type ContextPackPurpose = 'web-dev' | 'chat' | 'general' | (string & {});

export interface ContextPackRequest {
  purpose: ContextPackPurpose;
  query?: string;
  queryEmbedding?: number[];
  embeddingOptions?: EmbedTextOptions;
  maxTotalTokens?: number;
  maxPinnedTokens?: number;
  maxSemanticTokens?: number;
  semanticTopK?: number;
  includeUnverified?: boolean;
}

export interface ContextPackItem extends MemoryRecord {
  tier: 'pinned' | 'semantic';
  distance?: number;
  estimatedTokens: number;
}

export interface ContextPack {
  purpose: string;
  trustAttribute: 'human_confirmed' | 'ai_distilled_unverified' | 'mixed';
  text: string;
  pinned: ContextPackItem[];
  semantic: ContextPackItem[];
  memoryIds: string[];
  pinnedTokens: number;
  semanticTokens: number;
  estimatedTokens: number;
}

interface RawSemanticMemoryRow extends RawMemoryRow {
  distance?: number | string | null;
}

/**
 * Estimates token count conservatively using ceil(utf8_bytes / 4).
 */
export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

/**
 * Neutralizes any `<corp_memory_data>` or `</corp_memory_data>` tags (any case/whitespace)
 * inside memory text so untrusted content cannot break out of the data-only delimiter.
 */
export function escapeMemoryDelimiterText(value: string): string {
  return value
    .replace(/<(\s*\/?\s*corp_memory_data\b[^>]*)>/gi, '&lt;$1&gt;')
    .replace(/<(\s*\/?\s*corp_memory_data\b)/gi, '&lt;$1');
}

function formatMemoryLine(record: MemoryRecord, tier: 'pinned' | 'semantic'): string {
  const safeKind = escapeMemoryDelimiterText(record.kind);
  const safeTitle = record.title ? escapeMemoryDelimiterText(record.title) : null;
  const safeContent = escapeMemoryDelimiterText(record.content);
  const headerLabel = safeTitle ? `${safeKind}: ${safeTitle}` : safeKind;
  return `- [${tier}] (${headerLabel}) [id=${record.id} scope=${record.scope} visibility=${record.visibility} trust=${record.trustLevel}]\n  ${safeContent}`;
}

function truncateToTokenBudget(
  record: MemoryRecord,
  tier: 'pinned' | 'semantic',
  budget: number,
): { line: string; tokens: number } | null {
  const prefixRecord: MemoryRecord = { ...record, content: '' };
  const baseLine = formatMemoryLine(prefixRecord, tier);
  const baseTokens = estimateTokens(baseLine + '\n... [truncated]');
  if (baseTokens >= budget) {
    return null;
  }

  const remainingBytes = Math.max(0, (budget - baseTokens) * 4);
  const rawSlice = Buffer.from(record.content, 'utf8').subarray(0, remainingBytes).toString('utf8');
  const cleanSlice = rawSlice.replace(/\uFFFD+$/, '');
  const truncatedRecord: MemoryRecord = {
    ...record,
    content: `${cleanSlice}... [truncated]`,
  };
  const line = formatMemoryLine(truncatedRecord, tier);
  const tokens = estimateTokens(`${line}\n`);
  return tokens <= budget ? { line, tokens } : null;
}

function packCandidates(
  candidates: Array<{ record: MemoryRecord; distance?: number }>,
  tier: 'pinned' | 'semantic',
  budget: number,
): { items: ContextPackItem[]; lines: string[]; usedTokens: number } {
  const items: ContextPackItem[] = [];
  const lines: string[] = [];
  let usedTokens = 0;

  for (const candidate of candidates) {
    const line = formatMemoryLine(candidate.record, tier);
    const lineTokens = estimateTokens(`${line}\n`);

    if (usedTokens + lineTokens <= budget) {
      usedTokens += lineTokens;
      lines.push(line);
      items.push({
        ...candidate.record,
        tier,
        ...(candidate.distance !== undefined ? { distance: candidate.distance } : {}),
        estimatedTokens: lineTokens,
      });
      continue;
    }

    if (items.length === 0) {
      const truncated = truncateToTokenBudget(candidate.record, tier, budget);
      if (truncated) {
        usedTokens += truncated.tokens;
        lines.push(truncated.line);
        items.push({
          ...candidate.record,
          tier,
          ...(candidate.distance !== undefined ? { distance: candidate.distance } : {}),
          estimatedTokens: truncated.tokens,
        });
      }
    }
    break;
  }

  return { items, lines, usedTokens };
}

function resolveTrustAttribute(
  purpose: string,
  items: ContextPackItem[],
): 'human_confirmed' | 'ai_distilled_unverified' | 'mixed' {
  if (purpose === 'web-dev' || items.length === 0) {
    return 'human_confirmed';
  }
  const levels = new Set(items.map((item) => item.trustLevel));
  if (levels.size === 1) {
    const only = items[0]!.trustLevel;
    if (only === 'human_confirmed' || only === 'ai_distilled_unverified') {
      return only;
    }
  }
  return 'mixed';
}

function clampBudget(value: number | undefined, defaultMax: number, hardCeiling: number): number {
  const raw = value !== undefined && Number.isFinite(value) ? Math.trunc(value) : defaultMax;
  return Math.min(hardCeiling, Math.max(0, raw));
}

function renderContextPackText(
  trustAttribute: string,
  pinnedLines: string[],
  semanticLines: string[],
): string {
  const sections: string[] = [];
  if (pinnedLines.length > 0) {
    sections.push(`## Pinned Rules\n${pinnedLines.join('\n')}`);
  }
  if (semanticLines.length > 0) {
    sections.push(`## Retrieved Context\n${semanticLines.join('\n')}`);
  }
  const openTag = `<corp_memory_data trust="${trustAttribute}">`;
  const closeTag = '</corp_memory_data>';
  if (sections.length === 0) {
    return `${openTag}\n${closeTag}`;
  }
  return `${openTag}\n${sections.join('\n\n')}\n${closeTag}`;
}

/**
 * Assembles a bounded, RLS-enforced Context Pack (<= 4,000 tokens: <= 2,000 pinned rules +
 * <= 2,000 pgvector v0.8 `hnsw.iterative_scan = relaxed_order` semantic hits) wrapped inside
 * `<corp_memory_data trust="...">...</corp_memory_data>` delimiters.
 */
export async function assembleContextPack(
  appPool: PoolLike,
  ctx: ScopeContext,
  req: ContextPackRequest,
): Promise<ContextPack> {
  const isWebDev = req.purpose === 'web-dev';
  const allowUnverified = !isWebDev && req.includeUnverified === true;
  const trustClause = allowUnverified
    ? "trust_level IN ('human_confirmed', 'ai_distilled_unverified')"
    : "trust_level = 'human_confirmed'";

  let queryVectorLiteral: string | null = null;
  if (req.queryEmbedding !== undefined) {
    queryVectorLiteral = formatPgVector(req.queryEmbedding);
  } else if (req.embeddingOptions && req.query && req.query.trim().length > 0) {
    const vec = await embedText(req.query, req.embeddingOptions);
    queryVectorLiteral = formatPgVector(vec);
  }

  const semanticTopK = Math.max(
    1,
    Math.min(
      100,
      req.semanticTopK !== undefined && Number.isFinite(req.semanticTopK)
        ? Math.trunc(req.semanticTopK)
        : DEFAULT_SEMANTIC_TOP_K,
    ),
  );

  const { pinnedCandidates, semanticCandidates } = await withScopedContext(
    appPool,
    ctx,
    async (client) => {
      // Enable pgvector v0.8 iterative scan so filtered HNSW queries under RLS/trust predicates
      // do not return artificially truncated results.
      await client.query('SET LOCAL hnsw.iterative_scan = relaxed_order');

      const pinnedRes = await client.query<RawMemoryRow>(
        `SELECT id, org_id, squad_id, scope, visibility, trust_level, status, kind, title, content,
                source_ref, supersedes_id, created_by_user_id, approved_by_user_id, approved_at,
                created_at, updated_at
         FROM memories
         WHERE status = 'active'
           AND ${trustClause}
           AND kind = ANY($1::text[])
         ORDER BY approved_at DESC NULLS LAST, created_at DESC, id ASC
         LIMIT $2`,
        [[...PINNED_MEMORY_KINDS], DEFAULT_PINNED_FETCH_LIMIT],
      );

      const pinnedRows = pinnedRes.rows.map((row) => ({ record: mapMemoryRow(row) }));
      const pinnedIds = pinnedRows.map((entry) => entry.record.id);

      const semanticRes = queryVectorLiteral
        ? await client.query<RawSemanticMemoryRow>(
            `SELECT id, org_id, squad_id, scope, visibility, trust_level, status, kind, title, content,
                    source_ref, supersedes_id, created_by_user_id, approved_by_user_id, approved_at,
                    created_at, updated_at,
                    (embedding <=> $1::vector) AS distance
             FROM memories
             WHERE status = 'active'
               AND ${trustClause}
               AND embedding IS NOT NULL
               AND NOT (id = ANY($2::uuid[]))
             ORDER BY embedding <=> $1::vector ASC, id ASC
             LIMIT $3`,
            [queryVectorLiteral, pinnedIds, semanticTopK],
          )
        : await client.query<RawSemanticMemoryRow>(
            `SELECT id, org_id, squad_id, scope, visibility, trust_level, status, kind, title, content,
                    source_ref, supersedes_id, created_by_user_id, approved_by_user_id, approved_at,
                    created_at, updated_at
             FROM memories
             WHERE status = 'active'
               AND ${trustClause}
               AND NOT (id = ANY($1::uuid[]))
             ORDER BY approved_at DESC NULLS LAST, created_at DESC, id ASC
             LIMIT $2`,
            [pinnedIds, semanticTopK],
          );

      const semanticRows = semanticRes.rows.map((row) => ({
        record: mapMemoryRow(row),
        distance:
          row.distance !== undefined && row.distance !== null ? Number(row.distance) : undefined,
      }));

      return {
        pinnedCandidates: pinnedRows,
        semanticCandidates: semanticRows,
      };
    },
  );

  const maxTotalTokens = clampBudget(req.maxTotalTokens, MAX_CONTEXT_PACK_TOKENS, MAX_CONTEXT_PACK_TOKENS);
  const maxWrapperTokens = estimateTokens(
    '<corp_memory_data trust="ai_distilled_unverified">\n## Pinned Rules\n\n## Retrieved Context\n</corp_memory_data>',
  );
  const availableBodyBudget = Math.max(0, maxTotalTokens - maxWrapperTokens);

  const pinnedBudget = Math.min(
    clampBudget(req.maxPinnedTokens, MAX_PINNED_RULES_TOKENS, MAX_PINNED_RULES_TOKENS),
    availableBodyBudget,
  );
  const packedPinned = packCandidates(pinnedCandidates, 'pinned', pinnedBudget);

  // Deduplicate semantic hits against already-selected pinned IDs (defense-in-depth beyond SQL).
  const pinnedIdSet = new Set(packedPinned.items.map((item) => item.id));
  const dedupedSemanticCandidates = semanticCandidates.filter(
    (entry) => !pinnedIdSet.has(entry.record.id),
  );

  const remainingBodyBudget = Math.max(0, availableBodyBudget - packedPinned.usedTokens);
  const semanticBudget = Math.min(
    clampBudget(req.maxSemanticTokens, MAX_SEMANTIC_HITS_TOKENS, MAX_SEMANTIC_HITS_TOKENS),
    remainingBodyBudget,
  );
  const packedSemantic = packCandidates(dedupedSemanticCandidates, 'semantic', semanticBudget);

  let trustAttribute = resolveTrustAttribute(req.purpose, [
    ...packedPinned.items,
    ...packedSemantic.items,
  ]);
  let text = renderContextPackText(trustAttribute, packedPinned.lines, packedSemantic.lines);
  let estimatedTokens = estimateTokens(text);

  // Belt-and-suspenders trim in case outer tags push slightly over maxTotalTokens.
  for (const bucket of [packedSemantic, packedPinned]) {
    while (estimatedTokens > maxTotalTokens && bucket.items.length > 0) {
      const removed = bucket.items.pop()!;
      bucket.lines.pop();
      bucket.usedTokens -= removed.estimatedTokens;
      trustAttribute = resolveTrustAttribute(req.purpose, [
        ...packedPinned.items,
        ...packedSemantic.items,
      ]);
      text = renderContextPackText(trustAttribute, packedPinned.lines, packedSemantic.lines);
      estimatedTokens = estimateTokens(text);
    }
  }

  return {
    purpose: req.purpose,
    trustAttribute,
    text,
    pinned: packedPinned.items,
    semantic: packedSemantic.items,
    memoryIds: [
      ...packedPinned.items.map((item) => item.id),
      ...packedSemantic.items.map((item) => item.id),
    ],
    pinnedTokens: packedPinned.usedTokens,
    semanticTokens: packedSemantic.usedTokens,
    estimatedTokens,
  };
}
