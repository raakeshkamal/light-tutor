import { describe, expect, it } from "bun:test";
import {
  normalizeQuestionArgs,
  parseStoredQuestion,
  storeQuestionForInteraction,
  toPublicCard,
  validateQuestionSpec,
} from "../src/domain/question-spec.js";
import { objectiveFingerprint } from "../src/domain/fingerprint.js";
import { choiceSpec, qualSpec } from "./helpers.js";

describe("QuestionSpec validation", () => {
  it("accepts a valid choice spec", () => {
    const res = validateQuestionSpec(choiceSpec());
    expect(res.ok).toBe(true);
  });

  it("requires 2-6 unique options with expected in options", () => {
    const one = validateQuestionSpec({ ...choiceSpec(), options: [{ option_id: "o1", body: "only" }] });
    expect(one.ok).toBe(false);

    const dup = validateQuestionSpec({
      ...choiceSpec(),
      options: [
        { option_id: "o1", body: "same" },
        { option_id: "o2", body: "SAME" },
      ],
      expected_option_id: "o1",
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.errors.join(" ")).toMatch(/duplicate option body/i);

    const missingExpected = validateQuestionSpec({ ...choiceSpec(), expected_option_id: "o9" });
    expect(missingExpected.ok).toBe(false);
    if (!missingExpected.ok) expect(missingExpected.errors.join(" ")).toMatch(/expected_option_id/);
  });

  it("rejects a prompt that echoes option bodies", () => {
    const longBody = "cargo build compiles every crate in release mode without running anything";
    const res = validateQuestionSpec(
      choiceSpec({
        prompt: `Choose the best one: ${longBody}`,
        options: [
          { option_id: "o1", body: longBody },
          { option_id: "o2", body: "something else entirely" },
        ],
        expected_option_id: "o2",
      }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors.join(" ")).toMatch(/echo/i);
  });

  it("qualitative rejects an options field (strict) and requires reference_answer", () => {
    const withOptions = validateQuestionSpec({ ...qualSpec(), options: ["a", "b"] });
    expect(withOptions.ok).toBe(false);
    const noRef = validateQuestionSpec({ ...qualSpec(), reference_answer: "" });
    expect(noRef.ok).toBe(false);
  });

  it("normalizes flat LLM args: expected label/body → option_id", () => {
    const byLabel = normalizeQuestionArgs({
      format: "choice",
      prompt: "Pick B",
      options: ["alpha", "beta", "gamma", "delta"],
      expected: "B",
      explanation: "beta is right",
    });
    expect(byLabel.ok).toBe(true);
    if (byLabel.ok && byLabel.spec.format === "choice") expect(byLabel.spec.expected_option_id).toBe("o2");

    const byBody = normalizeQuestionArgs({
      format: "choice",
      prompt: "Pick gamma",
      options: ["A. alpha", "B. beta", "C. gamma"],
      expected: "gamma",
      explanation: "gamma is right",
    });
    expect(byBody.ok).toBe(true);
    if (byBody.ok && byBody.spec.format === "choice") expect(byBody.spec.expected_option_id).toBe("o3");

    const qual = normalizeQuestionArgs({
      format: "qualitative",
      prompt: "Why?",
      reference_answer: "Because.",
      key_points: ["one"],
    });
    expect(qual.ok).toBe(true);

    const qualWithOptions = normalizeQuestionArgs({ format: "qualitative", prompt: "Why?", reference_answer: "Because.", options: ["a", "b"] });
    expect(qualWithOptions.ok).toBe(false);
  });

  it("never maps long prose expected to an option via the article 'a' (exact body or label only)", () => {
    const options = [
      "Read k_uptime_get() before and after and subtract; milliseconds are accurate.",
      "Read k_uptime_ticks() before and after and subtract; the uptime counter is 64-bit.",
      "Read k_cycle_get_32() before and after, subtract with unsigned arithmetic, and convert with k_cyc_to_us_floor32().",
      "Start a k_timer with K_MSEC(1) period and count how many expiries occur.",
    ];
    // Paraphrased prose expected (does not equal any option) → validation error, NOT option A/o1.
    const prose = normalizeQuestionArgs({
      format: "choice",
      prompt: "Which approach gives a meaningful measurement?",
      options,
      expected:
        "Take a k_cycle_get_32() reading before and after, subtract them with unsigned arithmetic, and convert the result with k_cyc_to_us_floor32() — k_uptime_get() would read 0 or jump a whole tick.",
      explanation: "e",
    });
    expect(prose.ok).toBe(false);
    if (!prose.ok) expect(prose.errors.join(" ")).toMatch(/expected did not match any option/);

    // Exact body still resolves even if it contains the article "a".
    const exact = normalizeQuestionArgs({
      format: "choice",
      prompt: "Which statement is correct?",
      options,
      expected: options[2],
      explanation: "e",
    });
    expect(exact.ok).toBe(true);
    if (exact.ok && exact.spec.format === "choice") expect(exact.spec.expected_option_id).toBe("o3");

    // Short label still resolves.
    const byLabel = normalizeQuestionArgs({ format: "choice", prompt: "Pick", options, expected: "D", explanation: "e" });
    expect(byLabel.ok).toBe(true);
    if (byLabel.ok && byLabel.spec.format === "choice") expect(byLabel.spec.expected_option_id).toBe("o4");
  });

  it("code_task checks require fenced code options", () => {
    const res = validateQuestionSpec(
      choiceSpec({
        prompt: "Which program prints 2?",
        code_task: "select_program",
        options: [
          { option_id: "o1", body: "```rust\nfn main(){ println!(\"1\"); }\n```" },
          { option_id: "o2", body: "```rust\nfn main(){ println!(\"2\"); }\n```" },
        ],
        expected_option_id: "o2",
      }),
    );
    expect(res.ok).toBe(true);
    const bad = validateQuestionSpec({ ...choiceSpec(), code_task: "predict_output", options: [{ option_id: "o1", body: "1" }, { option_id: "o2", body: "2" }], expected_option_id: "o1" });
    expect(bad.ok).toBe(false);
  });
});

describe("public cards never leak keys", () => {
  it("strips expected_option_id, explanation and shuffles labels once", () => {
    const spec = choiceSpec();
    const fp = objectiveFingerprint({ id: "kp1", name: "Define alpha", type: "memory" });
    const stored = storeQuestionForInteraction(spec, { seed: "interaction-1", objectiveFingerprint: fp });
    const card = toPublicCard({
      interaction_id: "interaction-1",
      format: "choice",
      kind: "study",
      kp_id: "kp1",
      objective: "Define alpha",
      question_json: stored,
    });
    expect(card.format).toBe("choice");
    const json = JSON.stringify(card);
    expect(json).not.toContain("expected_option_id");
    expect(json).not.toContain("o2"); // no internal option ids in public card
    expect(json).not.toContain(spec.explanation);
    if (card.format === "choice") {
      expect(card.options.map((o) => o.label)).toEqual(["A", "B", "C", "D"]);
      expect(card.options.map((o) => o.body).sort()).toEqual(spec.options.map((o) => o.body).sort());
    }
    // Same seed → same shuffle
    const again = storeQuestionForInteraction(spec, { seed: "interaction-1", objectiveFingerprint: fp });
    expect(again.display_options).toEqual(stored.display_options);
  });

  it("strips qualitative reference_answer, key_points, accepted_terms", () => {
    const spec = qualSpec({ accepted_terms: ["typecheck only"] });
    const stored = storeQuestionForInteraction(spec, { seed: "i2", objectiveFingerprint: "fp" });
    const card = toPublicCard({
      interaction_id: "i2",
      format: "qualitative",
      kind: "study",
      kp_id: "kp1",
      objective: "Reason about beta",
      question_json: stored,
    });
    const json = JSON.stringify(card);
    expect(json).not.toContain("skips codegen");
    expect(json).not.toContain("typecheck only");
    expect(json).not.toContain("reference_answer");
    if (card.format === "qualitative") expect("options" in card).toBe(false);
  });

  it("parses a bare canonical QuestionSpec (pool card shape)", () => {
    const stored = parseStoredQuestion(JSON.stringify(qualSpec()));
    expect(stored.spec.format).toBe("qualitative");
  });
});
