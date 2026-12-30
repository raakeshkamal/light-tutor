import type { ParsedDocument } from "./parse.js";

export interface ChunkingOptions {
  target_tokens: number;
  overlap_tokens: number;
  chars_per_token: number;
}

export interface ChunkDraft {
  chunk_index: number;
  page_index: number | null;
  page_label: string | null;
  text: string;
  tokens: number;
  page_status: "searchable" | "needs_ocr";
}

export interface ChunkedDocument {
  chunks: ChunkDraft[];
  needs_ocr_pages: number;
}

const OCR_MIN_CHARS = 20;

/** Splits text into ~targetChars windows with overlap, preferring paragraph/sentence boundaries. */
export function splitTextWindowed(text: string, targetChars: number, overlapChars: number): string[] {
  const source = text.trim();
  if (!source) return [];
  if (source.length <= targetChars) return [source];

  const out: string[] = [];
  let start = 0;
  while (start < source.length) {
    let end = Math.min(source.length, start + targetChars);
    if (end < source.length) {
      const minBreak = start + Math.floor(targetChars * 0.55);
      const candidates: number[] = [];
      const para = source.lastIndexOf("\n\n", end);
      const line = source.lastIndexOf("\n", end);
      const sentence = Math.max(source.lastIndexOf(". ", end), source.lastIndexOf("? ", end), source.lastIndexOf("! ", end));
      for (const pos of [para, sentence + 1, line]) {
        if (pos > minBreak) candidates.push(pos);
      }
      if (candidates.length > 0) end = Math.max(...candidates);
    }
    const piece = source.slice(start, end).trim();
    if (piece) out.push(piece);
    if (end >= source.length) break;
    let next = Math.max(start + 1, end - overlapChars);
    // Align the overlap start to a word boundary when close.
    if (next > end) next = end;
    const ws = source.indexOf(" ", next);
    if (ws !== -1 && ws < next + 40 && ws < end) next = ws + 1;
    start = next;
  }
  return out;
}

/**
 * Page-aware chunking: chunks never cross PDF page boundaries so each PDF chunk
 * has one exact page_index/page_label. Low-text PDF pages become needs_ocr chunks.
 */
export function chunkDocument(parsed: ParsedDocument, opts: ChunkingOptions): ChunkedDocument {
  const targetChars = Math.max(1, Math.round(opts.target_tokens * opts.chars_per_token));
  const overlapChars = Math.max(0, Math.round(opts.overlap_tokens * opts.chars_per_token));
  const chunks: ChunkDraft[] = [];
  let needsOcrPages = 0;
  let chunkIndex = 0;
  const tokensFor = (text: string) => Math.ceil(text.length / opts.chars_per_token);

  for (const page of parsed.pages) {
    if (parsed.format === "pdf") {
      if (page.text.trim().length < OCR_MIN_CHARS) {
        needsOcrPages++;
        const text = page.text.trim();
        chunks.push({
          chunk_index: chunkIndex++,
          page_index: page.page_index,
          page_label: page.page_label,
          text,
          tokens: tokensFor(text),
          page_status: "needs_ocr",
        });
        continue;
      }
      for (const piece of splitTextWindowed(page.text, targetChars, overlapChars)) {
        chunks.push({
          chunk_index: chunkIndex++,
          page_index: page.page_index,
          page_label: page.page_label,
          text: piece,
          tokens: tokensFor(piece),
          page_status: "searchable",
        });
      }
      continue;
    }
    // EPUB / plain text: no page locators.
    if (page.text.trim().length === 0) continue;
    for (const piece of splitTextWindowed(page.text, targetChars, overlapChars)) {
      chunks.push({
        chunk_index: chunkIndex++,
        page_index: null,
        page_label: null,
        text: piece,
        tokens: tokensFor(piece),
        page_status: "searchable",
      });
    }
  }

  return { chunks, needs_ocr_pages: needsOcrPages };
}
