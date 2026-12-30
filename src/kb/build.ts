import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Db } from "../db/database.js";
import type { ResolvedConfig } from "../config.js";
import { chunkDocument } from "./chunk.js";
import { embedTexts, vectorToBlob, blobToFloat32, l2Norm, type FetchLike } from "./embed.js";
import { detectFormat, parseDocument, type DocFormat } from "./parse.js";

export const CHUNKER_VERSION = "page-aware-v1";

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function embeddingSignature(model: string, dimensions: number): string {
  return sha256Hex(`${model}:${dimensions}`).slice(0, 16);
}

export interface BuildKbDebugOptions {
  embedImpl?: (texts: string[]) => Float32Array[] | Promise<Float32Array[]>;
  fetchImpl?: FetchLike;
  log?: (line: string) => void;
}

export interface BuildKbInput {
  kbName: string;
  files: string[];
  mode?: "build" | "add" | "rebuild";
  now?: number;
}

export interface BuiltDocumentSummary {
  file_name: string;
  doc_id: string | null;
  format: DocFormat;
  chunks: number;
  needs_ocr_pages: number;
  skipped?: boolean;
  error?: string;
}

export interface BuildKbResult {
  ok: boolean;
  kb_name: string;
  status: "ready" | "failed";
  job_id: string;
  chunk_count: number;
  documents: BuiltDocumentSummary[];
  failed: { file_name: string; error: string }[];
  skipped_chunk_count?: number;
}

const KB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

async function writeRawFile(rawDir: string, fileName: string, bytes: Uint8Array, sha: string): Promise<string> {
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length);
  let candidate = fileName;
  for (let i = 0; i < 50; i++) {
    const dest = path.join(rawDir, candidate);
    try {
      const existing = await readFile(dest);
      if (sha256Hex(existing) === sha) return candidate; // identical content already there
      candidate = `${stem}-${sha.slice(0, 8)}${i > 0 ? `-${i}` : ""}${ext}`;
      continue;
    } catch {
      await writeFile(dest, bytes);
      return candidate;
    }
  }
  throw new Error(`Could not find a collision-free raw file name for ${fileName}`);
}

/**
 * Deterministic KB build/add/rebuild: MuPDF parse → page-aware chunking → OpenRouter
 * embeddings → per-document atomic publish (chunks invisible until indexed).
 * Writes only KB domain tables; safe beside a running server (short transactions).
 */
