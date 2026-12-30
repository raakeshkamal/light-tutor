---
name: kb-builder
description: Build or extend a LightTutor knowledge base deterministically from PDF/EPUB/Markdown/Text sources using the kb CLI. Runs outside the Tutor in your own harness session or terminal; zero LLM calls are needed for indexing.
---

# kb-builder skill

You build a **knowledge base** for LightTutor by driving its deterministic TypeScript CLI. You run in your **own** harness session or in a terminal — never inside the Tutor, which has no build tools.

## Inputs to confirm before running

1. **Target KB name** (lowercase slug, e.g. `zephyr`). KBs are shared across courses.
2. **Mode**: `build` (new KB; refuses to overwrite), `add` (add documents to an existing KB), or `rebuild` (re-index an existing KB from the given files).
3. **Files**: absolute or repo-relative paths to `.pdf`, `.epub`, `.md`, `.txt`. Confirm they exist and are non-empty.

## Command

Run from the LightTutor repo (`~/Documents/light-tutor`), with the config path (`~/light-tutor/config.yaml` by default):

```bash
bun src/cli.ts --config <config.yaml> kb build <kb_name> --files a.pdf,b.md
bun src/cli.ts --config <config.yaml> kb add <kb_name> --files c.epub
bun src/cli.ts --config <config.yaml> kb rebuild <kb_name> --files a.pdf
```

The CLI prints a JSON summary (status, chunk_count, per-document chunks, needs_ocr_pages, failed). Relay concise progress — do not dump huge logs.

## What the deterministic pipeline does (no LLM)

- Copies source files into `<data_dir>/knowledge_bases/<kb>/raw/` (collision-safe, content-deduped by sha256).
- Parses PDFs/EPUBs with MuPDF WASM (`mupdf`), extracting per-page text. PDF chunks keep exact 0-based `page_index` and `page_label`; EPUB/text chunks have none (never fabricate pages).
- Page-aware chunking: chunks never cross PDF page boundaries. PDF pages with near-empty text (< 20 chars) are recorded as `needs_ocr` pages (excluded from search; counted honestly in the summary).
- Embeds searchable chunks with OpenRouter `cohere/embed-5-fast` (2048-d, L2-normalized) in batches, in short per-document `BEGIN IMMEDIATE` transactions.
- A document's chunks become visible to `kb_search` only when the whole document commits as `indexed` — a crash mid-document rolls back cleanly; rerun `kb add` to resume at document granularity.
- Unchanged files (same sha256) are skipped on re-run.

## Verify before declaring done

1. `bun src/cli.ts --config <config.yaml> kb status <kb_name>` → status `ready`, chunk counts, needs_ocr pages, no failed docs you did not expect.
2. Smoke-test retrieval with 3–5 queries derived from the document titles/topics:
   `bun src/cli.ts --config <config.yaml> kb search <kb_name> "your query" --top-k 3`
   Check that results are relevant and that PDF hits show real `page_label`/`page_index`, while EPUB hits show no fabricated pages.
3. Report to the user: KB name, mode, file count, indexed chunk count, needs_ocr page count, any failed files with the exact error, and the smoke-test queries/results.

## Rules

- This skill writes only KB tables (knowledge_bases, kb_documents, kb_chunks + FTS). It never touches the Tutor's `pi_` tables, sessions, or mastery data.
- Never claim success if `status` is not `ready` or `failed` is non-empty — report the exact failure from the JSON.
- Do not edit SQLite directly; the CLI is the only supported path.
