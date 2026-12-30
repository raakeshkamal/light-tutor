import { randomUUID } from "node:crypto";
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import type { Db } from "../db/database.js";
import { appendEvent, bumpPathRevision } from "../db/database.js";
import { deterministicId, objectiveFingerprint } from "./fingerprint.js";
import {
  findKp,
  flattenKps,
  isQualitativeType,
  parsePathMap,
  type PathMap,
} from "./policy.js";
import {
  parseStoredQuestion,
  storeQuestionForInteraction,
  toPublicCard,
  toPublicPoolCard,
  validateQuestionSpec,
  type DisplayOption,
  type QuestionSpec,
  type PublicCard,
  type StoredQuestionJson,
} from "./question-spec.js";
import {
  compareReviewCandidates,
  forgettingRisk,
  retrievability,
  reviewReason,
  validateDesiredRetention,
  type RetentionRow,
  type RetentionSettings,
} from "./retention.js";
import type { InteractionRow, PathRow } from "./referee.js";
import {
  enqueueCardJob,
  type CardJobRow,
  type RequestedCounts,
} from "./card-jobs.js";

export interface PoolConfig {
  target_per_objective: number;
  min_unseen_per_format: number;
  format_mix: { choice: number; qualitative: number };
  max_attempts: number;
  retry_base_seconds: number;
  max_parallel_jobs: number;
}

export interface ReviewQueueItem {
  kp_id: string;
  kp_name: string;
  objective: string;
  kp_type: string;
  due_at: number;
  retrievability: number;
  forgetting_risk: number;
  reason: string;
  last_result: string | null;
}

export interface ReviewQueueResult {
  path_id: string;
  desired_retention: number;
  due_count: number;
  items: ReviewQueueItem[];
}

type ViewRow = Pick<
  RetentionRow,
  | "path_id"
  | "kp_id"
  | "due_at"
  | "stability"
  | "difficulty"
  | "state"
  | "learning_steps"
  | "reps"
  | "lapses"
  | "scheduled_days"
  | "last_review_at"
>;

async function loadPath(tx: Pick<SqliteExecutor, "get">, pathId: string): Promise<PathRow> {
  const row = await tx.get<PathRow>("SELECT * FROM paths WHERE path_id = ?", pathId);
  if (!row) throw new Error(`Path not found: ${pathId}`);
  return row;
}

export function objectiveNameFor(map: PathMap, kpId: string): string {
  return findKp(map, kpId)?.kp.name ?? kpId;
}

// ---------------------------------------------------------------------------
// System 2: live review queue

export async function reviewQueue(
  db: Db,
  pathId: string,
  opts: { dueOnly?: boolean; limit?: number; now?: number; retention: RetentionSettings },
): Promise<ReviewQueueResult> {
  const now = opts.now ?? Date.now() / 1000;
  const dueOnly = opts.dueOnly ?? true;
  const limit = opts.limit ?? 10;
  const path = await loadPath(db, pathId);
  const map = parsePathMap(path.map_json);
  const settings: RetentionSettings = { ...opts.retention, desiredRetention: path.desired_retention };

  const rows = await db.all<ViewRow & { mastery_score: number | null }>(
    "SELECT * FROM review_queue_base WHERE path_id = ?",
    pathId,
  );
  const evidenceRows = await db.all<{ kp_id: string; result: string }>(
    "SELECT kp_id, result FROM evidence WHERE path_id = ? AND voided = 0 ORDER BY created_at ASC, rowid ASC",
    pathId,
  );
  const byKp = new Map<string, string[]>();
  for (const ev of evidenceRows) {
    const arr = byKp.get(ev.kp_id) ?? [];
    arr.push(ev.result);
    byKp.set(ev.kp_id, arr);
  }

  const items: (ReviewQueueItem & { overdue: number })[] = [];
  let dueCount = 0;
  for (const row of rows) {
    if (row.due_at > now) {
      if (dueOnly) continue;
    } else {
      dueCount++;
    }
    const results = byKp.get(row.kp_id) ?? [];
    const lastTwo = results.slice(-2);
    const recentMiss = lastTwo.length === 2 && lastTwo.every((r) => r !== "correct");
    const kpFlat = findKp(map, row.kp_id);
    const kpRow = {
      path_id: row.path_id,
      kp_id: row.kp_id,
      due_at: row.due_at,
      stability: row.stability,
      difficulty: row.difficulty,
      state: row.state,
      learning_steps: row.learning_steps,
      reps: row.reps,
      lapses: row.lapses,
      scheduled_days: row.scheduled_days,
      last_review_at: row.last_review_at,
    };
    const recall = retrievability(kpRow, now, settings);
    const risk = forgettingRisk(kpRow, now, settings, { recentMiss });
    const latestResult = (results[results.length - 1] as ReviewQueueItem["last_result"]) ?? null;
    const reason = reviewReason(kpRow, now, settings, {
      desiredRetention: path.desired_retention,
      recentMiss,
      latestResult: latestResult === "correct" || latestResult === "partial" || latestResult === "incorrect" ? latestResult : null,
    });
    items.push({
      kp_id: row.kp_id,
      kp_name: kpFlat?.kp.name ?? row.kp_id,
      objective: kpFlat?.kp.name ?? row.kp_id,
      kp_type: String(kpFlat?.kp.type ?? ""),
      due_at: row.due_at,
      retrievability: recall,
      forgetting_risk: risk,
      reason,
      last_result: latestResult,
      overdue: Math.max(0, now - row.due_at),
    });
  }

  items.sort((a, b) => {
    const cmp = compareReviewCandidates({ due_at: a.due_at, forgetting_risk: a.forgetting_risk }, { due_at: b.due_at, forgetting_risk: b.forgetting_risk });
    if (cmp !== 0) return cmp;
    return a.kp_id.localeCompare(b.kp_id);
  });

  return {
    path_id: pathId,
    desired_retention: path.desired_retention,
    due_count: dueCount,
    items: items.slice(0, limit).map(({ overdue: _overdue, ...item }) => item),
  };
}

