import { randomUUID } from "node:crypto";
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import { z } from "zod";
import type { Db } from "../db/database.js";
import { appendEvent, bumpPathRevision } from "../db/database.js";
import { computeMastery, resultToCorrectness, type GradeResult } from "./bkt.js";
import { objectiveFingerprint } from "./fingerprint.js";
import { findKp, isQualitativeType, parsePathMap, type PathMap } from "./policy.js";
import {
  ensurePresentation,
  parseStoredQuestion,
  type StoredQuestionJson,
} from "./question-spec.js";
import { resolveToOptionId } from "./choices.js";
import {
  applyReview,
  initialRetention,
  type RetentionRow,
  type RetentionSettings,
} from "./retention.js";

export interface InteractionRow {
  interaction_id: string;
  path_id: string;
  kp_id: string;
  group_id: string | null;
  item_index: number;
  card_id: string | null;
  kind: "study" | "review" | "probe";
  format: "choice" | "qualitative";
  assisted: number;
  counts_for_gate: number;
  question_json: string;
  user_answer: string | null;
  result_json: string | null;
  hints_json: string | null;
  status: "open" | "answered" | "graded" | "abandoned";
  client_answer_id: string | null;
  presented_at: number | null;
  reported_at: number | null;
  voided: number;
  revision: number;
  conversation_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface PathRow {
  path_id: string;
  name: string;
  goal: string;
  kb_name: string | null;
  sources_json: string;
  status: string;
  map_json: string;
  profile_json: string;
  desired_retention: number;
  current_module_id: string | null;
  current_kp_id: string | null;
  revision: number;
  created_at: number;
  updated_at: number;
}

export const VerdictSchema = z
  .object({
    result: z.enum(["correct", "partial", "incorrect", "ungraded"]),
    feedback: z.string().min(1),
    reference_answer: z.string().min(1),
    confidence: z.number().min(0).max(1),
    key_point_notes: z.array(z.string()).default([]),
    clarification_prompt: z.string().default(""),
  })
  .strict();
export type Verdict = z.infer<typeof VerdictSchema>;

export interface ChoiceGradeReceipt {
  format: "choice";
  result: "correct" | "incorrect";
  is_correct: boolean;
  selected_option_id: string;
  selected_label: string;
  correct_option_id: string;
  correct_label: string;
  correct_body: string;
  explanation: string;
  feedback: string;
  confidence: number;
  replayed?: boolean;
  interaction_id?: string;
}

export interface QualitativeGradeReceipt {
  format: "qualitative";
  result: "correct" | "partial" | "incorrect";
  feedback: string;
  reference_answer: string;
  key_point_notes: string[];
  confidence: number;
  replayed?: boolean;
  interaction_id?: string;
}

export type GradeReceipt = ChoiceGradeReceipt | QualitativeGradeReceipt;

export interface RefereeDeps {
  retention: RetentionSettings;
  graderConfigHash: string;
  choiceGrading: "deterministic" | "assess";
  shortExactFastPath?: boolean;
}

export interface GradeOutcome {
  receipt: GradeReceipt;
  interaction_id: string;
  path_id: string;
  kp_id: string;
  gate_passed_now: boolean;
  replayed: boolean;
}

type Tx = SqliteExecutor;

async function getPathRow(tx: Tx, pathId: string): Promise<PathRow> {
  const row = await tx.get<PathRow>("SELECT * FROM paths WHERE path_id = ?", pathId);
  if (!row) throw new Error(`Path not found: ${pathId}`);
  return row;
}

async function getInteractionRow(tx: Tx, interactionId: string): Promise<InteractionRow> {
  const row = await tx.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", interactionId);
  if (!row) throw new Error(`Interaction not found: ${interactionId}`);
  return row;
}

function retentionSettingsForPath(deps: RefereeDeps, path: Pick<PathRow, "desired_retention">): RetentionSettings {
  return { ...deps.retention, desiredRetention: path.desired_retention };
}

function checkFingerprint(map: PathMap, stored: StoredQuestionJson, kpId: string): void {
  const current = findKp(map, kpId);
  if (!current) throw new Error(`Objective ${kpId} no longer exists in the path map; refusing to grade.`);
  const currentFp = objectiveFingerprint({ id: current.kp.id, name: current.kp.name, type: String(current.kp.type) });
  if (!stored.objective_fingerprint) {
    throw new Error(`Interaction question is missing objective_fingerprint; refusing to grade ${kpId}.`);
  }
  if (stored.objective_fingerprint !== currentFp) {
    throw new Error(`objective_fingerprint mismatch for ${kpId}: objective changed since the question was posed; refusing to grade.`);
  }
}

async function ensureRetentionRow(
  tx: Tx,
  pathId: string,
  kpId: string,
  now: number,
  settings: RetentionSettings,
): Promise<void> {
  const existing = await tx.get<RetentionRow>(
    "SELECT * FROM kp_retention WHERE path_id = ? AND kp_id = ?",
    pathId,
    kpId,
  );
  if (existing) return;
  const init = initialRetention(now, settings);
  await tx.run(
    `INSERT OR IGNORE INTO kp_retention
      (path_id, kp_id, due_at, stability, difficulty, state, learning_steps, reps, lapses, scheduled_days, last_review_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    pathId,
    kpId,
    init.due_at,
    init.stability,
    init.difficulty,
    init.state,
    init.learning_steps,
    init.reps,
    init.lapses,
    init.scheduled_days,
    init.last_review_at,
  );
}

interface CommitGradeInput {
  interactionId: string;
  result: GradeResult;
  receipt: Record<string, unknown>;
  userAnswer?: string | null;
  feedback?: string | null;
  referenceAnswer?: string | null;
  markReported: boolean;
  now: number;
  sessionId?: string | null;
  clientAnswerId?: string | null;
}

interface CommitGradeOutput {
  receipt: GradeReceipt;
  interaction_id: string;
  path_id: string;
  kp_id: string;
  gate_passed_now: boolean;
  replayed: boolean;
}

/** One atomic fenced grade commit (interaction CAS + evidence + retention + card + acquisition + events + revision). */
async function commitGradeTx(tx: Tx, deps: RefereeDeps, input: CommitGradeInput): Promise<CommitGradeOutput> {
  const interaction = await getInteractionRow(tx, input.interactionId);
  if (interaction.voided) throw new Error(`Interaction ${input.interactionId} is voided; refusing to grade.`);
  if (interaction.status === "abandoned") throw new Error(`Interaction ${input.interactionId} is abandoned; refusing to grade.`);
  if (interaction.status === "graded") {
    const stored = interaction.result_json ? (JSON.parse(interaction.result_json) as GradeReceipt) : ({ ...input.receipt } as unknown as GradeReceipt);
    const receipt = { ...stored, replayed: true, interaction_id: interaction.interaction_id } as GradeReceipt;
    return {
      receipt,
      interaction_id: interaction.interaction_id,
      path_id: interaction.path_id,
      kp_id: interaction.kp_id,
      gate_passed_now: false,
      replayed: true,
    };
  }

  const path = await getPathRow(tx, interaction.path_id);
  const map = parsePathMap(path.map_json);
  const stored = parseStoredQuestion(interaction.question_json);
  checkFingerprint(map, stored, interaction.kp_id);
  const kpFlat = findKp(map, interaction.kp_id);
  if (!kpFlat) throw new Error(`Objective ${interaction.kp_id} missing from path map`);

  const now = input.now;
  const settings = retentionSettingsForPath(deps, path);
  const reportAt = input.markReported ? now : null;

  // 1) Interaction CAS: status → graded, revision+1, receipt
  const changes = await tx.runCounted(
    `UPDATE interactions
       SET user_answer = COALESCE(?, user_answer), status = 'graded', result_json = ?, reported_at = COALESCE(?, reported_at),
           client_answer_id = COALESCE(client_answer_id, ?), revision = revision + 1, updated_at = ?
     WHERE interaction_id = ? AND status IN ('open', 'answered') AND revision = ? AND voided = 0`,
    input.userAnswer ?? null,
    JSON.stringify(input.receipt),
    reportAt,
    input.clientAnswerId ?? null,
    now,
    interaction.interaction_id,
    interaction.revision,
  );
  if (changes !== 1) throw new Error(`grade CAS failed for ${interaction.interaction_id} (concurrent update?)`);

  // 2) Append-only evidence
  const quality = input.result === "correct" ? 1 : input.result === "partial" ? 0.5 : 0;
  const evidenceQuality = interaction.assisted && input.result === "correct" ? Math.min(quality, 0.6) : quality;
  const evidenceId = randomUUID();
  await tx.run(
    `INSERT INTO evidence
      (evidence_id, interaction_id, legacy_question_id, path_id, kp_id, kind, format, assisted, result, quality,
       learner_answer, feedback, reference_answer, grader_config_hash, voided, void_reason, session_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
    evidenceId,
    interaction.interaction_id,
    null,
    interaction.path_id,
    interaction.kp_id,
    interaction.kind,
    interaction.format,
    interaction.assisted,
    input.result,
    evidenceQuality,
    input.userAnswer ?? interaction.user_answer ?? "",
    input.feedback ?? null,
    input.referenceAnswer ?? null,
    deps.graderConfigHash,
    input.sessionId ?? interaction.conversation_id ?? null,
    now,
  );

  // 3) Retention update — only if the KP is already acquired (row exists)
  const retentionRow = await tx.get<RetentionRow>(
    "SELECT * FROM kp_retention WHERE path_id = ? AND kp_id = ?",
    interaction.path_id,
    interaction.kp_id,
  );
  if (retentionRow) {
    const updated = applyReview(retentionRow, input.result, Boolean(interaction.assisted), now, settings);
    await tx.run(
      `UPDATE kp_retention
         SET due_at = ?, stability = ?, difficulty = ?, state = ?, learning_steps = ?, reps = ?, lapses = ?,
             scheduled_days = ?, last_review_at = ?
       WHERE path_id = ? AND kp_id = ?`,
      updated.due_at,
      updated.stability,
      updated.difficulty,
      updated.state,
      updated.learning_steps,
      updated.reps,
      updated.lapses,
      updated.scheduled_days,
      updated.last_review_at,
      interaction.path_id,
      interaction.kp_id,
    );
  }

  // 4) Pool card stats
  if (interaction.card_id) {
    await tx.run(
      "UPDATE review_cards SET last_result = ?, last_interaction_id = ? WHERE card_id = ?",
      input.result,
      interaction.interaction_id,
      interaction.card_id,
    );
  }

  // 5) Acquisition gates — only study/probe with counts_for_gate=1; gate credit only when unassisted
  let gatePassedNow = false;
  if (interaction.kind !== "review" && interaction.counts_for_gate === 1) {
    const kpType = String(kpFlat.kp.type);
    const stateRow = await tx.get<{
      gate_passed: number;
      mastery_score: number | null;
      qual_mastery: number | null;
    }>("SELECT gate_passed, mastery_score, qual_mastery FROM kp_state WHERE path_id = ? AND kp_id = ?", interaction.path_id, interaction.kp_id);

    const already = stateRow?.gate_passed ?? 0;

    if (isQualitativeType(kpType)) {
      if (interaction.assisted === 0 && interaction.format === "qualitative" && input.result === "correct") {
        const pass = already !== 1;
        await tx.run(
          `UPDATE kp_state SET qual_mastery = 1,
             gate_passed = 1, provenance = COALESCE(provenance, 'system'), acquired_at = COALESCE(acquired_at, ?),
             defer_note = NULL, defer_json = NULL, updated_at = ?
           WHERE path_id = ? AND kp_id = ?`,
          now,
          now,
          interaction.path_id,
          interaction.kp_id,
        );
        await ensureRetentionRow(tx, interaction.path_id, interaction.kp_id, now, settings);
        gatePassedNow = pass;
      }
    } else {
      // BKT replay over chronological non-voided unassisted graded study/probe attempts
      const attemptRows = await tx.all<{ result_json: string | null }>(
        `SELECT result_json FROM interactions
         WHERE path_id = ? AND kp_id = ? AND status = 'graded' AND voided = 0
           AND kind IN ('study', 'probe') AND counts_for_gate = 1 AND assisted = 0
         ORDER BY created_at ASC, rowid ASC`,
        interaction.path_id,
        interaction.kp_id,
      );
      const outcomes: number[] = [];
      for (const row of attemptRows) {
        if (!row.result_json) continue;
        try {
          const parsed = JSON.parse(row.result_json) as { result?: GradeResult };
          if (parsed.result === "correct" || parsed.result === "partial" || parsed.result === "incorrect") {
            outcomes.push(resultToCorrectness(parsed.result));
          }
        } catch {
          // ignore malformed historical row
        }
      }
      const mastery = computeMastery(outcomes);
      const pass = interaction.assisted === 0 && already !== 1 && mastery >= 0.9;
      await tx.run(
        `INSERT OR IGNORE INTO kp_state (path_id, kp_id, gate_passed, updated_at) VALUES (?, ?, 0, ?)`,
        interaction.path_id,
        interaction.kp_id,
        now,
      );
      if (pass) {
        await tx.run(
          `UPDATE kp_state SET mastery_score = ?,
             gate_passed = 1, provenance = CASE WHEN provenance = 'learner' THEN 'learner' ELSE 'system' END,
             acquired_at = COALESCE(acquired_at, ?), defer_note = NULL, defer_json = NULL, updated_at = ?
           WHERE path_id = ? AND kp_id = ?`,
          mastery,
          now,
          now,
          interaction.path_id,
          interaction.kp_id,
        );
        await ensureRetentionRow(tx, interaction.path_id, interaction.kp_id, now, settings);
        gatePassedNow = true;
      } else {
        await tx.run(
          "UPDATE kp_state SET mastery_score = ?, updated_at = ? WHERE path_id = ? AND kp_id = ?",
          mastery,
          now,
          interaction.path_id,
          interaction.kp_id,
        );
      }
    }
  }

  // 6) Events + path revision CAS
  await appendEvent(tx, {
    pathId: interaction.path_id,
    revision: path.revision + 1,
    type: "grade.committed",
    payload: {
      interaction_id: interaction.interaction_id,
      kp_id: interaction.kp_id,
      format: interaction.format,
      kind: interaction.kind,
      result: input.result,
      quality: evidenceQuality,
      assisted: interaction.assisted,
      card_id: interaction.card_id,
      gate_passed_now: gatePassedNow,
    },
    sessionId: input.sessionId ?? interaction.conversation_id ?? null,
    now,
  });
  await bumpPathRevision(tx, interaction.path_id, path.revision, now);

  const receipt = { ...input.receipt, interaction_id: interaction.interaction_id } as GradeReceipt;
  return {
    receipt,
    interaction_id: interaction.interaction_id,
    path_id: interaction.path_id,
    kp_id: interaction.kp_id,
    gate_passed_now: gatePassedNow,
    replayed: false,
  };
}

async function replayIfGraded(tx: Tx, interaction: InteractionRow): Promise<CommitGradeOutput | undefined> {
  if (interaction.status !== "graded" || !interaction.result_json) return undefined;
  const stored = JSON.parse(interaction.result_json) as GradeReceipt;
  return {
    receipt: { ...stored, replayed: true, interaction_id: interaction.interaction_id } as GradeReceipt,
    interaction_id: interaction.interaction_id,
    path_id: interaction.path_id,
    kp_id: interaction.kp_id,
    gate_passed_now: false,
    replayed: true,
  };
}

async function saveAnswerTx(
  tx: Tx,
  input: { interactionId: string; answer: string; clientAnswerId?: string | null; now: number },
): Promise<{ interaction: InteractionRow; replayed: boolean }> {
  if (input.clientAnswerId) {
    const byClient = await tx.get<InteractionRow>(
      "SELECT * FROM interactions WHERE client_answer_id = ?",
      input.clientAnswerId,
    );
    if (byClient && byClient.interaction_id !== input.interactionId) {
      throw new Error(`client_answer_id ${input.clientAnswerId} already used by interaction ${byClient.interaction_id}`);
    }
    if (byClient && byClient.interaction_id === input.interactionId) {
      return { interaction: byClient, replayed: true };
    }
  }
  const interaction = await getInteractionRow(tx, input.interactionId);
  if (interaction.voided) throw new Error("Interaction is voided");
  if (interaction.status === "abandoned") throw new Error("Interaction is abandoned");
  if (interaction.status === "graded") return { interaction, replayed: true };

  const changes = await tx.runCounted(
    `UPDATE interactions
       SET user_answer = ?, status = CASE WHEN status = 'open' THEN 'answered' ELSE status END,
           client_answer_id = COALESCE(client_answer_id, ?), revision = revision + 1, updated_at = ?
     WHERE interaction_id = ? AND status IN ('open', 'answered') AND revision = ? AND voided = 0`,
    input.answer,
    input.clientAnswerId ?? null,
    input.now,
    input.interactionId,
    interaction.revision,
  );
  if (changes !== 1) throw new Error(`save answer CAS failed for ${input.interactionId}`);
  const updated = await getInteractionRow(tx, input.interactionId);
  return { interaction: updated, replayed: false };
}

export interface SaveAnswerResult {
  interaction: InteractionRow;
  replayed: boolean;
}

/** Save the learner's answer without grading (status open → answered). */
export async function saveAnswer(
  db: Db,
  input: { interactionId: string; answer: string; clientAnswerId?: string | null; now?: number },
): Promise<SaveAnswerResult> {
  const now = input.now ?? Date.now() / 1000;
  return db.transaction((tx) => saveAnswerTx(tx, { ...input, now }));
}

export type SubmitAnswerResult =
  | { status: "needs_choice"; interaction_id: string; message: string }
  | ({ status: "graded" } & GradeOutcome)
  | { status: "needs_assessment"; interaction_id: string; path_id: string; kp_id: string; format: "qualitative" | "choice" };

function normalizeTerm(s: string): string {
  return s.replace(/\s+/gu, " ").trim().toLowerCase();
}

function buildChoiceReceipt(
  stored: StoredQuestionJson,
  interactionId: string,
  selected: { selected_option_id: string; selected_label: string; selected_body: string },
  isCorrect: boolean,
  feedback: string,
  confidence: number,
): ChoiceGradeReceipt {
  const spec = stored.spec;
  if (spec.format !== "choice") throw new Error("Not a choice question");
  const { displayOptions } = ensurePresentation(stored, interactionId);
  const correctOption = spec.options.find((o) => o.option_id === spec.expected_option_id);
  if (!correctOption) throw new Error("Choice spec has no expected option");
  const correctDisplay = displayOptions.find((d) => d.option_id === correctOption.option_id);
  return {
    format: "choice",
    result: isCorrect ? "correct" : "incorrect",
    is_correct: isCorrect,
    selected_option_id: selected.selected_option_id,
    selected_label: selected.selected_label,
    correct_option_id: correctOption.option_id,
    correct_label: correctDisplay?.label ?? "",
    correct_body: correctOption.body,
    explanation: spec.explanation,
    feedback,
    confidence,
  };
}

/**
 * Unified answer submission used by MCP `submit_answer`, direct review pile and Tutor chat.
 * - choice + deterministic: resolves and commits the grade immediately (needs_choice never grades wrong).
 * - qualitative (or choice in assess mode): saves the answer and returns needs_assessment for Assess.
 */
export async function submitAnswer(
  db: Db,
  deps: RefereeDeps,
  input: {
    interactionId: string;
    answer: string;
    clientAnswerId?: string | null;
    markReported?: boolean;
    now?: number;
    sessionId?: string | null;
  },
): Promise<SubmitAnswerResult> {
  const now = input.now ?? Date.now() / 1000;
  const markReported = input.markReported ?? false;

  // Fast-path idempotency on client_answer_id
  if (input.clientAnswerId) {
    const existing = await db.get<InteractionRow>(
      "SELECT * FROM interactions WHERE client_answer_id = ?",
      input.clientAnswerId,
    );
    if (existing) {
      if (existing.interaction_id !== input.interactionId) {
        throw new Error(`client_answer_id ${input.clientAnswerId} already used by interaction ${existing.interaction_id}`);
      }
      const replay = await db.transaction(async (tx) => replayIfGraded(tx, existing));
      if (replay) return { status: "graded", ...replay };
    }
  }

  const interaction = await db.get<InteractionRow>(
    "SELECT * FROM interactions WHERE interaction_id = ?",
    input.interactionId,
  );
  if (!interaction) throw new Error(`Interaction not found: ${input.interactionId}`);
  if (interaction.voided) throw new Error("Interaction is voided");
  if (interaction.status === "abandoned") throw new Error("Interaction is abandoned");

  if (interaction.status === "graded" && interaction.result_json) {
    const stored = JSON.parse(interaction.result_json) as GradeReceipt;
    return {
      status: "graded",
      receipt: { ...stored, replayed: true, interaction_id: interaction.interaction_id } as GradeReceipt,
      interaction_id: interaction.interaction_id,
      path_id: interaction.path_id,
      kp_id: interaction.kp_id,
      gate_passed_now: false,
      replayed: true,
    };
  }

  const stored = parseStoredQuestion(interaction.question_json);

  if (interaction.format === "choice" && deps.choiceGrading === "deterministic") {
    const { displayOptions, choiceMap } = ensurePresentation(stored, interaction.interaction_id);
    const resolved = resolveToOptionId(input.answer, displayOptions, choiceMap);
    if (resolved.status === "needs_choice") {
      // Card stays open/answered, no grade committed. Record the text for context only.
      await db.transaction((tx) =>
        tx.run(
          "UPDATE interactions SET user_answer = ?, revision = revision + 1, updated_at = ? WHERE interaction_id = ? AND status IN ('open', 'answered')",
          input.answer,
          now,
          interaction.interaction_id,
        ),
      );
      return { status: "needs_choice", interaction_id: interaction.interaction_id, message: resolved.message };
    }
    const spec = stored.spec;
    if (spec.format !== "choice") throw new Error("format mismatch");
    const isCorrect = resolved.selected_option_id === spec.expected_option_id;
    if (!isCorrect) {
      // A deterministic wrong pick gets a second opinion from the Assess grader before any grade is stored.
      // Correct picks stay instant (a wrong pick of a bad key is not caught, by design).
      const saved = await saveAnswer(db, {
        interactionId: interaction.interaction_id,
        answer: input.answer,
        clientAnswerId: input.clientAnswerId ?? null,
        now,
      });
      if (saved.replayed) {
        const replay = await db.transaction((tx) => replayIfGraded(tx, saved.interaction));
        if (replay) return { status: "graded", ...replay };
      }
      return {
        status: "needs_assessment",
        interaction_id: interaction.interaction_id,
        path_id: interaction.path_id,
        kp_id: interaction.kp_id,
        format: "choice",
      };
    }
    const receipt = buildChoiceReceipt(stored, interaction.interaction_id, resolved, true, spec.explanation, 1);
    const outcome = await db.transaction((tx) =>
      commitGradeTx(tx, deps, {
        interactionId: interaction.interaction_id,
        result: "correct",
        receipt: receipt as unknown as Record<string, unknown>,
        userAnswer: input.answer,
        feedback: spec.explanation,
        referenceAnswer: spec.options.find((o) => o.option_id === spec.expected_option_id)?.body ?? null,
        markReported,
        now,
        sessionId: input.sessionId ?? interaction.conversation_id ?? null,
        clientAnswerId: input.clientAnswerId ?? null,
      }),
    );
    return { status: "graded", ...outcome };
  }

  // Qualitative (or choice in assess mode): save the answer, let Assess grade it.
  const saved = await saveAnswer(db, {
    interactionId: interaction.interaction_id,
    answer: input.answer,
    clientAnswerId: input.clientAnswerId ?? null,
    now,
  });
  if (saved.replayed) {
    const replay = await db.transaction((tx) => replayIfGraded(tx, saved.interaction));
    if (replay) return { status: "graded", ...replay };
  }

  // Optional short-exact fast path for qualitative recall items.
  if (
    interaction.format === "qualitative" &&
    deps.shortExactFastPath &&
    stored.spec.format === "qualitative" &&
    stored.spec.accepted_terms.length > 0
  ) {
    const answerNorm = normalizeTerm(input.answer);
    if (answerNorm && stored.spec.accepted_terms.some((t) => normalizeTerm(t) === answerNorm)) {
      const receipt: QualitativeGradeReceipt = {
        format: "qualitative",
        result: "correct",
        feedback: stored.spec.explanation,
        reference_answer: stored.spec.reference_answer,
        key_point_notes: [],
        confidence: 1,
      };
      const outcome = await db.transaction((tx) =>
        commitGradeTx(tx, deps, {
          interactionId: interaction.interaction_id,
          result: "correct",
          receipt: receipt as unknown as Record<string, unknown>,
          feedback: stored.spec.format === "qualitative" ? stored.spec.explanation : null,
          referenceAnswer: stored.spec.format === "qualitative" ? stored.spec.reference_answer : null,
          markReported,
          now,
          sessionId: input.sessionId ?? interaction.conversation_id ?? null,
          clientAnswerId: input.clientAnswerId ?? null,
        }),
      );
      return { status: "graded", ...outcome };
    }
  }

  return {
    status: "needs_assessment",
    interaction_id: interaction.interaction_id,
    path_id: interaction.path_id,
    kp_id: interaction.kp_id,
    format: interaction.format,
  };
}

export type ApplyVerdictResult =
  | { status: "ungraded"; interaction_id: string; clarification_prompt: string; feedback: string }
  | ({ status: "graded" } & GradeOutcome);

/**
 * Apply the blind Assess subagent's Verdict (or MCQ verdict in choice_grading=assess).
 * `ungraded` never writes a grade: no evidence, no mastery/retention change, card stays open.
 */
export async function applyVerdict(
  db: Db,
  deps: RefereeDeps,
  input: {
    interactionId: string;
    verdict: Verdict | unknown;
    markReported?: boolean;
    now?: number;
    sessionId?: string | null;
  },
): Promise<ApplyVerdictResult> {
  const parsed = VerdictSchema.safeParse(input.verdict);
  if (!parsed.success) {
    const errors = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`Invalid Verdict: ${errors}`);
  }
  const verdict = parsed.data;
  const now = input.now ?? Date.now() / 1000;
  const markReported = input.markReported ?? false;

  const interaction = await db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", input.interactionId);
  if (!interaction) throw new Error(`Interaction not found: ${input.interactionId}`);
  if (interaction.voided) throw new Error("Interaction is voided");
  if (interaction.status === "abandoned") throw new Error("Interaction is abandoned");
  if (interaction.status === "graded" && interaction.result_json) {
    const stored = JSON.parse(interaction.result_json) as GradeReceipt;
    return {
      status: "graded",
      receipt: { ...stored, replayed: true, interaction_id: interaction.interaction_id } as GradeReceipt,
      interaction_id: interaction.interaction_id,
      path_id: interaction.path_id,
      kp_id: interaction.kp_id,
      gate_passed_now: false,
      replayed: true,
    };
  }

  // An unsure grader (< 0.8 confidence) acts like ungraded: ask for clarification instead of saving a grade.
  const lowConfidence = verdict.result !== "ungraded" && verdict.confidence < 0.8;
  if (verdict.result === "ungraded" || lowConfidence) {
    const clarification =
      verdict.clarification_prompt.trim() ||
      (lowConfidence
        ? "I'm not confident enough to grade this yet — could you clarify or expand your answer?"
        : "Could you clarify your answer so I can grade it?");
    const feedback = lowConfidence ? clarification : verdict.feedback || clarification;
    await db.transaction(async (tx) => {
      const row = await getInteractionRow(tx, input.interactionId);
      const draft = { status: "ungraded", clarification_prompt: clarification, feedback };
      const changes = await tx.runCounted(
        `UPDATE interactions SET status = 'open', result_json = ?, revision = revision + 1, updated_at = ?
         WHERE interaction_id = ? AND status IN ('open', 'answered') AND revision = ? AND voided = 0`,
        JSON.stringify(draft),
        now,
        row.interaction_id,
        row.revision,
      );
      if (changes !== 1) throw new Error("ungraded CAS failed");
    });
    return {
      status: "ungraded",
      interaction_id: input.interactionId,
      clarification_prompt: clarification,
      feedback,
    };
  }

  const stored = parseStoredQuestion(interaction.question_json);
  const result = verdict.result as GradeResult;

  if (interaction.format === "choice") {
    const spec = stored.spec;
    if (spec.format !== "choice") throw new Error("format mismatch");
    const { displayOptions, choiceMap } = ensurePresentation(stored, interaction.interaction_id);
    const resolved = resolveToOptionId(interaction.user_answer ?? "", displayOptions, choiceMap);
    // Fall back to first display option if unreadable; Assess only grades readable answers.
    const selected =
      resolved.status === "resolved"
        ? resolved
        : { selected_option_id: displayOptions[0]?.option_id ?? "", selected_label: displayOptions[0]?.label ?? "", selected_body: displayOptions[0]?.body ?? "" };
    const isCorrect = result === "correct";
    const overruled = isCorrect && selected.selected_option_id !== spec.expected_option_id;
    const receipt = buildChoiceReceipt(stored, interaction.interaction_id, selected, isCorrect, verdict.feedback, verdict.confidence);
    const finalReceipt = overruled
      ? {
          ...receipt,
          correct_option_id: selected.selected_option_id,
          correct_label: selected.selected_label,
          correct_body: selected.selected_body,
          explanation: verdict.feedback,
        }
      : receipt;
    const outcome = await db.transaction((tx) =>
      commitGradeTx(tx, deps, {
        interactionId: interaction.interaction_id,
        result: isCorrect ? "correct" : "incorrect",
        receipt: finalReceipt as unknown as Record<string, unknown>,
        feedback: verdict.feedback,
        referenceAnswer: overruled
          ? selected.selected_body
          : spec.options.find((o) => o.option_id === spec.expected_option_id)?.body ?? null,
        markReported,
        now,
        sessionId: input.sessionId ?? interaction.conversation_id ?? null,
      }),
    );
    return { status: "graded", ...outcome };
  }

  const receipt: QualitativeGradeReceipt = {
    format: "qualitative",
    result,
    feedback: verdict.feedback,
    reference_answer: verdict.reference_answer,
    key_point_notes: verdict.key_point_notes,
    confidence: verdict.confidence,
  };
  const outcome = await db.transaction((tx) =>
    commitGradeTx(tx, deps, {
      interactionId: interaction.interaction_id,
      result,
      receipt: receipt as unknown as Record<string, unknown>,
      feedback: verdict.feedback,
      referenceAnswer: verdict.reference_answer,
      markReported,
      now,
      sessionId: input.sessionId ?? interaction.conversation_id ?? null,
    }),
  );
  return { status: "graded", ...outcome };
}

export async function getReceipt(db: Db, interactionId: string): Promise<GradeReceipt | undefined> {
  const row = await db.get<{ result_json: string | null; status: string }>(
    "SELECT result_json, status FROM interactions WHERE interaction_id = ?",
    interactionId,
  );
  if (!row || row.status !== "graded" || !row.result_json) return undefined;
  try {
    const parsed = JSON.parse(row.result_json) as GradeReceipt & { result?: string };
    if (!parsed || typeof parsed !== "object" || typeof parsed.result !== "string") return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/** Mark committed receipts as reported (delivered to the learner). */
export async function markReceiptsReported(db: Db, interactionIds: readonly string[], now = Date.now() / 1000): Promise<number> {
  if (interactionIds.length === 0) return 0;
  let changed = 0;
  await db.transaction(async (tx) => {
    for (const id of interactionIds) {
      changed += await tx.runCounted(
        "UPDATE interactions SET reported_at = ?, updated_at = ? WHERE interaction_id = ? AND status = 'graded' AND reported_at IS NULL",
        now,
        now,
        id,
      );
    }
  });
  return changed;
}

/** Give a hint and mark the open interaction assisted (one tx) + append hints_json. */
export async function markHinted(
  db: Db,
  input: { interactionId: string; hint: string; now?: number },
): Promise<void> {
  const now = input.now ?? Date.now() / 1000;
  await db.transaction(async (tx) => {
    const row = await getInteractionRow(tx, input.interactionId);
    let hints: unknown[] = [];
    if (row.hints_json) {
      try {
        const parsed = JSON.parse(row.hints_json);
        if (Array.isArray(parsed)) hints = parsed;
      } catch {
        hints = [];
      }
    }
    hints.push({ hint: input.hint, at: now });
    const changes = await tx.runCounted(
      `UPDATE interactions SET assisted = 1, hints_json = ?, revision = revision + 1, updated_at = ?
       WHERE interaction_id = ? AND status IN ('open', 'answered') AND voided = 0`,
      JSON.stringify(hints),
      now,
      input.interactionId,
    );
    if (changes !== 1) throw new Error(`Interaction ${input.interactionId} is not open; cannot record hint.`);
  });
}
