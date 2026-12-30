import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import { openDatabase } from "../src/db/database.js";
import { buildKb, checkEmbeddingBlob, kbList, kbStatus, embeddingSignature } from "../src/kb/build.js";
import { chunkDocument, splitTextWindowed } from "../src/kb/chunk.js";
import { blobToFloat32, embedTexts, l2Norm, vectorToBlob, type FetchLike } from "../src/kb/embed.js";
import { loadPdfOutline, parseDocument, renderPdfPagePng, pngDimensions } from "../src/kb/parse.js";
import { kbSearch, clearVectorCache } from "../src/kb/search.js";
import { getKbToc, listKbDocuments, readPageImage, readSource } from "../src/kb/read.js";
import { fakeEmbedVectors, testConfig } from "./helpers.js";

/** Builds a tiny valid PDF with one text line per page ("*" means an empty page). */
function makePdf(pages: string[]): Buffer {
  const objects: string[] = [];
  const pageObjNums = pages.map((_, i) => 3 + i * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  const fontNum = 3 + pages.length * 2;
  pages.forEach((text, i) => {
    const pageNum = 3 + i * 2;
    const contentNum = pageNum + 1;
    const safe = text.replace(/[()\\]/g, (m) => `\\${m}`);
    const content = text === "*" ? " " : `BT /F1 12 Tf 20 50 Td (${safe}) Tj ET`;
    objects[pageNum] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Contents ${contentNum} 0 R /Resources << /Font << /F1 ${fontNum} 0 R >> >> >>`;
    objects[contentNum] = `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`;
  });
  objects[fontNum] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let i = 1; i < objects.length; i++) {
    offsets[i] = Buffer.byteLength(out);
    out += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objects.length; i++) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, "utf8");
}

/** Tiny valid PDF with one top-level bookmark pointing at page index 0. */
function makePdfWithOutline(): Buffer {
  const objs: string[] = [];
  objs[1] = "<< /Type /Catalog /Pages 2 0 R /Outlines 6 0 R >>";
  objs[2] = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>";
  const content = "BT /F1 12 Tf 20 50 Td (Hello outline) Tj ET";
  objs[3] = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>";
  objs[4] = `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`;
  objs[5] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  objs[6] = "<< /Type /Outlines /First 7 0 R /Last 7 0 R /Count 1 >>";
  objs[7] = "<< /Title (Chapter One) /Parent 6 0 R /Dest [3 0 R /Fit] >>";
  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = Buffer.byteLength(out);
    out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objs.length; i++) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "utf8");
}

const pdfBytes = new Uint8Array(makePdf(["Hello zephyr threads on page one", "*"]));

describe("mupdf parsing & chunking", () => {
  it("parses a PDF per page with 0-based page_index and labels; renders PNG; empty page flags needs_ocr", () => {
    const parsed = parseDocument(pdfBytes, "pdf");
    expect(parsed.format).toBe("pdf");
    expect(parsed.page_count).toBe(2);
    expect(parsed.pages.length).toBe(2);
    expect(parsed.pages[0]!.page_index).toBe(0);
    expect(parsed.pages[0]!.page_label).toBeTruthy();
    expect(parsed.pages[0]!.text).toContain("zephyr");
    expect(parsed.pages[1]!.text.trim().length).toBeLessThan(20);

    const png = renderPdfPagePng(pdfBytes, 0, 2);
    expect(Buffer.from(png.png.slice(0, 4)).toString("hex")).toBe("89504e47");
    expect(png.width).toBe(600);
    expect(png.height).toBe(240);
    expect(pngDimensions(png.png)).toEqual({ width: 600, height: 240 });

    const chunked = chunkDocument(parsed, { target_tokens: 40, overlap_tokens: 8, chars_per_token: 4 });
    expect(chunked.needs_ocr_pages).toBe(1);
    const searchable = chunked.chunks.filter((c) => c.page_status === "searchable");
    expect(searchable.length).toBeGreaterThanOrEqual(1);
    expect(searchable.every((c) => c.page_index === 0 && c.page_label)).toBe(true);
    const ocr = chunked.chunks.find((c) => c.page_status === "needs_ocr")!;
    expect(ocr.page_index).toBe(1);
  });

  it("PDF bookmark pages keep mupdf's 0-based page index (no -1)", () => {
    const outline = loadPdfOutline(new Uint8Array(makePdfWithOutline()));
    expect(outline.length).toBe(1);
    expect(outline[0]).toMatchObject({ title: "Chapter One", page: 0, depth: 0 });
  });

  it("chunks never cross page boundaries and EPUB pages get null locators", () => {
    const parsed = {
      format: "pdf" as const,
      page_count: 2,
      title: null,
      pages: [
        { page_index: 0, page_label: "1", text: "word ".repeat(200) },
        { page_index: 1, page_label: "2", text: "second page ".repeat(120) },
      ],
    };
    const chunked = chunkDocument(parsed, { target_tokens: 40, overlap_tokens: 10, chars_per_token: 4 });
    expect(chunked.chunks.length).toBeGreaterThan(2);
    for (const c of chunked.chunks) {
      if (c.page_index === 0) expect(c.text).not.toContain("second page");
      if (c.page_index === 1) expect(c.text).not.toContain("word word");
    }
    const epub = chunkDocument(
      { format: "epub", page_count: null, title: null, pages: [{ page_index: null, page_label: null, text: "epub text ".repeat(80) }] },
      { target_tokens: 40, overlap_tokens: 8, chars_per_token: 4 },
    );
    expect(epub.chunks.length).toBeGreaterThan(0);
    expect(epub.chunks.every((c) => c.page_index === null && c.page_label === null && c.page_status === "searchable")).toBe(true);
  });

  it("splitTextWindowed overlaps and always progresses", () => {
    const text = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} has some words.`).join(" ");
    const pieces = splitTextWindowed(text, 120, 30);
    expect(pieces.length).toBeGreaterThan(2);
    for (let i = 1; i < pieces.length; i++) {
      expect(pieces[i]!.length).toBeGreaterThan(0);
    }
    expect(pieces.join(" ")).toContain("Sentence number 39");
  });
});

