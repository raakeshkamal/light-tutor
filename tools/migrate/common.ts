import { createHash } from "node:crypto";
import { legacyDifficultyToNative } from "../../src/domain/retention.js";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";

export const IMPORTER_VERSION = "light-tutor-migrator-v1";

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export interface BundleDocument {
  doc_id: string;
  file_name: string;
  format: string;
  page_count: number | null;
  needs_ocr_pages: number;
  chunk_count: number;
  source_digest: string | null;
  parser_signature: string | null;
  sha256: string | null;
  raw_bytes: number;
}

export interface BundleKb {
  kb_name: string;
  active_version: string;
  embedding_model: string;
  embedding_dim: number;
  embedding_signature: string;
  chunk_count: number;
  searchable_chunks: number;
  needs_ocr_chunks: number;
  documents: BundleDocument[];
  raw_files: string[];
  vectors_sha256?: string;
}

export interface BundleManifest {
  created_at: string;
  importer_version: string;
  source_snapshot: string;
  knowledge_bases: BundleKb[];
  totals: { kbs: number; chunks: number };
  bundle_hash?: string;
}

export interface ExtractedChunkLine {
  legacy_node_id: string;
  doc_id: string;
  file_name: string;
  chunk_index: number;
  text: string;
  page_index: number | null;
  page_label: string | null;
  page_status: "searchable" | "needs_ocr";
  source_digest: string | null;
  parser_signature: string | null;
}

/** Stability/difficulty for a legacy repetition state: keep known values, else use fresh ts-fsrs starting values. */
export function legacyRetentionStartingValues(
  st: Record<string, unknown>,
  initial: { stability: number; difficulty: number },
): { stability: number; difficulty: number } {
  const stabRaw = st["stability"];
  const stabNum = stabRaw === null || stabRaw === undefined || (typeof stabRaw === "string" && stabRaw.trim() === "") ? Number.NaN : Number(stabRaw);
  const stability = Number.isFinite(stabNum) && stabNum > 0 ? stabNum : initial.stability;
  const diffRaw = st["difficulty"];
  const diffNum = diffRaw === null || diffRaw === undefined || (typeof diffRaw === "string" && diffRaw.trim() === "") ? Number.NaN : Number(diffRaw);
  const difficulty = Number.isFinite(diffNum) ? legacyDifficultyToNative(diffNum) : initial.difficulty;
  return { stability, difficulty };
}

export function deterministicDocId(kbName: string, fileName: string): string {
  return `doc_${sha256Hex(`${kbName}:${fileName}`).slice(0, 24)}`;
}

/** Deterministic evidence_id for legacy evidence rows whose legacy evidence_id is empty. */
export function resolveEvidenceId(
  ev: { evidence_id?: string; question_id?: string; timestamp?: number; knowledge_point_id?: string },
  pathId: string,
  ordinal: number,
): string {
  if (ev.evidence_id && ev.evidence_id.trim()) return ev.evidence_id.trim();
  return `ev-legacy-${sha256Hex(`${pathId}:${ordinal}:${ev.question_id ?? ""}:${ev.timestamp ?? 0}:${ev.knowledge_point_id ?? ""}`).slice(0, 24)}`;
}

export function syntheticAttemptId(pathId: string, questionId: string, seq: number): string {
  return `${pathId}:legacy-attempt:${questionId}:${seq}`;
}

export function detectFormatFromName(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".epub")) return "epub";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "md";
  if (lower.endsWith(".txt")) return "txt";
  const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "bin";
  return ext;
}

export interface LegacyPathRow {
  path_id: string;
  state_json: string;
  revision: number;
  created_at: number;
  updated_at: number;
}

export interface LegacyMetaRow {
  path_id: string;
  goal: string;
  description: string;
  status: string;
  created_at: number;
  updated_at: number;
}

export interface LegacySourceRow {
  source_id: string;
  path_id: string;
  kind: string;
  external_id: string;
  label: string;
  excerpt: string;
  position: number;
  available: number;
  metadata_json: string;
  created_at: number;
}

export interface LegacyInteractionRow {
  interaction_id: string;
  path_id: string;
  status: string;
  question_json: string;
  session_id: string;
  turn_id: string;
  user_answer: string;
  result_json: string;
  created_at: number;
  updated_at: number;
}

export interface LegacyReviewCardRow {
  card_id: string;
  path_id: string;
  knowledge_point_id: string;
  objective_text: string;
  question_text: string;
  expected_answer: string;
  options_json: string | null;
  explanation: string;
  difficulty: string;
  equivalent_terms: string;
  question_kind: string;
  source_refs_json: string | null;
  state: string;
  due_at: number;
  created_at: number;
  graded_at: number | null;
  verdict_json: string | null;
}

export function openSnapshot(dbPath: string): Database {
  // bun:sqlite cannot open a WAL-mode database read-only without an existing -shm file; opening
  // migration artifacts (snapshots/building targets) read-write here is harmless.
  return new Database(dbPath);
}

/**
 * Opens a disposable temp copy of a SQLite file (including any -wal/-shm sidecars) read-write.
 * Used for legacy source DBs so we never touch the original files/sidecars and can read WAL
 * databases under Bun (which requires an existing -shm for read-only opens).
 */
