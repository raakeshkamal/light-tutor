import * as mupdf from "mupdf";

export type DocFormat = "pdf" | "epub" | "txt" | "md";

export function detectFormat(fileName: string): DocFormat | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".epub")) return "epub";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "md";
  if (lower.endsWith(".txt")) return "txt";
  return null;
}

export interface ParsedPage {
  page_index: number | null; // 0-based for PDF, null for EPUB/text
  page_label: string | null;
  text: string;
}

export interface ParsedDocument {
  format: DocFormat;
  page_count: number | null;
  pages: ParsedPage[];
  title: string | null;
}

/**
 * Parses a document with MuPDF WASM (PDF/EPUB) or plain UTF-8 (txt/md).
 * EPUBs return page_index/page_label = null (never fabricate pages).
 */
export function parseDocument(bytes: Uint8Array, format: DocFormat): ParsedDocument {
  if (format === "txt" || format === "md") {
    const text = Buffer.from(bytes).toString("utf8");
    return { format, page_count: null, pages: [{ page_index: null, page_label: null, text }], title: null };
  }

  const magic = format === "pdf" ? "application/pdf" : "application/epub+zip";
  const doc = mupdf.Document.openDocument(Buffer.from(bytes), magic);
  try {
    const title = doc.getMetaData(Document_META_TITLE) ?? null;
    if (format === "epub") {
      // MuPDF reflows EPUBs into synthetic pages; keep them as null-page-locator text.
      const n = doc.countPages();
      const pages: ParsedPage[] = [];
      for (let i = 0; i < n; i++) {
        const page = doc.loadPage(i);
        const text = page.toStructuredText("preserve-whitespace").asText();
        if (text.trim().length === 0) continue;
        pages.push({ page_index: null, page_label: null, text });
      }
      return { format, page_count: null, pages, title };
    }
    const n = doc.countPages();
    const pages: ParsedPage[] = [];
    for (let i = 0; i < n; i++) {
      const page = doc.loadPage(i);
      let label = "";
      try {
        label = (page as unknown as { getLabel?: () => string }).getLabel?.() ?? "";
      } catch {
        label = "";
      }
      const text = page.toStructuredText("preserve-whitespace").asText();
      pages.push({ page_index: i, page_label: label || String(i + 1), text });
    }
    return { format, page_count: n, pages, title };
  } finally {
    try {
      doc.destroy();
    } catch {
      // ignore
    }
  }
}

const Document_META_TITLE = mupdf.Document.META_INFO_TITLE;

export interface RenderedPage {
  png: Uint8Array;
  width: number;
  height: number;
}

export function pngDimensions(png: Uint8Array): { width: number; height: number } {
  // PNG IHDR: 8-byte signature, 4-byte length, "IHDR", then width/height big-endian.
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
}

/** Renders one PDF page to PNG bytes using the cached mupdf WASM module. */
export function renderPdfPagePng(pdfBytes: Uint8Array, pageIndex: number, scale = 2): RenderedPage {
  const doc = mupdf.Document.openDocument(Buffer.from(pdfBytes), "application/pdf");
  try {
    const count = doc.countPages();
    if (pageIndex < 0 || pageIndex >= count) throw new RangeError(`page_index ${pageIndex} out of range (0..${count - 1})`);
    const page = doc.loadPage(pageIndex);
    const pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false);
    try {
      const png = new Uint8Array(pix.asPNG());
      const { width, height } = pngDimensions(png);
      return { png, width, height };
    } finally {
      try {
        pix.destroy();
      } catch {
        // ignore
      }
    }
  } finally {
    try {
      doc.destroy();
    } catch {
      // ignore
    }
  }
}

export interface OutlineEntry {
  title: string;
  page: number | null;
  depth: number;
}

interface RawOutlineItem {
  title?: string;
  uri?: string;
  open?: boolean;
  down?: RawOutlineItem[];
  page?: number;
}

/** PDF bookmark outline via mupdf (empty array when none). */
export function loadPdfOutline(pdfBytes: Uint8Array, maxDepth = 4): OutlineEntry[] {
  const doc = mupdf.Document.openDocument(Buffer.from(pdfBytes), "application/pdf");
  try {
    const outline = (doc as unknown as { loadOutline?: () => RawOutlineItem[] | null }).loadOutline?.() ?? null;
    if (!outline) return [];
    const out: OutlineEntry[] = [];
    const walk = (items: RawOutlineItem[], depth: number) => {
      if (depth > maxDepth) return;
      for (const item of items) {
        if (!item.title) continue;
        out.push({ title: item.title.trim(), page: typeof item.page === "number" ? item.page - 1 : null, depth });
        if (item.down && item.down.length) walk(item.down, depth + 1);
      }
    };
    walk(outline, 0);
    return out;
  } catch {
    return [];
  } finally {
    try {
      doc.destroy();
    } catch {
      // ignore
    }
  }
}
