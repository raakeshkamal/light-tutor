import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/chord/sqlite";
import { openBunSqliteDatabase } from "./sqlite-bun.js";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { runMigrations } from "./migrate.js";

export type Db = SqliteDatabase;

/** Opens the one SQLite file, sets pragmas, applies migrations. */
export async function openDatabase(dbPath: string, opts: { synchronous?: "NORMAL" | "FULL"; migrations?: boolean } = {}): Promise<Db> {
  if (dbPath !== ":memory:") await mkdir(path.dirname(dbPath), { recursive: true });
  // Single runtime: Bun + bun:sqlite.
  const db: SqliteDatabase = await openBunSqliteDatabase(dbPath, { busyTimeoutMs: 30_000 });
  try {
    await db.exec("PRAGMA foreign_keys = ON");
    await db.exec(`PRAGMA synchronous = ${opts.synchronous === "FULL" ? "FULL" : "NORMAL"}`);
    if (opts.migrations !== false) await runMigrations(db);
    return db;
  } catch (error) {
    await db.close().catch(() => {});
    throw error;
  }
}

/**
 * One serialized domain write transaction. Uses the shared adapter's transaction queue, so
 * domain transactions never overlap each other or pi-durable storage commits.
 * Never call pi-durable APIs inside the callback.
 */
export function withDomainTx<T>(db: Db, fn: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
  return db.transaction(fn);
}

export interface AppliedToolCallOptions {
  toolTaskId: string;
  toolName: string;
  now?: number;
}

/**
 * Exactly-once side-effect ledger for pi-durable tool tasks (and other idempotency keys).
 * Inside one transaction: if the key was already recorded, returns the stored result without
 * re-running `fn`; otherwise runs `fn` and records its JSON result in the same commit.
 */
export async function appliedToolCall<T>(
  db: Db,
  opts: AppliedToolCallOptions,
  fn: (tx: SqliteExecutor) => Promise<T>,
): Promise<{ result: T; replayed: boolean }> {
  return db.transaction(async (tx) => {
    const row = await tx.get<{ result_json: string }>(
      "SELECT result_json FROM applied_tool_calls WHERE tool_task_id = ?",
      opts.toolTaskId,
    );
    if (row) return { result: JSON.parse(row.result_json) as T, replayed: true };
    const result = await fn(tx);
    await tx.run(
      "INSERT INTO applied_tool_calls (tool_task_id, tool_name, result_json, created_at) VALUES (?, ?, ?, ?)",
      opts.toolTaskId,
      opts.toolName,
      JSON.stringify(result ?? null),
      opts.now ?? Date.now() / 1000,
    );
    return { result, replayed: false };
  });
}

export async function getAppliedToolCall<T>(db: Db, toolTaskId: string): Promise<T | undefined> {
  const row = await db.get<{ result_json: string }>(
    "SELECT result_json FROM applied_tool_calls WHERE tool_task_id = ?",
    toolTaskId,
  );
  return row ? (JSON.parse(row.result_json) as T) : undefined;
}

export async function putAppliedToolCall(db: Db, toolTaskId: string, toolName: string, result: unknown, now = Date.now() / 1000): Promise<void> {
  await db.run(
    "INSERT OR IGNORE INTO applied_tool_calls (tool_task_id, tool_name, result_json, created_at) VALUES (?, ?, ?, ?)",
    toolTaskId,
    toolName,
    JSON.stringify(result ?? null),
    now,
  );
}

export interface AppendEventInput {
  pathId?: string | null;
  revision?: number | null;
  type: string;
  payload?: unknown;
  sessionId?: string | null;
  now?: number;
}

export async function appendEvent(tx: SqliteExecutor, ev: AppendEventInput): Promise<void> {
  await tx.run(
    "INSERT INTO events (path_id, revision, type, payload_json, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ev.pathId ?? null,
    ev.revision ?? null,
    ev.type,
    JSON.stringify(ev.payload ?? {}),
    ev.sessionId ?? null,
    ev.now ?? Date.now() / 1000,
  );
}

/** Bumps paths.revision with a CAS check; throws if the revision moved underneath. */
export async function bumpPathRevision(
  tx: SqliteExecutor,
  pathId: string,
  expectedRevision: number,
  now: number,
): Promise<number> {
  const changes = await tx.runCounted(
    "UPDATE paths SET revision = revision + 1, updated_at = ? WHERE path_id = ? AND revision = ?",
    now,
    pathId,
    expectedRevision,
  );
  if (changes !== 1) throw new Error(`revision CAS failed for path ${pathId} (expected ${expectedRevision})`);
  return expectedRevision + 1;
}
