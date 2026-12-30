# DeepTutor → LightTutor migration guide

How to move a legacy DeepTutor install (old learner data at `~/deeptutor`, old code in
`~/Documents/DeepTutor`) into LightTutor (this repo + a new data folder). The source is
always opened **read-only** and left untouched; the target is a fresh folder.

## What migrates (and what doesn't)

| Legacy | LightTutor | Notes |
|---|---|---|
| `data/knowledge_bases/<kb>/version-N` (FAISS `IxFI` vectors + docstore + raw) | `knowledge_bases`, `kb_documents`, `kb_chunks` + FTS5, `data/knowledge_bases/<kb>/raw/` | **Vectors reused bit-exact** (zero re-embedding, zero network). Active version chosen from `kb_config.json` (`ready` + embedding signature, newest). PDF page locators preserved; EPUB/text keep NULL pages. `needs_ocr` chunks kept but excluded from search. |
| `mastery.sqlite3` (`mastery_paths` + `state_json`) | `paths` (`map_json`, `profile_json`, revisions, desired retention), `kp_state` (1,668 KPs, sticky gates), `kp_retention` (acquired schedules), `migration_archive` (17 full `state_json` + 3 unacquired repetition states) | Module/KP maps verbatim; `explained_json`, `lesson_evidence_json`, defer notes preserved. FSRS native difficulty restored from legacy normalized `1+9d`. |
| `mastery_interactions` + `state_json.quiz_attempts` | `interactions` (groups split into leaf rows sharing `group_id`; 2 synthetic attempt rows for repeated question ids) | Open slots and original choice option label order preserved. Historical grades have `reported_at` set. `result_json` keeps normalized fields + `legacy` payload. |
| `state_json.learning_evidence` | `evidence` (`grader_config_hash='legacy-import'`) | 176 empty legacy ids get deterministic `ev-legacy-…` ids; all 251 matched by `evidence_id`. |
| `review_cards` pool (waiting/available) | `review_cards` (`active`, `times_shown=0`) | `exact`+options → `choice`; `exact` w/o options / `open` → `qualitative`; fingerprints recomputed with the shared function. |
| `mastery_path_sessions` + `chat_history.db` messages/summaries | default `mastery_sessions` row per path (pi conversation lazy) + `legacy_messages` archive (migration `0002`) | Tutor reads legacy chat via `get_kp_context` and legacy-aware `search_past_turns`. `turn_events` (huge) and deleted/unlinked sessions are not imported. |
| `data/user/settings/model_catalog.json` OpenRouter key | new `config.yaml` (outside repo, chmod 600) | One strict YAML file replaces the 17-file settings folder. |

Not migrated: `chat_history.db` `turn_events`, tool-call noise, old Next.js frontend,
legacy leases/worker/strategy tables. Old server/DB stay untouched for the rollback window.

## 0. Prerequisites & layout

- **Bun 1.3.14** on `PATH` — the only runtime. Server, CLI, migrator, smoke and tests all run
  on Bun with `bun:sqlite`; Node is not needed.
- Repo: `~/Documents/light-tutor` (`bun install` once).
- New home/data folder (separate from the legacy folder), e.g. `~/light-tutor`:

```
~/light-tutor/
  config.yaml                 # single strict config (chmod 600)
  data/
    deeptutor.sqlite          # ONE file: pi_ tables + all domain tables
    knowledge_bases/<kb>/raw/ # self-contained copies of the 17 KB raw dirs
    page_images/              # mupdf page PNG cache
  migration-bundle/           # audit bundle: snapshot + manifest + chunks/vectors + raw
  logs/                       # daemon logs
  app/                        # deployed runtime copy (see §5)
```

### Create `config.yaml`

Copy `config.example.yaml`, set `system.home` / `system.data_dir` to the new folder, and
configure the providers you actually use. Provider blocks are optional — **an OpenRouter key is
only required when a model role uses `provider: openrouter`** (take it from legacy
`<legacy-data>/user/settings/model_catalog.json` → connection `conn-openrouter.api_key`, or use
`api_key_env`). Example for this machine:

