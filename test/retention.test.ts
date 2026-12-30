import { describe, expect, it } from "bun:test";
import {
  applyReview,
  forgettingRisk,
  initialRetention,
  ratingForResult,
  retrievability,
  reviewReason,
  validateDesiredRetention,
  type RetentionSettings,
} from "../src/domain/retention.js";
import { Rating } from "ts-fsrs";
import { makeTempDb, seedCourse, testRetention } from "./helpers.js";
import { reviewQueue } from "../src/domain/review.js";

const settings: RetentionSettings = testRetention;
const NOW = 1_800_000_000;

describe("ts-fsrs retention wrapper", () => {
  it("initial retention is deterministic with fuzz off", () => {
    const a = initialRetention(NOW, settings);
    const b = initialRetention(NOW, settings);
    expect(a).toEqual(b);
    expect(a.state).toBe("learning");
    expect(a.due_at).toBeGreaterThan(NOW);
    expect(a.reps).toBe(1);
    expect(a.stability).toBeGreaterThan(0);
  });

  it("same card + same timestamp + same rating yields identical due_at", () => {
    const init = initialRetention(NOW, settings);
    const row = { path_id: "p", kp_id: "k", ...init };
    const a = applyReview(row, "correct", false, NOW + 3600, settings);
    const b = applyReview(row, "correct", false, NOW + 3600, settings);
    expect(a).toEqual(b);
  });

  it("rating map: incorrect→Again, partial→Hard, correct→Good, assisted correct→Hard", () => {
    expect(ratingForResult("incorrect", false)).toBe(Rating.Again);
    expect(ratingForResult("partial", false)).toBe(Rating.Hard);
    expect(ratingForResult("correct", false)).toBe(Rating.Good);
    expect(ratingForResult("correct", true)).toBe(Rating.Hard);
    expect(ratingForResult("partial", true)).toBe(Rating.Hard);
  });

  it("incorrect lapse increases lapses and shortens next due vs correct", () => {
    const row = {
      path_id: "p",
      kp_id: "k",
      due_at: NOW - 100,
      stability: 10,
      difficulty: 5,
      state: "review" as const,
      learning_steps: 0,
      reps: 3,
      lapses: 0,
      scheduled_days: 5,
      last_review_at: NOW - 86400,
    };
    const good = applyReview(row, "correct", false, NOW + 86400, settings);
    const bad = applyReview(row, "incorrect", false, NOW + 86400, settings);
    expect(bad.lapses).toBeGreaterThan(row.lapses);
    expect(bad.due_at).toBeLessThan(good.due_at);
  });

  it("review rows with no last_review_at fall back to the due date (no crash)", () => {
    const row = {
      path_id: "p",
      kp_id: "k",
      due_at: NOW,
      stability: 5,
      difficulty: 4,
      state: "review" as const,
      learning_steps: 0,
      reps: 2,
      lapses: 0,
      scheduled_days: 2,
      last_review_at: null,
    };
    const r = retrievability(row, NOW + 3600, settings);
    expect(Number.isFinite(r)).toBe(true);
    expect(r).toBeGreaterThanOrEqual(0);
    expect(r).toBeLessThanOrEqual(1);
    expect(() => reviewReason(row, NOW + 3600, settings, { desiredRetention: 0.9 })).not.toThrow();
    const next = applyReview(row, "correct", false, NOW + 3600, settings);
    expect(Number.isFinite(next.due_at)).toBe(true);
  });

  it("desired retention bounds 0.7..0.99 and rejects NaN", () => {
    expect(validateDesiredRetention(0.9)).toBe(0.9);
    expect(() => validateDesiredRetention(0.69)).toThrow();
    expect(() => validateDesiredRetention(1)).toThrow();
    expect(() => validateDesiredRetention(Number.NaN)).toThrow();
  });

  it("retrievability decays monotonically and stays in [0,1]", () => {
    const init = initialRetention(NOW, settings);
    const row = { path_id: "p", kp_id: "k", ...init };
    const r0 = retrievability(row, NOW, settings);
    const r1 = retrievability(row, NOW + 86400, settings);
    const r2 = retrievability(row, NOW + 30 * 86400, settings);
    expect(r0).toBeGreaterThanOrEqual(r1);
    expect(r1).toBeGreaterThanOrEqual(r2);
    for (const r of [r0, r1, r2]) {
      expect(Number.isFinite(r)).toBe(true);
      expect(r).toBeGreaterThanOrEqual(0);
      expect(r).toBeLessThanOrEqual(1);
    }
  });

  it("forgetting risk adds overdue, lapse and recent-miss bonuses, clamped", () => {
    const init = initialRetention(NOW, settings);
    const row = { path_id: "p", kp_id: "k", ...init };
    const base = forgettingRisk(row, NOW, settings, {});
    const miss = forgettingRisk(row, NOW, settings, { recentMiss: true });
    expect(miss).toBeGreaterThan(base);
    const overdue = forgettingRisk(row, NOW + 20 * 86400, settings, {});
    expect(overdue).toBeGreaterThan(base);
    expect(overdue).toBeLessThanOrEqual(1);
    const lapsing = forgettingRisk({ ...row, lapses: 5 }, NOW, settings, {});
    expect(lapsing).toBeGreaterThan(base);
  });

  it("review reason mentions due/retrievability/lapses", () => {
    const init = initialRetention(NOW, settings);
    const row = { path_id: "p", kp_id: "k", ...init };
    const reason = reviewReason(row, NOW + 3 * 86400, settings, {
      desiredRetention: 0.9,
      recentMiss: true,
      latestResult: "incorrect",
    });
    expect(reason).toMatch(/retrievability/i);
    expect(reason).toContain("latest assessment: incorrect");
  });
});