// ---------------------------------------------------------------------------
// Open cards / public cards

export function publicCardForRow(row: InteractionRow, map: PathMap, whyDue?: string): PublicCard {
  return toPublicCard({
    interaction_id: row.interaction_id,
    format: row.format,
    kind: row.kind,
    kp_id: row.kp_id,
    objective: objectiveNameFor(map, row.kp_id),
    question_json: row.question_json,
    difficulty: null,
    assisted: row.assisted,
    group_id: row.group_id,
    ...(whyDue ? { why_due: whyDue } : {}),
  });
}

async function openRowsTx(tx: Pick<SqliteExecutor, "all">, pathId: string): Promise<InteractionRow[]> {
  return tx.all<InteractionRow>(
    "SELECT * FROM interactions WHERE path_id = ? AND status IN ('open', 'answered') AND voided = 0 ORDER BY created_at ASC, item_index ASC, interaction_id ASC",
    pathId,
  );
}

export async function getOpenCards(db: Db, pathId: string): Promise<PublicCard[]> {
  const path = await loadPath(db, pathId);
  const map = parsePathMap(path.map_json);
  const rows = await openRowsTx(db, pathId);
  return rows.map((r) => publicCardForRow(r, map));
}

// ---------------------------------------------------------------------------
// Open interaction from spec / pool card

export interface OpenInteractionInput {
  pathId: string;
  kpId: string;
  spec: QuestionSpec;
  kind: "study" | "review" | "probe";
  countsForGate?: number;
  assisted?: number;
  cardId?: string | null;
  groupId?: string | null;
  itemIndex?: number;
  seed?: string;
  displayOptions?: DisplayOption[];
  choiceMap?: Record<string, string>;
  conversationId?: string | null;
  now?: number;
  whyDue?: string;
}

export interface OpenInteractionResult {
  created: boolean;
  already_open: boolean;
  interactions: InteractionRow[];
  cards: PublicCard[];
}

