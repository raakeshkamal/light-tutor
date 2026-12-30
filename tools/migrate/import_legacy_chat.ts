import { Database } from "bun:sqlite";
import { openDatabase } from "../../src/db/database.js";
import { openStagedCopy } from "./common.js";
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";

export interface ImportLegacyChatOptions {
  snapshotPath: string;
  chatDbPath: string;
  targetDbPath: string;
  log?: (line: string) => void;
}

export interface ImportLegacyChatReport {
  paths: number;
  sessions: number;
  messages: number;
  summaries: number;
  skipped_unlinked_sessions: number;
}

/**
 * Imports the old DeepTutor chat_history.db messages (and compressed summaries) for sessions bound
 * to mastery paths into the LightTutor `legacy_messages` archive table (read-only reference for the
 * Tutor's get_kp_context / search_past_turns). Idempotent: replaces the whole archive table.
 *
 * Runs on Bun (bun:sqlite read-only on the legacy DBs); never imported by the runtime.
 */
export async function runImportLegacyChat(opts: ImportLegacyChatOptions): Promise<ImportLegacyChatReport> {
  const log = opts.log ?? (() => {});
  const snapshot = new Database(opts.snapshotPath);
  const stagedChat = await openStagedCopy(opts.chatDbPath);
  const chat = stagedChat.db;
  const pathRows = snapshot
    .prepare("SELECT path_id, session_id FROM mastery_path_sessions")
    .all() as unknown as { path_id: string; session_id: string }[];
  snapshot.close();

  const sessionToPaths = new Map<string, string[]>();
  for (const row of pathRows) {
    const arr = sessionToPaths.get(row.session_id) ?? [];
    if (!arr.includes(row.path_id)) arr.push(row.path_id);
    sessionToPaths.set(row.session_id, arr);
  }

  const sessions = chat
    .prepare("SELECT id, updated_at, compressed_summary, deleted_at FROM sessions ORDER BY id")
    .all() as unknown as { id: string; updated_at: number; compressed_summary: string | null; deleted_at: number | string | null }[];
  const msgStmt = chat.prepare("SELECT id, role, content, created_at FROM messages WHERE session_id = ? ORDER BY id ASC");

  const rowsToInsert: {
    path_id: string;
    legacy_session_id: string;
    legacy_message_id: number | null;
    role: string;
    content: string;
    created_at: number;
  }[] = [];
  const importedPaths = new Set<string>();
  let messages = 0;
  let summaries = 0;
  let sessionsImported = 0;
  let skippedUnlinked = 0;

  for (const session of sessions) {
    const paths = sessionToPaths.get(session.id);
    if (!paths || paths.length === 0) {
      skippedUnlinked++;
      continue;
    }
    sessionsImported++;
    const msgs = msgStmt.all(session.id) as unknown as { id: number; role: string; content: string; created_at: number }[];
    for (const m of msgs) {
      const content = String(m.content ?? "").trim();
      if (!content) continue;
      const role = m.role === "user" ? "user" : m.role === "system" ? "system" : "assistant";
      for (const pathId of paths) {
        rowsToInsert.push({
          path_id: pathId,
          legacy_session_id: session.id,
          legacy_message_id: Number(m.id),
          role,
          content,
          created_at: Number(m.created_at ?? 0),
        });
        importedPaths.add(pathId);
        messages++;
      }
    }
    const summary = (session.compressed_summary ?? "").trim();
    if (summary) {
      for (const pathId of paths) {
        rowsToInsert.push({
          path_id: pathId,
          legacy_session_id: session.id,
          legacy_message_id: null,
          role: "summary",
          content: summary,
          created_at: Number(session.updated_at ?? 0),
        });
        importedPaths.add(pathId);
        summaries++;
      }
    }
  }
  await stagedChat.cleanup();

  const db = await openDatabase(opts.targetDbPath);
  try {
    await db.transaction(async (tx: SqliteExecutor) => {
      await tx.run("DELETE FROM legacy_messages");
      for (const row of rowsToInsert) {
        await tx.run(
          `INSERT INTO legacy_messages (path_id, legacy_session_id, legacy_message_id, role, content, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          row.path_id,
          row.legacy_session_id,
          row.legacy_message_id,
          row.role,
          row.content,
          row.created_at,
        );
      }
    });
  } finally {
    await db.close();
  }

  const report: ImportLegacyChatReport = {
    paths: importedPaths.size,
    sessions: sessionsImported,
    messages,
    summaries,
    skipped_unlinked_sessions: skippedUnlinked,
  };
  log(`legacy chat imported: ${report.paths} paths, ${report.sessions} sessions, ${report.messages} messages, ${report.summaries} summaries (${report.skipped_unlinked_sessions} unlinked sessions skipped)`);
  return report;
}
