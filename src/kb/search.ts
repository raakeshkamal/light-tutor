import type { Db } from "../db/database.js";
import type { ResolvedConfig } from "../config.js";
import { blobToFloat32, embedTexts, rerankDocuments, type FetchLike } from "./embed.js";

export interface KbSearchOptions {
  top_k?: number;
  token_budget?: number;
  mode?: "hybrid" | "vector" | "bm25";
  fetchImpl?: FetchLike;
  queryVector?: Float32Array; // test hook: skip embedding HTTP
  skipRerank?: boolean; // test hook
}

export interface KbSearchHit {
  chunk_id: number;
  doc_id: string;
  file_name: string;
  page_index: number | null;
  page_label: string | null;
  text: string;
  score: number;
  source_digest: string | null;
}

export interface KbSearchResponse {
  kb_name: string;
  query: string;
  results: KbSearchHit[];
  token_count_estimate: number;
  error?: string;
  /** Whether the configured reranker was actually called and succeeded for this search. */
  rerank_used?: boolean;
  rerank_error?: string;
}

interface CachedMatrix {
  kbName: string;
  updatedAt: number;
  chunkCount: number;
  dims: number;
  ids: Int32Array;
  matrix: Float32Array;
  bytes: number;
}

const vectorCache = new Map<string, CachedMatrix>();
let cacheBytes = 0;

export function clearVectorCache(): void {
  vectorCache.clear();
  cacheBytes = 0;
}

function dropCacheEntry(kbName: string): void {
  const existing = vectorCache.get(kbName);
  if (existing) {
    cacheBytes -= existing.bytes;
    vectorCache.delete(kbName);
  }
}

async function loadVectorMatrix(
  db: Db,
  kbName: string,
  dims: number,
  updatedAt: number,
  chunkCount: number,
  maxBytes: number,
): Promise<CachedMatrix> {
  const cached = vectorCache.get(kbName);
  if (cached && cached.updatedAt === updatedAt && cached.chunkCount === chunkCount && cached.dims === dims) {
    // LRU touch
    vectorCache.delete(kbName);
    vectorCache.set(kbName, cached);
    return cached;
  }
  dropCacheEntry(kbName);

  const rows = await db.all<{ chunk_id: number; embedding: Uint8Array }>(
    `SELECT c.chunk_id, c.embedding
     FROM kb_chunks c JOIN kb_documents d ON d.doc_id = c.doc_id
     WHERE c.kb_name = ? AND c.page_status = 'searchable' AND d.status = 'indexed' AND c.embedding IS NOT NULL
     ORDER BY c.chunk_id ASC`,
    kbName,
  );
  const n = rows.length;
  const matrix = new Float32Array(n * dims);
  const ids = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const row = rows[i]!;
    ids[i] = row.chunk_id;
    const vec = blobToFloat32(row.embedding);
    if (vec.length !== dims) throw new Error(`Stored embedding dimension mismatch in ${kbName} chunk ${row.chunk_id}: ${vec.length} != ${dims}`);
    matrix.set(vec, i * dims);
  }
  const bytes = matrix.byteLength + ids.byteLength;
  // Evict least-recently-used entries until within budget (never evict the new one).
  while (cacheBytes + bytes > maxBytes && vectorCache.size > 0) {
    const oldest = vectorCache.keys().next().value as string | undefined;
    if (!oldest) break;
    dropCacheEntry(oldest);
  }
  const entry: CachedMatrix = { kbName, updatedAt, chunkCount, dims, ids, matrix, bytes };
  vectorCache.set(kbName, entry);
  cacheBytes += bytes;
  return entry;
}

function sanitizeFtsQuery(query: string): string {
  const tokens = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower.length === 0 || seen.has(lower)) continue;
    seen.add(lower);
    unique.push(token.replace(/"/g, '""'));
    if (unique.length >= 16) break;
  }
  return unique.map((t) => `"${t}"`).join(" OR ");
}

function topKFromScores(scores: Float32Array, k: number): { index: number; score: number }[] {
  const n = scores.length;
  const count = Math.min(k, n);
  if (count <= 0) return [];
  const arr: { index: number; score: number }[] = [];
  for (let i = 0; i < n; i++) arr.push({ index: i, score: scores[i]! });
  arr.sort((a, b) => b.score - a.score);
  return arr.slice(0, count);
}

