import { randomUUID } from "node:crypto";
import { describe, expect, it } from "bun:test";
import { objectiveFingerprint } from "../src/domain/fingerprint.js";
import { findKp, parsePathMap } from "../src/domain/policy.js";
import { cancelCardJobsForPath } from "../src/domain/card-jobs.js";
import {
  drawReview,
  ensureCardPool,
  releaseReview,
  retireReviewCard,
  reviewPile,
  startReviewCard,
} from "../src/domain/review.js";
import { choiceSpec, makeTempDb, qualSpec, seedCourse, testPool, testRetention } from "./helpers.js";

async function acquireKp(db: Awaited<ReturnType<typeof makeTempDb>>["db"], pathId: string, kpId: string, dueAt = 1000, now = 900): Promise<void> {
  await db.run(
    "UPDATE kp_state SET gate_passed = 1, mastery_score = 1, qual_mastery = 1, provenance = 'system', acquired_at = ?, updated_at = ? WHERE path_id = ? AND kp_id = ?",
    now,
    now,
    pathId,
    kpId,
  );
  const exists = await db.get("SELECT 1 FROM kp_retention WHERE path_id = ? AND kp_id = ?", pathId, kpId);
  if (!exists) {
    await db.run(
      `INSERT INTO kp_retention (path_id, kp_id, due_at, stability, difficulty, state, learning_steps, reps, lapses, scheduled_days, last_review_at)
       VALUES (?, ?, ?, 5, 4, 'review', 0, 2, 0, 2, ?)`,
      pathId,
      kpId,
      dueAt,
      now,
    );
  }
}

async function insertPoolCard(
  db: Awaited<ReturnType<typeof makeTempDb>>["db"],
  args: { pathId: string; kpId: string; format: "choice" | "qualitative"; timesShown?: number; cardId?: string; spec?: unknown },
): Promise<string> {
  const cardId = args.cardId ?? randomUUID();
  const path = await db.get<{ map_json: string }>("SELECT map_json FROM paths WHERE path_id = ?", args.pathId);
  const map = parsePathMap(path!.map_json);
  const kp = findKp(map, args.kpId)!.kp;
  const fp = objectiveFingerprint({ id: kp.id, name: kp.name, type: String(kp.type) });
  const spec = args.spec ?? (args.format === "choice" ? choiceSpec() : qualSpec());
  await db.run(
    `INSERT INTO review_cards (card_id, path_id, kp_id, format, question_json, objective_fingerprint, difficulty, status, times_shown, last_shown_at, last_result, last_interaction_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'medium', 'active', ?, NULL, NULL, NULL, 1)`,
    cardId,
    args.pathId,
    args.kpId,
    args.format,
    JSON.stringify(spec),
    fp,
    args.timesShown ?? 0,
  );
  return cardId;
}

