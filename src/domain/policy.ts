import type { GradeResult } from "./bkt.js";

export type KpType = "memory" | "procedure" | "concept" | "design";
export const KP_TYPES: readonly KpType[] = ["memory", "procedure", "concept", "design"];

export function isQualitativeType(kpType: string): boolean {
  return kpType === "concept" || kpType === "design";
}

export function gateThresholdFor(kpType: string): number {
  return isQualitativeType(kpType) ? 1.0 : 0.9;
}

export function gateKind(kpType: string): "quantitative" | "qualitative" {
  return isQualitativeType(kpType) ? "qualitative" : "quantitative";
}

export interface MapKp {
  id: string;
  name: string;
  type: KpType | string;
  module_id?: string;
  prerequisite_ids?: string[];
  topic_source_ids?: string[];
  required_visual_tasks?: string[];
  archived?: boolean;
  [key: string]: unknown;
}

export interface MapModule {
  id: string;
  name: string;
  order: number;
  pass_threshold?: number;
  objective?: string;
  knowledge_points: MapKp[];
  [key: string]: unknown;
}

export interface PathMap {
  modules: MapModule[];
  knowledge_types?: Record<string, string>;
  [key: string]: unknown;
}

export function parsePathMap(mapJson: string): PathMap {
  const parsed = JSON.parse(mapJson) as PathMap;
  if (!parsed || !Array.isArray(parsed.modules)) throw new Error("Invalid path map_json: missing modules array");
  for (const mod of parsed.modules) {
    if (!Array.isArray(mod.knowledge_points)) mod.knowledge_points = [];
  }
  return parsed;
}

export interface FlatKp {
  kp: MapKp;
  module: MapModule;
}

export function flattenKps(map: PathMap): FlatKp[] {
  const out: FlatKp[] = [];
  for (const module of [...map.modules].sort((a, b) => a.order - b.order)) {
    for (const kp of module.knowledge_points) out.push({ kp, module });
  }
  return out;
}

export function findKp(map: PathMap, kpId: string): FlatKp | undefined {
  return flattenKps(map).find((x) => x.kp.id === kpId);
}

export interface Queryable {
  all<T extends object>(sql: string, ...params: (string | number | null | bigint | Uint8Array)[]): Promise<T[]>;
  get<T extends object>(sql: string, ...params: (string | number | null | bigint | Uint8Array)[]): Promise<T | undefined>;
}

export interface KpStateRow {
  path_id: string;
  kp_id: string;
  gate_passed: number;
  provenance: string | null;
  acquired_at: number | null;
  mastery_score: number | null;
  qual_mastery: number | null;
  defer_note: string | null;
  defer_json: string | null;
  explained_json: string | null;
  lesson_evidence_json: string | null;
  updated_at: number;
}

export interface EvidenceRow {
  evidence_id: string;
  interaction_id: string | null;
  path_id: string;
  kp_id: string;
  kind: string;
  format: "qualitative" | "choice";
  assisted: number;
  result: GradeResult;
  quality: number;
  learner_answer: string | null;
  feedback: string | null;
  reference_answer: string | null;
  voided: number;
  created_at: number;
}

export type StudyAction =
  | "answer_pending"
  | "probe"
  | "teach"
  | "practice"
  | "assess"
  | "reteach"
  | "complete";

export interface StudyStep {
  action: StudyAction;
  module_id?: string;
  module_name?: string;
  kp_id?: string;
  kp_name?: string;
  kp_type?: string;
  status?: "new" | "learning" | "mastered";
  reason: string;
  mastery?: number;
  threshold?: number;
  gate?: "quantitative" | "qualitative";
  open_interaction_ids?: string[];
  deferred?: boolean;
  locked?: boolean;
}

export interface StudyStepInput {
  map: PathMap;
  profile?: { teaching_strategy?: string } & Record<string, unknown>;
  states: Map<string, Pick<KpStateRow, "gate_passed" | "defer_note" | "mastery_score" | "qual_mastery">>;
  evidence: Pick<EvidenceRow, "kp_id" | "result" | "voided" | "kind" | "created_at">[];
  openInteractionIds?: { interaction_id: string; kp_id: string }[];
}