describe("embeddings & BLOB roundtrip", () => {
  it("embeds in batches, normalizes, retries 5xx, and validates dimensions", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async (input, init) => {
      calls++;
      if (calls === 1) return new Response("rate limited", { status: 503 });
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      return new Response(
        JSON.stringify({ data: body.input.map((_, i) => ({ index: i, embedding: [3, 4, 0, 0] })) }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const vectors = await embedTexts(["a", "b", "c", "d"], {
      model: "m",
      dimensions: 4,
      batchSize: 2,
      timeoutSeconds: 5,
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      fetchImpl,
      retry: { attempts: 2, delayMs: 1 },
    });
    expect(vectors.length).toBe(4);
    expect(calls).toBe(3); // first batch: 503 then retry success; second batch: success
    for (const v of vectors) {
      expect(v.length).toBe(4);
      expect(l2Norm(v)).toBeCloseTo(1, 5);
      expect(v[0]).toBeCloseTo(0.6, 5);
    }

    const badFetch: FetchLike = async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }] }), { status: 200 });
    await expect(
      embedTexts(["a"], { model: "m", dimensions: 4, batchSize: 1, timeoutSeconds: 5, baseUrl: "https://x/v1", apiKey: "k", fetchImpl: badFetch, retry: { attempts: 1 } }),
    ).rejects.toThrow(/dimension mismatch/);
  });

  it("float32 BLOB roundtrip is exact (8,192 bytes for 2048 dims)", () => {
    const v = new Float32Array(2048);
    for (let i = 0; i < 2048; i++) v[i] = Math.sin(i) * 0.01;
    const blob = vectorToBlob(v);
    expect(blob.byteLength).toBe(8192);
    const back = blobToFloat32(blob);
    expect(back.length).toBe(2048);
    for (let i = 0; i < 2048; i++) expect(back[i]).toBe(v[i]);
    const norm = l2Norm(back);
    expect(norm).toBeGreaterThan(0);
  });
});

async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lt-kb-test-"));
  const cfg = testConfig(dir);
  const db = await openDatabase(cfg.resolved.paths.dbPath);
  const cleanup = async () => {
    clearVectorCache();
    await db.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  };
  return { dir, cfg, db, cleanup };
}