- `system.home: ~/light-tutor`, `system.data_dir: ~/light-tutor/data`
- `providers.openrouter.api_key: <legacy key>`, `litellm.enabled: false` unless a peer
  OpenAI-compatible endpoint is running; **Amazon Bedrock**: `providers.bedrock.enabled: true`
  (+ optional `region` → `AWS_REGION`, `bearer_token_env` → `AWS_BEARER_TOKEN_BEDROCK`, or the
  ambient AWS credential chain) and `provider: amazon-bedrock` on a role
- `models.tutor/assess/card_writer`: `openrouter` / `deepseek/deepseek-v4.1-flash-1214`
  with thinking `high` / `max` / `high` (must exist in the pi-ai catalog;
  `createModelRegistry` fails fast otherwise)
- `kb.embedding.model: cohere/embed-5-fast` (2048d) and `kb.rerank.model:
  cohere/rerank-5-fast` — **must match the migrated vectors**; `kb.rerank.enabled: false`
  skips reranking (RRF order only); embeddings and rerank go through the official
  `@openrouter/sdk` by default. `kb.embedding.base_url` (optional) and `kb.rerank.url`
  can point at a LiteLLM/OpenAI-compatible endpoint (`http://127.0.0.1:4000/v1` and
  `http://127.0.0.1:4000/v1/rerank`); keys fall back to the OpenRouter/LiteLLM key when
  `api_key_env`/`api_key` are null, otherwise configure their own keys.

Config is Zod `.strict()`: unknown keys fail startup with the exact field path; relative
prompt paths in `prompts:` resolve against the repo root.

## 1. Extract the migration bundle (read-only, zero network)

```bash
cd ~/Documents/light-tutor
bun tools/migrate/cli.ts extract \
  --legacy-data ~/deeptutor/data \
  --bundle ~/light-tutor/migration-bundle
```

- `tools/migrate/extract.ts` takes a WAL-consistent snapshot by staging a temp copy of the
  legacy SQLite file (`-wal`/`-shm` sidecars included, legacy files never opened in place) and
  running `VACUUM INTO` into `migration-bundle/mastery_snapshot.sqlite`.
- For each of the 17 KBs in `kb_config.json`, picks the newest ready version matching the
  embedding signature, asserts `len(nodes_dict) == faiss.ntotal == docstore count` and
  `d == 2048`, parses the FAISS `IxFI` flat index (**45-byte header + N×d float32 unit
  vectors** — pure Bun/TypeScript, no Python/faiss), and writes:
  - `kb/<kb>/chunks.jsonl` — one row-aligned line per FAISS row:
    `legacy_node_id, doc_id, file_name, chunk_index, text, page_index, page_label, page_status, source_digest, parser_signature`
  - `kb/<kb>/vectors.f32` — exact raw float32 bytes (row i ↔ chunk line i)
  - `kb/<kb>/raw/` — hardlinked (or copied) legacy raw files
- `manifest.json` — per-KB metadata, per-document summaries (page_count, needs_ocr_pages,
  sha256, chunk_count), raw file lists, totals and `bundle_hash`.
- `chunks.jsonl` escapes U+2028/U+2029 so line-based readers never split a JSON string.

Expect ~3 seconds for the full live install.

## 2. Import into the new data folder

```bash
bun tools/migrate/cli.ts import \
  --legacy-data ~/deeptutor/data \
  --bundle ~/light-tutor/migration-bundle \
  --target-data ~/light-tutor/data [--json]
```

`tools/migrate/import_all.ts` writes `<target-data>/deeptutor.sqlite.building`:

1. Opens the fresh file with `openDatabase` (domain migrations `0001`, `0002`), initializes
   `pi_` tables with `SqliteStorage.open(db, {prefix:'pi_'})`.
2. **KBs, one transaction per KB**: copies raw files into
   `<target-data>/knowledge_bases/<kb>/raw/`; inserts `knowledge_bases` (`ready`, chunker
   `legacy-text_only-import`), `kb_documents` (`indexed`), `kb_chunks` with exact 8,192-byte
   embedding BLOBs; FTS5 syncs by triggers in the same transaction.
