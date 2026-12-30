import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Db } from "../db/database.js";
import type { ResolvedConfig } from "../config.js";
import { loadPdfOutline, renderPdfPagePng } from "./parse.js";

export interface ReadSourceInput {
  kbName: string;
  docId?: string;
  pageIndex?: number;
  chunkId?: number;
  offset?: number;
  limitChars?: number;
}

export interface ReadSourceChunkMeta {
  chunk_id: number;
  chunk_index: number;
  page_index: number | null;
  page_label: string | null;
}

export interface ReadSourceResult {
  kb_name: string;
  error?: string;
  doc_id?: string;
  file_name?: string;
  page_index?: number | null;
  page_label?: string | null;
  offset: number;
  next_offset: number | null;
  total_chars: number;
  text: string;
  chunks: ReadSourceChunkMeta[];
}

/** Paginated chunk reads by document/page/chunk with locators and next_offset. */
export async function readSource(db: Db, _cfg: ResolvedConfig, input: ReadSourceInput): Promise<ReadSourceResult> {
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  const limitChars = Math.min(20000, Math.max(1, Math.floor(input.limitChars ?? 4000)));

  if (input.chunkId !== undefined) {
    const row = await db.get<{
      chunk_id: number;
      doc_id: string;
      kb_name: string;
      chunk_index: number;
      page_index: number | null;
      page_label: string | null;
      text: string;
      file_name: string;
    }>(
      `SELECT c.chunk_id, c.doc_id, c.kb_name, c.chunk_index, c.page_index, c.page_label, c.text, d.file_name
       FROM kb_chunks c JOIN kb_documents d ON d.doc_id = c.doc_id
       WHERE c.chunk_id = ? AND c.kb_name = ?`,
      input.chunkId,
      input.kbName,
    );
    if (!row) return { kb_name: input.kbName, error: `Chunk ${input.chunkId} not found in KB "${input.kbName}".`, offset, next_offset: null, total_chars: 0, text: "", chunks: [] };
    const full = row.text;
    const text = full.slice(offset, offset + limitChars);
    const next = offset + text.length < full.length ? offset + text.length : null;
    return {
      kb_name: input.kbName,
      doc_id: row.doc_id,
      file_name: row.file_name,
      page_index: row.page_index ?? null,
      page_label: row.page_label ?? null,
      offset,
      next_offset: next,
      total_chars: full.length,
      text,
      chunks: [{ chunk_id: Number(row.chunk_id), chunk_index: Number(row.chunk_index), page_index: row.page_index ?? null, page_label: row.page_label ?? null }],
    };
  }

  const where: string[] = ["c.kb_name = ?", "d.status = 'indexed'"];
  const params: (string | number)[] = [input.kbName];
  if (input.docId) {
    where.push("c.doc_id = ?");
    params.push(input.docId);
  }
  if (input.pageIndex !== undefined) {
    where.push("c.page_index = ?");
    params.push(input.pageIndex);
  }
  const rows = await db.all<{
    chunk_id: number;
    doc_id: string;
    chunk_index: number;
    page_index: number | null;
    page_label: string | null;
    text: string;
    file_name: string;
  }>(
    `SELECT c.chunk_id, c.doc_id, c.chunk_index, c.page_index, c.page_label, c.text, d.file_name
     FROM kb_chunks c JOIN kb_documents d ON d.doc_id = c.doc_id
     WHERE ${where.join(" AND ")}
     ORDER BY c.doc_id ASC, c.chunk_index ASC`,
    ...params,
  );
  if (rows.length === 0) {
    return { kb_name: input.kbName, error: "No indexed chunks matched the requested document/page.", offset, next_offset: null, total_chars: 0, text: "", chunks: [] };
  }

  const combined = rows.map((r) => r.text).join("\n\n");
  const slice = combined.slice(offset, offset + limitChars);
  const next = offset + slice.length < combined.length ? offset + slice.length : null;
  const first = rows[0]!;
  return {
    kb_name: input.kbName,
    doc_id: first.doc_id,
    file_name: first.file_name,
    page_index: input.pageIndex !== undefined ? input.pageIndex : first.page_index ?? null,
    page_label: first.page_label ?? null,
    offset,
    next_offset: next,
    total_chars: combined.length,
    text: slice,
    chunks: rows.map((r) => ({
      chunk_id: Number(r.chunk_id),
      chunk_index: Number(r.chunk_index),
      page_index: r.page_index ?? null,
      page_label: r.page_label ?? null,
    })),
  };
}