export async function openInteractionFromSpecTx(tx: SqliteExecutor, input: OpenInteractionInput): Promise<OpenInteractionResult> {
  const now = input.now ?? Date.now() / 1000;
  const path = await loadPath(tx, input.pathId);
  const map = parsePathMap(path.map_json);

  const existing = await openRowsTx(tx, input.pathId);
  if (existing.length > 0) {
    return {
      created: false,
      already_open: true,
      interactions: existing,
      cards: existing.map((r) => publicCardForRow(r, map, input.whyDue)),
    };
  }

  const kpFlat = findKp(map, input.kpId);
  if (!kpFlat) throw new Error(`Objective ${input.kpId} not found in path ${input.pathId}`);
  const fp = objectiveFingerprint({ id: kpFlat.kp.id, name: kpFlat.kp.name, type: String(kpFlat.kp.type) });

  let countsForGate = input.countsForGate;
  if (countsForGate === undefined) {
    const qualitativeKp = isQualitativeType(String(kpFlat.kp.type));
    countsForGate = input.kind === "study" && !(input.spec.format === "choice" && qualitativeKp) ? 1 : 0;
  }

  const interactionId = randomUUID();
  const questionJson = storeQuestionForInteraction(input.spec, {
    seed: input.seed ?? interactionId,
    displayOptions: input.displayOptions,
    choiceMap: input.choiceMap,
    objectiveFingerprint: fp,
  });

  await tx.run(
    `INSERT INTO interactions
      (interaction_id, path_id, kp_id, group_id, item_index, card_id, kind, format, assisted, counts_for_gate,
       question_json, user_answer, result_json, hints_json, status, client_answer_id, presented_at, reported_at,
       voided, revision, conversation_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'open', NULL, ?, NULL, 0, 0, ?, ?, ?)`,
    interactionId,
    input.pathId,
    input.kpId,
    input.groupId ?? null,
    input.itemIndex ?? 0,
    input.cardId ?? null,
    input.kind,
    input.spec.format,
    input.assisted ?? 0,
    countsForGate,
    JSON.stringify(questionJson),
    now,
    input.conversationId ?? null,
    now,
    now,
  );

  if (input.cardId) {
    await tx.run(
      "UPDATE review_cards SET times_shown = times_shown + 1, last_shown_at = ? WHERE card_id = ? AND status = 'active'",
      now,
      input.cardId,
    );
  }

  const row = await tx.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", interactionId);
  if (!row) throw new Error("Inserted interaction not found");
  return {
    created: true,
    already_open: false,
    interactions: [row],
    cards: [publicCardForRow(row, map, input.whyDue)],
  };
}

export async function openInteractionFromSpec(db: Db, input: OpenInteractionInput): Promise<OpenInteractionResult> {
  return db.transaction((tx) => openInteractionFromSpecTx(tx, input));
}

export interface PoolCardRow {
  card_id: string;
  path_id: string;
  kp_id: string;
  format: "choice" | "qualitative";
  question_json: string;
  objective_fingerprint: string;
  difficulty: string;
  status: "active" | "retired";
  times_shown: number;
  last_shown_at: number | null;
  last_result: string | null;
  last_interaction_id: string | null;
  created_at: number;
}

export type OpenFromCardResult =
  | ({ status: "opened" } & OpenInteractionResult)
  | { status: "not_found" }
  | { status: "retired" }
  | { status: "stale_objective"; message: string };

export async function openInteractionFromCard(
  db: Db,
  input: { pathId: string; cardId: string; kind?: "study" | "review" | "probe"; now?: number; whyDue?: string },
): Promise<OpenFromCardResult> {
  const now = input.now ?? Date.now() / 1000;
  return db.transaction(async (tx) => {
    const existing = await openRowsTx(tx, input.pathId);
    if (existing.length > 0) {
      const path = await loadPath(tx, input.pathId);
      const map = parsePathMap(path.map_json);
      return {
        status: "opened" as const,
        created: false,
        already_open: true,
        interactions: existing,
        cards: existing.map((r) => publicCardForRow(r, map, input.whyDue)),
      };
    }

    const card = await tx.get<PoolCardRow>("SELECT * FROM review_cards WHERE card_id = ?", input.cardId);
    if (!card || card.path_id !== input.pathId) return { status: "not_found" as const };
    if (card.status !== "active") return { status: "retired" as const };

    const path = await loadPath(tx, input.pathId);
    const map = parsePathMap(path.map_json);
    const kpFlat = findKp(map, card.kp_id);
    if (!kpFlat) return { status: "stale_objective" as const, message: `Objective ${card.kp_id} no longer exists in the map.` };
    const fp = objectiveFingerprint({ id: kpFlat.kp.id, name: kpFlat.kp.name, type: String(kpFlat.kp.type) });
    if (card.objective_fingerprint !== fp) {
      return { status: "stale_objective" as const, message: "Card objective fingerprint is stale; it needs to be retired." };
    }
    const stored = parseStoredQuestion(card.question_json);
    const validation = validateQuestionSpec(stored.spec);
    if (!validation.ok) {
      return { status: "stale_objective" as const, message: `Card question is invalid: ${validation.errors.join("; ")}` };
    }

    const opened = await openInteractionFromSpecTx(tx, {
      pathId: input.pathId,
      kpId: card.kp_id,
      spec: stored.spec,
      kind: input.kind ?? "review",
      countsForGate: 0,
      assisted: 0,
      cardId: card.card_id,
      now,
      whyDue: input.whyDue,
    });
    return { status: "opened" as const, ...opened };
  });
}