export async function openStagedCopy(dbPath: string): Promise<{ db: Database; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lt-db-copy-"));
  const copy = path.join(dir, "db.sqlite");
  await copyFile(dbPath, copy);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(dbPath + suffix)) await copyFile(dbPath + suffix, copy + suffix);
  }
  const db = new Database(copy);
  return {
    db,
    cleanup: async () => {
      try {
        db.close();
      } catch {
        // ignore
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Decode nested JSON strings recursively (LightRAG docstore/index_store double-encode). */
export function deepDecode(value: unknown): unknown {
  let current = value;
  for (let depth = 0; depth < 6 && typeof current === "string"; depth++) {
    const trimmed = current.trim();
    if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) break;
    try {
      current = JSON.parse(trimmed);
    } catch {
      break;
    }
  }
  if (current && typeof current === "object" && !Array.isArray(current)) {
    // Only shallow-decode known nested containers on demand; full recursion is too slow on 64MB docstores.
    return current;
  }
  return current;
}

export function isQualitativeKpType(type: string): boolean {
  return type === "concept" || type === "design";
}

export function legacyMastered(
  kp: { id: string; type: string },
  state: {
    learner_mastery_overrides?: Record<string, unknown>;
    qualitative_mastery?: Record<string, unknown>;
    mastery_levels?: Record<string, number>;
  },
): { mastered: boolean; provenance: "system" | "learner" | null; masteryScore: number; qualMastery: number } {
  const override = state.learner_mastery_overrides?.[kp.id];
  const qual = state.qualitative_mastery?.[kp.id];
  const score = state.mastery_levels?.[kp.id] ?? 0;
  let mastered: boolean;
  if (isQualitativeKpType(kp.type)) mastered = Boolean(qual);
  else mastered = Number(score) >= 0.9;
  if (override) {
    mastered = true;
    return { mastered, provenance: "learner", masteryScore: Number(score), qualMastery: qual ? 1 : 0 };
  }
  return { mastered, provenance: mastered ? "system" : null, masteryScore: Number(score), qualMastery: qual ? 1 : 0 };
}

export function flattenLegacyModules(state: {
  modules?: { id: string; name: string; order: number; knowledge_points?: { id: string; name: string; type: string; prerequisite_ids?: string[] }[] }[];
}): { module_id: string; id: string; name: string; type: string; prerequisite_ids: string[] }[] {
  const out: { module_id: string; id: string; name: string; type: string; prerequisite_ids: string[] }[] = [];
  for (const mod of state.modules ?? []) {
    for (const kp of mod.knowledge_points ?? []) {
      out.push({ module_id: mod.id, id: kp.id, name: kp.name, type: kp.type, prerequisite_ids: kp.prerequisite_ids ?? [] });
    }
  }
  return out;
}

export function legacyMasteryFromAttempts(
  attempts: { knowledge_point_id: string; result?: string; is_correct?: boolean; voided?: boolean; independent?: boolean }[],
  kpId: string,
): { correctness: number[]; score: number; independentCount: number } {
  const selected = attempts.filter((a) => a.knowledge_point_id === kpId && !a.voided && a.independent !== false);
  const correctness = selected.map((a) => (a.result === "partial" ? 0.5 : a.is_correct || a.result === "correct" ? 1 : 0));
  let known = 0.3;
  const last = correctness.length - 1;
  for (let index = 0; index < correctness.length; index++) {
    const raw = correctness[index]!;
    const score = Math.max(0, Math.min(1, raw));
    const ifGuessed = score * 0.2 + (1 - score) * 0.8;
    const ifKnown = score * 0.92 + (1 - score) * 0.08;
    const denominator = known * ifKnown + (1 - known) * ifGuessed;
    known = denominator === 0 ? 0 : (known * ifKnown) / denominator;
    if (index < last) {
      const weight = Math.abs(score - 0.5) * 2;
      known += (1 - known) * 0.2 * weight;
    }
  }
  const cap = correctness.length === 1 ? 0.5 : correctness.length === 2 ? 0.8 : 1;
  const result = correctness.length === 0 ? 0 : Math.min(known, cap);
  return { correctness, score: result, independentCount: selected.length };
}

/** Legacy state_json parsed shape (subset used by importer/verifier). */
export interface LegacyState {
  name?: string;
  modules?: {
    id: string;
    name: string;
    order: number;
    pass_threshold?: number;
    objective?: string;
    materials?: string[];
    knowledge_points?: {
      id: string;
      name: string;
      type: string;
      module_id?: string;
      prerequisite_ids?: string[];
      topic_source_ids?: string[];
      required_visual_tasks?: string[];
    }[];
  }[];
  knowledge_types?: Record<string, string>;
  learner_profile?: Record<string, unknown>;
  desired_retention?: number;
  current_module_id?: string;
  current_kp_index?: number;
  mastery_levels?: Record<string, number>;
  qualitative_mastery?: Record<string, boolean | unknown>;
  learner_mastery_overrides?: Record<string, unknown>;
  deferred_objectives?: Record<string, { note?: string } & Record<string, unknown>>;
  explained_objectives?: Record<string, unknown>;
  lesson_evidence?: Record<string, unknown>;
  repetition_states?: Record<string, Record<string, unknown>>;
  quiz_attempts?: {
    question_id: string;
    knowledge_point_id: string;
    module_id?: string;
    is_correct?: boolean;
    result?: string;
    user_answer?: string;
    timestamp: number;
    voided?: boolean;
    void_reason?: string;
    independent?: boolean;
  }[];
  learning_evidence?: {
    evidence_id?: string;
    question_id?: string;
    knowledge_point_id?: string;
    timestamp: number;
    assessment_type?: string;
    result?: string;
    quality?: number;
    hints_used?: number;
    learner_answer?: string;
    feedback?: string;
    reference_answer?: string;
    session_id?: string;
    voided?: boolean;
    void_reason?: string;
    [key: string]: unknown;
  }[];
  [key: string]: unknown;
}
