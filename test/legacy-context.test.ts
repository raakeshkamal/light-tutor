import { describe, expect, it } from "bun:test";
import { makeTempDb, seedCourse } from "./helpers.js";
import { getKpContext, searchLegacyMessages, countLegacyMessages } from "../src/domain/kp-context.js";

describe("legacy chat archive & per-KP context", () => {
  it("migration 0002 creates legacy_messages and searches legacy tutor messages by keyword", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      const tables = await t.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='legacy_messages'");
      expect(tables.length).toBe(1);

      await t.db.run(
        "INSERT INTO legacy_messages (path_id, legacy_session_id, legacy_message_id, role, content, created_at) VALUES (?, 'sess-old', 1, 'user', 'continue', 100)",
        pathId,
      );
      await t.db.run(
        "INSERT INTO legacy_messages (path_id, legacy_session_id, legacy_message_id, role, content, created_at) VALUES (?, 'sess-old', 2, 'assistant', 'A k_timer is defined with K_TIMER_DEFINE; its expiry function runs in the system clock interrupt handler and the stop function runs in the stopper context.', 200)",
        pathId,
      );
      await t.db.run(
        "INSERT INTO legacy_messages (path_id, legacy_session_id, legacy_message_id, role, content, created_at) VALUES (?, 'sess-old', NULL, 'summary', 'Earlier we covered threading and timers.', 300)",
        pathId,
      );
      expect(await countLegacyMessages(t.db, pathId)).toBe(3);

      const hits = await searchLegacyMessages(t.db, pathId, "k_timer expiry", { limit: 5 });
      expect(hits.length).toBe(1);
      expect(hits[0]!.role).toBe("assistant");
      expect(hits[0]!.content).toContain("system clock interrupt handler");

      // summary rows are not returned as chat matches by keyword search
      const summaryHits = await searchLegacyMessages(t.db, pathId, "threading", { limit: 5 });
      expect(summaryHits.length).toBe(0);
    } finally {
      await t.cleanup();
    }
  });

  it("getKpContext returns gate state, explained summary, lesson evidence observations/sources and matching legacy messages", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      await t.db.run(
        "UPDATE kp_state SET gate_passed = 1, mastery_score = 1, explained_json = ? WHERE path_id = ? AND kp_id = 't_m0_kp0'",
        JSON.stringify({ summary: "You explained that k_timer expiry runs in the clock ISR." }),
        pathId,
      );
      const lesson = {
        id: "le-1",
        knowledge_point_id: "t_m0_kp0",
        status: "ready",
        coverage: { complete: true, focus: "Creating a k_timer: K_TIMER_DEFINE, k_timer_start, expiry/stop context" },
        model_observations: [{ source_indices: [0, 1], interpretation: "Expiry runs in the system clock interrupt handler; stop runs in the caller context." }],
        sources: [
          {
            ref: { kb_ref: "zephyr", document_key: "02-official-docs__zephyr-3.7.0-LTS.pdf", page_index: 499, page_label: "487", source_digest: "abc" },
            text: "long source text",
          },
        ],
        created_at: 1234,
      };
      await t.db.run(
        "UPDATE kp_state SET lesson_evidence_json = ? WHERE path_id = ? AND kp_id = 't_m0_kp2'",
        JSON.stringify(lesson),
        pathId.replace("t_m0", "t_m0"), // placeholder
      );
      // seed path uses t_m0 prefix; kp ids are t_m0_kp0/kp1/m1_kp0 => use t_m0_kp0 for both
      await t.db.run("UPDATE kp_state SET lesson_evidence_json = ? WHERE path_id = ? AND kp_id = 't_m0_kp0'", JSON.stringify(lesson), pathId);

      await t.db.run(
        "INSERT INTO legacy_messages (path_id, legacy_session_id, legacy_message_id, role, content, created_at) VALUES (?, 's', 10, 'assistant', 'Define alpha: a k_timer is an alarm clock with no thread of its own, with expiry in the clock ISR and stop in the caller context.', 500)",
        pathId,
      );

      const ctx = await getKpContext(t.db, pathId, "t_m0_kp0");
      expect(ctx.gate_passed).toBe(true);
      expect(ctx.mastery_score).toBe(1);
      expect(ctx.explained?.summary).toContain("clock ISR");
      expect(ctx.lesson_evidence?.observations[0]).toContain("system clock interrupt handler");
      expect(ctx.lesson_evidence?.sources[0]).toMatchObject({ page_index: 499, page_label: "487", kb: "zephyr" });
      expect(ctx.legacy_matches.length).toBeGreaterThan(0);
      expect(ctx.legacy_matches[0]!.content).toContain("alarm clock");
      expect(ctx.legacy_message_count).toBe(1);
    } finally {
      await t.cleanup();
    }
  });
});