/** Pure study-frontier computation; due reviews never preempt lessons. */
export function nextStudyStepFromState(input: StudyStepInput): StudyStep {
  const { map, profile, states, evidence } = input;
  const openIds = input.openInteractionIds ?? [];
  if (openIds.length > 0) {
    const first = openIds[0]!;
    const found = findKp(map, first.kp_id);
    return {
      action: "answer_pending",
      ...(found ? { module_id: found.module.id, module_name: found.module.name } : {}),
      kp_id: first.kp_id,
      ...(found ? { kp_name: found.kp.name, kp_type: found.kp.type } : {}),
      reason: "A posed question is awaiting the learner's answer; handle the open card before moving on.",
      open_interaction_ids: openIds.map((x) => x.interaction_id),
    };
  }

  const allKps = flattenKps(map).filter((x) => !x.kp.archived);
  const byId = new Map(allKps.map((x) => [x.kp.id, x]));
  const isMastered = (kpId: string): boolean => (states.get(kpId)?.gate_passed ?? 0) === 1;

  const prerequisitesMet = (kp: MapKp): boolean => {
    for (const pid of kp.prerequisite_ids ?? []) {
      const prereq = byId.get(pid);
      if (!prereq || !isMastered(pid)) return false;
    }
    return true;
  };

  const nonVoidedEvidence = (kpId: string) => evidence.filter((e) => e.kp_id === kpId && !e.voided);
  const recentMisses = (kpId: string): boolean => {
    const recent = nonVoidedEvidence(kpId).slice(-2);
    return recent.length === 2 && recent.every((e) => e.result !== "correct");
  };
  const isUntouched = (kpId: string): boolean => nonVoidedEvidence(kpId).length === 0;

  let deferredFallback: StudyStep | undefined;
  let lockedFallback: StudyStep | undefined;

  for (const { kp, module } of allKps) {
    if (isMastered(kp.id)) continue;
    const state = states.get(kp.id);
    const untouched = isUntouched(kp.id);
    const status: "new" | "learning" | "mastered" = untouched ? "new" : "learning";
    const gate = gateKind(String(kp.type));
    let action: StudyAction;
    if (status === "new") {
      action = profile?.teaching_strategy === "teach_first" ? "teach" : "probe";
    } else if (gate === "qualitative") {
      action = "assess";
    } else {
      action = "practice";
    }
    if (status !== "new" && recentMisses(kp.id)) action = "reteach";

    const mastery = gate === "qualitative"
      ? (state?.qual_mastery ? 1 : 0)
      : Number(state?.mastery_score ?? 0);
    const threshold = gateThresholdFor(String(kp.type));
    const reason =
      status === "new"
        ? action === "teach"
          ? "Untouched objective — teach before assessing, as the learner requested."
          : "Untouched objective — probe first to let the learner test out."
        : action === "reteach"
          ? "Two misses in a row; reteach this objective before more practice."
          : "Objective is below its mastery gate; keep working it until it clears.";

    const step: StudyStep = {
      action,
      module_id: module.id,
      module_name: module.name,
      kp_id: kp.id,
      kp_name: kp.name,
      kp_type: String(kp.type),
      status,
      reason,
      mastery,
      threshold,
      gate,
    };

    if (state?.defer_note) {
      if (!deferredFallback) deferredFallback = { ...step, deferred: true, reason: `${reason} (Deferred: ${state.defer_note})` };
      continue;
    }
    if (!prerequisitesMet(kp)) {
      if (!lockedFallback) lockedFallback = { ...step, locked: true, reason: `${reason} (Waiting on a prerequisite.)` };
      continue;
    }
    return step;
  }

  if (deferredFallback) return deferredFallback;
  if (lockedFallback) return lockedFallback;
  return { action: "complete", reason: "All objectives are mastered." };
}

/** DB-backed study frontier. */
export async function nextStudyStep(db: Queryable, pathId: string, opts: { now?: number } = {}): Promise<StudyStep> {
  void opts.now;
  const path = await db.get<{ map_json: string; profile_json: string }>(
    "SELECT map_json, profile_json FROM paths WHERE path_id = ?",
    pathId,
  );
  if (!path) throw new Error(`Path not found: ${pathId}`);
  const map = parsePathMap(path.map_json);
  const profile = JSON.parse(path.profile_json || "{}") as { teaching_strategy?: string };

  const stateRows = await db.all<KpStateRow>("SELECT * FROM kp_state WHERE path_id = ?", pathId);
  const states = new Map(stateRows.map((s) => [s.kp_id, s]));

  const openRows = await db.all<{ interaction_id: string; kp_id: string }>(
    "SELECT interaction_id, kp_id FROM interactions WHERE path_id = ? AND status IN ('open','answered') AND voided = 0 ORDER BY created_at ASC, interaction_id ASC",
    pathId,
  );

  const evidence = await db.all<EvidenceRow>(
    "SELECT * FROM evidence WHERE path_id = ? AND voided = 0 ORDER BY created_at ASC, rowid ASC",
    pathId,
  );

  return nextStudyStepFromState({ map, profile, states, evidence, openInteractionIds: openRows });
}

export function isAcquired(states: Map<string, { gate_passed: number }>, kpId: string): boolean {
  return (states.get(kpId)?.gate_passed ?? 0) === 1;
}