3. **Courses, one transaction per path** (after KBs exist):
   - `paths`: name/goal/status/revision from legacy, `map_json` from `state.modules` +
     `knowledge_types`, `profile_json` verbatim, `sources_json`, `kb_name`,
     `desired_retention`, `current_module_id/current_kp_id`.
   - `kp_state` for every KP: `gate_passed` (legacy rule: overrides → `learner`; else
     `memory/procedure` mastery ≥ 0.9 or `concept/design` qualitative pass → `system`),
     `mastery_score`, `qual_mastery`, `acquired_at` (earliest correct evidence or path
     updated_at), defer/explained/lesson_evidence JSON.
   - `kp_retention` only for acquired KPs with a legacy `repetition_states` entry:
     `due_at = next_review_at`, `stability`, native `difficulty = clamp(d,0.05,0.95)*9+1`,
     `state` (`fsrs_phase` or legacy rule), `learning_steps`, `reps`, `lapses`,
     `scheduled_days`, `last_review_at`. Other repetition states + full `state_json` go to
     `migration_archive`.
   - `interactions`: single legacy rows keep `interaction_id`; groups split into leaf rows
     `legacy_id:leaf_qid` sharing `group_id` (original option labels/order in
     `display_options`/`choice_map`); every `quiz_attempts` entry is attached to its
     matching interaction (first per `question_id`) or inserted as a synthetic
     `legacy-attempt` row so **BKT replay reproduces legacy mastery exactly**; open
     `awaiting_input` rows stay `open`/`answered`; historical grades get `reported_at`.
     Each `question_json` is `{spec, display_options?, choice_map?, objective_fingerprint}`.
   - `evidence`: all legacy `learning_evidence` rows, normalized result/quality/assisted/
     kind/format + `legacy_question_id`, `grader_config_hash='legacy-import'`; nearest
     interaction matched by question id + timestamp (nullable FK allowed).
   - `review_cards`: all pool cards active with `times_shown=0`; bare `QuestionSpec` JSON +
     shared `objective_fingerprint`.
   - default `mastery_sessions` row per path (`is_default=1`, `pi_conversation_id NULL`)
     and a `migration.imported` event anchor per path.
4. **Legacy chat archive** (if `<legacy-data>/user/chat_history.db` exists): calls
   `runImportLegacyChat` → replaces `legacy_messages` with every message + compressed
   summary for sessions listed in the snapshot's `mastery_path_sessions` (idempotent).
5. Leaves `deeptutor.sqlite.building` + a `warnings` array (should be empty).

Can also be run separately after importing:

```bash
bun tools/migrate/cli.ts legacy-chat \
  --snapshot ~/light-tutor/migration-bundle/mastery_snapshot.sqlite \
  --chat-db ~/deeptutor/data/user/chat_history.db \
  --target ~/light-tutor/data/deeptutor.sqlite
```

## 3. Verify (must pass 100%)

```bash
bun tools/migrate/cli.ts verify \
  --bundle ~/light-tutor/migration-bundle \
  --target ~/light-tutor/data/deeptutor.sqlite.building
```

`tools/migrate/verify_migration.ts` recomputes expectations dynamically from the source
snapshot + bundle and checks 33 assertions:

- KBs: 17 ready, metadata/embedding signature, per-KB chunk counts + FTS row counts, total
  43,152, every embedding blob 8,192 bytes with L2 norm 1 ± 1e-4, all raw files exist and
  non-empty, every `paths.kb_name` resolves.
- Paths/state: path id set + revisions, module/KP map parity, `profile_json` deep-equal,
  gate/provenance per KP, defer (2) and explained (58) counts.
- **BKT replay parity within 1e-9** for all 826 memory/procedure KPs: target interaction
  replay == source `quiz_attempts` replay, and target `kp_state.mastery_score` == legacy
  stored `mastery_levels`. (Informational: 33 source KPs have drift between legacy stored
  mastery and a fresh replay of their own attempts — legacy values are kept verbatim.)