// ---------------------------------------------------------------------------
// Pool selection / draw

async function selectPoolCard(
  tx: Pick<SqliteExecutor, "all">,
  input: { pathId: string; kpId: string; fingerprint: string; preferFormat?: "choice" | "qualitative" },
): Promise<PoolCardRow | undefined> {
  const rows = await tx.all<PoolCardRow>(
    `SELECT * FROM review_cards
     WHERE path_id = ? AND kp_id = ? AND status = 'active' AND objective_fingerprint = ?
     ORDER BY times_shown ASC, (last_shown_at IS NOT NULL), last_shown_at ASC, created_at ASC, card_id ASC`,
    input.pathId,
    input.kpId,
    input.fingerprint,
  );
  if (rows.length === 0) return undefined;
  if (input.preferFormat) {
    const preferred = rows.find((r) => r.format === input.preferFormat);
    if (preferred) return preferred;
  }
  return rows[0];
}

export type DrawReviewResult =
  | { status: "ok"; card: PublicCard; cards: PublicCard[]; already_open: boolean; kp_id: string; why_due: string; pool_job_enqueued?: boolean }
  | { status: "preparing_cards"; kp_id: string; message: string; pool_job_enqueued: boolean }
  | { status: "not_acquired"; kp_id: string; message: string }
  | { status: "empty"; message: string }
  | { status: "stale_objective"; kp_id: string; message: string };

export async function drawReview(
  db: Db,
  input: {
    pathId: string;
    kpId?: string;
    preferFormat?: "choice" | "qualitative";
    now?: number;
    retention: RetentionSettings;
    pool: PoolConfig;
  },
): Promise<DrawReviewResult> {
  const now = input.now ?? Date.now() / 1000;

  // Existing open slot is always returned losslessly.
  const existingOpen = await getOpenCards(db, input.pathId);
  if (existingOpen.length > 0) {
    const interaction = await db.get<InteractionRow>(
      "SELECT * FROM interactions WHERE path_id = ? AND status IN ('open','answered') AND voided = 0 ORDER BY created_at ASC LIMIT 1",
      input.pathId,
    );
    return {
      status: "ok",
      card: existingOpen[0]!,
      cards: existingOpen,
      already_open: true,
      kp_id: interaction?.kp_id ?? "",
      why_due: existingOpen[0]!.why_due ?? "An open card is already waiting for an answer.",
      pool_job_enqueued: false,
    };
  }

  let kpId = input.kpId;
  let reason = "The learner asked to review this objective.";
  if (kpId) {
    const state = await db.get<{ gate_passed: number }>(
      "SELECT gate_passed FROM kp_state WHERE path_id = ? AND kp_id = ?",
      input.pathId,
      kpId,
    );
    if (!state || state.gate_passed !== 1) {
      return { status: "not_acquired", kp_id: kpId, message: "That objective is not acquired yet; finish the study gate first." };
    }
  } else {
    let queue = await reviewQueue(db, input.pathId, { dueOnly: true, limit: 5, now, retention: input.retention });
    if (queue.items.length === 0) {
      queue = await reviewQueue(db, input.pathId, { dueOnly: false, limit: 5, now, retention: input.retention });
    }
    if (queue.items.length === 0) {
      return { status: "empty", message: "No acquired objectives to review yet." };
    }
    kpId = queue.items[0]!.kp_id;
    reason = queue.items[0]!.reason;
  }

  const path = await loadPath(db, input.pathId);
  const map = parsePathMap(path.map_json);
  const kpFlat = findKp(map, kpId);
  if (!kpFlat) return { status: "empty", message: "Objective not found in map." };
  const fp = objectiveFingerprint({ id: kpFlat.kp.id, name: kpFlat.kp.name, type: String(kpFlat.kp.type) });

  const card = await db.transaction((tx) =>
    selectPoolCard(tx, { pathId: input.pathId, kpId, fingerprint: fp, preferFormat: input.preferFormat }),
  );
  if (!card) {
    const ensure = await ensureCardPool(db, { pathId: input.pathId, kpId, pool: input.pool, now });
    return {
      status: "preparing_cards",
      kp_id: kpId,
      message: "Cards for this objective are being prepared in the background. You can pose a live review question meanwhile.",
      pool_job_enqueued: ensure.enqueued,
    };
  }

  const opened = await openInteractionFromCard(db, { pathId: input.pathId, cardId: card.card_id, kind: "review", now, whyDue: reason });
  if (opened.status === "stale_objective") return { status: "stale_objective", kp_id: kpId, message: opened.message };
  if (opened.status !== "opened") return { status: "preparing_cards", kp_id: kpId, message: "Card unavailable; pool refill requested.", pool_job_enqueued: false };

  const ensure = await ensureCardPool(db, { pathId: input.pathId, kpId, pool: input.pool, now });
  return {
    status: "ok",
    card: opened.cards[0]!,
    cards: opened.cards,
    already_open: opened.already_open,
    kp_id: kpId,
    why_due: reason,
    pool_job_enqueued: ensure.enqueued,
  };
}