describe("review_queue is live (no rebuild step)", () => {
  it("reflects kp_retention.due_at changes immediately and sorts by risk", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      // Acquire both kp0 and kp1 directly
      await t.db.run("UPDATE kp_state SET gate_passed = 1, mastery_score = 1, qual_mastery = 1 WHERE path_id = ?", pathId);
      const now = NOW;
      const past = initialRetention(now - 10 * 86400, settings);
      const past2 = initialRetention(now - 2 * 3600, settings);
      await t.db.run(
        `INSERT INTO kp_retention (path_id, kp_id, due_at, stability, difficulty, state, learning_steps, reps, lapses, scheduled_days, last_review_at)
         VALUES (?, 't_m0_kp0', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        pathId, past.due_at, past.stability, past.difficulty, past.state, past.learning_steps, past.reps, 2, past.scheduled_days, past.last_review_at,
      );
      await t.db.run(
        `INSERT INTO kp_retention (path_id, kp_id, due_at, stability, difficulty, state, learning_steps, reps, lapses, scheduled_days, last_review_at)
         VALUES (?, 't_m0_kp1', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        pathId, past2.due_at, past2.stability, past2.difficulty, past2.state, past2.learning_steps, past2.reps, 0, past2.scheduled_days, past2.last_review_at,
      );
      const q = await reviewQueue(t.db, pathId, { now, retention: settings, dueOnly: true });
      expect(q.due_count).toBe(2);
      expect(q.items.map((i) => i.kp_id)).toEqual(["t_m0_kp0", "t_m0_kp1"]);
      expect(q.items[0]!.forgetting_risk).toBeGreaterThanOrEqual(q.items[1]!.forgetting_risk);

      // Move kp0's due date into the future → drops out immediately (no rebuild)
      await t.db.run("UPDATE kp_retention SET due_at = ? WHERE path_id = ? AND kp_id = 't_m0_kp0'", now + 86400, pathId);
      const q2 = await reviewQueue(t.db, pathId, { now, retention: settings, dueOnly: true });
      expect(q2.items.map((i) => i.kp_id)).toEqual(["t_m0_kp1"]);
      expect(q2.due_count).toBe(1);

      // Non-due queue still lists both
      const all = await reviewQueue(t.db, pathId, { now, retention: settings, dueOnly: false });
      expect(all.items.length).toBe(2);
    } finally {
      await t.cleanup();
    }
  });
});
