import { OpenRouter } from "@openrouter/sdk";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface EmbedOptions {
  model: string;
  dimensions: number;
  batchSize: number;
  timeoutSeconds: number;
  baseUrl: string; // OpenRouter by default, or a LiteLLM/OpenAI-compatible endpoint
  apiKey: string;
  /** Test hook: when provided, uses raw fetch instead of the OpenRouter SDK. */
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

/** SDK serverURL is the base (`…/api/v1`); it appends `/embeddings` itself. */
function embeddingsServerUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/u, "");
  return trimmed.endsWith("/embeddings") ? trimmed.slice(0, -"/embeddings".length) : trimmed;
}

/** SDK serverURL is the base, stripping a trailing `/rerank` from the configured URL. */
function rerankServerUrl(url: string): string {
  const trimmed = url.replace(/\/+$/u, "");
  return trimmed.endsWith("/rerank") ? trimmed.slice(0, -"/rerank".length) : trimmed;
}

export class EmbeddingError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "EmbeddingError";
  }
}

function errorStatus(error: unknown): number | undefined {
  const e = error as { status?: unknown; statusCode?: unknown; statusText?: unknown } | null;
  if (typeof e?.status === "number") return e.status;
  if (typeof e?.statusCode === "number") return e.statusCode;
  return undefined;
}

function isRetryableEmbeddingError(error: unknown): boolean {
  if (error instanceof EmbeddingError) return error.status === 429 || (error.status ?? 0) >= 500;
  const status = errorStatus(error);
  if (status === undefined) return true; // network/timeout/connection issues
  if (status === 429 || status >= 500) return true;
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 422) return false;
  return false;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function vectorsFromEmbeddingData(
  data: { embedding?: unknown; index?: number }[] | undefined,
  expectedCount: number,
  dimensions: number,
): Float32Array[] {
  if (!Array.isArray(data) || data.length !== expectedCount) {
    throw new EmbeddingError(`embeddings response count mismatch: expected ${expectedCount}, got ${Array.isArray(data) ? data.length : "none"}`);
  }
  const ordered = data.every((d) => typeof d.index === "number")
    ? [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    : data;
  const out: Float32Array[] = [];
  for (const item of ordered) {
    const raw = item.embedding;
    if (!Array.isArray(raw) || raw.length !== dimensions) {
      throw new EmbeddingError(
        `embedding dimension mismatch: expected ${dimensions}, got ${Array.isArray(raw) ? raw.length : typeof raw === "string" ? "base64/String" : "none"}`,
      );
    }
    const vector = new Float32Array(raw as number[]);
    l2NormalizeInPlace(vector);
    out.push(vector);
  }
  return out;
}

async function embedBatchRaw(batch: string[], opts: EmbedOptions, fetchImpl: FetchLike): Promise<Float32Array[]> {
  const response = await fetchImpl(embeddingsUrl(opts.baseUrl), {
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
    throw new EmbeddingError(`embeddings request failed: HTTP ${response.status} ${bodyText.slice(0, 300)}`, response.status);
  }
  const json = (await response.json()) as { data?: { embedding?: unknown; index?: number }[] };
  return vectorsFromEmbeddingData(json.data, batch.length, opts.dimensions);
}

async function embedBatchSdk(batch: string[], opts: EmbedOptions): Promise<Float32Array[]> {
  const client = new OpenRouter({
    apiKey: opts.apiKey,
    serverURL: embeddingsServerUrl(opts.baseUrl),
    timeoutMs: opts.timeoutSeconds * 1000,
  });
  const response = await client.embeddings.generate({
    requestBody: {
      model: opts.model,
      input: batch,
      encodingFormat: "float",
    },
  });
  const body = (typeof response === "string" ? JSON.parse(response) : response) as {
    data?: { embedding?: unknown; index?: number }[];
  };
  return vectorsFromEmbeddingData(body.data, batch.length, opts.dimensions);
}

/**
 * POST /embeddings in batches (cohere/embed-5-fast via the OpenRouter SDK by default,
 * or any OpenAI-compatible endpoint such as LiteLLM via kb.embedding.base_url).
 * Retries transient 429/5xx up to 3 tries. Returns unit-normalized Float32Array vectors.
 */
export async function embedTexts(texts: readonly string[], opts: EmbedOptions): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  if (!opts.apiKey || !opts.apiKey.trim()) throw new EmbeddingError("No embedding API key configured (set kb.embedding.api_key or api_key_env)");
  const batchSize = Math.max(1, opts.batchSize);
  const attempts = opts.retry?.attempts ?? 3;
  const delayMs = opts.retry?.delayMs ?? 250;
  const out: Float32Array[] = [];

  for (let start = 0; start < texts.length; start += batchSize) {
    const batch = texts.slice(start, start + batchSize);
    let lastError: unknown;
    let success = false;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const vectors = opts.fetchImpl ? await embedBatchRaw(batch, opts, opts.fetchImpl) : await embedBatchSdk(batch, opts);
        out.push(...vectors);
        success = true;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < attempts && isRetryableEmbeddingError(error)) {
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
  /** Test hook: when provided, uses raw fetch instead of the OpenRouter SDK. */
  fetchImpl?: FetchLike;
}

export interface RerankDocument {
  index: number;
  relevance_score: number;
}

function normalizeRerankResults(rawResults: unknown): RerankDocument[] {
  if (!Array.isArray(rawResults)) throw new Error("rerank response missing results[]");
  return rawResults
    .map((r) => {
      const obj = r as { index?: unknown; relevanceScore?: unknown; relevance_score?: unknown };
      return { index: Number(obj.index), relevance_score: Number(obj.relevanceScore ?? obj.relevance_score) };
    })
    .filter((r) => Number.isFinite(r.index) && Number.isFinite(r.relevance_score))
    .sort((a, b) => b.relevance_score - a.relevance_score);
}

async function rerankRaw(query: string, documents: string[], topN: number, opts: RerankOptions, fetchImpl: FetchLike): Promise<RerankDocument[]> {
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
  const json = (await response.json()) as { results?: unknown };
  return normalizeRerankResults(json.results);
}

async function rerankSdk(query: string, documents: string[], topN: number, opts: RerankOptions): Promise<RerankDocument[]> {
  const client = new OpenRouter({
    apiKey: opts.apiKey,
    serverURL: rerankServerUrl(opts.url),
    timeoutMs: opts.timeoutSeconds * 1000,
  });
  const response = await client.rerank.rerank({
    requestBody: { model: opts.model, query, documents, topN },
  });
  const body = (typeof response === "string" ? JSON.parse(response) : response) as { results?: unknown };
  return normalizeRerankResults(body.results);
}

/**
 * Rerank candidates (OpenRouter SDK by default; raw fetch for the LiteLLM/Cohere-compatible
 * URL when kb.rerank.url points elsewhere — both use the same Cohere-style /rerank route).
 * Callers treat failures as non-fatal (fall back to RRF order).
 */
export async function rerankDocuments(query: string, documents: string[], topN: number, opts: RerankOptions): Promise<RerankDocument[]> {
  if (!opts.apiKey || !opts.apiKey.trim()) throw new Error("No rerank API key configured (set kb.rerank.api_key or api_key_env)");
  if (opts.fetchImpl) return rerankRaw(query, documents, topN, opts, opts.fetchImpl);
  return rerankSdk(query, documents, topN, opts);
}
