export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface EmbedOptions {
  model: string;
  dimensions: number;
  batchSize: number;
  timeoutSeconds: number;
  baseUrl: string;
  apiKey: string;
  fetchImpl?: FetchLike;
  retry?: { attempts?: number; delayMs?: number };
}

export function l2NormalizeInPlace(vector: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i]! * vector[i]!;
  if (sum <= 0) return vector;
  const inv = 1 / Math.sqrt(sum);
  for (let i = 0; i < vector.length; i++) vector[i] = vector[i]! * inv;
  return vector;
}

export function l2Norm(vector: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i]! * vector[i]!;
  return Math.sqrt(sum);
}

/** Exact float32→BLOB bytes (8,192 bytes for 2048 dims). */
export function vectorToBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer.slice(vector.byteOffset, vector.byteOffset + vector.byteLength));
}

export function blobToFloat32(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

function embeddingsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/u, "");
  return trimmed.endsWith("/embeddings") ? trimmed : `${trimmed}/embeddings`;
}

export class EmbeddingError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "EmbeddingError";
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * POST /embeddings in batches (cohere/embed-5-fast via OpenRouter), retrying transient
 * HTTP 429/5xx up to 3 tries. Returns unit-normalized Float32Array vectors in input order.
 */
export async function embedTexts(texts: readonly string[], opts: EmbedOptions): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  if (!opts.apiKey || !opts.apiKey.trim()) throw new EmbeddingError("No embedding API key configured (set kb.embedding.api_key or api_key_env)");
  const fetchImpl: FetchLike = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const batchSize = Math.max(1, opts.batchSize);
  const attempts = opts.retry?.attempts ?? 3;
  const delayMs = opts.retry?.delayMs ?? 250;
  const out: Float32Array[] = [];
  const url = embeddingsUrl(opts.baseUrl);

  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    let lastError: unknown;
    let success = false;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const response = await fetchImpl(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${opts.apiKey}`,
          },
          body: JSON.stringify({ model: opts.model, input: batch }),
          signal: AbortSignal.timeout(opts.timeoutSeconds * 1000),
        });
        if (!response.ok) {
          const bodyText = await response.text().catch(() => "");
          const err = new EmbeddingError(`embeddings request failed: HTTP ${response.status} ${bodyText.slice(0, 300)}`, response.status);
          if (response.status === 429 || response.status >= 500) {
            lastError = err;
            if (attempt < attempts) {
              await sleep(delayMs * attempt);
              continue;
            }
          }
          throw err;
        }
        const json = (await response.json()) as { data?: { embedding?: number[]; index?: number }[] };
        const data = json.data;
        if (!Array.isArray(data) || data.length !== batch.length) {
          throw new EmbeddingError(`embeddings response count mismatch: expected ${batch.length}, got ${Array.isArray(data) ? data.length : "none"}`);
        }
        const ordered = data.every((d) => typeof d.index === "number")
          ? [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
          : data;
        for (const item of ordered) {
          const raw = item.embedding;
          if (!Array.isArray(raw) || raw.length !== opts.dimensions) {
            throw new EmbeddingError(`embedding dimension mismatch: expected ${opts.dimensions}, got ${Array.isArray(raw) ? raw.length : "none"}`);
          }
          const vector = new Float32Array(raw);
          l2NormalizeInPlace(vector);
          out.push(vector);
        }
        success = true;
        break;
      } catch (error) {
        lastError = error;
        const retryable = error instanceof EmbeddingError ? error.status === 429 || (error.status ?? 0) >= 500 : true;
        if (attempt < attempts && retryable) {
          await sleep(delayMs * attempt);
          continue;
        }
        throw error;
      }
    }
    if (!success) throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
  return out;
}

export interface RerankOptions {
  model: string;
  url: string;
  apiKey: string;
  timeoutSeconds: number;
  minScore: number;
  fetchImpl?: FetchLike;
}

export interface RerankDocument {
  index: number;
  relevance_score: number;
}

/**
 * Cohere-style /rerank via OpenRouter. Callers treat failures as non-fatal
 * (fall back to RRF order) — this function throws only on HTTP/parse failure.
 */
export async function rerankDocuments(query: string, documents: string[], topN: number, opts: RerankOptions): Promise<RerankDocument[]> {
  if (!opts.apiKey || !opts.apiKey.trim()) throw new Error("No rerank API key configured (set kb.rerank.api_key or api_key_env)");
  const fetchImpl: FetchLike = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const response = await fetchImpl(opts.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${opts.apiKey}`,
    },
    body: JSON.stringify({ model: opts.model, query, documents, top_n: topN }),
    signal: AbortSignal.timeout(opts.timeoutSeconds * 1000),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`rerank failed: HTTP ${response.status} ${text.slice(0, 200)}`);
  }
  const json = (await response.json()) as { results?: RerankDocument[] };
  if (!Array.isArray(json.results)) throw new Error("rerank response missing results[]");
  return json.results
    .filter((r) => Number.isFinite(r.index) && Number.isFinite(r.relevance_score))
    .sort((a, b) => b.relevance_score - a.relevance_score);
}
