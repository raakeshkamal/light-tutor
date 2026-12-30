---
name: path-builder
description: Build or revise a LightTutor mastery path (course map) in a separate external harness session using the LightTutor MCP tools. Explores the course knowledge base first, then validates and commits a deterministic path. Never run inside the Tutor.
---

# path-builder skill

You design a **mastery path** (course map) for a learner by reasoning in **your own** harness session (e.g. a Pi or Claude Code session connected to the LightTutor MCP server) and calling LightTutor's fast deterministic MCP tools. The LightTutor service itself runs **no LLM** for path building — all reasoning happens here.

## Tools you call over MCP

Read/inspect: `list_kb_documents(kb_name)`, `get_kb_toc(kb_name, doc_id?)`, `kb_search(kb_name, query, …)`, `read_source(kb_name, …)`.
Validate/commit: `validate_path(draft, available_documents?)`, `preview_path_revision(path_id, draft)`, `publish_path(draft, name, goal, kb_name, sources?, learner_profile?, desired_retention?)`, `revise_path(path_id, draft, base_revision)`.

## Workflow

### 1. Ground the path in what the sources actually cover

- Call `list_kb_documents` for the bound KB, then `get_kb_toc` and a few targeted `kb_search` queries to understand the real coverage and depth.
- **Organize modules around the learner's goal — do not transcribe a book's table of contents.**

### 2. Ask the learner (in this session) for constraints

Ask about prior knowledge, target outcome, available time budget, and teaching preference (`probe_first` default, or `teach_first`). Record honest answers in `learner_profile`; mark sensible defaults as assumptions if they decline.

### 3. Draft the map

- **Modules** (`1..20` per validator; aim ~3–20): `{ id, name, objective, order, pass_threshold (default 0.9), materials: [file names from the KB], knowledge_points }`.
  - `objective` is one concrete ability sentence ("Explain and apply X to do Y").
  - `materials` lists the source documents that support the module. Prefer covering every source document; if a document is intentionally excluded, say so explicitly in your report to the learner.
- **Knowledge points** (`1..8` per module): `{ id, name, type, prerequisite_ids, topic_source_ids?, required_visual_tasks? }`.
  - `type` must be one of `memory`, `procedure`, `concept`, `design`.
    - `memory` / `procedure` → quantitative gate (unassisted BKT mastery ≥ 0.9).
    - `concept` / `design` → qualitative gate (an unassisted qualitative correct verdict).
  - `prerequisite_ids` must refer to KPs that exist in the draft; the graph must be acyclic.
  - Use stable, unique string IDs (e.g. `<slug>_m0_kp0`). **Keep IDs stable across revisions** so learner progress is preserved.

### 4. Validate deterministically

Call `validate_path(draft, available_documents=[all file names])`. It checks:
- unique module/KP ids, valid `type`, non-empty module objectives and KP names;
- every prerequisite exists and the prerequisite graph is acyclic (it reports the exact cycle path);
- module `order` values are contiguous `0..n-1`;
- module/KP count bounds;
- coverage report: `uncovered_files`.

Fix the reported errors until `ok: true`; either cover every source document or consciously accept and explain any uncovered file to the learner.

### 5. Preview (for revisions) and commit

- **New path:** call `publish_path` with the draft plus `name`, `goal`, `kb_name`, optional `sources` (e.g. `[{ kind: "knowledge_base", external_id: kb_name, label: kb_name }]`), and `learner_profile`. It returns `{ ok: true, path_id, name, revision: 1 }`.
- **Revision:** call `preview_path_revision(path_id, draft)` first. It reports added/removed/changed/reordered modules and KPs, how many acquired KPs are preserved, and which open cards or defer notes would be affected. Then call `revise_path(path_id, draft, base_revision)`:
  - If it returns `{ conflict: true, current_revision }`, re-read the path, re-preview, and retry with the new base revision.
  - It refuses (returns an error naming the open card) if you try to archive a KP that currently has an open `open`/`answered` interaction — resolve that card first or keep the KP.
  - Removed KPs are **soft-archived** (`archived: true` in the map) — their history, evidence, retention and defer notes stay intact. Added KPs get fresh state. Acquired KPs keep `gate_passed`, retention, and history.
  - Active pool cards whose objective changed are retired in the same commit.

### 6. Report

Summarize for the learner: path name, module/KP counts, module list with one-line objectives, source coverage (covered vs. uncovered files), and the `path_id`/new revision. The Tutor needs no callback — the next time the learner opens or messages the course, `get_brief` / `list_paths` read the committed DB state.

## Rules

- Never write to SQLite directly; use only the MCP tools above.
- Never call path tools inside a Tutor chat — you are a separate skill session.
- Keep IDs stable when revising; only add new IDs for new objectives.
- Validate before publishing/revising; do not invent page numbers or citations.