export interface ReadPageImageResult {
  kb_name: string;
  error?: string;
  image_base64?: string;
  mime_type?: "image/png";
  file_name?: string;
  page_index?: number;
  page_label?: string | null;
  width?: number;
  height?: number;
  cache_path?: string;
}

/** Renders a PDF page via mupdf WASM into the cache and returns PNG bytes (base64). */
export async function readPageImage(
  db: Db,
  cfg: ResolvedConfig,
  input: { kbName: string; docId: string; pageIndex: number; pageLabel?: string | null },
): Promise<ReadPageImageResult> {
  const doc = await db.get<{
    doc_id: string;
    kb_name: string;
    file_name: string;
    rel_raw_path: string;
    format: string;
    page_count: number | null;
    status: string;
  }>("SELECT doc_id, kb_name, file_name, rel_raw_path, format, page_count, status FROM kb_documents WHERE doc_id = ? AND kb_name = ?", input.docId, input.kbName);
  if (!doc) return { kb_name: input.kbName, error: `Document ${input.docId} not found in KB "${input.kbName}".` };
  if (doc.format !== "pdf") {
    return { kb_name: input.kbName, error: `read_page_image only supports PDF documents (${doc.file_name} is ${doc.format}); cite file and excerpt instead.` };
  }
  const pageIndex = Math.floor(input.pageIndex);
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || (doc.page_count !== null && pageIndex >= doc.page_count)) {
    return { kb_name: input.kbName, error: `page_index ${input.pageIndex} out of range for ${doc.file_name}.` };
  }

  const cacheDir = path.join(cfg.resolved.paths.pagesDir, doc.doc_id);
  const cachePath = path.join(cacheDir, `page_${pageIndex}.png`);
  let png: Uint8Array | null = null;
  try {
    await stat(cachePath);
    png = new Uint8Array(await readFile(cachePath));
  } catch {
    png = null;
  }
  let width = 0;
  let height = 0;
  if (!png) {
    const rawPath = path.join(cfg.resolved.paths.kbDir, input.kbName, doc.rel_raw_path);
    const bytes = new Uint8Array(await readFile(rawPath));
    const rendered = renderPdfPagePng(bytes, pageIndex, 2);
    png = rendered.png;
    width = rendered.width;
    height = rendered.height;
    await mkdir(cacheDir, { recursive: true });
    await writeFile(cachePath, png);
  } else {
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    width = view.getUint32(16, false);
    height = view.getUint32(20, false);
  }

  let pageLabel: string | null = input.pageLabel ?? null;
  if (pageLabel === null) {
    const chunk = await db.get<{ page_label: string | null }>(
      "SELECT page_label FROM kb_chunks WHERE doc_id = ? AND page_index = ? LIMIT 1",
      doc.doc_id,
      pageIndex,
    );
    pageLabel = chunk?.page_label ?? String(pageIndex + 1);
  }

  return {
    kb_name: input.kbName,
    image_base64: Buffer.from(png).toString("base64"),
    mime_type: "image/png",
    file_name: doc.file_name,
    page_index: pageIndex,
    page_label: pageLabel,
    width,
    height,
    cache_path: cachePath,
  };
}

export interface KbTocDocument {
  doc_id: string;
  file_name: string;
  format: string;
  outline: { title: string; page: number | null; depth?: number }[];
  sampled: boolean;
}

