import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openDatabase } from "../../src/db/database.js";
import { objectiveFingerprint } from "../../src/domain/fingerprint.js";
import { initialRetention } from "../../src/domain/retention.js";
import { positionalLabel, resolveChoiceSubmission } from "../../src/domain/choices.js";
import { QuestionSpecSchema, type QuestionSpec } from "../../src/domain/question-spec.js";
import { isQualitativeType } from "../../src/domain/policy.js";
import {
  flattenLegacyModules,
  IMPORTER_VERSION,
  legacyMastered,
  legacyRetentionStartingValues,
  resolveEvidenceId,
  syntheticAttemptId,
  type BundleManifest,
  type ExtractedChunkLine,
  type LegacyInteractionRow,
  type LegacyMetaRow,
  type LegacyPathRow,
  type LegacyReviewCardRow,
  type LegacySourceRow,
  type LegacyState,
} from "./common.js";

export { legacyRetentionStartingValues };
export interface ImportOptions {
  bundleDir: string;
  targetDataDir: string;
  charsPerToken?: number;
  log?: (line: string) => void;
}

export interface ImportReport {
  target_file: string;
  kb_count: number;
  chunk_count: number;
  path_count: number;
  kp_count: number;
  gate_passed: number;
  kp_retention_rows: number;
  archived_repetition_states: number;
  evidence_rows: number;
  review_cards: { total: number; choice: number; qualitative: number };
  interactions: { total: number; open_leaves: number; synthetic_attempts: number };
  sessions: number;
  warnings: string[];
}

function parseJsonSafe<T>(text: string | null | undefined, fallback: T): T {
  if (text === null || text === undefined || text === "") return fallback;
  if (typeof text !== "string") return text as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function normalizeDifficulty(value: unknown): "easy" | "medium" | "hard" {
  return value === "easy" || value === "hard" || value === "medium" ? value : "medium";
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

interface NormalizedQuestion {
  format: "choice" | "qualitative";
  spec: QuestionSpec;
  display_options?: { label: string; option_id: string; body: string }[];
  choice_map?: Record<string, string>;
}

function normalizeOptionEntries(raw: unknown): { label: string; body: string }[] {
  if (!Array.isArray(raw)) return [];
  const out: { label: string; body: string }[] = [];
  raw.forEach((item, i) => {
    if (typeof item === "string") {
      const match = /^\s*([A-Z])\s*[.:：、)）-]\s*([\s\S]+)$/iu.exec(item);
      if (match) out.push({ label: match[1]!.toUpperCase(), body: match[2]!.trim() });
      else out.push({ label: positionalLabel(i), body: item.trim() });
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const body = String(obj["body"] ?? obj["text"] ?? "").trim();
      const label = String(obj["label"] ?? positionalLabel(i)).trim() || positionalLabel(i);
      if (body) out.push({ label: label.toUpperCase(), body });
    }
  });
  return out;
}

function resolveExpectedOptionId(expectedRaw: string, options: { option_id: string; body: string }[], display: { label: string; option_id: string; body: string }[]): string | null {
  const expected = expectedRaw.trim();
  if (!expected) return null;
  if (options.some((o) => o.option_id === expected)) return expected;
  const byBody = options.find((o) => o.body.trim() === expected);
  if (byBody) return byBody.option_id;
  const byLabel = display.find((d) => d.label.toUpperCase() === expected.toUpperCase());
  if (byLabel) return byLabel.option_id;
  const labelMap: Record<string, string> = {};
  for (const d of display) labelMap[d.label] = d.body;
  const resolvedLabel = resolveChoiceSubmission(expected, labelMap);
  if (resolvedLabel) {
    const d = display.find((x) => x.label === resolvedLabel);
    if (d) return d.option_id;
  }
  return null;
}

export class UnresolvedAnswerKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnresolvedAnswerKeyError";
  }
}