- `kp_retention` 79 rows field-by-field (`due_at` ±1e-3, stability ±1e-6, difficulty,
  phase, steps/reps/lapses, last_review_at) + live ts-fsrs retrievability finite in [0,1].
- Interactions: 100% coverage of legacy interactions (groups expanded), all source
  `quiz_attempts` represented (multiset by question/timestamp/result/independence), every
  `question_json.spec` passes the Zod union, fingerprints present.
- Evidence: all 251 ids/fields equal (including deterministic ids for 176 empty legacy ids).
- Pool: 132 active cards = 50 choice + 82 qualitative; specs valid, `expected_option_id` in
  options, fingerprints match current map.
- Open slots: 4 slots on the exact 4 paths, 9 open leaves, open choice label order identical
  to legacy, one-open-slot triggers + group-leaf unique index present.
- Archive (17 full `state_json` + 3 unacquired repetition states), 17 migration anchor
  events, 17 default sessions (`pi_conversation_id NULL`).

If any check fails the command exits 1 with details; the target is left as `.building` and
nothing else was touched.

## 4. Finalize & smoke

```bash
# atomic rename building → deeptutor.sqlite (moves an older target aside with a timestamp)
bun tools/migrate/cli.ts verify \
  --bundle ~/light-tutor/migration-bundle \
  --target ~/light-tutor/data/deeptutor.sqlite.building \
  --finalize

# Read-only smoke (all 17 courses open, 9 open leaves [1,1,3,4], 132 pool cards,
# real kb_search on PDF/EPUB/Markdown KBs, read_source, read_page_image PNG, restart check).
# Card-pool refill is disabled in the smoke config so no background writer jobs start.
bun tools/smoke.ts --config ~/light-tutor/config.yaml

# Optional one real read-only Tutor turn via OpenRouter:
bun tools/smoke.ts --config ~/light-tutor/config.yaml --llm
```

Or do extract → import (+ legacy chat) → verify in one shot:

```bash
bun tools/migrate/cli.ts all \
  --legacy-data ~/deeptutor/data \
  --bundle ~/light-tutor/migration-bundle \
  --target-data ~/light-tutor/data \
  --finalize --json
```

Sanity expectations for the live install: smoke reports 17 paths, open cards total 9
(distribution `[1,1,3,4]`), 132 pool cards, `kb_search` hits with real PDF page
index/label and NULL pages on EPUB/Markdown, cold PNG render cached under
`data/page_images/`.

## 5. Deploy the MCP server (this machine)

The runtime runs on **Bun + `bun:sqlite`** (`src/db/sqlite-bun.ts` implements chord's
`SqliteDatabase`; LightTutor runs on Bun only — server, migrator and tests). The server is a launchd LaunchAgent so it survives crashes/reboots:

- LaunchAgent: `~/Library/LaunchAgents/com.light-tutor.mcp.plist`
  (`RunAtLoad`, `KeepAlive`), runs
  `~/.bun/bin/bun src/cli.ts serve --config ~/light-tutor/config.yaml`
  with `WorkingDirectory = ~/light-tutor/app`.
- **Why `app/`?** macOS TCC blocks/hangs launchd-started processes reading `~/Documents`;
  the daemon therefore runs a synced copy of the repo outside Documents.
  `tools/deploy-local.sh` rsyncs the repo to `~/light-tutor/app` and
  `launchctl kickstart -k`s the agent. Re-run it after code/prompt changes.
- Logs: `~/light-tutor/logs/mcp.err.log` / `mcp.out.log` (should contain only
  `LightTutor MCP server listening on http://127.0.0.1:8765/mcp`).
- **Pi Roam machine MCP file** (`~/.config/pi/mcp.json`):

  ```json
  "light_tutor": {
    "url": "http://127.0.0.1:8765/mcp",
    "exposure": "codemode",
    "timeout": 300,
    "description": "LightTutor mastery tutor: courses and progress, Tutor chat sessions, review queue/pile, knowledge-base search/read, and path-builder tools."
  }
  ```

  Tools appear as `mcp__light_tutor__*` (32 tools) in code mode. After a server restart the
  old MCP session id gets HTTP 404 and the client re-initializes (brief backoff); no action
  needed.