export async function startReviewCard(
  db: Db,
  input: { pathId: string; cardId: string; now?: number; pool: PoolConfig },
): Promise<DrawReviewResult> {
  const now = input.now ?? Date.now() / 1000;
  const existingOpen = await getOpenCards(db, input.pathId);
  if (existingOpen.length > 0) {
    const interaction = await db.get<InteractionRow>(
      "SELECT * FROM interactions WHERE path_id = ? AND status IN ('open','answered') AND voided = 0 ORDER BY created_at ASC LIMIT 1",
      input.pathId,
    );
    return {
      status: "ok",
      card: existingOpen[0]!,
      cards: existingOpen,
      already_open: true,
      kp_id: interaction?.kp_id ?? "",
      why_due: "An open card is already waiting; answer or release it first.",
      pool_job_enqueued: false,
    };
  }
  const card = await db.get<PoolCardRow>("SELECT * FROM review_cards WHERE card_id = ?", input.cardId);
  if (!card || card.path_id !== input.pathId) return { status: "empty", message: "Review card not found." };

  const opened = await openInteractionFromCard(db, { pathId: input.pathId, cardId: input.cardId, kind: "review", now });
  if (opened.status === "stale_objective") return { status: "stale_objective", kp_id: card.kp_id, message: opened.message };
  if (opened.status === "retired") return { status: "empty", message: "That review card is retired." };
  if (opened.status === "not_found") return { status: "empty", message: "Review card not found." };

  const ensure = await ensureCardPool(db, { pathId: input.pathId, kpId: card.kp_id, pool: input.pool, now });
  return {
    status: "ok",
    card: opened.cards[0]!,
    cards: opened.cards,
    already_open: opened.already_open,
    kp_id: card.kp_id,
    why_due: "The learner chose this review card from the pile.",
    pool_job_enqueued: ensure.enqueued,
  };
}

export async function releaseReview(
  db: Db,
  input: { interactionId: string; now?: number },
): Promise<{ released: boolean }> {
  const now = input.now ?? Date.now() / 1000;
  return db.transaction(async (tx) => {
    const row = await tx.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", input.interactionId);
    if (!row || !["open", "answered"].includes(row.status)) return { released: false };
    if (row.group_id) {
      const changes = await tx.runCounted(
        "UPDATE interactions SET status = 'abandoned', revision = revision + 1, updated_at = ? WHERE path_id = ? AND group_id = ? AND status IN ('open', 'answered')",
        now,
        row.path_id,
        row.group_id,
      );
      return { released: changes > 0 };
    }
    const changes = await tx.runCounted(
      "UPDATE interactions SET status = 'abandoned', revision = revision + 1, updated_at = ? WHERE interaction_id = ? AND status IN ('open', 'answered')",
      now,
      input.interactionId,
    );
    return { released: changes > 0 };
  });
}

export async function retireReviewCard(
  db: Db,
  input: { cardId: string; releaseIfOpen?: boolean; now?: number },
): Promise<{ retired: boolean }> {
  const now = input.now ?? Date.now() / 1000;
  return db.transaction(async (tx) => {
    const changes = await tx.runCounted(
      "UPDATE review_cards SET status = 'retired' WHERE card_id = ? AND status = 'active'",
      input.cardId,
    );
    if (input.releaseIfOpen) {
      await tx.runCounted(
        "UPDATE interactions SET status = 'abandoned', revision = revision + 1, updated_at = ? WHERE card_id = ? AND status IN ('open', 'answered')",
        now,
        input.cardId,
      );
    }
    return { retired: changes === 1 };
  });
}

