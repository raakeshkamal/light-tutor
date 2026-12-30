import { describe, expect, it } from "bun:test";
import { appliedToolCall, openDatabase } from "../src/db/database.js";
import { runMigrations } from "../src/db/migrate.js";
import { makeTempDb, seedCourse } from "./helpers.js";
import { openInteractionFromSpec } from "../src/domain/review.js";
import { enqueueCardJob } from "../src/domain/card-jobs.js";

describe("schema & migrations", () => {
  it("creates all tables, FTS5 and view on a fresh file; migrations are idempotent", async () => {
    const t = await makeTempDb();
    try {
      const tables = await t.db.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
      );
      const names = tables.map((r) => r.name);
      for (const expected of [
        "paths", "kp_state", "kp_retention", "interactions", "evidence", "review_cards", "card_jobs",
        "mastery_sessions", "kb_jobs", "knowledge_bases", "kb_documents", "kb_chunks", "kb_chunks_fts",
        "events", "applied_tool_calls", "migration_archive", "review_queue_base", "legacy_messages",
      ]) {
        expect(names).toContain(expected);
      }
      const v = await t.db.get<{ user_version: number }>("PRAGMA user_version");
      expect(Number(v?.user_version)).toBe(2);
      const again = await runMigrations(t.db);
      expect(again).toBe(2);
      const fk = await t.db.get<{ foreign_keys: number }>("PRAGMA foreign_keys");
      expect(Number(fk?.foreign_keys)).toBe(1);
    } finally {
      await t.cleanup();
    }
  });

  it("openDatabase can reopen the same file", async () => {
    const t = await makeTempDb();
    try {
      await t.db.run("INSERT INTO kb_jobs (job_id, kb_name, job_type, status, created_at, updated_at) VALUES ('j1','kb','build','done',1,1)");
      await t.db.close();
      const db2 = await openDatabase(t.file);
      const row = await db2.get<{ n: number }>("SELECT COUNT(*) AS n FROM kb_jobs");
      expect(Number(row?.n)).toBe(1);
      await db2.close();
    } finally {
      await t.cleanup();
    }
  });
});

