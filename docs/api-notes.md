# API notes — verified against installed packages

Exact pins: `@earendil-works/pi-durable@1.12.0`, `@earendil-works/pi-ai@1.12.0`,
`@earendil-works/chord@1.12.0`, `@earendil-works/pi-schema@1.12.0`,
`mupdf@1.28.6`, `ts-fsrs@6.0.1`, `@modelcontextprotocol/sdk@1.32.3`, `zod@4.6.7`.
Runtime: Bun 1.3.14 + `bun:sqlite` (no Node).

## 1. `mupdf` WASM

```ts
import * as mupdf from "mupdf";
const doc = mupdf.Document.openDocument(buffer, "application/pdf");
doc.countPages();
const page = doc.loadPage(i);
const text = page.toStructuredText("preserve-whitespace").asText();
const pix = page.toPixmap(mupdf.Matrix.scale(1.5, 1.5), mupdf.ColorSpace.DeviceRGB, false);
const png: Uint8Array = pix.asPNG(); // 89504e47… magic
doc.destroy();
```

- PDF pages map 1:1 to real pages (`page_index` 0-based, `page_label` from the page).
- EPUB pages are MuPDF's reflowed spine pages → **no page_index / page_label** for EPUB
  chunks. EPUB 3.0 opens fine (a cosmetic warning goes to stderr).
- `doc.getOutline()` can be `undefined` (PDFs without bookmarks).

## 2. `pi-durable` storage + Harness (shared SQLite file)

```ts
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openBunSqliteDatabase } from "../src/db/sqlite-bun.js";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { Harness, createRegistry } from "@earendil-works/pi-durable";

const db = await openBunSqliteDatabase(dbPath, { busyTimeoutMs: 30_000 });
await db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
const storage = await SqliteStorage.open(db, { prefix: "pi_" }); // pi_ tables in the same file
const harness = await Harness.open(storage, { models, registry, settings }, BACKGROUND_CONTEXT);
const root = await harness.root(ctx, { agent: { model: { provider, modelId }, instructions } });
const sub = await root.submit({ type: "input", content, requestId }, ctx);
const settled = await sub.wait(ctx); // { status: "done" | "unanswered", reason?, detail?, ... }
await harness.close(ctx);              // closes storage AND the SQLite adapter
```

- Host tables live beside `pi_` tables in one file (`db.exec/run/get/all`,
  `db.transaction(async tx => …)`; serialized queue, `BEGIN IMMEDIATE`).
- `requestId` dedupe: submitting the same `requestId` returns the same submission id.
- After `harness.close()` the db adapter is closed too: reopen with a fresh
  `openBunSqliteDatabase(path)` + `SqliteStorage.open(db2, { prefix: "pi_" })`; conversations
  and entries persist and `harness.resume()` schedules resumed work.
- `harness.root`, `createConversation`, `conversation(id, ctx)`, `resume()`,
  `abortTask(id, ctx)`, `waitForTask(id, ctx)`, `submission(id, ctx)`, `signal`,
  `inspect(ctx)`, `watchTaskGraph(ctx)`, `usage(ctx)`.
- `Conversation`: `id`, `configure(change, ctx)`, `submit(draft, ctx)`, `admit(tx, draft)`,
  `commit(cb, ctx)`, `context(ctx)`, `entries(query, limit, cursor, ctx)`, `fork`, `abort`,
  `waitForIdle(ctx)`, `watch(ctx, window)`.
- `Conversation.configure` fields: `model: {provider, modelId}`, `thinkingLevel`,
  `instructions`, `tools` (array or `{remove}` or `null`), `modelTools`,
  `extensions` (array or `{remove}` or `null`), `cwd`, `maxTurns`, `compaction`.
- `Submission.wait(ctx)` settles `{ status: "done", answer, entry, ... }` or
  `{ status: "unanswered", reason: "model_error" | "aborted" | "turn_limit" | "interrupted" | …, detail? }`.

## 3. `pi-ai` providers & fake model

```ts
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";

const models = createModels();
models.setProvider(openrouterProvider()); // reads OPENROUTER_API_KEY from the environment
```

- Build providers with `createProvider({ id, name, baseUrl, auth: { apiKey: { resolve } },
  models: [...], api: { "openai-completions": { stream, streamSimple } } })` — it attaches
  `stream`/`streamSimple` itself. Do not pass a raw object (Harness calls
  `provider.streamSimple`).
- Text event sequence: `start` → `text_start` → `text_delta` → `text_end` → `done`
  (`message`), then `es.end(message)`. A tool-call turn uses `toolcall_start` /
  `toolcall_delta` / `toolcall_end` with `stopReason: "toolUse"`; errors push an `error`
  event with `reason: "error"` then `es.end()`.
- `AssistantMessage` fields: `{ role: "assistant", content, api, provider, model,
  usage: { input, output, cacheRead, cacheWrite, totalTokens, cost: {…} }, stopReason,
  timestamp }`.

## 4. `ts-fsrs@6.0.1`

- Top-level exports: `fsrs`, `createEmptyCard`, `Rating`, `State`.
- `fsrs({ request_retention, enable_fuzz: false, enable_short_term, learning_steps,
  relearning_steps })` → `next(card, now, rating) -> { card, log }`,
  `retrievability(card, now) -> number`.
- `createEmptyCard(now)` → `{ due, stability: 0, difficulty: 0, scheduled_days: 0,
  reps: 0, lapses: 0, learning_steps: 0, state: 0 }`.
- `State = { New: 0, Learning: 1, Review: 2, Relearning: 3 }`;
  `Rating = { Manual: 0, Again: 1, Hard: 2, Good: 3, Easy: 4 }`.
- Deterministic with `enable_fuzz: false`.

## 5. Legacy KB vector format (for the migrator)

- `default__vector_store.json` is FAISS `IxFI`: a 45-byte header (magic, int32 `d`,
  int64 `ntotal`, …) followed by `ntotal * d` float32 LE unit vectors — so extraction needs
  no Python/faiss. `index_store.json` stores one `vector_store` whose `__data__` (JSON string)
  holds `nodes_dict`; `docstore.json` holds `docstore/data`, `docstore/ref_doc_info`,
  `docstore/metadata`.
