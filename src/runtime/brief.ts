import type { Db } from "../db/database.js";
import { findKp, flattenKps, nextStudyStep, parsePathMap } from "../domain/policy.js";
import { objectiveFingerprint } from "../domain/fingerprint.js";
import { getOpenCards, reviewQueue } from "../domain/review.js";
import { settingsFromConfig } from "../domain/retention.js";
import type { Runtime } from "./state.js";
import type { PublicCard } from "../domain/question-spec.js";
import type { GradeReceipt } from "../domain/referee.js";

export interface BriefPayload {
  session: {
    path_id: string;
    course_name: string;
    kb_name: string;
    revision: number;
    session_id?: string;
    conversation_id?: string;
  };
  study_next: Awaited<ReturnType<typeof nextStudyStep>>;
  open_cards: PublicCard[];
  ungraded_saved_answers: { interaction_id: string }[];
  unreported_feedback: (GradeReceipt & { interaction_id: string })[];
  learner_prefs: Record<string, unknown>;
  deferrals: { kp_id: string; kp_name: string; note: string }[];
  review: {
    due_review_count: number;
    due_review_cards_ready: number;
    preparing_cards: number;
    top_due_reviews: {
      kp_id: string;
      objective: string;
      kp_type: string;
      due_at: number;
      retrievability: number;
      forgetting_risk: number;
      reason: string;
    }[];
  };
}

export async function getBrief(
  rt: Pick<Runtime, "config" | "db">,
  pathId: string,
  opts: { sessionId?: string; conversationId?: number | string; now?: number } = {},
): Promise<BriefPayload> {
  const db = rt.db;
  const now = opts.now ?? Date.now() / 1000;
  const path = await db.get<{
    path_id: string;
    name: string;
    kb_name: string | null;
    map_json: string;
    profile_json: string;
    revision: number;
  }>("SELECT path_id, name, kb_name, map_json, profile_json, revision FROM paths WHERE path_id = ?", pathId);
  if (!path) throw new Error(`Path not found: ${pathId}`);
  const map = parsePathMap(path.map_json);
  const retention = settingsFromConfig(rt.config.review);

  const study_next = await nextStudyStep(db, pathId, { now });
  const open_cards = await getOpenCards(db, pathId);

  const savedRows = await db.all<{ interaction_id: string }>(
    "SELECT interaction_id FROM interactions WHERE path_id = ? AND status = 'answered' AND voided = 0 ORDER BY created_at ASC",
    pathId,
  );
  const unreportedRows = await db.all<{ interaction_id: string; result_json: string | null }>(
    "SELECT interaction_id, result_json FROM interactions WHERE path_id = ? AND status = 'graded' AND reported_at IS NULL AND voided = 0 AND result_json IS NOT NULL ORDER BY updated_at ASC LIMIT 20",
    pathId,
  );
  const unreported_feedback: (GradeReceipt & { interaction_id: string })[] = [];
  for (const row of unreportedRows) {
    try {
      const receipt = JSON.parse(row.result_json!) as GradeReceipt;
      unreported_feedback.push({ ...receipt, interaction_id: row.interaction_id });
    } catch {
      // skip malformed historical receipt
    }
  }

  const deferralRows = await db.all<{ kp_id: string; defer_note: string }>(
    "SELECT kp_id, defer_note FROM kp_state WHERE path_id = ? AND defer_note IS NOT NULL AND trim(defer_note) != '' ORDER BY kp_id",
    pathId,
  );
  const deferrals = deferralRows.map((row) => ({
    kp_id: row.kp_id,
    kp_name: findKp(map, row.kp_id)?.kp.name ?? row.kp_id,
    note: row.defer_note,
  }));

  const queue = await reviewQueue(db, pathId, { dueOnly: true, limit: 100, now, retention });
  const dueKpIds = new Set(queue.items.map((i) => i.kp_id));
  const activeCards = await db.all<{ kp_id: string; objective_fingerprint: string }>(
    "SELECT DISTINCT kp_id, objective_fingerprint FROM review_cards WHERE path_id = ? AND status = 'active'",
    pathId,
  );
  let dueReady = 0;
  for (const kpId of dueKpIds) {
    const kpFlat = findKp(map, kpId);
    if (!kpFlat) continue;
    const fp = objectiveFingerprint({ id: kpFlat.kp.id, name: kpFlat.kp.name, type: String(kpFlat.kp.type) });
    if (activeCards.some((c) => c.kp_id === kpId && c.objective_fingerprint === fp)) dueReady++;
  }
  const preparing = await db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM card_jobs WHERE path_id = ? AND status IN ('queued', 'writing')",
    pathId,
  );

  let learner_prefs: Record<string, unknown> = {};
  try {
    learner_prefs = JSON.parse(path.profile_json || "{}") as Record<string, unknown>;
  } catch {
    learner_prefs = {};
  }

  return {
    session: {
      path_id: pathId,
      course_name: path.name,
      kb_name: path.kb_name ?? "",
      revision: path.revision,
      ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
      ...(opts.conversationId !== undefined ? { conversation_id: String(opts.conversationId) } : {}),
    },
    study_next,
    open_cards,
    ungraded_saved_answers: savedRows.map((r) => ({ interaction_id: r.interaction_id })),
    unreported_feedback,
    learner_prefs,
    deferrals,
    review: {
      due_review_count: queue.due_count,
      due_review_cards_ready: dueReady,
      preparing_cards: Number(preparing?.n ?? 0),
      top_due_reviews: queue.items.slice(0, 3).map((item) => ({
        kp_id: item.kp_id,
        objective: item.objective,
        kp_type: item.kp_type,
        due_at: item.due_at,
        retrievability: item.retrievability,
        forgetting_risk: item.forgetting_risk,
        reason: item.reason,
      })),
    },
  };
}