export async function setReviewTarget(
  db: Db,
  input: { pathId: string; desiredRetention: number; now?: number },
): Promise<{ desired_retention: number }> {
  const desired = validateDesiredRetention(input.desiredRetention);
  const now = input.now ?? Date.now() / 1000;
  return db.transaction(async (tx) => {
    const path = await loadPath(tx, input.pathId);
    await tx.run("UPDATE paths SET desired_retention = ? WHERE path_id = ?", desired, input.pathId);
    const nextRevision = await bumpPathRevision(tx, input.pathId, path.revision, now);
    await appendEvent(tx, {
      pathId: input.pathId,
      revision: nextRevision,
      type: "review.target_changed",
      payload: { desired_retention: desired, previous: path.desired_retention },
      now,
    });
    return { desired_retention: desired };
  });
}

// ---------------------------------------------------------------------------
// System 3: card pool refill check

export interface EnsureCardPoolResult {
  enqueued: boolean;
  job?: CardJobRow;
  retired: number;
  deficits?: RequestedCounts;
}

export async function ensureCardPool(
  db: Db,
  input: { pathId: string; kpId: string; pool: PoolConfig; now?: number },
): Promise<EnsureCardPoolResult> {
  const now = input.now ?? Date.now() / 1000;
  const pool = input.pool;
  return db.transaction(async (tx) => {
    const state = await tx.get<{ gate_passed: number }>(
      "SELECT gate_passed FROM kp_state WHERE path_id = ? AND kp_id = ?",
      input.pathId,
      input.kpId,
    );
    if (!state || state.gate_passed !== 1) return { enqueued: false, retired: 0 };

    const path = await loadPath(tx, input.pathId);
    const map = parsePathMap(path.map_json);
    const kpFlat = findKp(map, input.kpId);
    if (!kpFlat) return { enqueued: false, retired: 0 };
    const fp = objectiveFingerprint({ id: kpFlat.kp.id, name: kpFlat.kp.name, type: String(kpFlat.kp.type) });

    const retired = await tx.runCounted(
      "UPDATE review_cards SET status = 'retired' WHERE path_id = ? AND kp_id = ? AND status = 'active' AND objective_fingerprint != ?",
      input.pathId,
      input.kpId,
      fp,
    );

    const formatRows = await tx.all<{ format: "choice" | "qualitative"; total: number; unseen: number | null }>(
      `SELECT format, COUNT(*) AS total, SUM(CASE WHEN times_shown = 0 THEN 1 ELSE 0 END) AS unseen
       FROM review_cards WHERE path_id = ? AND kp_id = ? AND status = 'active' AND objective_fingerprint = ?
       GROUP BY format`,
      input.pathId,
      input.kpId,
      fp,
    );
    let choiceTotal = 0;
    let qualTotal = 0;
    let choiceUnseen = 0;
    let qualUnseen = 0;
    for (const r of formatRows) {
      if (r.format === "choice") {
        choiceTotal = Number(r.total ?? 0);
        choiceUnseen = Number(r.unseen ?? 0);
      } else {
        qualTotal = Number(r.total ?? 0);
        qualUnseen = Number(r.unseen ?? 0);
      }
    }

    const target = pool.target_per_objective;
    const minUnseen = pool.min_unseen_per_format;
    const totalActive = choiceTotal + qualTotal;
    const targetDeficit = Math.max(0, target - totalActive);
    const needChoiceMin = Math.max(0, minUnseen - choiceUnseen);
    const needQualMin = Math.max(0, minUnseen - qualUnseen);

    if (targetDeficit === 0 && needChoiceMin === 0 && needQualMin === 0) {
      return { enqueued: false, retired };
    }

    const batchCap = 6;
    let batchTotal = Math.min(batchCap, Math.max(targetDeficit, needChoiceMin + needQualMin));
    if (batchTotal <= 0) batchTotal = 1;
    let reqChoice = Math.round(batchTotal * pool.format_mix.choice);
    let reqQual = batchTotal - reqChoice;
    reqChoice = Math.max(reqChoice, needChoiceMin);
    reqQual = Math.max(reqQual, needQualMin);
    if (reqChoice === 0 && reqQual === 0) reqQual = 1;
    // Cap each format reasonably.
    reqChoice = Math.min(reqChoice, 6);
    reqQual = Math.min(reqQual, 6);

    const jobId = randomUUID();
    const inserted = await enqueueCardJob(tx, {
      job_id: jobId,
      path_id: input.pathId,
      kp_id: input.kpId,
      objective_fingerprint: fp,
      requested_counts: { choice: reqChoice, qualitative: reqQual },
      now,
    });
    const deficits = { choice: reqChoice, qualitative: reqQual };
    if (!inserted) return { enqueued: false, retired, deficits };
    const job = await tx.get<CardJobRow>("SELECT * FROM card_jobs WHERE job_id = ?", jobId);
    return { enqueued: true, ...(job ? { job } : {}), retired, deficits };
  });
}