/** PDF bookmark outline via mupdf, else sampled section headings from chunks. */
export async function getKbToc(
  db: Db,
  cfg: ResolvedConfig,
  input: { kbName: string; docId?: string },
): Promise<{ kb_name: string; documents: KbTocDocument[]; error?: string }> {
  const kb = await db.get<{ kb_name: string }>("SELECT kb_name FROM knowledge_bases WHERE kb_name = ?", input.kbName);
  if (!kb) return { kb_name: input.kbName, documents: [], error: `Knowledge base "${input.kbName}" not found.` };
  const docs = await db.all<{ doc_id: string; file_name: string; format: string; rel_raw_path: string }>(
    input.docId
      ? "SELECT doc_id, file_name, format, rel_raw_path FROM kb_documents WHERE kb_name = ? AND doc_id = ? AND status = 'indexed' ORDER BY file_name"
      : "SELECT doc_id, file_name, format, rel_raw_path FROM kb_documents WHERE kb_name = ? AND status = 'indexed' ORDER BY file_name",
    ...(input.docId ? [input.kbName, input.docId] : [input.kbName]),
  );
  const out: KbTocDocument[] = [];
  for (const doc of docs) {
    let outline: { title: string; page: number | null; depth?: number }[] = [];
    let sampled = false;
    if (doc.format === "pdf") {
      try {
        const rawPath = path.join(cfg.resolved.paths.kbDir, input.kbName, doc.rel_raw_path);
        const bytes = new Uint8Array(await readFile(rawPath));
        outline = loadPdfOutline(bytes, 3);
      } catch {
        outline = [];
      }
    }
    if (outline.length === 0) {
      sampled = true;
      const chunks = await db.all<{ page_index: number | null; page_label: string | null; text: string }>(
        "SELECT page_index, page_label, text FROM kb_chunks WHERE doc_id = ? AND page_status = 'searchable' ORDER BY chunk_index ASC LIMIT 400",
        doc.doc_id,
      );
      const seenPages = new Set<string>();
      for (const chunk of chunks) {
        const lines = chunk.text.split(/\r?\n/u).map((l) => l.trim()).filter((l) => l.length > 0);
        for (const line of lines.slice(0, 6)) {
          const heading = /^#{1,4}\s+(.+)$/u.exec(line)?.[1] ?? (/^(\d+(?:\.\d+)*)[.)]?\s+(\S.{3,90})$/u.exec(line)?.[0]);
          if (heading && heading.length <= 100) {
            const key = `${chunk.page_index ?? ""}|${heading}`;
            if (!seenPages.has(key)) {
              seenPages.add(key);
              outline.push({ title: heading.trim(), page: chunk.page_index });
            }
            if (outline.length >= 60) break;
          }
        }
        if (outline.length >= 60) break;
        if (outline.length === 0 && lines[0] && lines[0].length <= 90 && !seenPages.has(`${chunk.page_index ?? ""}|first`)) {
          seenPages.add(`${chunk.page_index ?? ""}|first`);
          outline.push({ title: lines[0], page: chunk.page_index });
        }
      }
      if (outline.length > 60) outline = outline.slice(0, 60);
    }
    out.push({ doc_id: doc.doc_id, file_name: doc.file_name, format: doc.format, outline, sampled });
  }
  return { kb_name: input.kbName, documents: out };
}

export async function listKbDocuments(db: Db, kbName: string): Promise<{
  kb_name: string;
  documents: { doc_id: string; file_name: string; format: string; page_count: number | null; status: string; needs_ocr_pages: number; sha256: string | null; chunks?: number }[];
  error?: string;
}> {
  const kb = await db.get<{ kb_name: string }>("SELECT kb_name FROM knowledge_bases WHERE kb_name = ?", kbName);
  if (!kb) return { kb_name: kbName, documents: [], error: `Knowledge base "${kbName}" not found.` };
  const docs = await db.all<{
    doc_id: string;
    file_name: string;
    format: string;
    page_count: number | null;
    status: string;
    needs_ocr_pages: number;
    sha256: string | null;
    chunks: number;
  }>(
    `SELECT d.doc_id, d.file_name, d.format, d.page_count, d.status, d.needs_ocr_pages, d.sha256,
            (SELECT COUNT(*) FROM kb_chunks c WHERE c.doc_id = d.doc_id) AS chunks
     FROM kb_documents d WHERE d.kb_name = ? ORDER BY d.file_name`,
    kbName,
  );
  return { kb_name: kbName, documents: docs.map((d) => ({ ...d, chunks: Number(d.chunks ?? 0) })) };
}