export interface PathSummary {
  path_id: string;
  name: string;
  goal: string;
  kb_name: string | null;
  status: string;
  progress: { acquired_kps: number; total_kps: number };
  due_review_count: number;
  open_card_count: number;
  last_active_at: number;
}

export async function listPaths(rt: Pick<Runtime, "config" | "db">, now = Date.now() / 1000): Promise<PathSummary[]> {
  const db = rt.db;
  const paths = await db.all<{
    path_id: string;
    name: string;
    goal: string;
    kb_name: string | null;
    status: string;
    map_json: string;
    updated_at: number;
  }>("SELECT path_id, name, goal, kb_name, status, map_json, updated_at FROM paths WHERE status = 'active' ORDER BY updated_at DESC");
  const out: PathSummary[] = [];
  for (const p of paths) {
    const map = parsePathMap(p.map_json);
    const total = flattenKps(map).filter((x) => !x.kp.archived).length;
    const acquiredRow = await db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM kp_state WHERE path_id = ? AND gate_passed = 1",
      p.path_id,
    );
    const dueRow = await db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM kp_retention r JOIN kp_state s ON s.path_id = r.path_id AND s.kp_id = r.kp_id
       WHERE r.path_id = ? AND s.gate_passed = 1 AND r.due_at <= ?`,
      p.path_id,
      now,
    );
    const openRow = await db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM interactions WHERE path_id = ? AND status IN ('open','answered') AND voided = 0",
      p.path_id,
    );
    const sessionRow = await db.get<{ last: number | null }>(
      "SELECT MAX(last_active_at) AS last FROM mastery_sessions WHERE path_id = ?",
      p.path_id,
    );
    out.push({
      path_id: p.path_id,
      name: p.name,
      goal: p.goal,
      kb_name: p.kb_name,
      status: p.status,
      progress: { acquired_kps: Number(acquiredRow?.n ?? 0), total_kps: total },
      due_review_count: Number(dueRow?.n ?? 0),
      open_card_count: Number(openRow?.n ?? 0),
      last_active_at: sessionRow?.last ?? p.updated_at,
    });
  }
  return out;
}