/** Lazy catch-up sweep over all acquired KPs of a path (called on open_session / review_pile). */
export async function sweepCardPools(
  db: Db,
  input: { pathId: string; pool: PoolConfig; now?: number },
): Promise<{ enqueued: CardJobRow[]; retired: number }> {
  const acquired = await db.all<{ kp_id: string }>(
    "SELECT kp_id FROM kp_state WHERE path_id = ? AND gate_passed = 1",
    input.pathId,
  );
  const enqueued: CardJobRow[] = [];
  let retired = 0;
  for (const row of acquired) {
    const result = await ensureCardPool(db, { pathId: input.pathId, kpId: row.kp_id, pool: input.pool, now: input.now });
    retired += result.retired;
    if (result.enqueued && result.job) enqueued.push(result.job);
  }
  return { enqueued, retired };
}

// ---------------------------------------------------------------------------
// Pile read, progress, outline

export interface ReviewPilePayload {
  path_id: string;
  due_review_kp_count: number;
  due_review_cards_ready: number;
  preparing_jobs: number;
  failed_jobs: { job_id: string; kp_id: string; last_error: string | null; updated_at: number }[];
  cards: Record<string, unknown>[];
  open_cards: PublicCard[];
}

export async function reviewPile(
  db: Db,
  pathId: string,
  opts: { now?: number; retention: RetentionSettings },
): Promise<ReviewPilePayload> {
  const now = opts.now ?? Date.now() / 1000;
  const path = await loadPath(db, pathId);
  const map = parsePathMap(path.map_json);
  const queue = await reviewQueue(db, pathId, { dueOnly: true, limit: 500, now, retention: opts.retention });
  const dueKpIds = new Set(queue.items.map((i) => i.kp_id));

  const cardRows = await db.all<PoolCardRow & { effective_due_at: number | null }>(
    `SELECT c.*, r.due_at AS effective_due_at
     FROM review_cards c
     LEFT JOIN kp_retention r ON r.path_id = c.path_id AND r.kp_id = c.kp_id
     WHERE c.path_id = ? AND c.status = 'active'
     ORDER BY (r.due_at IS NULL) ASC, r.due_at ASC, c.times_shown ASC, c.card_id ASC
     LIMIT 50`,
    pathId,
  );

  const cards: Record<string, unknown>[] = [];
  for (const c of cardRows) {
    const kpFlat = findKp(map, c.kp_id);
    if (!kpFlat) continue;
    const fp = objectiveFingerprint({ id: kpFlat.kp.id, name: kpFlat.kp.name, type: String(kpFlat.kp.type) });
    if (c.objective_fingerprint !== fp) continue;
    cards.push(
      toPublicPoolCard({
        card_id: c.card_id,
        path_id: c.path_id,
        kp_id: c.kp_id,
        format: c.format,
        question_json: c.question_json,
        difficulty: c.difficulty,
        times_shown: c.times_shown,
        last_shown_at: c.last_shown_at,
        effective_due_at: c.effective_due_at,
        objective_name: kpFlat.kp.name,
      }),
    );
  }

  // Due KPs with at least one active matching card
  const readyRows = await db.all<{ kp_id: string; objective_fingerprint: string }>(
    "SELECT DISTINCT kp_id, objective_fingerprint FROM review_cards WHERE path_id = ? AND status = 'active'",
    pathId,
  );
  let dueReviewCardsReady = 0;
  for (const kpId of dueKpIds) {
    const kpFlat = findKp(map, kpId);
    if (!kpFlat) continue;
    const fp = objectiveFingerprint({ id: kpFlat.kp.id, name: kpFlat.kp.name, type: String(kpFlat.kp.type) });
    if (readyRows.some((r) => r.kp_id === kpId && r.objective_fingerprint === fp)) dueReviewCardsReady++;
  }

  const jobCounts = await db.get<{ preparing: number }>(
    "SELECT COUNT(*) AS preparing FROM card_jobs WHERE path_id = ? AND status IN ('queued', 'writing')",
    pathId,
  );
  const failed = await db.all<{ job_id: string; kp_id: string; last_error: string | null; updated_at: number }>(
    "SELECT job_id, kp_id, last_error, updated_at FROM card_jobs WHERE path_id = ? AND status = 'failed' ORDER BY updated_at DESC LIMIT 5",
    pathId,
  );

  const openCards = await getOpenCards(db, pathId);

  return {
    path_id: pathId,
    due_review_kp_count: queue.items.length,
    due_review_cards_ready: dueReviewCardsReady,
    preparing_jobs: Number(jobCounts?.preparing ?? 0),
    failed_jobs: failed,
    cards,
    open_cards: openCards,
  };
}