describe("hard DB invariants", () => {
  it("one_open_slot_per_path blocks a second open card but allows group leaves sharing group_id", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      // Group leaves share group_id → allowed
      const leaves = ["g1:a", "g1:b", "g1:c"];
      for (let i = 0; i < leaves.length; i++) {
        await t.db.run(
          `INSERT INTO interactions (interaction_id, path_id, kp_id, group_id, item_index, kind, format, counts_for_gate, question_json, status, created_at, updated_at)
           VALUES (?, ?, 't_m0_kp0', 'g1', ?, 'study', 'qualitative', 0, '{}', 'open', 1, 1)`,
          leaves[i]!, pathId, i,
        );
      }
      // Second group in same path → blocked by unique expression index
      await expect(
        t.db.run(
          `INSERT INTO interactions (interaction_id, path_id, kp_id, group_id, item_index, kind, format, counts_for_gate, question_json, status, created_at, updated_at)
           VALUES ('g2:a', ?, 't_m0_kp0', 'g2', 0, 'study', 'qualitative', 0, '{}', 'open', 1, 1)`,
          pathId,
        ),
      ).rejects.toThrow(/one_open_slot_per_path|UNIQUE/i);
      // Single open card after group released works, then a second is blocked
      await t.db.run("UPDATE interactions SET status = 'abandoned'");
      await t.db.run(
        `INSERT INTO interactions (interaction_id, path_id, kp_id, kind, format, counts_for_gate, question_json, status, created_at, updated_at)
         VALUES ('s1', ?, 't_m0_kp0', 'study', 'qualitative', 0, '{}', 'open', 1, 1)`,
        pathId,
      );
      await expect(
        t.db.run(
          `INSERT INTO interactions (interaction_id, path_id, kp_id, kind, format, counts_for_gate, question_json, status, created_at, updated_at)
           VALUES ('s2', ?, 't_m0_kp0', 'study', 'qualitative', 0, '{}', 'answered', 1, 1)`,
          pathId,
        ),
      ).rejects.toThrow(/one_open_slot_per_path|UNIQUE/i);
    } finally {
      await t.cleanup();
    }
  });

  it("openInteractionFromSpec returns the existing open card instead of stacking", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      const spec = {
        format: "qualitative" as const,
        prompt: "Q1",
        reference_answer: "A1",
        key_points: [],
        accepted_terms: [],
        explanation: "e",
        difficulty: "medium" as const,
        frozen_reference: false,
      };
      const first = await openInteractionFromSpec(t.db, { pathId, kpId: "t_m0_kp0", spec, kind: "study", seed: "s1", now: 1 });
      expect(first.created).toBe(true);
      const second = await openInteractionFromSpec(t.db, { pathId, kpId: "t_m0_kp0", spec, kind: "study", seed: "s2", now: 2 });
      expect(second.created).toBe(false);
      expect(second.already_open).toBe(true);
      expect(second.interactions[0]!.interaction_id).toBe(first.interactions[0]!.interaction_id);
    } finally {
      await t.cleanup();
    }
  });

  it("card_jobs allows one active job per KP, unlimited completed jobs", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      await t.db.transaction(async (tx) => {
        const a = await enqueueCardJob(tx, { job_id: "j1", path_id: pathId, kp_id: "t_m0_kp0", objective_fingerprint: "fp", requested_counts: { choice: 1, qualitative: 1 } });
        expect(a).toBe(true);
        const b = await enqueueCardJob(tx, { job_id: "j2", path_id: pathId, kp_id: "t_m0_kp0", objective_fingerprint: "fp", requested_counts: { choice: 1, qualitative: 1 } });
        expect(b).toBe(false); // partial unique index ignores the second insert
      });
      await t.db.run("UPDATE card_jobs SET status = 'done' WHERE job_id = 'j1'");
      await t.db.transaction(async (tx) => {
        const c = await enqueueCardJob(tx, { job_id: "j3", path_id: pathId, kp_id: "t_m0_kp0", objective_fingerprint: "fp", requested_counts: { choice: 1, qualitative: 1 } });
        expect(c).toBe(true); // completed history does not block refills
      });
    } finally {
      await t.cleanup();
    }
  });

  it("mastery_sessions: one default per path, unique non-null pi_conversation_id", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      await t.db.run("INSERT INTO mastery_sessions (session_id, path_id, pi_conversation_id, title, is_default, created_at, last_active_at) VALUES ('s1', ?, NULL, 't', 1, 1, 1)", pathId);
      await expect(
        t.db.run("INSERT INTO mastery_sessions (session_id, path_id, pi_conversation_id, title, is_default, created_at, last_active_at) VALUES ('s2', ?, NULL, 't', 1, 1, 1)", pathId),
      ).rejects.toThrow(/UNIQUE/i);
      await t.db.run("INSERT INTO mastery_sessions (session_id, path_id, pi_conversation_id, title, is_default, created_at, last_active_at) VALUES ('s3', ?, 'conv-a', 't', 0, 1, 1)", pathId);
      await expect(
        t.db.run("INSERT INTO mastery_sessions (session_id, path_id, pi_conversation_id, title, is_default, created_at, last_active_at) VALUES ('s4', ?, 'conv-a', 't', 0, 1, 1)", pathId),
      ).rejects.toThrow(/UNIQUE/i);
      // multiple NULL pi_conversation_ids allowed
      await t.db.run("INSERT INTO mastery_sessions (session_id, path_id, pi_conversation_id, title, is_default, created_at, last_active_at) VALUES ('s5', ?, NULL, 't', 0, 1, 1)", pathId);
    } finally {
      await t.cleanup();
    }
  });

  it("appliedToolCall is exactly-once per tool_task_id inside one commit", async () => {
    const t = await makeTempDb();
    try {
      let runs = 0;
      const first = await appliedToolCall(t.db, { toolTaskId: "task-1", toolName: "quiz" }, async (tx) => {
        runs++;
        await tx.run("INSERT INTO kb_jobs (job_id, kb_name, job_type, status, created_at, updated_at) VALUES ('side-effect','kb','build','done',1,1)");
        return { saved: true, n: runs };
      });
      expect(first.replayed).toBe(false);
      expect(first.result).toEqual({ saved: true, n: 1 });
      const second = await appliedToolCall(t.db, { toolTaskId: "task-1", toolName: "quiz" }, async () => {
        runs++;
        return { saved: false, n: runs };
      });
      expect(second.replayed).toBe(true);
      expect(second.result).toEqual({ saved: true, n: 1 });
      expect(runs).toBe(1);
      const count = await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM kb_jobs");
      expect(Number(count?.n)).toBe(1);
    } finally {
      await t.cleanup();
    }
  });

  it("FTS5 stays in sync via triggers and BM25 query works", async () => {
    const t = await makeTempDb();
    try {
      await t.db.run(
        "INSERT INTO knowledge_bases (kb_name, rel_dir, embedding_model, embedding_dim, embedding_signature, chunker_version, status, chunk_count, created_at, updated_at) VALUES ('kb1','kb1','m',2048,'sig','v1','ready',0,1,1)",
      );
      await t.db.run(
        "INSERT INTO kb_documents (doc_id, kb_name, file_name, rel_raw_path, format, status, created_at) VALUES ('d1','kb1','a.pdf','raw/a.pdf','pdf','indexed',1)",
      );
      await t.db.run(
        "INSERT INTO kb_chunks (doc_id, kb_name, chunk_index, text, tokens, page_status) VALUES ('d1','kb1',0,'Zephyr threads schedule work cooperatively',8,'searchable')",
      );
      const ftsCount = await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM kb_chunks_fts");
      expect(Number(ftsCount?.n)).toBe(1);
      const hit = await t.db.get<{ chunk_id: number }>(
        "SELECT c.chunk_id FROM kb_chunks_fts f JOIN kb_chunks c ON c.chunk_id = f.rowid WHERE kb_chunks_fts MATCH ? AND c.kb_name = ?",
        "zephyr",
        "kb1",
      );
      expect(hit?.chunk_id).toBeTruthy();
    } finally {
      await t.cleanup();
    }
  });
});