describe("KB build pipeline", () => {
  it("builds a KB from md + txt + pdf with fake embeddings; skips unchanged on add; rebuild works; failures stay isolated", async () => {
    const { dir, cfg, db, cleanup } = await setup();
    try {
      const f1 = path.join(dir, "zephyr.md");
      const f2 = path.join(dir, "rust.txt");
      const f3 = path.join(dir, "notes.pdf");
      await writeFile(f1, "# Zephyr\n\nZephyr threads run on a cooperative scheduler. Mutexes protect shared state. ".repeat(6));
      await writeFile(f2, "Rust cargo builds crates. Cargo check skips codegen. ".repeat(8));
      await writeFile(f3, pdfBytes);

      const built = await buildKb(db, cfg, { kbName: "testkb", files: [f1, f2, f3], mode: "build" }, { embedImpl: fakeEmbedVectors });
      expect(built.ok).toBe(true);
      expect(built.status).toBe("ready");
      expect(built.documents.length).toBe(3);
      const pdfDoc = built.documents.find((d) => d.file_name === "notes.pdf")!;
      expect(pdfDoc.needs_ocr_pages).toBe(1);

      const status = await kbStatus(db, "testkb");
      expect(status?.status).toBe("ready");
      expect(status?.embedding_signature).toBe(embeddingSignature(cfg.kb.embedding.model, cfg.kb.embedding.dimensions));
      expect(status?.documents.length).toBe(3);
      expect(status?.documents.every((d) => d.status === "indexed")).toBe(true);

      const totalChunks = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM kb_chunks WHERE kb_name = 'testkb'");
      const ftsChunks = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM kb_chunks_fts");
      expect(Number(ftsChunks?.n)).toBe(Number(totalChunks?.n));
      expect(status?.chunk_count).toBe((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM kb_chunks WHERE kb_name='testkb' AND page_status='searchable'"))?.n);

      // searchable chunks have unit-norm 8-d blobs (32 bytes); needs_ocr chunk has NULL embedding
      const blobs = await db.all<{ chunk_id: number; embedding: Uint8Array | null; page_status: string }>("SELECT chunk_id, embedding, page_status FROM kb_chunks WHERE kb_name = 'testkb'");
      for (const b of blobs) {
        if (b.page_status === "searchable") {
          expect(b.embedding).toBeTruthy();
          expect(b.embedding!.byteLength).toBe(32);
          expect(checkEmbeddingBlob(new Uint8Array(b.embedding!), 8).ok).toBe(true);
        } else {
          expect(b.embedding).toBeNull();
        }
      }

      // add same files → skipped, no duplicate chunks
      const added = await buildKb(db, cfg, { kbName: "testkb", files: [f1, f2, f3], mode: "add" }, { embedImpl: fakeEmbedVectors });
      expect(added.ok).toBe(true);
      expect(added.documents.every((d) => d.skipped)).toBe(true);
      const afterAdd = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM kb_chunks WHERE kb_name = 'testkb'");
      expect(Number(afterAdd?.n)).toBe(Number(totalChunks?.n));

      // add one new file and one failing file → good doc indexed, bad doc failed, KB remains ready
      const f4 = path.join(dir, "new.md");
      const f5 = path.join(dir, "boom.md");
      await writeFile(f4, "Kernel scheduler queues and mutex locks. ".repeat(5));
      await writeFile(f5, "boom cause embedding to fail ".repeat(5));
      const mixed = await buildKb(
        db,
        cfg,
        { kbName: "testkb", files: [f4, f5], mode: "add" },
        { embedImpl: async (texts) => {
          if (texts.some((t) => t.includes("boom"))) throw new Error("embedding exploded");
          return fakeEmbedVectors(texts);
        } },
      );
      expect(mixed.ok).toBe(false);
      expect(mixed.failed.map((f) => f.file_name)).toEqual(["boom.md"]);
      expect(mixed.status).toBe("ready");
      expect(mixed.documents.some((d) => d.file_name === "new.md" && !d.error)).toBe(true);
      const docs = await listKbDocuments(db, "testkb");
      expect(docs.documents.some((d) => d.file_name === "boom.md")).toBe(false);

      // rebuild reindexes all given docs
      const rebuilt = await buildKb(db, cfg, { kbName: "testkb", files: [f1], mode: "rebuild" }, { embedImpl: fakeEmbedVectors });
      expect(rebuilt.ok).toBe(true);
      const docCount = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM kb_documents WHERE kb_name='testkb'");
      expect(Number(docCount?.n)).toBe(1);

      const list = await kbList(db);
      expect(list.find((k) => k.kb_name === "testkb")?.status).toBe("ready");
    } finally {
      await cleanup();
    }
  });
});

describe("kb_search & read tools", () => {
  it("hybrid vector+BM25+RRF search filters needs_ocr/non-indexed, guards embedding mismatch, and falls back when rerank fails", async () => {
    const { dir, cfg, db, cleanup } = await setup();
    try {
      const f1 = path.join(dir, "zephyr.md");
      const f2 = path.join(dir, "quantum.md");
      const f3 = path.join(dir, "notes.pdf");
      await writeFile(f1, "Zephyr threads use a cooperative scheduler and mutex locks. ".repeat(4));
      await writeFile(f2, "Quantum entanglement is unrelated to kernels. ".repeat(2));
      await writeFile(f3, pdfBytes);
      await buildKb(db, cfg, { kbName: "s", files: [f1, f2, f3], mode: "build" }, { embedImpl: fakeEmbedVectors });

      const queryVector = fakeEmbedVectors(["zephyr thread scheduler"])[0]!;
      const hybrid = await kbSearch(db, cfg, "s", "zephyr thread scheduler", { queryVector, skipRerank: true });
      expect(hybrid.error).toBeUndefined();
      expect(hybrid.results.length).toBeGreaterThan(0);
      expect(hybrid.results[0]!.file_name).toBe("zephyr.md");
      expect(hybrid.results[0]!.text).toMatch(/zephyr/i);
      // needs_ocr chunk from the PDF is excluded
      expect(hybrid.results.every((r) => !(r.file_name === "notes.pdf" && r.page_index === 1))).toBe(true);

      // BM25-only finds a rare keyword
      const bm25 = await kbSearch(db, cfg, "s", "entanglement", { mode: "bm25", skipRerank: true });
      expect(bm25.results.some((r) => r.file_name === "quantum.md")).toBe(true);
      expect(bm25.results.every((r) => r.file_name !== "notes.pdf" || r.page_index === 0)).toBe(true);

      // Rerank via fake fetch: reverses the order with scores
      let rerankCalled = 0;
      const rerankFetch: FetchLike = async (input) => {
        if (String(input).includes("/rerank")) {
          rerankCalled++;
          return new Response(JSON.stringify({ results: [{ index: 1, relevance_score: 0.99 }, { index: 0, relevance_score: 0.4 }] }), { status: 200 });
        }
        return new Response("unexpected", { status: 500 });
      };
      const reranked = await kbSearch(db, cfg, "s", "zephyr thread scheduler", { queryVector, fetchImpl: rerankFetch });
      expect(rerankCalled).toBe(1);
      expect(reranked.rerank_used).toBe(true);
      expect(reranked.results.length).toBeGreaterThan(0);
      if (reranked.results.length >= 2) expect(reranked.results[0]!.score).toBe(0.99);

      // Rerank off switch: no rerank call is made; RRF order is used.
      let rerankOffCalls = 0;
      const offCfg = { ...cfg, kb: { ...cfg.kb, rerank: { ...cfg.kb.rerank, enabled: false } } };
      const offRes = await kbSearch(db, offCfg as never, "s", "zephyr thread scheduler", {
        queryVector,
        fetchImpl: (async () => {
          rerankOffCalls++;
          throw new Error("rerank must not be called when disabled");
        }) as never,
      });
      expect(offRes.error).toBeUndefined();
      expect(rerankOffCalls).toBe(0);
      expect(offRes.rerank_used).toBe(false);
      expect(offRes.results.length).toBeGreaterThan(0);

      // Rerank failure → still returns RRF results
      const failingFetch: FetchLike = async () => new Response("boom", { status: 500 });
      const fallback = await kbSearch(db, cfg, "s", "zephyr thread scheduler", { queryVector, fetchImpl: failingFetch });
      expect(fallback.error).toBeUndefined();
      expect(fallback.rerank_used).toBe(false);
      expect(fallback.rerank_error).toMatch(/rerank failed/);
      expect(fallback.results.length).toBe(hybrid.results.length);
      expect(fallback.results[0]!.file_name).toBe(hybrid.results[0]!.file_name);

      // Budget packing clips text
      const clipped = await kbSearch(db, cfg, "s", "zephyr thread scheduler", { queryVector, skipRerank: true, token_budget: 20, top_k: 3 });
      expect(clipped.token_count_estimate).toBeLessThanOrEqual(20);
      expect(clipped.results.length).toBeGreaterThanOrEqual(1);

      // Embedding guard
      await db.run("UPDATE knowledge_bases SET embedding_model = 'other/model' WHERE kb_name = 's'");
      const mismatch = await kbSearch(db, cfg, "s", "zephyr", { queryVector, skipRerank: true });
      expect(mismatch.error).toMatch(/Embedding mismatch/);
      await db.run("UPDATE knowledge_bases SET embedding_model = ? WHERE kb_name = 's'", cfg.kb.embedding.model);

      // Non-ready guard
      await db.run("UPDATE knowledge_bases SET status = 'building' WHERE kb_name = 's'");
      const notReady = await kbSearch(db, cfg, "s", "zephyr", { queryVector, skipRerank: true });
      expect(notReady.error).toMatch(/not ready/);
      await db.run("UPDATE knowledge_bases SET status = 'ready' WHERE kb_name = 's'");

      // readSource pagination by doc / chunk
      const docRow = await db.get<{ doc_id: string }>("SELECT d.doc_id FROM kb_documents d WHERE d.kb_name = 's' AND d.file_name = 'zephyr.md'");
      const page1 = await readSource(db, cfg, { kbName: "s", docId: docRow!.doc_id, offset: 0, limitChars: 60 });
      expect(page1.error).toBeUndefined();
      expect(page1.file_name).toBe("zephyr.md");
      expect(page1.text.length).toBe(60);
      expect(page1.next_offset).toBe(60);
      const page2 = await readSource(db, cfg, { kbName: "s", docId: docRow!.doc_id, offset: page1.next_offset!, limitChars: 60 });
      expect(page2.text.length).toBeGreaterThan(0);
      expect(page2.offset).toBe(60);

      const someHit = hybrid.results[0]!;
      const byChunk = await readSource(db, cfg, { kbName: "s", chunkId: someHit.chunk_id, limitChars: 50 });
      expect(byChunk.chunks.length).toBe(1);
      expect(byChunk.text.length).toBeLessThanOrEqual(50);
      if (byChunk.total_chars > 50) expect(byChunk.next_offset).toBe(50);

      // read_page_image renders & caches PNG for PDF; refuses non-PDF
      const pdfDocId = (await db.get<{ doc_id: string }>("SELECT doc_id FROM kb_documents WHERE kb_name = 's' AND file_name = 'notes.pdf'"))!.doc_id;
      const img = await readPageImage(db, cfg, { kbName: "s", docId: pdfDocId, pageIndex: 0 });
      expect(img.error).toBeUndefined();
      expect(img.mime_type).toBe("image/png");
      const decoded = Buffer.from(img.image_base64!, "base64");
      expect(decoded.subarray(0, 4).toString("hex")).toBe("89504e47");
      expect(img.width).toBe(600);
      expect(img.page_index).toBe(0);
      await stat(img.cache_path!);
      const cached = await readPageImage(db, cfg, { kbName: "s", docId: pdfDocId, pageIndex: 0 });
      expect(cached.image_base64).toBe(img.image_base64);
      const badImg = await readPageImage(db, cfg, { kbName: "s", docId: docRow!.doc_id, pageIndex: 0 });
      expect(badImg.error).toMatch(/only supports PDF/);

      // TOC (sampled headings for a PDF without bookmarks)
      const toc = await getKbToc(db, cfg, { kbName: "s", docId: pdfDocId });
      expect(toc.documents.length).toBe(1);
      expect(toc.documents[0]!.file_name).toBe("notes.pdf");
      expect(toc.documents[0]!.outline.length).toBeGreaterThan(0);
      expect(toc.documents[0]!.sampled).toBe(true);
    } finally {
      await cleanup();
    }
  });
});