export function normalizeLegacyQuestion(
  q: Record<string, unknown>,
  fallbackKpId: string,
  warnings: string[],
  contextLabel: string,
): NormalizedQuestion {
  const promptRaw = String(q["prompt"] ?? "").trim();
  const prompt = clip(promptRaw || "(imported question)", 4000);
  const explanationRaw = String(q["explanation"] ?? "").trim();
  const difficulty = normalizeDifficulty(q["difficulty"]);
  const questionType = String(q["question_type"] ?? "");
  const rawOptions = q["options"];

  if (questionType === "choice" && Array.isArray(rawOptions) && rawOptions.length > 0) {
    const parsed = normalizeOptionEntries(rawOptions).slice(0, 6);
    if (parsed.length >= 2) {
      const options = parsed.map((o, index) => ({ option_id: `o${index + 1}`, body: clip(o.body, 2000) }));
      const display_options = parsed.map((o, index) => ({ label: o.label, option_id: `o${index + 1}`, body: clip(o.body, 2000) }));
      const choice_map: Record<string, string> = {};
      for (const d of display_options) choice_map[d.label] = d.option_id;
      const expectedRaw = String(q["expected_answer"] ?? "").trim();
      const expected = resolveExpectedOptionId(expectedRaw, options, display_options);
      if (!expected) {
        throw new UnresolvedAnswerKeyError(
          `${contextLabel}: choice expected_answer ${JSON.stringify(expectedRaw.slice(0, 60))} did not match any option; skipping question`,
        );
      }
      const correctBody = options.find((o) => o.option_id === expected)?.body ?? "";
      const explanation = clip(explanationRaw || expectedRaw || correctBody || "Imported from legacy.", 4000);
      const spec: QuestionSpec = {
        format: "choice",
        prompt,
        options,
        expected_option_id: expected,
        explanation,
        difficulty,
      };
      const check = QuestionSpecSchema.safeParse(spec);
      if (!check.success) throw new Error(`${contextLabel}: normalized choice spec invalid: ${check.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
      return { format: "choice", spec: check.data, display_options, choice_map };
    }
  }

  // qualitative (open / short / choice without usable options)
  const acceptedRaw = Array.isArray(q["accepted_answers"]) ? (q["accepted_answers"] as unknown[]).filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
  const expectedRaw = String(q["expected_answer"] ?? "").trim();
  const reference = clip(expectedRaw || acceptedRaw[0] || explanationRaw || "See explanation.", 6000);
  const keyPointsRaw = Array.isArray(q["key_points"]) ? (q["key_points"] as unknown[]).filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
  const keyPointsSource = keyPointsRaw.length > 0 ? keyPointsRaw : acceptedRaw.length > 0 ? acceptedRaw : [reference];
  const key_points = [...new Set(keyPointsSource.map((s) => clip(s.trim(), 300)).filter(Boolean))].slice(0, 8);
  if (key_points.length === 0) key_points.push(clip(reference, 300));
  const accepted_terms = [...new Set([expectedRaw, ...acceptedRaw].map((s) => clip(s.trim(), 200)).filter(Boolean))].slice(0, 20);
  const explanation = clip(explanationRaw || reference, 4000);
  const spec: QuestionSpec = {
    format: "qualitative",
    prompt,
    reference_answer: reference,
    key_points,
    accepted_terms,
    explanation,
    difficulty,
    frozen_reference: false,
  };
  const check = QuestionSpecSchema.safeParse(spec);
  if (!check.success) throw new Error(`${contextLabel}: normalized qualitative spec invalid: ${check.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return { format: "qualitative", spec: check.data };
}

interface AttemptRecord {
  question_id: string;
  knowledge_point_id: string;
  is_correct?: boolean;
  result?: string;
  user_answer?: string;
  timestamp: number;
  voided?: boolean;
  void_reason?: string;
  independent?: boolean;
  [key: string]: unknown;
}

function normalizeResult(value: unknown, isCorrect?: unknown): "correct" | "partial" | "incorrect" {
  if (value === "correct" || value === "partial" || value === "incorrect") return value;
  if (isCorrect === true) return "correct";
  return "incorrect";
}

function buildChoiceReceipt(
  nq: NormalizedQuestion,
  result: "correct" | "partial" | "incorrect" | string,
  userAnswer: string,
  legacyResult: Record<string, unknown> | null,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const spec = nq.spec;
  if (spec.format !== "choice") throw new Error("not choice");
  const display = nq.display_options!;
  const choiceMap = nq.choice_map!;
  const labelMap: Record<string, string> = {};
  for (const d of display) labelMap[d.label] = d.body;
  let selectedId: string | undefined;
  let selectedLabel: string | undefined;
  if (legacyResult && typeof legacyResult["learner_answer"] === "string") {
    const la = String(legacyResult["learner_answer"]).trim();
    const byLabel = display.find((d) => d.label === la.toUpperCase());
    if (byLabel) selectedId = byLabel.option_id;
    else {
      const byBody = display.find((d) => d.body === la);
      if (byBody) selectedId = byBody.option_id;
    }
  }
  if (!selectedId) {
    const label = resolveChoiceSubmission(userAnswer || "", labelMap);
    if (label) selectedId = choiceMap[label];
  }
  if (!selectedId && legacyResult && typeof legacyResult["learner_body"] === "string") {
    const byBody = display.find((d) => d.body === String(legacyResult["learner_body"]));
    if (byBody) selectedId = byBody.option_id;
  }
  const selected = display.find((d) => d.option_id === selectedId) ?? display[0]!;
  const correctId = spec.expected_option_id;
  const correctDisplay = display.find((d) => d.option_id === correctId);
  const correctBody = spec.options.find((o) => o.option_id === correctId)?.body ?? "";
  const normalizedResult = result === "correct" ? "correct" : "incorrect";
  return {
    format: "choice",
    result: normalizedResult,
    is_correct: normalizedResult === "correct",
    selected_option_id: selected.option_id,
    selected_label: selected.label,
    correct_option_id: correctId,
    correct_label: correctDisplay?.label ?? "",
    correct_body: correctBody,
    explanation: String(legacyResult?.["explanation"] ?? spec.explanation),
    feedback: String(legacyResult?.["feedback"] ?? spec.explanation),
    confidence: typeof legacyResult?.["confidence"] === "number" ? legacyResult["confidence"] : 1,
    ...extra,
  };
}

function buildQualitativeReceipt(
  nq: NormalizedQuestion,
  result: "correct" | "partial" | "incorrect" | string,
  legacyResult: Record<string, unknown> | null,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const spec = nq.spec;
  if (spec.format !== "qualitative") throw new Error("not qualitative");
  const normalizedResult = result === "correct" || result === "partial" ? result : "incorrect";
  return {
    format: "qualitative",
    result: normalizedResult,
    feedback: String(legacyResult?.["feedback"] ?? ""),
    reference_answer: String(legacyResult?.["reference_answer"] ?? spec.reference_answer),
    key_point_notes: Array.isArray(legacyResult?.["key_point_notes"]) ? legacyResult["key_point_notes"] : [],
    confidence: typeof legacyResult?.["confidence"] === "number" ? legacyResult["confidence"] : 1,
    ...extra,
  };
}

function normalizeReceipt(
  nq: NormalizedQuestion,
  legacyResultRaw: Record<string, unknown> | null,
  userAnswer: string,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const result = normalizeResult(legacyResultRaw?.["result"], legacyResultRaw?.["is_correct"]);
  if (nq.format === "choice") return buildChoiceReceipt(nq, result, userAnswer, legacyResultRaw, extra);
  return buildQualitativeReceipt(nq, result, legacyResultRaw, extra);
}

function mapLegacyStatus(status: string, userAnswer: string): "open" | "answered" | "graded" | "abandoned" {
  if (status === "graded") return "graded";
  if (status === "abandoned") return "abandoned";
  if (status === "awaiting_input" || status === "registered") return userAnswer.trim().length > 0 ? "answered" : "open";
  if (status === "answered") return "answered";
  return "open";
}

export async function runImport(opts: ImportOptions): Promise<ImportReport> {
  const log = opts.log ?? (() => {});
  const warnings: string[] = [];
  const bundleDir = path.resolve(opts.bundleDir);
  const targetDataDir = path.resolve(opts.targetDataDir);
  const charsPerToken = opts.charsPerToken ?? 4;
  const manifest = JSON.parse(await readFile(path.join(bundleDir, "manifest.json"), "utf8")) as BundleManifest;
  const snapshotPath = path.join(bundleDir, "mastery_snapshot.sqlite");

  const buildingDb = path.join(targetDataDir, "deeptutor.sqlite.building");
  for (const suffix of ["", "-wal", "-shm"]) await rm(buildingDb + suffix, { force: true });
  await mkdir(targetDataDir, { recursive: true });
  const targetKbRoot = path.join(targetDataDir, "knowledge_bases");
  await mkdir(targetKbRoot, { recursive: true });

  const db = await openDatabase(buildingDb);
  const storage = await SqliteStorage.open(db, { prefix: "pi_" });
  const nowBase = Math.floor(Date.now() / 1000);

  let chunkTotal = 0;
  const kbNames = new Set<string>();

  try {
    // ---- 1) Knowledge bases (one transaction per KB) ----
    for (let kbIdx = 0; kbIdx < manifest.knowledge_bases.length; kbIdx++) {
      const kb = manifest.knowledge_bases[kbIdx]!;
      kbNames.add(kb.kb_name);
      const srcDir = path.join(bundleDir, "kb", kb.kb_name);
      const destRawDir = path.join(targetKbRoot, kb.kb_name, "raw");
      await mkdir(destRawDir, { recursive: true });
      for (const rawFile of kb.raw_files) {
        await copyFile(path.join(srcDir, "raw", rawFile), path.join(destRawDir, rawFile));
      }
      const vectorsBuf = await readFile(path.join(srcDir, "vectors.f32"));
      const rowBytes = kb.embedding_dim * 4;
      if (vectorsBuf.length !== kb.chunk_count * rowBytes) {
        throw new Error(`KB ${kb.kb_name}: vectors.f32 size ${vectorsBuf.length} != ${kb.chunk_count} * ${rowBytes}`);
      }
      const ts = nowBase + kbIdx;

      await db.transaction(async (tx: SqliteExecutor) => {
        await tx.run(
          `INSERT INTO knowledge_bases (kb_name, rel_dir, embedding_model, embedding_dim, embedding_signature, chunker_version, status, chunk_count, last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'legacy-text_only-import', 'ready', ?, NULL, ?, ?)`,
          kb.kb_name,
          kb.kb_name,
          kb.embedding_model,
          kb.embedding_dim,
          kb.embedding_signature,
          kb.searchable_chunks,
          ts,
          ts,
        );
        for (const doc of kb.documents) {
          await tx.run(
            `INSERT INTO kb_documents (doc_id, kb_name, file_name, rel_raw_path, format, page_count, sha256, source_digest, parser_signature, status, needs_ocr_pages, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'indexed', ?, ?)`,
            doc.doc_id,
            kb.kb_name,
            doc.file_name,
            `raw/${doc.file_name}`,
            doc.format,
            doc.page_count,
            doc.sha256,
            doc.source_digest,
            doc.parser_signature,
            doc.needs_ocr_pages,
            ts,
          );
        }
      });

      // Chunks in their own transaction per KB (keeps the FTS trigger sync atomic but bounded).
      await db.transaction(async (tx: SqliteExecutor) => {
        const chunksText = await readFile(path.join(srcDir, "chunks.jsonl"), "utf8");
        let rowIndex = 0;
        for (const line of chunksText.split("\n")) {
          if (!line.trim()) continue;
          const chunk = JSON.parse(line) as ExtractedChunkLine;
          const off = rowIndex * rowBytes;
          const blob = Buffer.from(vectorsBuf.subarray(off, off + rowBytes));
          const tokens = Math.ceil(chunk.text.length / charsPerToken);
          await tx.run(
            `INSERT INTO kb_chunks (legacy_node_id, doc_id, kb_name, chunk_index, page_index, page_label, text, tokens, page_status, source_digest, parser_signature, embedding)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            chunk.legacy_node_id,
            chunk.doc_id,
            kb.kb_name,
            chunk.chunk_index,
            chunk.page_index,
            chunk.page_label,
            chunk.text,
            tokens,
            chunk.page_status,
            chunk.source_digest,
            chunk.parser_signature,
            blob,
          );
          rowIndex++;
        }
        if (rowIndex !== kb.chunk_count) throw new Error(`KB ${kb.kb_name}: imported ${rowIndex} chunks, expected ${kb.chunk_count}`);
      });
      chunkTotal += kb.chunk_count;
      log(`imported kb ${kb.kb_name}: ${kb.chunk_count} chunks, ${kb.documents.length} documents, ${kb.raw_files.length} raw files`);
    }

    // ---- 2) Load legacy snapshot (read-only) ----
    const sdb = new Database(snapshotPath);
    const pathRows = sdb.prepare("SELECT * FROM mastery_paths ORDER BY path_id").all() as unknown as LegacyPathRow[];
    const metaRows = sdb.prepare("SELECT * FROM mastery_topic_meta").all() as unknown as LegacyMetaRow[];
    const sourceRows = sdb.prepare("SELECT * FROM mastery_topic_sources ORDER BY path_id, position").all() as unknown as LegacySourceRow[];
    const interactionRows = sdb.prepare("SELECT * FROM mastery_interactions ORDER BY path_id, created_at ASC, interaction_id ASC").all() as unknown as LegacyInteractionRow[];
    const cardRows = sdb.prepare("SELECT * FROM review_cards ORDER BY path_id, card_id").all() as unknown as LegacyReviewCardRow[];
    const eventCountRows = sdb.prepare("SELECT path_id, COUNT(*) AS n FROM mastery_events GROUP BY path_id").all() as unknown as { path_id: string; n: number }[];
    sdb.close();

    const metaByPath = new Map(metaRows.map((m) => [m.path_id, m]));
    const sourcesByPath = new Map<string, LegacySourceRow[]>();
    for (const s of sourceRows) {
      const arr = sourcesByPath.get(s.path_id) ?? [];
      arr.push(s);
      sourcesByPath.set(s.path_id, arr);
    }
    const interactionsByPath = new Map<string, LegacyInteractionRow[]>();
    for (const row of interactionRows) {
      const arr = interactionsByPath.get(row.path_id) ?? [];
      arr.push(row);
      interactionsByPath.set(row.path_id, arr);
    }
    const cardsByPath = new Map<string, LegacyReviewCardRow[]>();
    for (const row of cardRows) {
      const arr = cardsByPath.get(row.path_id) ?? [];
      arr.push(row);
      cardsByPath.set(row.path_id, arr);
    }
    const eventCountByPath = new Map(eventCountRows.map((r) => [r.path_id, Number(r.n)]));

    const totals = {
      kp_count: 0,
      gate_passed: 0,
      kp_retention_rows: 0,
      archived_repetition_states: 0,
      evidence_rows: 0,
      review_choice: 0,
      review_qual: 0,
      interactions: 0,
      open_leaves: 0,
      synthetic_attempts: 0,
      sessions: 0,
    };

    // ---- 3) Courses (one transaction per path) ----
    for (const pathRow of pathRows) {
      const pathId = pathRow.path_id;
      const state = JSON.parse(pathRow.state_json) as LegacyState;
      const meta = metaByPath.get(pathId);
      const sources = sourcesByPath.get(pathId) ?? [];
      const legacyInteractions = interactionsByPath.get(pathId) ?? [];
      const legacyCards = cardsByPath.get(pathId) ?? [];
      const kpFlat = flattenLegacyModules(state);
      const kpById = new Map(kpFlat.map((k) => [k.id, k]));
      const fpByKp = new Map(
        kpFlat.map((k) => [k.id, objectiveFingerprint({ id: k.id, name: k.name, type: k.type })]),
      );
      const kpTypeById = new Map(kpFlat.map((k) => [k.id, k.type]));

      const kbSource = sources.find((s) => s.kind === "knowledge_base" && s.external_id);
      const kbName = kbSource?.external_id ?? null;
      if (kbName && !kbNames.has(kbName)) warnings.push(`path ${pathId}: kb_name ${kbName} not in migrated KBs`);

      const name = (typeof state.name === "string" && state.name.trim()) || state.modules?.[0]?.name || pathId;
      const goal = meta?.goal ?? "";
      const status = meta?.status === "archived" ? "archived" : "active";
      const desired = typeof state.desired_retention === "number" && state.desired_retention >= 0.7 && state.desired_retention <= 0.99 ? state.desired_retention : 0.9;
      const modules = state.modules ?? [];
      const currentModule = modules.find((m) => m.id === state.current_module_id);
      const currentIndex = typeof state.current_kp_index === "number" ? state.current_kp_index : -1;
      const currentKp = currentModule && currentIndex >= 0 ? currentModule.knowledge_points?.[currentIndex] : undefined;
      // Keep only map fields (do not duplicate progress state inside map_json).
      const cleanMap = {
        modules: (state.modules ?? []).map((m) => ({
          id: m.id,
          name: m.name,
          order: m.order,
          ...(m.pass_threshold !== undefined ? { pass_threshold: m.pass_threshold } : {}),
          ...(m.objective !== undefined ? { objective: m.objective } : {}),
          ...(m.materials !== undefined ? { materials: m.materials } : {}),
          knowledge_points: (m.knowledge_points ?? []).map((kp) => ({
            id: kp.id,
            name: kp.name,
            type: kp.type,
            module_id: kp.module_id ?? m.id,
            prerequisite_ids: kp.prerequisite_ids ?? [],
            topic_source_ids: kp.topic_source_ids ?? [],
            required_visual_tasks: kp.required_visual_tasks ?? [],
          })),
        })),
        knowledge_types: state.knowledge_types ?? {},
      };
      const sourcesJson = JSON.stringify(
        sources.map((s) => ({
          source_id: s.source_id,
          kind: s.kind,
          external_id: s.external_id,
          label: s.label,
          excerpt: s.excerpt,
          position: s.position,
          available: Boolean(s.available),
          metadata: parseJsonSafe<Record<string, unknown>>(s.metadata_json, {}),
          created_at: s.created_at,
        })),
      );
      const profileJson = JSON.stringify(state.learner_profile ?? {});

      const attempts = (state.quiz_attempts ?? []) as AttemptRecord[];
      const attemptIndicesByQid = new Map<string, number[]>();
      attempts.forEach((a, idx) => {
        const arr = attemptIndicesByQid.get(a.question_id) ?? [];
        arr.push(idx);
        attemptIndicesByQid.set(a.question_id, arr);
      });
      const attemptConsumed = new Set<number>();
      const takeAttempt = (qid: string): number | undefined => {
        for (const idx of attemptIndicesByQid.get(qid) ?? []) {
          if (!attemptConsumed.has(idx)) {
            attemptConsumed.add(idx);
            return idx;
          }
        }
        return undefined;
      };

      // Interaction info for evidence matching & synthetic attempt reuse
      const interactionInfoByQid = new Map<string, { interaction_id: string; created_at: number; format: "choice" | "qualitative"; kp_id: string }[]>();
      const knownQuestionByQid = new Map<string, { nq: NormalizedQuestion; kpId: string; fp: string }>();
      // Items intentionally left behind (e.g. choice questions with no answer key) are reported to the verifier.
      const skippedQuestions = new Map<string, { path_id: string; legacy_interaction_id: string; expected_interaction_id: string; question_id: string; reason: string }>();
      const skippedCards = new Map<string, { path_id: string; card_id: string; reason: string }>();
      for (const leg of legacyInteractions) {
        const q = parseJsonSafe<Record<string, unknown>>(leg.question_json, {});
        const qt = String(q["question_type"] ?? "");
        const questions: Record<string, unknown>[] = qt === "group" && Array.isArray(q["questions"]) ? (q["questions"] as Record<string, unknown>[]) : [q];
        for (const leaf of questions) {
          const qid = String(leaf["question_id"] ?? leg.interaction_id);
          if (knownQuestionByQid.has(qid)) continue;
          const kpId = String(leaf["knowledge_point_id"] ?? q["knowledge_point_id"] ?? "");
          const kp = kpById.get(kpId);
          const fp = fpByKp.get(kpId) ?? objectiveFingerprint({ id: kpId, name: kp?.name ?? kpId, type: kp?.type ?? "memory" });
          const expectedInteractionId = qt === "group" ? `${leg.interaction_id}:${qid}` : leg.interaction_id;
          try {
            const nq = normalizeLegacyQuestion(leaf, kpId, warnings, `${pathId}/${leg.interaction_id}/${qid}`);
            knownQuestionByQid.set(qid, { nq, kpId, fp });
          } catch (err) {
            warnings.push(`${pathId}/${qid}: legacy question normalization failed: ${(err as Error).message}`);
            skippedQuestions.set(expectedInteractionId, {
              path_id: pathId,
              legacy_interaction_id: leg.interaction_id,
              expected_interaction_id: expectedInteractionId,
              question_id: qid,
              reason: (err as Error).message,
            });
          }
        }
      }

      let pathGatePassed = 0;
      const startingRetention = initialRetention(nowBase, {
        desiredRetention: desired,
        enableShortTerm: true,
        learningStepsMinutes: [1, 10],
        relearningStepsMinutes: [10],
      });
      await db.transaction(async (tx: SqliteExecutor) => {
        // paths
        await tx.run(
          `INSERT INTO paths (path_id, name, goal, kb_name, sources_json, status, map_json, profile_json, desired_retention,
                              current_module_id, current_kp_id, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          pathId,
          name,
          goal,
          kbName,
          sourcesJson,
          status,
          JSON.stringify(cleanMap),
          profileJson,
          desired,
          state.current_module_id ?? null,
          currentKp?.id ?? null,
          pathRow.revision,
          pathRow.created_at,
          pathRow.updated_at,
        );

        // full state archive
        await tx.run(
          "INSERT INTO migration_archive (path_id, kind, payload_json, created_at) VALUES (?, 'full_state_json', ?, ?)",
          pathId,
          JSON.stringify({ path_id: pathId, revision: pathRow.revision, state }),
          nowBase,
        );

        // kp_state
        const evidenceList = state.learning_evidence ?? [];
        const deferred = state.deferred_objectives ?? {};
        const explained = state.explained_objectives ?? {};
        const lessonEv = state.lesson_evidence ?? {};
        const masteredByKp = new Map<string, ReturnType<typeof legacyMastered>>();
        pathGatePassed = 0;
        for (const kp of kpFlat) {
          const info = legacyMastered(kp, state);
          masteredByKp.set(kp.id, info);
          if (info.mastered) pathGatePassed++;
          let acquiredAt: number | null = null;
          if (info.mastered) {
            const correctEvidence = evidenceList
              .filter((ev) => ev.knowledge_point_id === kp.id && ev.result === "correct" && !ev.voided)
              .map((ev) => Number(ev.timestamp))
              .filter((n) => Number.isFinite(n));
            acquiredAt = correctEvidence.length > 0 ? Math.min(...correctEvidence) : pathRow.updated_at;
          }
          const deferRaw = deferred[kp.id];
          let deferNote: string | null = null;
          let deferJson: string | null = null;
          if (deferRaw !== undefined && deferRaw !== null) {
            if (typeof deferRaw === "string") {
              deferNote = deferRaw;
              deferJson = JSON.stringify({ note: deferRaw });
            } else if (typeof deferRaw === "object") {
              const obj = deferRaw as Record<string, unknown>;
              deferNote = obj["note"] !== undefined ? String(obj["note"]) : JSON.stringify(obj);
              deferJson = JSON.stringify(obj);
            }
          }
          const explainedJson = explained[kp.id] !== undefined ? JSON.stringify(explained[kp.id]) : null;
          const lessonJson = lessonEv[kp.id] !== undefined ? JSON.stringify(lessonEv[kp.id]) : null;
          await tx.run(
            `INSERT INTO kp_state (path_id, kp_id, gate_passed, provenance, acquired_at, mastery_score, qual_mastery, defer_note, defer_json, explained_json, lesson_evidence_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            pathId,
            kp.id,
            info.mastered ? 1 : 0,
            info.provenance,
            acquiredAt,
            info.masteryScore,
            info.qualMastery,
            deferNote,
            deferJson,
            explainedJson,
            lessonJson,
            pathRow.updated_at,
          );
        }
        totals.kp_count += kpFlat.length;
        totals.gate_passed += pathGatePassed;

        // kp_retention + archive unacquired repetition states
        for (const [kpId, stRaw] of Object.entries(state.repetition_states ?? {})) {
          const st = stRaw as Record<string, unknown>;
          const info = masteredByKp.get(kpId);
          if (!info?.mastered) {
            await tx.run(
              "INSERT INTO migration_archive (path_id, kind, payload_json, created_at) VALUES (?, 'unacquired_repetition_state', ?, ?)",
              pathId,
              JSON.stringify({ path_id: pathId, kp_id: kpId, state: st }),
              nowBase,
            );
            totals.archived_repetition_states++;
            continue;
          }
          const dueAt = Number(st["next_review_at"]);
          if (!Number.isFinite(dueAt)) throw new Error(`path ${pathId} kp ${kpId}: repetition state has no next_review_at`);
          const { stability, difficulty } = legacyRetentionStartingValues(st, startingRetention);
          const phaseRaw = st["fsrs_phase"];
          const reviewCount = Number(st["review_count"] ?? 0);
          const learningStep = Number(st["learning_step"] ?? 0);
          const stateStr: "learning" | "review" | "relearning" =
            phaseRaw === "learning" || phaseRaw === "review" || phaseRaw === "relearning"
              ? phaseRaw
              : st["scheduled_after_failure"]
                ? "relearning"
                : reviewCount === 0 || learningStep > 0
                  ? "learning"
                  : "review";
          const lapseCount = Number(st["lapse_count"] ?? 0);
          const lastReview = st["last_review_at"] !== undefined && st["last_review_at"] !== null ? Number(st["last_review_at"]) : null;
          const scheduledDays = lastReview !== null ? Math.max(0, (dueAt - lastReview) / 86400) : 0;
          await tx.run(
            `INSERT INTO kp_retention (path_id, kp_id, due_at, stability, difficulty, state, learning_steps, reps, lapses, scheduled_days, last_review_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            pathId,
            kpId,
            dueAt,
            stability,
            difficulty,
            stateStr,
            Math.max(0, Math.trunc(learningStep)),
            Math.max(0, Math.trunc(reviewCount)),
            Math.max(0, Math.trunc(lapseCount)),
            scheduledDays,
            lastReview,
          );
          totals.kp_retention_rows++;
        }

        // interactions (from legacy interactions + quiz_attempts)
        const insertInteraction = async (row: {
          interaction_id: string;
          kp_id: string;
          group_id: string | null;
          item_index: number;
          kind: "study" | "review" | "probe";
          format: "choice" | "qualitative";
          assisted: number;
          counts_for_gate: number;
          question_json: string;
          user_answer: string | null;
          result_json: string | null;
          status: "open" | "answered" | "graded" | "abandoned";
          reported_at: number | null;
          voided: number;
          created_at: number;
          updated_at: number;
        }) => {
          await tx.run(
            `INSERT INTO interactions (interaction_id, path_id, kp_id, group_id, item_index, card_id, kind, format, assisted, counts_for_gate,
                                       question_json, user_answer, result_json, hints_json, status, client_answer_id, presented_at, reported_at,
                                       voided, revision, conversation_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, 0, NULL, ?, ?)`,
            row.interaction_id,
            pathId,
            row.kp_id,
            row.group_id,
            row.item_index,
            row.kind,
            row.format,
            row.assisted,
            row.counts_for_gate,
            row.question_json,
            row.user_answer,
            row.result_json,
            row.status,
            row.created_at,
            row.reported_at,
            row.voided,
            row.created_at,
            row.updated_at,
          );
          totals.interactions++;
          if (row.status === "open" || row.status === "answered") totals.open_leaves++;
        };

        // We need qid per inserted interaction for evidence matching; keep a local map by interaction_id.
        const qidByInteraction = new Map<string, string>();
        // redefine insert wrapper to record qid
        const insertWithQid = async (qid: string, row: Parameters<typeof insertInteraction>[0]) => {
          qidByInteraction.set(row.interaction_id, qid);
          await insertInteraction(row);
          const arr = interactionInfoByQid.get(qid) ?? [];
          arr.push({ interaction_id: row.interaction_id, created_at: row.created_at, format: row.format, kp_id: row.kp_id });
          interactionInfoByQid.set(qid, arr);
        };

        for (const leg of legacyInteractions) {
          const q = parseJsonSafe<Record<string, unknown>>(leg.question_json, {});
          const legacyResult = parseJsonSafe<Record<string, unknown> | null>(leg.result_json, null);
          const qt = String(q["question_type"] ?? "");
          const isGroup = qt === "group" && Array.isArray(q["questions"]);
          const leaves: Record<string, unknown>[] = isGroup ? (q["questions"] as Record<string, unknown>[]) : [q];
          const groupUserAnswers = isGroup ? parseJsonSafe<Record<string, unknown>>(leg.user_answer, {}) : {};
          const groupResults: Record<string, unknown>[] = isGroup && Array.isArray(legacyResult?.["results"]) ? (legacyResult!["results"] as Record<string, unknown>[]) : [];

          for (let leafIdx = 0; leafIdx < leaves.length; leafIdx++) {
            const leaf = leaves[leafIdx]!;
            const leafId = String(leaf["question_id"] ?? leg.interaction_id);
            const interactionId = isGroup ? `${leg.interaction_id}:${leafId}` : leg.interaction_id;
            const kpId = String(leaf["knowledge_point_id"] ?? q["knowledge_point_id"] ?? "");
            const known = knownQuestionByQid.get(leafId);
            const kpType = kpTypeById.get(kpId) ?? "memory";
            let nq: NormalizedQuestion;
            let fp: string;
            if (known) {
              nq = known.nq;
              fp = known.fp;
            } else {
              fp = fpByKp.get(kpId) ?? objectiveFingerprint({ id: kpId, name: kpById.get(kpId)?.name ?? kpId, type: kpType });
              try {
                nq = normalizeLegacyQuestion(leaf, kpId, warnings, `${pathId}/${interactionId}`);
                knownQuestionByQid.set(leafId, { nq, kpId, fp });
              } catch (error) {
                // Missing answer key: skip this question instead of guessing the first option.
                warnings.push(`${pathId}/${interactionId}: skipped question: ${(error as Error).message}`);
                if (!skippedQuestions.has(interactionId)) {
                  skippedQuestions.set(interactionId, {
                    path_id: pathId,
                    legacy_interaction_id: leg.interaction_id,
                    expected_interaction_id: interactionId,
                    question_id: leafId,
                    reason: (error as Error).message,
                  });
                }
                continue;
              }
            }
            const storedQuestion = {
              spec: nq.spec,
              ...(nq.format === "choice" ? { display_options: nq.display_options, choice_map: nq.choice_map } : {}),
              objective_fingerprint: fp,
            };
            const leafResult = isGroup ? groupResults.find((r) => r["question_id"] === leafId) ?? null : legacyResult;
            const mappedUserAnswer = isGroup
              ? typeof groupUserAnswers[leafId] === "string"
                ? groupUserAnswers[leafId]
                : typeof leafResult?.["learner_answer"] === "string"
                  ? leafResult["learner_answer"]
                  : ""
              : leg.user_answer ?? "";

            const attemptIdx = takeAttempt(leafId);
            const baseAssisted = leaf["assistance_used"] === true || q["assistance_used"] === true || leafResult?.["independent"] === false ? 1 : 0;

            if (attemptIdx !== undefined) {
              const attempt = attempts[attemptIdx]!;
              const userAnswer = (attempt.user_answer && attempt.user_answer.trim()) || mappedUserAnswer;
              const resultJson = nq.format === "choice"
                ? buildChoiceReceipt(nq, normalizeResult(attempt.result, attempt.is_correct), userAnswer, leafResult, {
                    legacy_attempt: attempt,
                    legacy: leafResult ?? legacyResult ?? {},
                  })
                : buildQualitativeReceipt(nq, normalizeResult(attempt.result, attempt.is_correct), leafResult, {
                    legacy_attempt: attempt,
                    legacy: leafResult ?? legacyResult ?? {},
                  });
              await insertWithQid(leafId, {
                interaction_id: interactionId,
                kp_id: kpId,
                group_id: isGroup ? leg.interaction_id : null,
                item_index: leafIdx,
                kind: "study",
                format: nq.format,
                assisted: attempt.independent === false ? 1 : 0,
                counts_for_gate: 1,
                question_json: JSON.stringify(storedQuestion),
                user_answer: userAnswer,
                result_json: JSON.stringify(resultJson),
                status: "graded",
                reported_at: attempt.timestamp,
                voided: attempt.voided ? 1 : 0,
                created_at: attempt.timestamp,
                updated_at: attempt.timestamp,
              });
              continue;
            }

            const status = mapLegacyStatus(leg.status, mappedUserAnswer);
            if (status === "graded") {
              const resultJson = normalizeReceipt(nq, leafResult, mappedUserAnswer, { legacy: leafResult ?? legacyResult ?? {} });
              await insertWithQid(leafId, {
                interaction_id: interactionId,
                kp_id: kpId,
                group_id: isGroup ? leg.interaction_id : null,
                item_index: leafIdx,
                kind: "review",
                format: nq.format,
                assisted: baseAssisted,
                counts_for_gate: 0,
                question_json: JSON.stringify(storedQuestion),
                user_answer: mappedUserAnswer || null,
                result_json: JSON.stringify(resultJson),
                status: "graded",
                reported_at: leg.updated_at || leg.created_at,
                voided: 0,
                created_at: leg.created_at,
                updated_at: leg.updated_at,
              });
              continue;
            }
            const counts = nq.format === "choice" && isQualitativeType(kpType) ? 0 : 1;
            await insertWithQid(leafId, {
              interaction_id: interactionId,
              kp_id: kpId,
              group_id: isGroup ? leg.interaction_id : null,
              item_index: leafIdx,
              kind: "study",
              format: nq.format,
              assisted: baseAssisted,
              counts_for_gate: counts,
              question_json: JSON.stringify(storedQuestion),
              user_answer: mappedUserAnswer || null,
              result_json: null,
              status,
              reported_at: null,
              voided: 0,
              created_at: leg.created_at,
              updated_at: leg.updated_at,
            });
          }
        }

        // synthetic attempt rows for any quiz_attempt without an unconsumed matching interaction (e.g. repeats of one question_id)
        for (let seq = 0; seq < attempts.length; seq++) {
          if (attemptConsumed.has(seq)) continue;
          const attempt = attempts[seq]!;
          const qid = attempt.question_id;
          const known = knownQuestionByQid.get(qid);
          let nq: NormalizedQuestion;
          let fp: string;
          const kpId = attempt.knowledge_point_id;
          if (known) {
            nq = known.nq;
            fp = known.fp;
          } else {
            fp = fpByKp.get(kpId) ?? objectiveFingerprint({ id: kpId, name: kpById.get(kpId)?.name ?? kpId, type: kpTypeById.get(kpId) ?? "memory" });
            nq = normalizeLegacyQuestion(
              { question_type: "open", prompt: `(legacy attempt) ${qid}`, expected_answer: "Imported legacy attempt.", explanation: "Imported legacy attempt." },
              kpId,
              warnings,
              `${pathId}/synthetic/${qid}`,
            );
          }
          const userAnswer = attempt.user_answer ?? "";
          const storedQuestion = {
            spec: nq.spec,
            ...(nq.format === "choice" ? { display_options: nq.display_options, choice_map: nq.choice_map } : {}),
            objective_fingerprint: fp,
          };
          const resultJson = nq.format === "choice"
            ? buildChoiceReceipt(nq, normalizeResult(attempt.result, attempt.is_correct), userAnswer, null, { legacy_attempt: attempt })
            : buildQualitativeReceipt(nq, normalizeResult(attempt.result, attempt.is_correct), null, { legacy_attempt: attempt });
          await insertWithQid(qid, {
            interaction_id: syntheticAttemptId(pathId, qid, seq),
            kp_id: kpId,
            group_id: null,
            item_index: 0,
            kind: "study",
            format: nq.format,
            assisted: attempt.independent === false ? 1 : 0,
            counts_for_gate: 1,
            question_json: JSON.stringify(storedQuestion),
            user_answer: userAnswer,
            result_json: JSON.stringify(resultJson),
            status: "graded",
            reported_at: attempt.timestamp,
            voided: attempt.voided ? 1 : 0,
            created_at: attempt.timestamp,
            updated_at: attempt.timestamp,
          });
          totals.synthetic_attempts++;
        }

        // evidence
        for (let ord = 0; ord < evidenceList.length; ord++) {
          const ev = evidenceList[ord]!;
          const evidenceId = resolveEvidenceId(ev, pathId, ord);
          const qid = ev.question_id ? String(ev.question_id) : null;
          const candidates = qid ? interactionInfoByQid.get(qid) ?? [] : [];
          let matched = null as { interaction_id: string; created_at: number; format: "choice" | "qualitative"; kp_id: string } | null;
          if (candidates.length > 0) {
            const ts = Number(ev.timestamp ?? 0);
            matched = candidates.reduce((best, cur) => (Math.abs(cur.created_at - ts) < Math.abs(best.created_at - ts) ? cur : best), candidates[0]!);
          }
          const resultRaw = ev.result;
          const result = resultRaw === "correct" || resultRaw === "partial" || resultRaw === "incorrect" ? resultRaw : normalizeResult(resultRaw, undefined);
          const quality =
            typeof ev.quality === "number" && Number.isFinite(ev.quality)
              ? ev.quality
              : result === "correct"
                ? 1
                : result === "partial"
                  ? 0.5
                  : 0;
          const matchedInfo = matched;
          const format: "choice" | "qualitative" = matchedInfo
            ? matchedInfo.format
            : ev.assessment_type === "qualitative"
              ? "qualitative"
              : knownQuestionByQid.get(qid ?? "")?.nq.format ?? "qualitative";
          await tx.run(
            `INSERT INTO evidence (evidence_id, interaction_id, legacy_question_id, path_id, kp_id, kind, format, assisted, result, quality,
                                   learner_answer, feedback, reference_answer, grader_config_hash, voided, void_reason, session_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'legacy-import', ?, ?, ?, ?)`,
            evidenceId,
            matchedInfo?.interaction_id ?? null,
            qid,
            pathId,
            String(ev.knowledge_point_id ?? ""),
            ev.assessment_type === "review" ? "review" : "study",
            format,
            (ev.hints_used ?? 0) > 0 ? 1 : 0,
            result,
            quality,
            ev.learner_answer ?? "",
            ev.feedback ?? null,
            ev.reference_answer ?? null,
            ev.voided ? 1 : 0,
            ev.void_reason ?? null,
            ev.session_id ?? null,
            Number(ev.timestamp ?? 0),
          );
          totals.evidence_rows++;
        }

        // review cards pool
        for (const card of legacyCards) {
          const kpId = card.knowledge_point_id;
          const kp = kpById.get(kpId);
          const fp = fpByKp.get(kpId) ?? objectiveFingerprint({ id: kpId, name: kp?.name ?? card.objective_text ?? kpId, type: kp?.type ?? "memory" });
          const rawOptions = parseJsonSafe<unknown[]>(card.options_json, []);
          const isChoice = Array.isArray(rawOptions) && rawOptions.length > 0;
          const prompt = clip((card.question_text ?? "").trim() || "(imported review card)", 4000);
          const difficulty = normalizeDifficulty(card.difficulty);
          let spec: QuestionSpec;
          if (isChoice) {
            const parsed = normalizeOptionEntries(rawOptions).slice(0, 6);
            const options = parsed.map((o, i) => ({ option_id: `o${i + 1}`, body: clip(o.body, 2000) }));
            const display_options = parsed.map((o, i) => ({ label: o.label, option_id: `o${i + 1}`, body: clip(o.body, 2000) }));
            const expected = resolveExpectedOptionId(String(card.expected_answer ?? ""), options, display_options);
            if (!expected) {
              warnings.push(`review card ${card.card_id}: expected_answer did not match an option; skipping card`);
              skippedCards.set(card.card_id, {
                path_id: pathId,
                card_id: card.card_id,
                reason: "expected_answer did not match any option",
              });
              continue;
            }
            const expectedBody = options.find((o) => o.option_id === expected)?.body ?? "";
            const specTry: QuestionSpec = {
              format: "choice",
              prompt,
              options,
              expected_option_id: expected,
              explanation: clip((card.explanation ?? "").trim() || String(card.expected_answer ?? "").trim() || expectedBody || "Imported review card.", 4000),
              difficulty,
            };
            const check = QuestionSpecSchema.safeParse(specTry);
            if (!check.success) throw new Error(`review card ${card.card_id}: invalid choice spec: ${check.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
            spec = check.data;
            totals.review_choice++;
          } else {
            const terms = parseJsonSafe<unknown[]>(card.equivalent_terms, []).filter((s): s is string => typeof s === "string" && s.trim().length > 0);
            const reference = clip((card.expected_answer ?? "").trim() || (card.explanation ?? "").trim() || "See explanation.", 6000);
            const key_points = [clip(reference, 300)];
            const accepted_terms = [...new Set(terms.map((s) => clip(s.trim(), 200)).filter(Boolean))].slice(0, 20);
            const specTry: QuestionSpec = {
              format: "qualitative",
              prompt,
              reference_answer: reference,
              key_points,
              accepted_terms,
              explanation: clip((card.explanation ?? "").trim() || reference, 4000),
              difficulty,
              frozen_reference: false,
            };
            const check = QuestionSpecSchema.safeParse(specTry);
            if (!check.success) throw new Error(`review card ${card.card_id}: invalid qualitative spec: ${check.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
            spec = check.data;
            totals.review_qual++;
          }
          await tx.run(
            `INSERT INTO review_cards (card_id, path_id, kp_id, format, question_json, objective_fingerprint, difficulty, status, times_shown, last_shown_at, last_result, last_interaction_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 0, NULL, NULL, NULL, ?)`,
            card.card_id,
            pathId,
            kpId,
            spec.format,
            JSON.stringify(spec),
            fp,
            spec.difficulty,
            card.created_at,
          );
        }

        // Audit rows for items intentionally skipped (verifier excludes these from coverage/counts).
        for (const sk of skippedQuestions.values()) {
          await tx.run(
            "INSERT INTO migration_archive (path_id, kind, payload_json, created_at) VALUES (?, 'skipped_question', ?, ?)",
            pathId,
            JSON.stringify(sk),
            nowBase,
          );
        }
        for (const sk of skippedCards.values()) {
          await tx.run(
            "INSERT INTO migration_archive (path_id, kind, payload_json, created_at) VALUES (?, 'skipped_review_card', ?, ?)",
            pathId,
            JSON.stringify(sk),
            nowBase,
          );
        }

        // default mastery_sessions row (pi conversation created lazily on first open_session)
        await tx.run(
          "INSERT INTO mastery_sessions (session_id, path_id, pi_conversation_id, title, is_default, created_at, last_active_at) VALUES (?, ?, NULL, ?, 1, ?, ?)",
          randomUUID(),
          pathId,
          name,
          pathRow.created_at,
          pathRow.updated_at,
        );
        totals.sessions++;

        // migration anchor event
        await tx.run(
          "INSERT INTO events (path_id, revision, type, payload_json, session_id, created_at) VALUES (?, ?, 'migration.imported', ?, NULL, ?)",
          pathId,
          pathRow.revision,
          JSON.stringify({
            importer_version: IMPORTER_VERSION,
            bundle_hash: manifest.bundle_hash ?? null,
            legacy_revision: pathRow.revision,
            legacy_event_count: eventCountByPath.get(pathId) ?? 0,
            kp_count: kpFlat.length,
            gate_passed_count: pathGatePassed,
          }),
          nowBase,
        );
      });
      log(`imported path ${pathId.slice(0, 18)}… (${name}): ${kpFlat.length} kps, ${pathGatePassed} acquired, ${legacyCards.length} pool cards`);
    }

    const report: ImportReport = {
      target_file: buildingDb,
      kb_count: manifest.knowledge_bases.length,
      chunk_count: chunkTotal,
      path_count: pathRows.length,
      kp_count: totals.kp_count,
      gate_passed: totals.gate_passed,
      kp_retention_rows: totals.kp_retention_rows,
      archived_repetition_states: totals.archived_repetition_states,
      evidence_rows: totals.evidence_rows,
      review_cards: { total: totals.review_choice + totals.review_qual, choice: totals.review_choice, qualitative: totals.review_qual },
      interactions: { total: totals.interactions, open_leaves: totals.open_leaves, synthetic_attempts: totals.synthetic_attempts },
      sessions: totals.sessions,
      warnings,
    };
    log(`import complete: ${report.path_count} paths, ${report.kp_count} KPs, ${report.gate_passed} acquired, ${report.evidence_rows} evidence, ${report.review_cards.total} pool cards, ${report.chunk_count} chunks`);
    if (warnings.length > 0) log(`warnings: ${warnings.length}`);
    return report;
  } finally {
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  }
}