- Manual foreground alternatives:

  ```bash
  cd ~/Documents/light-tutor
  bun src/cli.ts serve --config ~/light-tutor/config.yaml   # MCP server
  bun src/client/cli.ts --config ~/light-tutor/config.yaml  # thin terminal client
  ```

## 6. Cutover & rollback

1. **Keep the legacy install untouched during the rollback window** (legacy data
   `~/deeptutor`, code `~/Documents/DeepTutor`, old server on `:8001`). The new server
   listens on `:8765` and uses its own data folder, so both can run side-by-side for reads.
2. If the legacy system is used further before cutover, just re-run step 4 (`all … --finalize`)
   — it takes a fresh snapshot and replaces the new DB (the previous `deeptutor.sqlite` is
   moved aside with a timestamp by `--finalize`; because it is a full import there is no
   delta sync).
3. **Rollback** = stop the new daemon (`launchctl bootout gui/$(id -u)/com.light-tutor.mcp`),
   keep using the old server. Nothing in the legacy folders was modified.
4. After the rollback window (7 days of real use confirmed): delete legacy data/code as a
   separate reviewed commit. The migration bundle (`~/light-tutor/migration-bundle`) is
   only for audit; it can be deleted after that too.

## 7. Post-migration notes / troubleshooting

- **Legacy context for the Tutor:** `legacy_messages` (migration `0002`) holds the old
  chat + compressed summaries. Tutor tools: `get_kp_context(kp_id)` (gate/mastery,
  explained summary, old lesson evidence + source pages, matching legacy messages) and
  `search_past_turns` (new transcript + legacy archive, `source: "conversation"|"legacy"`).
  Prompt (`prompts/tutor.md`) requires calling `get_kp_context` before teaching/resuming.
- **Background card writer:** opening a course lazily sweeps acquired KPs and enqueues
  `card_jobs` → durable `review.card.write` tasks (`models.card_writer`, concurrency
  `review.pool.max_parallel_jobs`, default 1). It survives restarts via `harness.resume()`.
  Cancel with MCP `cancel_review_preparation(path_id)` if you don't want it running.
- **kb_search errors:**
  - `Embedding mismatch … Rebuild the KB` → config `kb.embedding` differs from the index
    (migrated vectors are `cohere/embed-5-fast`/2048d). Either match config or rebuild via
    `bun src/cli.ts kb rebuild <kb> --files …` (re-embeds; needs OpenRouter key).
  - `Query embedding failed` / `not ready` → check the embedding API key/network and
    `knowledge_bases.status`.
- **Strict config errors** name the exact field path (`review.pool.minUnseen` etc.);
  `review.pool.format_mix` must sum to 1.0, retention in [0.7, 0.99], loopback MCP bind
  unless `mcp.auth_token_env` is set.
- **Single runtime: Bun.** Server, CLI, migrator, smoke and tests all run on Bun 1.3.14 +
  `bun:sqlite`; Node is not required. `package.json` scripts wrap bun
  (`bun run start|kb|client|smoke|migrate`).
- **Tests:** `bun test` (bun:test suite on temp SQLite, no API keys) and
  `bun x tsc --noEmit`.

## Quick command reference

```bash
# one-time fresh migration (source untouched)
bun tools/migrate/cli.ts all \
  --legacy-data ~/deeptutor/data \
  --bundle ~/light-tutor/migration-bundle \
  --target-data ~/light-tutor/data --finalize --json

# chat archive only (idempotent)
bun tools/migrate/cli.ts legacy-chat --bundle ~/light-tutor/migration-bundle \
  --chat-db ~/deeptutor/data/user/chat_history.db --target ~/light-tutor/data/deeptutor.sqlite

# verify an existing target
bun tools/migrate/cli.ts verify --bundle ~/light-tutor/migration-bundle \
  --target ~/light-tutor/data/deeptutor.sqlite

# smoke + redeploy daemon
bun tools/smoke.ts --config ~/light-tutor/config.yaml
./tools/deploy-local.sh
```