export interface ProgressPayload {
  path_id: string;
  name: string;
  goal: string;
  revision: number;
  total_kps: number;
  acquired_kps: number;
  deferred_kps: number;
  due_review_count: number;
  open_card_count: number;
  modules: { module_id: string; name: string; order: number; total: number; acquired: number }[];
}

export async function getProgress(db: Db, pathId: string, now = Date.now() / 1000): Promise<ProgressPayload> {
  const path = await loadPath(db, pathId);
  const map = parsePathMap(path.map_json);
  const states = await db.all<{ kp_id: string; gate_passed: number; defer_note: string | null }>(
    "SELECT kp_id, gate_passed, defer_note FROM kp_state WHERE path_id = ?",
    pathId,
  );
  const byKp = new Map(states.map((s) => [s.kp_id, s]));
  const flat = flattenKps(map).filter((x) => !x.kp.archived);
  let acquired = 0;
  let deferred = 0;
  const moduleStats = new Map<string, { module_id: string; name: string; order: number; total: number; acquired: number }>();
  for (const { kp, module } of flat) {
    const st = byKp.get(kp.id);
    const passed = st?.gate_passed === 1;
    if (passed) acquired++;
    if (st?.defer_note) deferred++;
    const entry = moduleStats.get(module.id) ?? { module_id: module.id, name: module.name, order: module.order, total: 0, acquired: 0 };
    entry.total++;
    if (passed) entry.acquired++;
    moduleStats.set(module.id, entry);
  }
  const due = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM kp_retention r JOIN kp_state s ON s.path_id = r.path_id AND s.kp_id = r.kp_id
     WHERE r.path_id = ? AND s.gate_passed = 1 AND r.due_at <= ?`,
    pathId,
    now,
  );
  const open = await db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM interactions WHERE path_id = ? AND status IN ('open','answered') AND voided = 0",
    pathId,
  );
  return {
    path_id: pathId,
    name: path.name,
    goal: path.goal,
    revision: path.revision,
    total_kps: flat.length,
    acquired_kps: acquired,
    deferred_kps: deferred,
    due_review_count: Number(due?.n ?? 0),
    open_card_count: Number(open?.n ?? 0),
    modules: [...moduleStats.values()].sort((a, b) => a.order - b.order),
  };
}

export async function getOutlineMarkdown(db: Db, pathId: string): Promise<string> {
  const path = await loadPath(db, pathId);
  const map = parsePathMap(path.map_json);
  const states = await db.all<{ kp_id: string; gate_passed: number; defer_note: string | null }>(
    "SELECT kp_id, gate_passed, defer_note FROM kp_state WHERE path_id = ?",
    pathId,
  );
  const byKp = new Map(states.map((s) => [s.kp_id, s]));
  const lines: string[] = [`# ${path.name}`, "", `Goal: ${path.goal || "(none)"}`, ""];
  for (const module of [...map.modules].sort((a, b) => a.order - b.order)) {
    const kps = module.knowledge_points.filter((k) => !k.archived);
    const acquiredCount = kps.filter((k) => byKp.get(k.id)?.gate_passed === 1).length;
    lines.push(`## M${module.order + 1}: ${module.name} (${acquiredCount}/${kps.length} acquired)`);
    if (module.objective) lines.push(`_${module.objective}_`);
    lines.push("");
    for (const kp of kps) {
      const st = byKp.get(kp.id);
      const status = st?.gate_passed === 1 ? "acquired" : st?.defer_note ? "deferred" : st ? "learning" : "new";
      lines.push(`- [${status}] ${kp.name} (${String(kp.type)})`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
