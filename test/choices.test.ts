import { describe, expect, it } from "bun:test";
import {
  isReadableChoiceAnswer,
  mentionsSeveralChoiceLabels,
  parseOptions,
  resolveChoiceSubmission,
  resolveToOptionId,
  shuffleOptionsForDisplay,
} from "../src/domain/choices.js";

const options = {
  A: "cargo run",
  B: "cargo build",
  C: "cargo check",
  D: "cargo new",
};

describe("choice resolution (ported pending.py rules)", () => {
  it("resolves labels, labelled answers, exact bodies and unique prose", () => {
    expect(resolveChoiceSubmission("B", options)).toBe("B");
    expect(resolveChoiceSubmission("b.", options)).toBe("B");
    expect(resolveChoiceSubmission("option B", options)).toBe("B");
    expect(resolveChoiceSubmission("I choose C", options)).toBe("C");
    expect(resolveChoiceSubmission("cargo build", options)).toBe("B");
    expect(resolveChoiceSubmission("  cargo   BUILD ", options)).toBe("B");
  });

  it("ambiguous or empty input resolves to nothing (never graded wrong)", () => {
    expect(resolveChoiceSubmission("", options)).toBe("");
    expect(resolveChoiceSubmission("A or B", options)).toBe("");
    expect(mentionsSeveralChoiceLabels("A or B", options)).toBe(true);
    expect(resolveChoiceSubmission("cargo", options)).toBe("");
  });

  it("long prose containing the article 'a' is not resolved as option A", () => {
    const opts = {
      A: "Read k_uptime_ticks() before and after and subtract; the counter is 64-bit.",
      B: "Read k_uptime_get() before and after and subtract; milliseconds are exact.",
      C: "Use a k_timer period of 1 ms and count expiries during the operation.",
      D: "Read k_cycle_get_32() before and after, subtract unsigned, convert with k_cyc_to_us_floor32().",
    };
    const longProse =
      "A thread wants to measure a 4 KB CRC that finishes well under 1 ms on a build with 100 Hz ticks. The right way is to read the cycle counter before and after and subtract.";
    expect(resolveChoiceSubmission(longProse, opts)).toBe("");
    expect(mentionsSeveralChoiceLabels(longProse, opts)).toBe(false);
    // Exact body still resolves, and explicit short answers still work.
    expect(resolveChoiceSubmission("Read k_cycle_get_32() before and after, subtract unsigned, convert with k_cyc_to_us_floor32().", opts)).toBe("D");
    expect(resolveChoiceSubmission("I choose C", opts)).toBe("C");
    expect(resolveChoiceSubmission("The answer is B. Because a tick is coarse and the hardware counter is fine.", opts)).toBe("B");
  });

  it("isReadableChoiceAnswer rejects clarifying questions", () => {
    expect(isReadableChoiceAnswer("B", options)).toBe(true);
    expect(isReadableChoiceAnswer("answer is B", options)).toBe(true);
    expect(isReadableChoiceAnswer("why is B wrong?", options)).toBe(false);
    expect(isReadableChoiceAnswer("can you explain option B", options)).toBe(false);
  });

  it("parseOptions handles labelled and unlabelled option strings", () => {
    expect(parseOptions(["A. one", "B. two"])).toEqual({ A: "one", B: "two" });
    expect(parseOptions(["one", "two"])).toEqual({ A: "one", B: "two" });
  });
});

describe("presented choice card resolution", () => {
  it("maps display label → stable option_id, and returns needs_choice for ambiguity", () => {
    const presented = shuffleOptionsForDisplay(
      [
        { option_id: "o1", body: "alpha" },
        { option_id: "o2", body: "beta" },
        { option_id: "o3", body: "gamma" },
      ],
      "seed-1",
    );
    const first = presented.display_options[0]!;
    const res = resolveToOptionId(first.label, presented.display_options, presented.choice_map);
    expect(res.status).toBe("resolved");
    if (res.status === "resolved") {
      expect(res.selected_option_id).toBe(first.option_id);
      expect(res.selected_label).toBe(first.label);
    }
    const bodyRes = resolveToOptionId(first.body, presented.display_options, presented.choice_map);
    expect(bodyRes.status).toBe("resolved");
    if (bodyRes.status === "resolved") expect(bodyRes.selected_option_id).toBe(first.option_id);

    const ambiguous = resolveToOptionId("A or B", presented.display_options, presented.choice_map);
    expect(ambiguous.status).toBe("needs_choice");
    const empty = resolveToOptionId("   ", presented.display_options, presented.choice_map);
    expect(empty.status).toBe("needs_choice");
    const prose = resolveToOptionId(`I choose ${first.label}`, presented.display_options, presented.choice_map);
    expect(prose.status).toBe("resolved");
  });
});