export async function buildKb(
  db: Db,
  cfg: ResolvedConfig,
  input: BuildKbInput,
  debug: BuildKbDebugOptions = {},
): Promise<BuildKbResult> {
  const mode = input.mode ?? "build";
  const now = input.now ?? Date.now() / 1000;
  const log = debug.log ?? (() => {});

  if (!KB_NAME_RE.test(input.kbName)) throw new Error(`Invalid kb name "${input.kbName}"`);
  if (input.files.length === 0) throw new Error("No input files given");
  const uniqueFiles = [...new Set(input.files)];
  const embedModel = cfg.kb.embedding.model;
  const embedDim = cfg.kb.embedding.dimensions;

  const existingKb = await db.get<{ kb_name: string; status: string }>(
    "SELECT kb_name, status FROM knowledge_bases WHERE kb_name = ?",
    input.kbName,
  );
  if (mode === "build" && existingKb) {
    throw new Error(`KB "${input.kbName}" already exists; use mode "add" or "rebuild" explicitly.`);
  }
  const wasReady = existingKb?.status === "ready";

  const jobId = randomUUID();
  await db.run(
    "INSERT INTO kb_jobs (job_id, kb_name, job_type, status, input_json, stats_json, error, created_at, updated_at) VALUES (?, ?, ?, 'running', ?, NULL, NULL, ?, ?)",
    jobId,
    input.kbName,
    mode,
    JSON.stringify({ files: uniqueFiles, mode }),
    now,
    now,
  );

  const signature = embeddingSignature(embedModel, embedDim);
  if (!existingKb) {
    await db.run(
      `INSERT INTO knowledge_bases (kb_name, rel_dir, embedding_model, embedding_dim, embedding_signature, chunker_version, status, chunk_count, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'building', 0, NULL, ?, ?)`,
      input.kbName,
      input.kbName,
      embedModel,
      embedDim,
      signature,
      CHUNKER_VERSION,
      now,
      now,
    );
  } else if (mode === "rebuild") {
    await db.run("DELETE FROM kb_documents WHERE kb_name = ?", input.kbName);
    await db.run(
      `UPDATE knowledge_bases SET embedding_model = ?, embedding_dim = ?, embedding_signature = ?, chunker_version = ?, status = 'building', last_error = NULL, updated_at = ? WHERE kb_name = ?`,
      embedModel, embedDim, signature, CHUNKER_VERSION, now, input.kbName,
    );
  } else {
    await db.run("UPDATE knowledge_bases SET updated_at = ? WHERE kb_name = ?", now, input.kbName);
  }

  const kbDir = path.join(cfg.resolved.paths.kbDir, input.kbName);
  const rawDir = path.join(kbDir, "raw");
  await mkdir(rawDir, { recursive: true });

  const embed =
    debug.embedImpl ??
    ((texts: string[]) =>
      embedTexts(texts, {
        model: embedModel,
        dimensions: embedDim,
        batchSize: cfg.kb.embedding.batch_size,
        timeoutSeconds: cfg.kb.embedding.timeout_seconds,
        baseUrl: cfg.kb.embedding.base_url ?? cfg.providers.openrouter.base_url,
        apiKey: cfg.resolved.secrets.kbEmbeddingApiKey,
        fetchImpl: debug.fetchImpl,
      }));

  const documents: BuiltDocumentSummary[] = [];
  const failed: { file_name: string; error: string }[] = [];

  for (const file of uniqueFiles) {
    const baseName = path.basename(file);
    const format = detectFormat(baseName);
    if (!format) {
      failed.push({ file_name: baseName, error: `Unsupported file type: ${baseName}` });
      documents.push({ file_name: baseName, doc_id: null, format: "txt", chunks: 0, needs_ocr_pages: 0, error: "unsupported" });
      continue;
    }
    try {
      const st = await stat(file);
      if (!st.isFile() || st.size === 0) throw new Error("File is missing or empty");
      const bytes = new Uint8Array(await readFile(file));
      const sha = sha256Hex(bytes);
      const destName = await writeRawFile(rawDir, baseName, bytes, sha);

      const existingDoc = await db.get<{ doc_id: string; status: string; sha256: string | null }>(
        "SELECT doc_id, status, sha256 FROM kb_documents WHERE kb_name = ? AND file_name = ?",
        input.kbName,
        destName,
      );
      if (existingDoc && existingDoc.status === "indexed" && existingDoc.sha256 === sha) {
        documents.push({ file_name: destName, doc_id: existingDoc.doc_id, format, chunks: 0, needs_ocr_pages: 0, skipped: true });
        log(`skip ${destName} (already indexed, same sha256)`);
        continue;
      }
      if (existingDoc) {
        await db.run("DELETE FROM kb_documents WHERE doc_id = ?", existingDoc.doc_id);
      }

      const docId = `doc_${sha256Hex(`${input.kbName}:${destName}`).slice(0, 24)}`;
      await db.run(
        `INSERT INTO kb_documents (doc_id, kb_name, file_name, rel_raw_path, format, page_count, sha256, source_digest, parser_signature, status, needs_ocr_pages, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'building', 0, ?)`,
        docId,
        input.kbName,
        destName,
        `raw/${destName}`,
        format,
        null,
        sha,
        sha,
        `mupdf-wasm`,
        now,
      );

      try {
        const parsed = parseDocument(bytes, format);
        const chunked = chunkDocument(parsed, cfg.kb.chunking);
        if (chunked.chunks.length === 0) throw new Error("Document produced no chunks");
        const searchableIdx = chunked.chunks
          .map((c, i) => ({ c, i }))
          .filter(({ c }) => c.page_status === "searchable" && c.text.trim().length > 0)
          .map(({ c }) => c.text);

        const vectors = searchableIdx.length > 0 ? await embed(searchableIdx) : [];
        if (vectors.length !== searchableIdx.length) {
          throw new Error(`Embedding count mismatch: expected ${searchableIdx.length}, got ${vectors.length}`);
        }
        for (const v of vectors) {
          if (v.length !== embedDim) throw new Error(`Embedding dimension mismatch: expected ${embedDim}, got ${v.length}`);
          const norm = l2Norm(v);
          if (!Number.isFinite(norm) || norm === 0) throw new Error("Embedding produced a zero/invalid vector");
        }

        let vi = 0;
        const rows = chunked.chunks.map((c) => {
          let blob: Uint8Array | null = null;
          if (c.page_status === "searchable" && c.text.trim().length > 0) {
            blob = vectorToBlob(vectors[vi]!);
            vi++;
          }
          return { ...c, blob };
        });

        await db.transaction(async (tx) => {
          for (const row of rows) {
            await tx.run(
              `INSERT INTO kb_chunks (legacy_node_id, doc_id, kb_name, chunk_index, page_index, page_label, text, tokens, page_status, source_digest, parser_signature, embedding)
               VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              docId,
              input.kbName,
              row.chunk_index,
              row.page_index,
              row.page_label,
              row.text,
              row.tokens,
              row.page_status,
              sha,
              "mupdf-wasm",
              row.blob ? Buffer.from(row.blob) : null,
            );
          }
          await tx.run(
            "UPDATE kb_documents SET status = 'indexed', page_count = ?, needs_ocr_pages = ? WHERE doc_id = ?",
            parsed.page_count,
            chunked.needs_ocr_pages,
            docId,
          );
        });

        documents.push({ file_name: destName, doc_id: docId, format, chunks: rows.length, needs_ocr_pages: chunked.needs_ocr_pages });
        log(`indexed ${destName}: ${rows.length} chunks (${chunked.needs_ocr_pages} needs_ocr pages)`);
      } catch (docError) {
        await db.run("DELETE FROM kb_documents WHERE doc_id = ?", docId).catch(() => {});
        throw docError;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push({ file_name: baseName, error: message });
      documents.push({ file_name: baseName, doc_id: null, format, chunks: 0, needs_ocr_pages: 0, error: message });
      log(`failed ${baseName}: ${message}`);
    }
  }

  const chunkRow = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM kb_chunks c JOIN kb_documents d ON d.doc_id = c.doc_id
     WHERE c.kb_name = ? AND c.page_status = 'searchable' AND d.status = 'indexed'`,
    input.kbName,
  );
  const chunkCount = Number(chunkRow?.n ?? 0);
  const indexedCount = documents.filter((d) => !d.error).length;
  const finalStatus: "ready" | "failed" = failed.length === 0 || wasReady || indexedCount > 0 ? "ready" : "failed";
  const lastError = failed.length > 0 ? failed.map((f) => `${f.file_name}: ${f.error}`).join("; ").slice(0, 2000) : null;

  await db.run(
    "UPDATE knowledge_bases SET status = ?, chunk_count = ?, last_error = ?, updated_at = ? WHERE kb_name = ?",
    finalStatus,
    chunkCount,
    lastError,
    now + 1,
    input.kbName,
  );
  await db.run(
    "UPDATE kb_jobs SET status = ?, stats_json = ?, error = ?, updated_at = ? WHERE job_id = ?",
    failed.length === 0 ? "done" : indexedCount > 0 ? "done" : "failed",
    JSON.stringify({ documents, failed, chunk_count: chunkCount }),
    lastError,
    now + 1,
    jobId,
  );

  return {
    ok: failed.length === 0,
    kb_name: input.kbName,
    status: finalStatus,
    job_id: jobId,
    chunk_count: chunkCount,
    documents,
    failed,
  };
}

export interface KbDocumentStatus {
  doc_id: string;
  file_name: string;
  format: string;
  status: string;
  page_count: number | null;
  needs_ocr_pages: number;
  chunks: number;
  searchable_chunks: number;
  sha256: string | null;
}

export interface KbStatusPayload {
  kb_name: string;
  status: string;
  embedding_model: string;
  embedding_dim: number;
  embedding_signature: string;
  chunker_version: string;
  chunk_count: number;
  last_error: string | null;
  updated_at: number;
  documents: KbDocumentStatus[];
  recent_jobs: { job_id: string; job_type: string; status: string; error: string | null; updated_at: number }[];
}

export async function kbStatus(db: Db, kbName: string): Promise<KbStatusPayload | undefined> {
  const kb = await db.get<{
    kb_name: string;
    status: string;
    embedding_model: string;
    embedding_dim: number;
    embedding_signature: string;
    chunker_version: string;
    chunk_count: number;
    last_error: string | null;
    updated_at: number;
  }>("SELECT * FROM knowledge_bases WHERE kb_name = ?", kbName);
  if (!kb) return undefined;
  const docs = await db.all<{
    doc_id: string;
    file_name: string;
    format: string;
    status: string;
    page_count: number | null;
    needs_ocr_pages: number;
    sha256: string | null;
    chunks: number;
    searchable_chunks: number;
  }>(
    `SELECT d.doc_id, d.file_name, d.format, d.status, d.page_count, d.needs_ocr_pages, d.sha256,
            COUNT(c.chunk_id) AS chunks,
            SUM(CASE WHEN c.page_status = 'searchable' THEN 1 ELSE 0 END) AS searchable_chunks
     FROM kb_documents d LEFT JOIN kb_chunks c ON c.doc_id = d.doc_id
     WHERE d.kb_name = ? GROUP BY d.doc_id ORDER BY d.file_name`,
    kbName,
  );
  const jobs = await db.all<{ job_id: string; job_type: string; status: string; error: string | null; updated_at: number }>(
    "SELECT job_id, job_type, status, error, updated_at FROM kb_jobs WHERE kb_name = ? ORDER BY updated_at DESC LIMIT 10",
    kbName,
  );
  return {
    kb_name: kb.kb_name,
    status: kb.status,
    embedding_model: kb.embedding_model,
    embedding_dim: kb.embedding_dim,
    embedding_signature: kb.embedding_signature,
    chunker_version: kb.chunker_version,
    chunk_count: kb.chunk_count,
    last_error: kb.last_error,
    updated_at: kb.updated_at,
    documents: docs.map((d) => ({
      ...d,
      chunks: Number(d.chunks ?? 0),
      searchable_chunks: Number(d.searchable_chunks ?? 0),
    })),
    recent_jobs: jobs,
  };
}

export async function kbList(db: Db): Promise<{
  kb_name: string;
  status: string;
  embedding_model: string;
  embedding_dim: number;
  chunk_count: number;
  document_count: number;
  updated_at: number;
}[]> {
  const rows = await db.all<{
    kb_name: string;
    status: string;
    embedding_model: string;
    embedding_dim: number;
    chunk_count: number;
    updated_at: number;
    document_count: number;
  }>(
    `SELECT k.kb_name, k.status, k.embedding_model, k.embedding_dim, k.chunk_count, k.updated_at,
            (SELECT COUNT(*) FROM kb_documents d WHERE d.kb_name = k.kb_name AND d.status = 'indexed') AS document_count
     FROM knowledge_bases k ORDER BY k.kb_name`,
  );
  return rows.map((r) => ({ ...r, document_count: Number(r.document_count ?? 0), chunk_count: Number(r.chunk_count ?? 0) }));
}

/** Assert helper useful for build/test: check every blob decodes to dimension floats with unit norm. */
export function checkEmbeddingBlob(blob: Uint8Array, dim: number): { ok: boolean; norm: number } {
  const vector = blobToFloat32(blob);
  if (vector.length !== dim) return { ok: false, norm: Number.NaN };
  const norm = l2Norm(vector);
  return { ok: Math.abs(norm - 1) <= 1e-3, norm };
}
