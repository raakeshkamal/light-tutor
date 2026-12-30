import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { runImport } from "../tools/migrate/import_all.js";
import { runVerify } from "../tools/migrate/verify_migration.js";

async function makeSyntheticLegacy() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lt-nits-"));
  const bundleDir = path.join(dir, "bundle");
  const targetDir = path.join(dir, "target");
  await mkdir(path.join(bundleDir, "kb"), { recursive: true });
  const snapshotPath = path.join(bundleDir, "mastery_snapshot.sqlite");
  const now = 1_700_000_000;
  const kp0 = "p_m0_kp0";
  const kp1 = "p_m0_kp1";
  const state = {
    name: "Synthetic Path",
    desired_retention: 0.9,
    modules: [
      {
        id: "p_m0",
        name: "M0",
        order: 0,
        objective: "o",
        knowledge_points: [
          { id: kp0, name: "Blank strength", type: "memory", prerequisite_ids: [] },
          { id: kp1, name: "Junk question", type: "memory", prerequisite_ids: [] },
        ],
      },
    ],
    knowledge_types: {},
    learner_profile: {},
    mastery_levels: { [kp0]: 0, [kp1]: 0 },
    qualitative_mastery: {},
    learner_mastery_overrides: { [kp0]: true },
    repetition_states: {
      [kp0]: { next_review_at: 2_000_000_000, stability: null, difficulty: null, review_count: 1, learning_step: 0, lapse_count: 0, last_review_at: null },
    },
    quiz_attempts: [],
    learning_evidence: [],
    deferred_objectives: {},
    explained_objectives: {},
    lesson_evidence: {},
    current_module_id: "p_m0",
    current_kp_index: 0,
  };
  const db = new Database(snapshotPath, { create: true });
  db.exec(`
    CREATE TABLE mastery_paths (path_id TEXT, state_json TEXT, revision INTEGER, created_at REAL, updated_at REAL);
    CREATE TABLE mastery_topic_meta (path_id TEXT, goal TEXT, description TEXT, status TEXT, created_at REAL, updated_at REAL);
    CREATE TABLE mastery_topic_sources (source_id TEXT, path_id TEXT, kind TEXT, external_id TEXT, label TEXT, excerpt TEXT, position INTEGER, available INTEGER, metadata_json TEXT, created_at REAL);
    CREATE TABLE mastery_interactions (interaction_id TEXT, path_id TEXT, status TEXT, question_json TEXT, session_id TEXT, turn_id TEXT, user_answer TEXT, result_json TEXT, created_at REAL, updated_at REAL);
    CREATE TABLE review_cards (card_id TEXT, path_id TEXT, knowledge_point_id TEXT, objective_text TEXT, question_text TEXT, expected_answer TEXT, options_json TEXT, explanation TEXT, difficulty TEXT, equivalent_terms TEXT, question_kind TEXT, source_refs_json TEXT, state TEXT, due_at REAL, created_at REAL, graded_at REAL, verdict_json TEXT);
    CREATE TABLE mastery_events (path_id TEXT);
    CREATE TABLE mastery_path_sessions (path_id TEXT, session_id TEXT, created_at REAL, last_seen_at REAL);
  `);
  db.prepare("INSERT INTO mastery_paths VALUES (?,?,?,?,?)").run("path1", JSON.stringify(state), 1, now, now);
  db.prepare("INSERT INTO mastery_topic_meta VALUES (?,?,?,?,?,?)").run("path1", "goal", "", "active", now, now);
  db.prepare("INSERT INTO mastery_interactions VALUES (?,?,?,?,?,?,?,?,?,?)").run(
    "legacy-junk-interaction",
    "path1",
    "graded",
    JSON.stringify({
      question_id: "qjunk",
      question_type: "choice",
      prompt: "Junk choice question",
      options: [
        { label: "A", body: "first" },
        { label: "B", body: "second" },
      ],
      expected_answer: "does not match any option",
      explanation: "e",
      knowledge_point_id: kp1,
      assistance_used: false,
    }),
    "",
    "",
    "",
    JSON.stringify({ result: "incorrect" }),
    now,
    now,
  );
  db.prepare("INSERT INTO review_cards VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
    "junk-card",
    "path1",
    kp0,
    "Blank strength",
    "Junk review question",
    "does not match any option",
    JSON.stringify(["first", "second"]),
    "e",
    "medium",
    "[]",
    "exact",
    null,
    "waiting",
    now,
    now,
    null,
    null,
  );
  db.prepare("INSERT INTO mastery_path_sessions VALUES (?,?,?,?)").run("path1", "legacy-session", now, now);
  db.close();
  await writeFile(
    path.join(bundleDir, "manifest.json"),
    JSON.stringify({
      created_at: new Date().toISOString(),
      importer_version: "test",
      source_snapshot: "mastery_snapshot.sqlite",
      knowledge_bases: [],
      totals: { kbs: 0, chunks: 0 },
      bundle_hash: "test",
    }),
  );
  return { dir, bundleDir, targetDir, snapshotPath };
}

describe("migration verifier nits", () => {
  it("accepts starting retention values for blank legacy stability and excludes skipped junk questions/cards", async () => {
    const { dir, bundleDir, targetDir, snapshotPath } = await makeSyntheticLegacy();
    try {
      const report = await runImport({ bundleDir, targetDataDir: targetDir });
      expect(report.archived_repetition_states).toBe(0);
      // The junk choice question + card were skipped and recorded in migration_archive.
      const db = new Database(report.target_file);
      const skipped = db.prepare("SELECT kind, COUNT(*) AS n FROM migration_archive WHERE kind LIKE 'skipped_%' GROUP BY kind").all() as { kind: string; n: number }[];
      db.close();
      expect(skipped.find((r) => r.kind === "skipped_question")?.n).toBe(1);
      expect(skipped.find((r) => r.kind === "skipped_review_card")?.n).toBe(1);
      // Blank stability got the ts-fsrs starting value (about 2.3), not 0.01.
      const target = new Database(report.target_file);
      const retention = target.prepare("SELECT stability FROM kp_retention WHERE path_id = 'path1' AND kp_id = 'p_m0_kp0'").get() as { stability: number };
      target.close();
      expect(retention.stability).toBeGreaterThan(2);
      expect(retention.stability).toBeLessThan(3);

      // The inspector must pass: it uses the same starting values and doesn't count skipped items as missing.
      const verify = await runVerify({ snapshotPath, bundleDir, targetDbPath: report.target_file });
      expect(verify.ok).toBe(true);
      expect(verify.failed).toBe(0);
      expect(verify.summary["skipped_questions"]).toBe(1);
      expect(verify.summary["skipped_review_cards"]).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
