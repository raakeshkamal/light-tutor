import { describe, expect, it } from "bun:test";
import {
  applyVerdict,
  getReceipt,
  markHinted,
  saveAnswer,
  submitAnswer,
  type InteractionRow,
} from "../src/domain/referee.js";
import { openInteractionFromSpec, releaseReview, reviewQueue } from "../src/domain/review.js";
import { computeMastery } from "../src/domain/bkt.js";
import { choiceSpec, makeTempDb, openStudyCard, qualSpec, seedCourse, testDeps, testRetention } from "./helpers.js";

const CORRECT_BODY = "cargo build"; // option o2 in choiceSpec

describe("referee: deterministic choice grading and BKT acquisition gate", () => {
  it("grades choice → evidence → BKT → gate pass → initial retention row", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);

      // Attempt 1: correct → mastery capped 0.5, gate still 0, no retention row
      let card = await openStudyCard(t.db, { pathId, kpId: "t_m0_kp0", spec: choiceSpec(), now: 1000 });
      const r1 = await submitAnswer(t.db, testDeps, { interactionId: card.interaction_id, answer: CORRECT_BODY, now: 1001 });
      expect(r1.status).toBe("graded");
      if (r1.status !== "graded") throw new Error("expected graded");
      expect(r1.receipt.format).toBe("choice");
      const storedAfterGrade = await t.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.interaction_id);
      expect(storedAfterGrade?.user_answer).toBe(CORRECT_BODY);
      if (r1.receipt.format === "choice") {
        expect(r1.receipt.result).toBe("correct");
        expect(r1.receipt.is_correct).toBe(true);
        expect(r1.receipt.selected_option_id).toBe("o2");
        expect(r1.receipt.correct_option_id).toBe("o2");
        expect(r1.receipt.explanation).toContain("cargo build");
        expect(r1.receipt.confidence).toBe(1);
      }
      expect(r1.gate_passed_now).toBe(false);

      const ev1 = await t.db.get<{ n: number; quality: number; assisted: number }>("SELECT COUNT(*) AS n, MAX(quality) AS quality, MAX(assisted) AS assisted FROM evidence WHERE path_id = ?", pathId);
      expect(Number(ev1?.n)).toBe(1);
      expect(Number(ev1?.quality)).toBe(1);
      expect(Number(ev1?.assisted)).toBe(0);
      const evAnswer = await t.db.get<{ learner_answer: string }>("SELECT learner_answer FROM evidence WHERE interaction_id = ?", card.interaction_id);
      expect(evAnswer?.learner_answer).toBe(CORRECT_BODY);
      let st = await t.db.get<{ mastery_score: number; gate_passed: number }>("SELECT mastery_score, gate_passed FROM kp_state WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
      expect(st?.mastery_score).toBeCloseTo(computeMastery([1]), 10);
      expect(st?.gate_passed).toBe(0);
      let ret: { due_at: number; stability: number; reps: number } | undefined = await t.db.get("SELECT due_at, stability, reps FROM kp_retention WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
      expect(ret).toBeUndefined();

      // Attempts 2 & 3: correct → mastery 0.8 then ≥0.9 → gate passes and retention row created
      for (let i = 2; i <= 3; i++) {
        card = await openStudyCard(t.db, { pathId, kpId: "t_m0_kp0", spec: choiceSpec(), now: 1000 + i * 10 });
        const r = await submitAnswer(t.db, testDeps, { interactionId: card.interaction_id, answer: CORRECT_BODY, now: 1000 + i * 10 + 1 });
        expect(r.status).toBe("graded");
        if (r.status === "graded" && i === 2) expect(r.gate_passed_now).toBe(false);
        if (r.status === "graded" && i === 3) expect(r.gate_passed_now).toBe(true);
      }
      const stFull = await t.db.get<{ mastery_score: number; gate_passed: number; provenance: string; acquired_at: number }>("SELECT mastery_score, gate_passed, provenance, acquired_at FROM kp_state WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
      expect(stFull?.gate_passed).toBe(1);
      expect(stFull?.mastery_score).toBeCloseTo(computeMastery([1, 1, 1]), 10);
      expect(stFull?.provenance).toBe("system");
      expect(stFull?.acquired_at).toBeTruthy();
      ret = await t.db.get<{ due_at: number; stability: number; reps: number }>("SELECT due_at, stability, reps FROM kp_retention WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
      expect(ret).toBeTruthy();
      expect(Number(ret!.reps)).toBe(1);

      const pathRow = await t.db.get<{ revision: number }>("SELECT revision FROM paths WHERE path_id = ?", pathId);
      expect(Number(pathRow?.revision)).toBe(4); // published at 1 + 3 grades
      const events = await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE path_id = ? AND type = 'grade.committed'", pathId);
      expect(Number(events?.n)).toBe(3);
    } finally {
      await t.cleanup();
    }
  });

  it("gate_passed is sticky — a later review miss never revokes it, retention lapses", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      await t.db.run("UPDATE kp_state SET gate_passed = 1, mastery_score = 1, provenance = 'system', acquired_at = 500, updated_at = 500 WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
      await t.db.run(
        `INSERT INTO kp_retention (path_id, kp_id, due_at, stability, difficulty, state, learning_steps, reps, lapses, scheduled_days, last_review_at)
         VALUES (?, 't_m0_kp0', 1000, 5, 4, 'review', 0, 2, 0, 2, 900)`,
        pathId,
      );
      const reviewCard = await openStudyCard(t.db, { pathId, kpId: "t_m0_kp0", spec: qualSpec(), kind: "review", countsForGate: 0, now: 1100 });
      const sub = await submitAnswer(t.db, testDeps, { interactionId: reviewCard.interaction_id, answer: "no idea", markReported: true, now: 1101 });
      expect(sub.status).toBe("needs_assessment");
      const v = await applyVerdict(t.db, testDeps, {
        interactionId: reviewCard.interaction_id,
        verdict: { result: "incorrect", feedback: "missing codegen point", reference_answer: "skips codegen and linking", confidence: 0.9, key_point_notes: ["missed linking"], clarification_prompt: "" },
        now: 1102,
        markReported: true,
      });
      expect(v.status).toBe("graded");
      const st = await t.db.get<{ gate_passed: number }>("SELECT gate_passed FROM kp_state WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
      expect(st?.gate_passed).toBe(1);
      const ret = await t.db.get<{ lapses: number; due_at: number }>("SELECT lapses, due_at FROM kp_retention WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
      expect(Number(ret?.lapses)).toBe(1);
      // A review miss never counts for acquisition: mastery_score untouched.
      const st2 = await t.db.get<{ mastery_score: number }>("SELECT mastery_score FROM kp_state WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
      expect(st2?.mastery_score).toBe(1);
    } finally {
      await t.cleanup();
    }
  });

  it("assisted correct answers are excluded from BKT and quality is capped at 0.6", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      const card = await openStudyCard(t.db, { pathId, kpId: "t_m0_kp0", spec: choiceSpec(), now: 1000 });
      await markHinted(t.db, { interactionId: card.interaction_id, hint: "Think about what compiles.", now: 1001 });
      const row = await t.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.interaction_id);
      expect(row?.assisted).toBe(1);
      const res = await submitAnswer(t.db, testDeps, { interactionId: card.interaction_id, answer: CORRECT_BODY, now: 1002 });
      expect(res.status).toBe("graded");
      const ev = await t.db.get<{ quality: number; result: string; assisted: number }>("SELECT quality, result, assisted FROM evidence WHERE interaction_id = ?", card.interaction_id);
      expect(ev?.result).toBe("correct");
      expect(Number(ev?.assisted)).toBe(1);
      expect(Number(ev?.quality)).toBeCloseTo(0.6, 10);
      const st = await t.db.get<{ mastery_score: number; gate_passed: number }>("SELECT mastery_score, gate_passed FROM kp_state WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
      expect(st?.mastery_score).toBe(0); // assisted attempt excluded from BKT replay
      expect(st?.gate_passed).toBe(0);
    } finally {
      await t.cleanup();
    }
  });

  it("needs_choice leaves the card open and records no wrong grade; idempotent replays", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      const card = await openStudyCard(t.db, { pathId, kpId: "t_m0_kp0", spec: choiceSpec(), now: 1000 });

      const empty = await submitAnswer(t.db, testDeps, { interactionId: card.interaction_id, answer: "   ", now: 1001 });
      expect(empty.status).toBe("needs_choice");
      const amb = await submitAnswer(t.db, testDeps, { interactionId: card.interaction_id, answer: "A or B", now: 1002 });
      expect(amb.status).toBe("needs_choice");
      let row = await t.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.interaction_id);
      expect(row?.status).toBe("open");
      let ev = await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM evidence WHERE interaction_id = ?", card.interaction_id);
      expect(Number(ev?.n)).toBe(0);

      const graded = await submitAnswer(t.db, testDeps, {
        interactionId: card.interaction_id,
        answer: CORRECT_BODY,
        clientAnswerId: "client-answer-1",
        markReported: true,
        now: 1003,
      });
      expect(graded.status).toBe("graded");
      if (graded.status === "graded") {
        expect(graded.replayed).toBe(false);
        expect(graded.receipt.replayed).toBeUndefined();
      }
      row = await t.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.interaction_id);
      expect(row?.status).toBe("graded");
      expect(row?.reported_at).toBe(1003);
      expect(row?.client_answer_id).toBe("client-answer-1");

      // Replay same client_answer_id → same receipt, no second evidence row
      const replay = await submitAnswer(t.db, testDeps, {
        interactionId: card.interaction_id,
        answer: "anything else",
        clientAnswerId: "client-answer-1",
        now: 2000,
      });
      expect(replay.status).toBe("graded");
      if (replay.status === "graded") {
        expect(replay.replayed).toBe(true);
        expect(replay.receipt.replayed).toBe(true);
      }
      ev = await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM evidence WHERE interaction_id = ?", card.interaction_id);
      expect(Number(ev?.n)).toBe(1);

      // Reusing the client_answer_id on another interaction is refused
      const card2 = await openStudyCard(t.db, { pathId, kpId: "t_m0_kp0", spec: choiceSpec(), now: 2100 });
      await expect(
        submitAnswer(t.db, testDeps, { interactionId: card2.interaction_id, answer: "B", clientAnswerId: "client-answer-1", now: 2101 }),
      ).rejects.toThrow(/already used/);
    } finally {
      await t.cleanup();
    }
  });

  it("ungraded verdict commits nothing; a later correct verdict acquires the concept gate", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      const card = await openStudyCard(t.db, { pathId, kpId: "t_m0_kp1", spec: qualSpec(), now: 1000 });

      const sub = await submitAnswer(t.db, testDeps, { interactionId: card.interaction_id, answer: "what do you mean?", now: 1001 });
      expect(sub.status).toBe("needs_assessment");
      const row = await t.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.interaction_id);
      expect(row?.status).toBe("answered");
      expect(row?.user_answer).toBe("what do you mean?");

      const ungraded = await applyVerdict(t.db, testDeps, {
        interactionId: card.interaction_id,
        verdict: { result: "ungraded", feedback: "Learner asked a question.", reference_answer: "skips codegen and linking", confidence: 0.3, key_point_notes: [], clarification_prompt: "Which part is unclear?" },
        now: 1002,
      });
      expect(ungraded.status).toBe("ungraded");
      const afterUngraded = await t.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.interaction_id);
      expect(afterUngraded?.status).toBe("open");
      expect(JSON.parse(afterUngraded?.result_json ?? "{}").status).toBe("ungraded");
      expect(afterUngraded?.result_json ?? "").not.toContain("skips codegen and linking");
      expect(await getReceipt(t.db, card.interaction_id)).toBeUndefined();
      expect(Number((await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM evidence"))?.n)).toBe(0);
      expect(Number((await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM kp_retention"))?.n)).toBe(0);

      // Learner answers again; Assess returns correct → concept gate passes
      const sub2 = await submitAnswer(t.db, testDeps, { interactionId: card.interaction_id, answer: "cargo check skips codegen and linking, so it only type-checks", now: 1003 });
      expect(sub2.status).toBe("needs_assessment");
      const graded = await applyVerdict(t.db, testDeps, {
        interactionId: card.interaction_id,
        verdict: { result: "correct", feedback: "You covered both points.", reference_answer: "cargo check skips code generation and linking.", confidence: 0.92, key_point_notes: ["skips codegen", "skips linking"], clarification_prompt: "" },
        now: 1004,
      });
      expect(graded.status).toBe("graded");
      if (graded.status === "graded") {
        expect(graded.receipt.format).toBe("qualitative");
        expect(graded.gate_passed_now).toBe(true);
        if (graded.receipt.format === "qualitative") {
          expect(graded.receipt.result).toBe("correct");
          expect(graded.receipt.key_point_notes.length).toBe(2);
        }
      }
      const st = await t.db.get<{ gate_passed: number; qual_mastery: number; provenance: string }>(
        "SELECT gate_passed, qual_mastery, provenance FROM kp_state WHERE path_id = ? AND kp_id = 't_m0_kp1'",
        pathId,
      );
      expect(st?.gate_passed).toBe(1);
      expect(st?.qual_mastery).toBe(1);
      expect(st?.provenance).toBe("system");
      expect(Number((await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM kp_retention WHERE kp_id = 't_m0_kp1'"))?.n)).toBe(1);

      // Replaying the verdict is idempotent
      const again = await applyVerdict(t.db, testDeps, {
        interactionId: card.interaction_id,
        verdict: { result: "correct", feedback: "again", reference_answer: "ref", confidence: 0.5, key_point_notes: [], clarification_prompt: "" },
        now: 1005,
      });
      expect(again.status).toBe("graded");
      if (again.status === "graded") expect(again.replayed).toBe(true);
      expect(Number((await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM evidence WHERE interaction_id = ?", card.interaction_id))?.n)).toBe(1);
    } finally {
      await t.cleanup();
    }
  });

  it("objective_fingerprint mismatch refuses grading with zero partial writes", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      const card = await openStudyCard(t.db, { pathId, kpId: "t_m0_kp0", spec: choiceSpec(), now: 1000 });
      // Edit the objective name in the path map (fingerprint changes)
      const row = await t.db.get<{ map_json: string }>("SELECT map_json FROM paths WHERE path_id = ?", pathId);
      const map = JSON.parse(row!.map_json);
      map.modules[0].knowledge_points[0].name = "Define alpha (renamed)";
      await t.db.run("UPDATE paths SET map_json = ? WHERE path_id = ?", JSON.stringify(map), pathId);

      await expect(submitAnswer(t.db, testDeps, { interactionId: card.interaction_id, answer: CORRECT_BODY, now: 1001 })).rejects.toThrow(/fingerprint mismatch/i);
      const after = await t.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.interaction_id);
      expect(after?.status).toBe("open");
      expect(after?.user_answer).toBeNull();
      expect(Number((await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM evidence"))?.n)).toBe(0);
    } finally {
      await t.cleanup();
    }
  });

  it("saveAnswer + releaseReview lifecycle and choice_grading=assess path", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      const card = await openStudyCard(t.db, { pathId, kpId: "t_m0_kp0", spec: choiceSpec(), now: 1000 });
      const saved = await saveAnswer(t.db, { interactionId: card.interaction_id, answer: "B", now: 1001 });
      expect(saved.replayed).toBe(false);
      expect(saved.interaction.status).toBe("answered");
      const again = await saveAnswer(t.db, { interactionId: card.interaction_id, answer: "B", now: 1002 });
      expect(again.interaction.user_answer).toBe("B");

      const released = await releaseReview(t.db, { interactionId: card.interaction_id, now: 1003 });
      expect(released.released).toBe(true);
      const row = await t.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.interaction_id);
      expect(row?.status).toBe("abandoned");

      // choice_grading = assess path: submit saves the answer, verdict commits the choice receipt
      const assessDeps = { ...testDeps, choiceGrading: "assess" as const };
      const card2 = await openStudyCard(t.db, { pathId, kpId: "t_m0_kp0", spec: choiceSpec(), now: 1100 });
      const sub = await submitAnswer(t.db, assessDeps, { interactionId: card2.interaction_id, answer: CORRECT_BODY, now: 1101 });
      expect(sub.status).toBe("needs_assessment");
      const verdict = await applyVerdict(t.db, assessDeps, {
        interactionId: card2.interaction_id,
        verdict: { result: "correct", feedback: "Correct.", reference_answer: "cargo build", confidence: 0.95, key_point_notes: [], clarification_prompt: "" },
        now: 1102,
      });
      expect(verdict.status).toBe("graded");
      if (verdict.status === "graded") {
        expect(verdict.receipt.format).toBe("choice");
        if (verdict.receipt.format === "choice") {
          expect(verdict.receipt.selected_option_id).toBe("o2");
          expect(verdict.receipt.is_correct).toBe(true);
        }
      }
    } finally {
      await t.cleanup();
    }
  });

  it("review_queue reflects a committed grade immediately", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      await t.db.run("UPDATE kp_state SET gate_passed = 1, mastery_score = 1, provenance = 'system', acquired_at = 500, updated_at = 500 WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
      await t.db.run(
        `INSERT INTO kp_retention (path_id, kp_id, due_at, stability, difficulty, state, learning_steps, reps, lapses, scheduled_days, last_review_at)
         VALUES (?, 't_m0_kp0', 1000, 5, 4, 'review', 0, 2, 0, 2, 900)`,
        pathId,
      );
      const before = await reviewQueue(t.db, pathId, { now: 2000, retention: testRetention, dueOnly: true });
      expect(before.items.length).toBe(1);

      const card = await openStudyCard(t.db, { pathId, kpId: "t_m0_kp0", spec: choiceSpec(), kind: "review", countsForGate: 0, now: 2001 });
      const res = await submitAnswer(t.db, testDeps, { interactionId: card.interaction_id, answer: CORRECT_BODY, now: 2002 });
      expect(res.status).toBe("graded");
      const after = await reviewQueue(t.db, pathId, { now: 2002, retention: testRetention, dueOnly: true });
      expect(after.items.length).toBe(0); // next due date moved into the future by the grade
    } finally {
      await t.cleanup();
    }
  });
});


describe("referee: fix regressions (ungraded / confidence / second opinion)", () => {
  it("a low-confidence verdict (<0.8) becomes an ungraded clarification with no evidence and no reference leak", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      const card = await openStudyCard(t.db, { pathId, kpId: "t_m0_kp1", spec: qualSpec(), now: 1000 });
      await saveAnswer(t.db, { interactionId: card.interaction_id, answer: "cargo check only checks types", now: 1001 });
      const res = await applyVerdict(t.db, testDeps, {
        interactionId: card.interaction_id,
        verdict: {
          result: "correct",
          feedback: "secret reference skips codegen and linking",
          reference_answer: "secret reference skips codegen and linking",
          confidence: 0.5,
          key_point_notes: [],
          clarification_prompt: "",
        },
        now: 1002,
      });
      expect(res.status).toBe("ungraded");
      if (res.status === "ungraded") {
        expect(res.clarification_prompt.length).toBeGreaterThan(0);
        expect(res.feedback).not.toContain("secret reference");
      }
      const row = await t.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.interaction_id);
      expect(row?.status).toBe("open");
      expect(row?.result_json ?? "").not.toContain("secret reference");
      expect(await getReceipt(t.db, card.interaction_id)).toBeUndefined();
      expect(Number((await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM evidence"))?.n)).toBe(0);
      // A later confident verdict grades normally.
      await submitAnswer(t.db, testDeps, { interactionId: card.interaction_id, answer: "cargo check skips codegen and linking", now: 1003 });
      const ok = await applyVerdict(t.db, testDeps, {
        interactionId: card.interaction_id,
        verdict: { result: "correct", feedback: "Good.", reference_answer: "cargo check skips codegen and linking.", confidence: 0.9, key_point_notes: [], clarification_prompt: "" },
        now: 1004,
      });
      expect(ok.status).toBe("graded");
    } finally {
      await t.cleanup();
    }
  });

  it("a wrong deterministic choice goes to Assess for a second opinion; the grader can overrule a bad key", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      const card = await openStudyCard(t.db, { pathId, kpId: "t_m0_kp0", spec: choiceSpec(), now: 1000 });
      // "cargo run" is option o1, not the stored key (o2 = cargo build) → deterministic says wrong → saves answer for Assess.
      const wrong = await submitAnswer(t.db, testDeps, { interactionId: card.interaction_id, answer: "cargo run", clientAnswerId: "wrong-1", now: 1001 });
      expect(wrong.status).toBe("needs_assessment");
      if (wrong.status === "needs_assessment") expect(wrong.format).toBe("choice");
      const row = await t.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.interaction_id);
      expect(row?.status).toBe("answered");
      expect(row?.user_answer).toBe("cargo run");
      expect(await getReceipt(t.db, card.interaction_id)).toBeUndefined();
      expect(Number((await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM evidence"))?.n)).toBe(0);

      // Second opinion: the grader says the learner's option is actually correct and the stored key was wrong.
      const verdict = await applyVerdict(t.db, testDeps, {
        interactionId: card.interaction_id,
        verdict: { result: "correct", feedback: "The stored key was wrong; cargo run is right.", reference_answer: "cargo run", confidence: 0.95, key_point_notes: [], clarification_prompt: "" },
        now: 1002,
      });
      expect(verdict.status).toBe("graded");
      if (verdict.status === "graded") {
        expect(verdict.receipt.format).toBe("choice");
        if (verdict.receipt.format === "choice") {
          expect(verdict.receipt.is_correct).toBe(true);
          expect(verdict.receipt.selected_option_id).toBe("o1");
          expect(verdict.receipt.correct_option_id).toBe("o1");
        }
      }
      const ev = await t.db.get<{ result: string; learner_answer: string }>("SELECT result, learner_answer FROM evidence WHERE interaction_id = ?", card.interaction_id);
      expect(ev?.result).toBe("correct");
      expect(ev?.learner_answer).toBe("cargo run");
    } finally {
      await t.cleanup();
    }
  });
});
