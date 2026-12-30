import { describe, expect, it } from "bun:test";
import { computeMastery, QUANTITATIVE_GATE } from "../src/domain/bkt.js";
import { gateThresholdFor, isQualitativeType, nextStudyStepFromState, type PathMap } from "../src/domain/policy.js";

describe("BKT mastery (ported compute_mastery)", () => {
  it("empty is zero", () => {
    expect(computeMastery([])).toBe(0);
  });

  it("confidence caps: 1 correct = 0.5, 2 correct = 0.8, 3 can clear 0.9", () => {
    expect(computeMastery([1])).toBeCloseTo(0.5, 10);
    expect(computeMastery([1, 1])).toBeCloseTo(0.8, 10);
    const three = computeMastery([1, 1, 1]);
    expect(three).toBeGreaterThan(QUANTITATIVE_GATE);
    expect(three).toBeCloseTo(0.986, 2);
  });

  it("partial credit sits between wrong and correct", () => {
    const oneOfFive = computeMastery([1, 0, 0, 0, 0]);
    const twoOfFive = computeMastery([1, 1, 0, 0, 0]);
    const threeOfFive = computeMastery([1, 1, 1, 0, 0]);
    expect(oneOfFive).toBeLessThan(twoOfFive);
    expect(twoOfFive).toBeLessThan(threeOfFive);
    expect(computeMastery([0.5])).toBeGreaterThan(computeMastery([0]));
    expect(computeMastery([0.5])).toBeLessThan(computeMastery([1]));
  });

  it("order matters after misses", () => {
    expect(computeMastery([1, 0])).not.toBeCloseTo(computeMastery([0, 1]), 6);
  });
});

const map: PathMap = {
  modules: [
    {
      id: "m0",
      name: "M0",
      order: 0,
      objective: "o",
      knowledge_points: [
        { id: "kp0", name: "A", type: "memory", prerequisite_ids: [] },
        { id: "kp1", name: "B", type: "concept", prerequisite_ids: ["kp0"] },
      ],
    },
    {
      id: "m1",
      name: "M1",
      order: 1,
      objective: "o",
      knowledge_points: [{ id: "kp2", name: "C", type: "procedure", prerequisite_ids: ["kp1"] }],
    },
  ],
};

describe("gates and study frontier", () => {
  it("thresholds: memory/procedure 0.9, concept/design qualitative", () => {
    expect(gateThresholdFor("memory")).toBe(0.9);
    expect(gateThresholdFor("procedure")).toBe(0.9);
    expect(isQualitativeType("concept")).toBe(true);
    expect(isQualitativeType("design")).toBe(true);
    expect(gateThresholdFor("concept")).toBe(1);
  });

  it("open card preempts everything", () => {
    const step = nextStudyStepFromState({
      map,
      states: new Map(),
      evidence: [],
      openInteractionIds: [{ interaction_id: "int1", kp_id: "kp1" }],
    });
    expect(step.action).toBe("answer_pending");
    expect(step.open_interaction_ids).toEqual(["int1"]);
  });

  it("untouched → probe (or teach when teaching_strategy=teach_first)", () => {
    const probe = nextStudyStepFromState({ map, states: new Map(), evidence: [] });
    expect(probe.action).toBe("probe");
    expect(probe.kp_id).toBe("kp0");
    const teach = nextStudyStepFromState({ map, states: new Map(), evidence: [], profile: { teaching_strategy: "teach_first" } });
    expect(teach.action).toBe("teach");
  });

  it("acquired KPs are skipped, prerequisites are sticky gates, locked ones fall back", () => {
    // kp0 passed, kp1 untouched but kp2 requires kp1 → frontier is kp1 probe
    const states = new Map([["kp0", { gate_passed: 1, defer_note: null, mastery_score: 1, qual_mastery: 0 }]]);
    const step = nextStudyStepFromState({ map, states, evidence: [] });
    expect(step.kp_id).toBe("kp1");
    expect(step.action).toBe("probe");

    // kp1 has evidence, concept gate → assess; kp2 locked fallback if kp1 waiting on prereq? (kp1 prereq met)
    const withEvidence = nextStudyStepFromState({
      map,
      states,
      evidence: [{ kp_id: "kp1", result: "incorrect", voided: 0, kind: "study", created_at: 1 }],
    });
    expect(withEvidence.kp_id).toBe("kp1");
    expect(withEvidence.action).toBe("assess");
  });

  it("two misses in a row → reteach overrides assess/practice", () => {
    const states = new Map([["kp0", { gate_passed: 1, defer_note: null, mastery_score: 1, qual_mastery: 0 }]]);
    const step = nextStudyStepFromState({
      map,
      states,
      evidence: [
        { kp_id: "kp1", result: "incorrect", voided: 0, kind: "study", created_at: 1 },
        { kp_id: "kp1", result: "partial", voided: 0, kind: "study", created_at: 2 },
      ],
    });
    expect(step.kp_id).toBe("kp1");
    expect(step.action).toBe("reteach");
  });

  it("deferred objective is skipped into deferred fallback", () => {
    const states = new Map([["kp0", { gate_passed: 0, defer_note: "come back later", mastery_score: 0.2, qual_mastery: 0 }]]);
    const step = nextStudyStepFromState({ map, states, evidence: [] });
    expect(step.kp_id).toBe("kp0");
    expect(step.deferred).toBe(true);
  });

  it("all passed → complete", () => {
    const states = new Map([
      ["kp0", { gate_passed: 1, defer_note: null, mastery_score: 1, qual_mastery: 0 }],
      ["kp1", { gate_passed: 1, defer_note: null, mastery_score: 1, qual_mastery: 1 }],
      ["kp2", { gate_passed: 1, defer_note: null, mastery_score: 1, qual_mastery: 0 }],
    ]);
    const step = nextStudyStepFromState({ map, states, evidence: [] });
    expect(step.action).toBe("complete");
  });
});