/**
 * Hybrid retrieval: embedding consistency guard → query embed → vector cosine + BM25 →
 * RRF fusion → Cohere rerank (fallback to RRF order on rerank failure) → budget packing.
 */
export async function kbSearch(
  db: Db,
  cfg: ResolvedConfig,
  kbName: string,
  query: string,
  opts: KbSearchOptions = {},
): Promise<KbSearchResponse> {
  const mode = opts.mode ?? "hybrid";
  const rerankEnabled = cfg.kb.rerank.enabled !== false;
  const embedModel = cfg.kb.embedding.model;
  const embedDim = cfg.kb.embedding.dimensions;
  const search = cfg.kb.search;
  const topK = opts.top_k ?? search.default_return_chunks;
  const tokenBudget = opts.token_budget ?? search.max_context_tokens;
  const cpt = cfg.kb.chunking.chars_per_token;

  const kb = await db.get<{
    kb_name: string;
    status: string;
    embedding_model: string;
    embedding_dim: number;
    chunk_count: number;
    updated_at: number;
  }>("SELECT kb_name, status, embedding_model, embedding_dim, chunk_count, updated_at FROM knowledge_bases WHERE kb_name = ?", kbName);
  if (!kb) {
    return { kb_name: kbName, query, results: [], token_count_estimate: 0, error: `Knowledge base "${kbName}" not found.` };
  }
  if (kb.status !== "ready") {
    return {
      kb_name: kbName,
      query,
      results: [],
      token_count_estimate: 0,
      error: `Knowledge base "${kbName}" is not ready (status=${kb.status}); rebuild it before searching.`,
    };
  }
  if (kb.embedding_model !== embedModel || Number(kb.embedding_dim) !== embedDim) {
    return {
      kb_name: kbName,
      query,
      results: [],
      token_count_estimate: 0,
      error: `Embedding mismatch for "${kbName}": index uses ${kb.embedding_model}/${kb.embedding_dim}d but config expects ${embedModel}/${embedDim}d. Rebuild the KB.`,
    };
  }
  if (!query.trim()) {
    return { kb_name: kbName, query, results: [], token_count_estimate: 0, error: "Empty query." };
  }

  // 1) Query embedding
  let queryVector: Float32Array | null = null;
  if (mode !== "bm25") {
    if (opts.queryVector) {
      queryVector = opts.queryVector;
    } else {
      try {
        const vecs = await embedTexts([query], {
          model: embedModel,
          dimensions: embedDim,
          batchSize: 1,
          timeoutSeconds: cfg.kb.embedding.timeout_seconds,
          baseUrl: cfg.kb.embedding.base_url ?? cfg.providers.openrouter.base_url,
          apiKey: cfg.resolved.secrets.kbEmbeddingApiKey,
          fetchImpl: opts.fetchImpl,
        });
        queryVector = vecs[0]!;
      } catch (error) {
        return {
          kb_name: kbName,
          query,
          results: [],
          token_count_estimate: 0,
          error: `Query embedding failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
  }

  // 2) Vector candidates
  const vectorRanked: number[] = [];
  if (mode !== "bm25" && queryVector) {
    const matrix = await loadVectorMatrix(
      db,
      kbName,
      embedDim,
      Number(kb.updated_at),
      Number(kb.chunk_count),
      cfg.kb.search.vector_cache_max_mb * 1024 * 1024,
    );
    const n = matrix.ids.length;
    const dims = matrix.dims;
    const scores = new Float32Array(n);
    const mat = matrix.matrix;
    for (let i = 0; i < n; i++) {
      let dot = 0;
      const base = i * dims;
      for (let j = 0; j < dims; j++) dot += mat[base + j]! * queryVector[j]!;
      scores[i] = dot;
    }
    const top = topKFromScores(scores, search.vector_top_k);
    for (const item of top) vectorRanked.push(matrix.ids[item.index]!);
  }

  // 3) BM25 candidates
  const bm25Ranked: number[] = [];
  if (mode !== "vector") {
    const ftsQuery = sanitizeFtsQuery(query);
    if (ftsQuery) {
      try {
        const rows = await db.all<{ chunk_id: number; rank: number }>(
          `SELECT c.chunk_id AS chunk_id, bm25(kb_chunks_fts) AS rank
           FROM kb_chunks_fts f
           JOIN kb_chunks c ON c.chunk_id = f.rowid
           JOIN kb_documents d ON d.doc_id = c.doc_id
           WHERE kb_chunks_fts MATCH ? AND c.kb_name = ? AND c.page_status = 'searchable' AND d.status = 'indexed'
           ORDER BY rank ASC LIMIT ?`,
          ftsQuery,
          kbName,
          search.bm25_top_k,
        );
        for (const row of rows) bm25Ranked.push(Number(row.chunk_id));
      } catch {
        // A malformed FTS query must never break retrieval; skip BM25 for it.
      }
    }
  }

  // 4) RRF fusion
  const rrf = new Map<number, number>();
  const rrfK = search.rrf_k;
  vectorRanked.forEach((id, i) => {
    rrf.set(id, (rrf.get(id) ?? 0) + 1 / (rrfK + i + 1));
  });
  bm25Ranked.forEach((id, i) => {
    rrf.set(id, (rrf.get(id) ?? 0) + 1 / (rrfK + i + 1));
  });
  let candidates = [...rrf.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, search.rerank_top_k)
    .map(([chunk_id, score]) => ({ chunk_id, score }));

  if (candidates.length === 0) {
    return { kb_name: kbName, query, results: [], token_count_estimate: 0 };
  }

  // 5) Load chunk details
  const placeholders = candidates.map(() => "?").join(",");
  const detailRows = await db.all<{
    chunk_id: number;
    doc_id: string;
    file_name: string;
    text: string;
    page_index: number | null;
    page_label: string | null;
    source_digest: string | null;
  }>(
    `SELECT c.chunk_id, c.doc_id, c.text, c.page_index, c.page_label, c.source_digest, d.file_name
     FROM kb_chunks c JOIN kb_documents d ON d.doc_id = c.doc_id
     WHERE c.chunk_id IN (${placeholders})`,
    ...candidates.map((c) => c.chunk_id),
  );
  const details = new Map(detailRows.map((r) => [Number(r.chunk_id), r]));

  // 6) Rerank (falls back to RRF order on any failure)
  let ranked: { chunk_id: number; score: number }[] = candidates;
  let rerankUsed = false;
  let rerankError: string | undefined;
  if (rerankEnabled && !opts.skipRerank && candidates.length > 0) {
    try {
      const docs = candidates.map((c) => details.get(c.chunk_id)?.text ?? "");
      const reranked = await rerankDocuments(query, docs, Math.min(search.rerank_top_k, candidates.length), {
        model: cfg.kb.rerank.model,
        url: cfg.kb.rerank.url,
        apiKey: cfg.resolved.secrets.kbRerankApiKey,
        timeoutSeconds: cfg.kb.rerank.timeout_seconds,
        minScore: cfg.kb.rerank.min_score,
        fetchImpl: opts.fetchImpl,
      });
      rerankUsed = true;
      const seen = new Set<number>();
      const out: { chunk_id: number; score: number }[] = [];
      for (const r of reranked) {
        const cand = candidates[r.index];
        if (!cand || seen.has(cand.chunk_id)) continue;
        if (r.relevance_score < cfg.kb.rerank.min_score) continue;
        seen.add(cand.chunk_id);
        out.push({ chunk_id: cand.chunk_id, score: r.relevance_score });
      }
      if (out.length > 0) ranked = out;
    } catch (error) {
      // rerank enhances quality, never blocks retrieval
      rerankError = error instanceof Error ? error.message : String(error);
    }
  }

  // 7) Pack to budget
  const results: KbSearchHit[] = [];
  let tokensUsed = 0;
  for (const item of ranked) {
    if (results.length >= topK) break;
    const detail = details.get(item.chunk_id);
    if (!detail) continue;
    const remaining = tokenBudget - tokensUsed;
    if (remaining <= 0) break;
    const maxChars = Math.floor(remaining * cpt);
    let text = detail.text;
    if (text.length > maxChars) text = text.slice(0, Math.max(0, maxChars));
    if (!text) continue;
    const est = Math.ceil(text.length / cpt);
    tokensUsed += est;
    results.push({
      chunk_id: Number(detail.chunk_id),
      doc_id: detail.doc_id,
      file_name: detail.file_name,
      page_index: detail.page_index === null ? null : Number(detail.page_index),
      page_label: detail.page_label ?? null,
      text,
      score: item.score,
      source_digest: detail.source_digest ?? null,
    });
  }

  return {
    kb_name: kbName,
    query,
    results,
    token_count_estimate: tokensUsed,
    rerank_used: rerankUsed,
    ...(rerankError ? { rerank_error: rerankError } : {}),
  };
}