describe("System 3: pool refill and draw", () => {
  it("ensureCardPool respects format_mix and min_unseen, one active job per KP, refills forever", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      await acquireKp(t.db, pathId, "t_m0_kp0");

      const first = await ensureCardPool(t.db, { pathId, kpId: "t_m0_kp0", pool: testPool, now: 1001 });
      expect(first.enqueued).toBe(true);
      expect(first.deficits).toEqual({ choice: 2, qualitative: 2 }); // target 4, 50/50
      const job = first.job!;
      expect(JSON.parse(job.requested_counts_json)).toEqual({ choice: 2, qualitative: 2 });
      expect(job.status).toBe("queued");

      const dup = await ensureCardPool(t.db, { pathId, kpId: "t_m0_kp0", pool: testPool, now: 1002 });
      expect(dup.enqueued).toBe(false); // partial unique index blocks a second active job

      await t.db.run("UPDATE card_jobs SET status = 'done' WHERE job_id = ?", job.job_id);

      // Fill pool to target with unseen cards → no deficit
      await insertPoolCard(t.db, { pathId, kpId: "t_m0_kp0", format: "choice", timesShown: 0 });
      await insertPoolCard(t.db, { pathId, kpId: "t_m0_kp0", format: "choice", timesShown: 0 });
      await insertPoolCard(t.db, { pathId, kpId: "t_m0_kp0", format: "qualitative", timesShown: 0 });
      await insertPoolCard(t.db, { pathId, kpId: "t_m0_kp0", format: "qualitative", timesShown: 0 });
      const full = await ensureCardPool(t.db, { pathId, kpId: "t_m0_kp0", pool: testPool, now: 1003 });
      expect(full.enqueued).toBe(false);

      // Mark all choice cards as shown → only qualitative remains unseen → refill asks for choice
      await t.db.run("UPDATE review_cards SET times_shown = 1 WHERE path_id = ? AND format = 'choice'", pathId);
      const refill = await ensureCardPool(t.db, { pathId, kpId: "t_m0_kp0", pool: testPool, now: 1004 });
      expect(refill.enqueued).toBe(true);
      expect(refill.deficits!.choice).toBeGreaterThanOrEqual(1);
      expect(refill.deficits!.qualitative).toBe(0);
    } finally {
      await t.cleanup();
    }
  });

  it("drawReview prefers format, picks unseen first, returns the open card instead of stacking, and reflects due dates live", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      await acquireKp(t.db, pathId, "t_m0_kp0", 1500, 1400); // due at 1500
      const seenChoice = await insertPoolCard(t.db, { pathId, kpId: "t_m0_kp0", format: "choice", timesShown: 5 });
      const unseenChoice = await insertPoolCard(t.db, { pathId, kpId: "t_m0_kp0", format: "choice", timesShown: 0 });
      const qual = await insertPoolCard(t.db, { pathId, kpId: "t_m0_kp0", format: "qualitative", timesShown: 0 });

      const pileBefore = await reviewPile(t.db, pathId, { now: 1600, retention: testRetention });
      expect(pileBefore.due_review_kp_count).toBe(1);
      expect(pileBefore.due_review_cards_ready).toBe(1);
      expect(pileBefore.cards.length).toBe(3);
      expect(pileBefore.cards[0]!.effective_due_at).toBe(1500);
      // Slice A: public metadata never leaks keys
      expect(JSON.stringify(pileBefore.cards)).not.toContain("expected_option_id");
      expect(JSON.stringify(pileBefore.cards)).not.toContain("reference_answer");

      // due_at update is reflected immediately (join, no stale copy)
      await t.db.run("UPDATE kp_retention SET due_at = 9000 WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
      const pileAfter = await reviewPile(t.db, pathId, { now: 1600, retention: testRetention });
      expect(pileAfter.cards[0]!.effective_due_at).toBe(9000);
      expect(pileAfter.due_review_kp_count).toBe(0);
      await t.db.run("UPDATE kp_retention SET due_at = 1500 WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);

      const drawnQual = await drawReview(t.db, { pathId, preferFormat: "qualitative", now: 1600, retention: testRetention, pool: testPool });
      expect(drawnQual.status).toBe("ok");
      if (drawnQual.status !== "ok") throw new Error("expected ok");
      expect(drawnQual.card.format).toBe("qualitative");
      expect(drawnQual.card.kp_id).toBe("t_m0_kp0");
      expect((await t.db.get<{ times_shown: number }>("SELECT times_shown FROM review_cards WHERE card_id = ?", qual))?.times_shown).toBe(1);

      // Second draw returns the same open card (no stacking)
      const second = await drawReview(t.db, { pathId, preferFormat: "choice", now: 1601, retention: testRetention, pool: testPool });
      expect(second.status).toBe("ok");
      if (second.status === "ok") {
        expect(second.already_open).toBe(true);
        expect(second.card.question_id).toBe(drawnQual.card.question_id);
      }
      const openCount = await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM interactions WHERE path_id = ? AND status IN ('open','answered')", pathId);
      expect(Number(openCount?.n)).toBe(1);

      // Release, then draw choice → unseen card wins over the shown one
      await releaseReview(t.db, { interactionId: drawnQual.card.question_id, now: 1602 });
      const drawnChoice = await drawReview(t.db, { pathId, preferFormat: "choice", now: 1603, retention: testRetention, pool: testPool });
      expect(drawnChoice.status).toBe("ok");
      if (drawnChoice.status === "ok") {
        expect(drawnChoice.card.format).toBe("choice");
        const intRow = await t.db.get<{ card_id: string }>("SELECT card_id FROM interactions WHERE interaction_id = ?", drawnChoice.card.question_id);
        expect(intRow?.card_id).toBe(unseenChoice);
        expect(intRow?.card_id).not.toBe(seenChoice);
      }
    } finally {
      await t.cleanup();
    }
  });

  it("retireReviewCard is permanent and cancel frees the active-job slot", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      await acquireKp(t.db, pathId, "t_m0_kp0");
      const cardId = await insertPoolCard(t.db, { pathId, kpId: "t_m0_kp0", format: "choice" });
      const retired = await retireReviewCard(t.db, { cardId });
      expect(retired.retired).toBe(true);
      expect((await retireReviewCard(t.db, { cardId })).retired).toBe(false);
      const row = await t.db.get<{ status: string }>("SELECT status FROM review_cards WHERE card_id = ?", cardId);
      expect(row?.status).toBe("retired");

      const job = await ensureCardPool(t.db, { pathId, kpId: "t_m0_kp0", pool: testPool, now: 10 });
      expect(job.enqueued).toBe(true);
      const cancelled = await cancelCardJobsForPath(t.db, pathId, { now: 11 });
      expect(cancelled.cancelled).toBe(1);
      const free = await ensureCardPool(t.db, { pathId, kpId: "t_m0_kp0", pool: testPool, now: 12 });
      expect(free.enqueued).toBe(true); // cancelled job freed the slot
    } finally {
      await t.cleanup();
    }
  });

  it("stale objective fingerprints retire cards and enqueue replacements", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      await acquireKp(t.db, pathId, "t_m0_kp0");
      await insertPoolCard(t.db, { pathId, kpId: "t_m0_kp0", format: "choice" });
      // Change the objective name (fingerprint change)
      const row = await t.db.get<{ map_json: string }>("SELECT map_json FROM paths WHERE path_id = ?", pathId);
      const map = JSON.parse(row!.map_json);
      map.modules[0].knowledge_points[0].name = "Define alpha precisely";
      await t.db.run("UPDATE paths SET map_json = ? WHERE path_id = ?", JSON.stringify(map), pathId);

      const res = await ensureCardPool(t.db, { pathId, kpId: "t_m0_kp0", pool: testPool, now: 20 });
      expect(res.retired).toBe(1);
      expect(res.enqueued).toBe(true);
      const active = await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM review_cards WHERE path_id = ? AND status = 'active'", pathId);
      expect(Number(active?.n)).toBe(0);
    } finally {
      await t.cleanup();
    }
  });

  it("startReviewCard validates the card and opens an interaction", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      await acquireKp(t.db, pathId, "t_m0_kp0");
      const cardId = await insertPoolCard(t.db, { pathId, kpId: "t_m0_kp0", format: "qualitative" });
      const started = await startReviewCard(t.db, { pathId, cardId, now: 30, pool: testPool });
      expect(started.status).toBe("ok");
      if (started.status === "ok") {
        expect(started.card.format).toBe("qualitative");
        expect(started.card.kind).toBe("review");
        expect(started.card.assisted).toBe(false);
      }
      // While the first card is open, any start returns the existing open card
      const again = await startReviewCard(t.db, { pathId, cardId: "nope", now: 31, pool: testPool });
      expect(again.status).toBe("ok");
      if (again.status === "ok") expect(again.already_open).toBe(true);
      if (started.status === "ok") await releaseReview(t.db, { interactionId: started.card.question_id, now: 32 });
      const missing = await startReviewCard(t.db, { pathId, cardId: "nope", now: 33, pool: testPool });
      expect(missing.status).toBe("empty");
    } finally {
      await t.cleanup();
    }
  });
});
