import { describe, expect, it } from "bun:test";
import {
  legacyRetentionStartingValues,
  normalizeLegacyQuestion,
  UnresolvedAnswerKeyError,
} from "../tools/migrate/import_all.js";

describe("migration helpers", () => {
  it("skips (throws) instead of guessing the first option when a choice answer key is missing", () => {
    const q = {
      question_type: "choice",
      prompt: "Pick one",
      options: [
        { label: "A", body: "first option" },
        { label: "B", body: "second option" },
      ],
      expected_answer: "does not match any option",
      explanation: "because",
    };
    expect(() => normalizeLegacyQuestion(q, "kp", [], "test")).toThrow(UnresolvedAnswerKeyError);
  });

  it("still resolves a valid legacy choice answer key by body or label", () => {
    const nq = normalizeLegacyQuestion(
      {
        question_type: "choice",
        prompt: "Pick one",
        options: [
          { label: "A", body: "first option" },
          { label: "B", body: "second option" },
        ],
        expected_answer: "second option",
        explanation: "because",
      },
      "kp",
      [],
      "test",
    );
    expect(nq.format).toBe("choice");
    if (nq.spec.format === "choice") expect(nq.spec.expected_option_id).toBe("o2");
  });

  it("uses starting stability/difficulty for old goals with no memory strength", () => {
    const initial = { stability: 2.3065, difficulty: 2.118 };
    expect(legacyRetentionStartingValues({}, initial)).toEqual(initial);
    expect(legacyRetentionStartingValues({ stability: 0, difficulty: null }, initial)).toEqual(initial);
    const kept = legacyRetentionStartingValues({ stability: 12, difficulty: 0.5 }, initial);
    expect(kept.stability).toBe(12);
    expect(kept.difficulty).toBeCloseTo(5.5, 10);
  });
});
