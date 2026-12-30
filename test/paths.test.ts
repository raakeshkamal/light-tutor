import { describe, expect, it } from "bun:test";
import { previewPathRevision, publishPath, revisePath, validatePath } from "../src/domain/paths.js";
import { openInteractionFromSpec } from "../src/domain/review.js";
import { parsePathMap } from "../src/domain/policy.js";
import { makeTempDb, qualSpec, sampleDraft, seedCourse } from "./helpers.js";

describe("path validation", () => {
  it("accepts a valid draft and reports coverage", () => {
    const draft = sampleDraft();
    (draft.modules[0] as unknown as { materials: string[] }).materials = ["a.pdf"];
    const res = validatePath(draft, { availableDocuments: ["a.pdf", "b.pdf"] });
    expect(res.ok).toBe(true);
    expect(res.coverage_report.uncovered_files).toEqual(["b.pdf"]);
    expect(res.stats.modules).toBe(2);
    expect(res.stats.knowledge_points).toBe(3);
  });

  it("rejects duplicate ids, bad prerequisites, cycles and non-contiguous orders", () => {
    const draft = sampleDraft();
    draft.modules[0]!.knowledge_points[0]!.prerequisite_ids = ["nope"];
    const badPrereq = validatePath(draft);
    expect(badPrereq.ok).toBe(false);
    expect(badPrereq.errors.join(" ")).toMatch(/prerequisite_id "nope"/);

    const cycleDraft = sampleDraft();
    cycleDraft.modules[0]!.knowledge_points[0]!.prerequisite_ids = ["t_m0_kp1"];
    const cycle = validatePath(cycleDraft);
    expect(cycle.ok).toBe(false);
    expect(cycle.errors.join(" ")).toMatch(/cycle/i);

    const orderDraft = sampleDraft();
    orderDraft.modules[1]!.order = 3;
    const order = validatePath(orderDraft);
    expect(order.ok).toBe(false);
    expect(order.errors.join(" ")).toMatch(/contiguous/i);

    const emptyObjective = sampleDraft();
    emptyObjective.modules[0]!.objective = "";
    expect(validatePath(emptyObjective).ok).toBe(false);
  });
});

describe("publishPath / previewPathRevision / revisePath", () => {
  it("publishes a path with kp_state rows, then revises with soft-archive merge", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      const path = await t.db.get<{ revision: number; map_json: string }>("SELECT revision, map_json FROM paths WHERE path_id = ?", pathId);
      expect(path?.revision).toBe(1);
      expect((await t.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM kp_state WHERE path_id = ?", pathId))?.n).toBe(3);

      // Acquire kp0
      await t.db.run("UPDATE kp_state SET gate_passed = 1, mastery_score = 1, provenance = 'system', acquired_at = 10, updated_at = 10 WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);

      const revised = sampleDraft();
      revised.modules[1]!.knowledge_points = [
        { id: "t_m1_kp1", name: "Brand new objective", type: "concept", prerequisite_ids: ["t_m0_kp0"], topic_source_ids: [], required_visual_tasks: [] },
      ];
      // Remove t_m1_kp0 (not kp0), add t_m1_kp1.

      const preview = await previewPathRevision(t.db, pathId, revised);
      expect(preview.ok).toBe(true);
      expect(preview.diff?.added_kps).toEqual(["t_m1_kp1"]);
      expect(preview.diff?.removed_kps).toEqual(["t_m1_kp0"]);
      expect(preview.diff?.preserved_acquired).toBe(1);

      // base revision conflict
      const conflict = await revisePath(t.db, { pathId, draft: revised, baseRevision: 99 });
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) expect(conflict.conflict).toBe(true);

      const ok = await revisePath(t.db, { pathId, draft: revised, baseRevision: 1, now: 100 });
      expect(ok.ok).toBe(true);
      if (!ok.ok) throw new Error("expected ok");
      expect(ok.revision).toBe(2);
      expect(ok.added_kp_ids).toEqual(["t_m1_kp1"]);
      expect(ok.archived_kp_ids).toEqual(["t_m1_kp0"]);
      expect(ok.preserved_acquired).toBe(1);

      const after = await t.db.get<{ revision: number; map_json: string }>("SELECT revision, map_json FROM paths WHERE path_id = ?", pathId);
      expect(after?.revision).toBe(2);
      const map = parsePathMap(after!.map_json);
      const m1 = map.modules.find((m) => m.id === "t_m1")!;
      const archived = m1.knowledge_points.find((k) => k.id === "t_m1_kp0");
      expect(archived?.archived).toBe(true);
      expect(m1.knowledge_points.some((k) => k.id === "t_m1_kp1" && !k.archived)).toBe(true);

      // kp_state preserved for old, initialized for new
      const oldState = await t.db.get<{ gate_passed: number }>("SELECT gate_passed FROM kp_state WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
      expect(oldState?.gate_passed).toBe(1);
      const newState = await t.db.get<{ gate_passed: number }>("SELECT gate_passed FROM kp_state WHERE path_id = ? AND kp_id = 't_m1_kp1'", pathId);
      expect(newState?.gate_passed).toBe(0);
    } finally {
      await t.cleanup();
    }
  });

  it("refuses archiving a KP that has an open interaction", async () => {
    const t = await makeTempDb();
    try {
      const { pathId } = await seedCourse(t.db);
      await openInteractionFromSpec(t.db, { pathId, kpId: "t_m0_kp1", spec: qualSpec(), kind: "study", now: 1 });
      const revised = sampleDraft();
      revised.modules[0]!.knowledge_points = [revised.modules[0]!.knowledge_points[0]!]; // drop kp1 (open card)
      revised.modules[1]!.knowledge_points[0]!.prerequisite_ids = ["t_m0_kp0"]; // keep prereqs valid in the draft
      const res = await revisePath(t.db, { pathId, draft: revised, baseRevision: 1, now: 2 });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        if (res.conflict === true) throw new Error("unexpected revision conflict");
        expect(res.error).toMatch(/open card/i);
        expect(res.open_interactions?.length).toBe(1);
      }
      // Preview flags it
      const preview = await previewPathRevision(t.db, pathId, revised);
      expect(preview.diff?.open_cards_affected.length).toBe(1);
    } finally {
      await t.cleanup();
    }
  });

  it("publishPath requires an existing kb_name when given", async () => {
    const t = await makeTempDb();
    try {
      const res = await publishPath(t.db, { draft: sampleDraft(), name: "n", goal: "g", kb_name: "missing-kb" });
      expect(res.ok).toBe(false);
      expect(res.errors?.join(" ")).toMatch(/does not exist/);
    } finally {
      await t.cleanup();
    }
  });
});
