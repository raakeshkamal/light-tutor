import { readFileSync } from "node:fs";
import {
  configure,
  defineExtension,
  defineTask,
  defineTool,
  type AnyTask,
  type ConversationId,
  type Extension,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { arr, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import type { Runtime } from "./state.js";
import { nowSeconds, resultText } from "./state.js";
import { ensureCourseConversation } from "./agent-config.js";
import { roleModelRef } from "./providers.js";
import { submitWithRoleFailover } from "./failover.js";
import { findKp, parsePathMap } from "../domain/policy.js";
import { objectiveFingerprint } from "../domain/fingerprint.js";
import { kbSearch } from "../kb/search.js";
import { normalizeQuestionArgs, type FlatQuestionArgs, type QuestionSpec } from "../domain/question-spec.js";
import { getAppliedToolCall, putAppliedToolCall } from "../db/database.js";
import {
  getCardJob,
  markCardJobDone,
  markCardJobFailed,
  markCardJobWriting,
  recordCardJobAttemptFailure,
  type CardJobRow,
  type RequestedCounts,
} from "../domain/card-jobs.js";

const MAX_KB_LOOKUPS = 3;
const MAX_TOOL_ROUNDS = 8;

export interface CardWriterContextPack {
  job_id: string;
  path_id: string;
  kp_id: string;
  kp_name: string;
  kp_type: string;
  objective: string;
  kb_name: string | null;
  requested_counts: RequestedCounts;
  existing_stems: string[];
  misconceptions: string[];
}

type CardWriteState =
  | { phase: "load" }
  | { phase: "generate"; contextPack: CardWriterContextPack }
  | { phase: "commit"; contextPack: CardWriterContextPack; specs: QuestionSpec[] };

export interface CardWriteResult {
  status: "done" | "failed" | "cancelled" | "stale_objective";
  inserted?: number;
}

function contextKey(conversationId: ConversationId | number): string {
  return `card-writer-child:${conversationId}`;
}

async function readPinnedContext(rt: Runtime, conversationId: number): Promise<CardWriterContextPack | undefined> {
  const row = await rt.db.get<{ result_json: string }>(
    "SELECT result_json FROM applied_tool_calls WHERE tool_task_id = ?",
    contextKey(conversationId),
  );
  if (!row) return undefined;
  try {
    return JSON.parse(row.result_json) as CardWriterContextPack;
  } catch {
    return undefined;
  }
}

function normalizeStem(prompt: string): string {
  return prompt.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 120);
}

export async function stagedCardDrafts(rt: Pick<Runtime, "db">, jobId: string): Promise<QuestionSpec[] | undefined> {
  const payload = await getAppliedToolCall<{ saved: boolean; specs: QuestionSpec[] }>(rt.db, `card-drafts:${jobId}`);
  return payload?.specs;
}

/** One-time insert of a background card-writer task's context mapping (safe on crash reruns). */
async function putPinnedContext(rt: Runtime, conversationId: number, pack: CardWriterContextPack): Promise<void> {
  await rt.db.run(
    "INSERT OR IGNORE INTO applied_tool_calls (tool_task_id, tool_name, result_json, created_at) VALUES (?, 'card-writer-child-map', ?, ?)",
    contextKey(conversationId),
    JSON.stringify(pack),
    nowSeconds(),
  );
}

export function buildCardWriter(rt: Runtime): {
  task: AnyTask;
  tools: ToolRegistration[];
  extension: Extension;
} {
  const kbSearchTool = defineTool({
    name: "kb_search",
    description: "Search the course knowledge base for source-grounded passages (file and page locators included). Hard-capped at 3 lookups per job.",
    parameters: obj({ query: str(), top_k: opt(num()) }),
    replay: "safe",
    execute: async (args, api) => {
      const pinned = await readPinnedContext(rt, api.conversationId);
      if (!pinned) return resultText({ error: "No card-writer job is pinned to this conversation." }, true);
      const key = `cw-kb:${api.conversationId}:${api.taskId}`;
      const existing = await getAppliedToolCall<unknown>(rt.db, key);
      if (existing) return resultText(existing);
      const used = await rt.db.all<{ tool_task_id: string }>(
        "SELECT tool_task_id FROM applied_tool_calls WHERE tool_task_id LIKE ?",
        `cw-kb:${api.conversationId}:%`,
      );
      if (used.length >= MAX_KB_LOOKUPS) {
        return resultText({ error: `KB lookup cap reached (${MAX_KB_LOOKUPS}). Work from the passages you already have.` }, true);
      }
      if (!pinned.kb_name) return resultText({ error: "This course has no knowledge base attached." }, true);
      const res = await kbSearch(rt.db, rt.config, pinned.kb_name, args.query, {
        top_k: Math.max(1, Math.min(10, Math.floor(args.top_k ?? 5))),
      });
      const packed = {
        kb_name: pinned.kb_name,
        error: res.error,
        results: res.results.map((r) => ({
          text: r.text,
          file_name: r.file_name,
          page_index: r.page_index,
          page_label: r.page_label,
          score: r.score,
        })),
      };
      await putAppliedToolCall(rt.db, key, "cw_kb_search", packed);
      return resultText(packed);
    },
  });

  const submitDraftsTool = defineTool({
    name: "submit_card_drafts",
    description: "Submit the complete batch of review-card drafts for this objective. Counts of choice and qualitative drafts must exactly match the requested counts; every draft is validated.",
    parameters: obj({
      drafts: arr(
        obj({
          format: oneOf(["choice", "qualitative"]),
          prompt: str(),
          options: opt(arr(str())),
          expected: opt(str()),
          expected_option_id: opt(str()),
          expected_answer: opt(str()),
          reference_answer: opt(str()),
          key_points: opt(arr(str())),
          accepted_terms: opt(arr(str())),
          explanation: opt(str()),
          difficulty: opt(oneOf(["easy", "medium", "hard"])),
          code_task: opt(oneOf(["select_program", "predict_output", "debug_code"])),
        }),
      ),
    }),
    replay: "safe",
    execute: async (args, api) => {
      const pinned = await readPinnedContext(rt, api.conversationId);
      if (!pinned) return resultText({ ok: false, errors: ["No card-writer job is pinned to this conversation."] }, true);
      const drafts = (args as { drafts?: unknown[] }).drafts ?? [];
      if (!Array.isArray(drafts) || drafts.length === 0) return resultText({ ok: false, errors: ["drafts must be a non-empty array"] });

      const errors: string[] = [];
      const specs: QuestionSpec[] = [];
      const seenStems = new Set(pinned.existing_stems.map(normalizeStem));
      for (let i = 0; i < drafts.length; i++) {
        const draft = drafts[i] as Record<string, unknown>;
        const normalized = normalizeQuestionArgs(draft as FlatQuestionArgs);
        if (!normalized.ok) {
          errors.push(`draft[${i}]: ${normalized.errors.join("; ")}`);
          continue;
        }
        const stem = normalizeStem(normalized.spec.prompt);
        if (seenStems.has(stem)) {
          errors.push(`draft[${i}]: duplicate prompt stem (same as an existing card or another draft in this batch)`);
          continue;
        }
        seenStems.add(stem);
        specs.push(normalized.spec);
      }
      const counts: RequestedCounts = {
        choice: specs.filter((s) => s.format === "choice").length,
        qualitative: specs.filter((s) => s.format === "qualitative").length,
      };
      if (counts.choice !== pinned.requested_counts.choice || counts.qualitative !== pinned.requested_counts.qualitative) {
        errors.push(
          `format counts mismatch: requested ${JSON.stringify(pinned.requested_counts)}, received ${JSON.stringify(counts)} — submit exactly the requested mix`,
        );
      }
      if (errors.length > 0 || specs.length !== drafts.length) {
        return resultText({ ok: false, errors });
      }

      // Stage once per job; duplicate calls never duplicate rows.
      const staged = await rt.db.transaction(async (tx) => {
        const row = await tx.get<{ result_json: string }>(
          "SELECT result_json FROM applied_tool_calls WHERE tool_task_id = ?",
          `card-drafts:${pinned.job_id}`,
        );
        if (row) return { replayed: true };
        const payload = { saved: true, count: specs.length, specs };
        await tx.run(
          "INSERT INTO applied_tool_calls (tool_task_id, tool_name, result_json, created_at) VALUES (?, 'card-drafts', ?, ?)",
          `card-drafts:${pinned.job_id}`,
          JSON.stringify(payload),
          nowSeconds(),
        );
        return { replayed: false };
      });
      return resultText({ ok: true, saved: true, count: specs.length, replayed: staged.replayed });
    },
  });

  const tools: ToolRegistration[] = [kbSearchTool, submitDraftsTool];
  const extension: Extension = defineExtension({
    name: "card-writer",
    tools,
    hooks: [],
  });
  rt.cardWriterTools = tools;
  rt.cardWriterExtension = extension;

  const task = defineTask<{ job_id: string }, CardWriteState, CardWriteResult>(
    {
      name: "review.card.write",
      version: 1,
      initial: () => ({ phase: "load" }),
      phases: {
        load: async (task, runtime, context) => {
          const job = await getCardJob(rt.db, task.input.job_id);
          if (!job || job.status === "cancelled" || job.status === "failed" || job.status === "done") {
            await runtime.commit(
              () => ({ status: "terminal", outcome: { status: "completed", result: { status: job?.status === "cancelled" ? "cancelled" : "done" } as CardWriteResult } }),
              context,
            );
            return;
          }
          await rt.db.run("UPDATE card_jobs SET status = 'writing', updated_at = ? WHERE job_id = ? AND status IN ('queued','writing')", nowSeconds(), job.job_id);
          const path = await rt.db.get<{ map_json: string; kb_name: string | null }>(
            "SELECT map_json, kb_name FROM paths WHERE path_id = ?",
            job.path_id,
          );
          const map = parsePathMap(path!.map_json);
          const kpFlat = findKp(map, job.kp_id);
          if (!path || !kpFlat) {
            await rt.db.transaction(async (tx) => markCardJobFailed(tx, job.job_id, "Objective or path missing at load phase"));
            await runtime.commit(
              () => ({ status: "terminal", outcome: { status: "completed", result: { status: "failed" } as CardWriteResult } }),
              context,
            );
            return;
          }
          const existingCards = await rt.db.all<{ question_json: string }>(
            "SELECT question_json FROM review_cards WHERE path_id = ? AND kp_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 30",
            job.path_id,
            job.kp_id,
          );
          const existing_stems: string[] = [];
          for (const c of existingCards) {
            try {
              const parsed = JSON.parse(c.question_json) as { spec?: { prompt?: string }; prompt?: string };
              const prompt = parsed.spec?.prompt ?? parsed.prompt;
              if (prompt) existing_stems.push(prompt);
            } catch {
              // ignore
            }
          }
          const evRows = await rt.db.all<{ feedback: string | null }>(
            "SELECT feedback FROM evidence WHERE path_id = ? AND kp_id = ? AND voided = 0 AND result != 'correct' AND feedback IS NOT NULL ORDER BY created_at DESC LIMIT 5",
            job.path_id,
            job.kp_id,
          );
          let requested_counts: RequestedCounts = { choice: 1, qualitative: 1 };
          try {
            requested_counts = JSON.parse(job.requested_counts_json) as RequestedCounts;
          } catch {
            // keep fallback
          }
          const contextPack: CardWriterContextPack = {
            job_id: job.job_id,
            path_id: job.path_id,
            kp_id: job.kp_id,
            kp_name: kpFlat.kp.name,
            kp_type: String(kpFlat.kp.type),
            objective: kpFlat.kp.name,
            kb_name: path.kb_name,
            requested_counts,
            existing_stems,
            misconceptions: evRows.map((r) => String(r.feedback).slice(0, 300)),
          };
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "generate", contextPack } }), context);
        },

        generate: async (task, runtime, context) => {
          const contextPack = task.state.checkpoint.contextPack;
          const job = await getCardJob(rt.db, contextPack.job_id);
          if (!job || job.status === "cancelled" || job.status === "failed" || job.status === "done") {
            await runtime.commit(
              () => ({ status: "terminal", outcome: { status: "completed", result: { status: "cancelled" } as CardWriteResult } }),
              context,
            );
            return;
          }
          await markCardJobWritingInDb(rt, job.job_id);

          // Create or reuse the card-writer child conversation owned by this task.
          let childId = 0 as ConversationId;
          const childChange = {
            model: roleModelRef(rt.config.models.card_writer),
            thinkingLevel: rt.config.models.card_writer.thinking as never,
            instructions: readFileSync(rt.config.resolved.paths.promptCardWriter, "utf8"),
            extensions: [rt.cardWriterExtension],
            tools: rt.cardWriterTools,
            modelTools: rt.cardWriterTools,
            maxTurns: MAX_TOOL_ROUNDS,
          };
          await runtime.commit(async (tx) => {
            const existing = (await tx.scanConversations({ ownerTaskId: runtime.taskId }, 1)).items[0];
            if (existing) {
              childId = existing.id;
              return undefined;
            }
            const created = await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } });
            await configure(tx, created.id, childChange);
            childId = created.id;
            return undefined;
          }, context);
          await putPinnedContext(rt, childId, contextPack);

          const child = await runtime.conversation(childId, context);
          if (!child) {
            await failJob(rt, job.job_id, "Card-writer child conversation unavailable");
            await runtime.commit(
              () => ({ status: "terminal", outcome: { status: "completed", result: { status: "failed" } as CardWriteResult } }),
              context,
            );
            return;
          }

          const attempt = job.attempts + 1;
          const promptInput = [
            `Write the requested review cards for this objective.`,
            `job_id: ${contextPack.job_id}`,
            `objective: ${contextPack.objective} (${contextPack.kp_type})`,
            `requested_counts: ${JSON.stringify(contextPack.requested_counts)}`,
            contextPack.kb_name ? `kb_name: ${contextPack.kb_name} (use kb_search to ground every card in the source)` : "No knowledge base attached — write from the objective itself.",
            contextPack.existing_stems.length ? `Avoid these existing stems:\n- ${contextPack.existing_stems.join("\n- ")}` : "",
            contextPack.misconceptions.length ? `Known misconceptions to target:\n- ${contextPack.misconceptions.join("\n- ")}` : "",
            `Call submit_card_drafts once with the complete batch of exactly ${contextPack.requested_counts.choice} choice and ${contextPack.requested_counts.qualitative} qualitative cards.`,
          ]
            .filter(Boolean)
            .join("\n");

          let settledStatus = "done";
          try {
            const fullChild = await rt.harness.conversation(childId, rt.context);
            if (fullChild) {
              // Same whole-run failover seam as the Tutor: retry once on models.card_writer.fallback for provider model_error.
              const run = await submitWithRoleFailover({
                conversation: fullChild,
                role: rt.config.models.card_writer,
                content: promptInput,
                requestId: `card-writer:${runtime.taskId}:${attempt}`,
                context: rt.context,
              });
              settledStatus = run.settled.status;
            } else {
              const submission = await child.submit(
                { type: "input", content: promptInput, requestId: `card-writer:${runtime.taskId}:${attempt}` },
                context,
              );
              const settled = await submission.wait(context);
              settledStatus = settled.status;
            }
            if (settledStatus !== "done") {
              await rt.db.transaction(async (tx) =>
                markCardJobWriting(tx, job.job_id).then(() => undefined),
              );
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await recordAttempt(rt, job.job_id, message);
            const updated = await getCardJob(rt.db, job.job_id);
            if ((updated?.attempts ?? 0) >= rt.config.review.pool.max_attempts) {
              await failJob(rt, job.job_id, message);
              await runtime.commit(
                () => ({ status: "terminal", outcome: { status: "completed", result: { status: "failed" } as CardWriteResult } }),
                context,
              );
              await dispatchCardJobs(rt, contextPack.path_id).catch(() => {});
            } else {
              const delay = Math.min(900, rt.config.review.pool.retry_base_seconds * 2 ** Math.max(0, (updated?.attempts ?? 1) - 1));
              await runtime.commit(
                () => ({ status: "sleeping", until: Date.now() + delay * 1000, checkpoint: { phase: "generate", contextPack } }),
                context,
              );
            }
            return;
          }

          const specs = await stagedCardDrafts(rt, job.job_id);
          if (specs && specs.length > 0) {
            await runtime.commit(
              () => ({ status: "running", checkpoint: { phase: "commit", contextPack, specs } }),
              context,
            );
            return;
          }

          // No valid drafts staged → backoff retry or fail after max attempts.
          await recordAttempt(rt, job.job_id, `child run settled ${settledStatus} without valid drafts`);
          const updated = await getCardJob(rt.db, job.job_id);
          if ((updated?.attempts ?? 0) >= rt.config.review.pool.max_attempts) {
            await failJob(rt, job.job_id, "Card writer produced no valid drafts after max attempts");
            await runtime.commit(
              () => ({ status: "terminal", outcome: { status: "completed", result: { status: "failed" } as CardWriteResult } }),
              context,
            );
            await dispatchCardJobs(rt, contextPack.path_id).catch(() => {});
          } else {
            const delay = Math.min(900, rt.config.review.pool.retry_base_seconds * 2 ** Math.max(0, (updated?.attempts ?? 1) - 1));
            await runtime.commit(
              () => ({ status: "sleeping", until: Date.now() + delay * 1000, checkpoint: { phase: "generate", contextPack } }),
              context,
            );
          }
        },

        commit: async (task, runtime, context) => {
          const { specs, contextPack } = task.state.checkpoint;
          const result = await commitCardDraftBatch(rt, contextPack, specs);
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result } }),
            context,
          );
          await dispatchCardJobs(rt, contextPack.path_id).catch(() => {});
        },
      },
      abort: async (_task, runtime, context) => {
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
      },
    },
  ) as unknown as AnyTask;

  return { task, tools, extension };
}

async function markCardJobWritingInDb(rt: Runtime, jobId: string): Promise<void> {
  await rt.db.transaction(async (tx) => {
    await markCardJobWriting(tx, jobId);
  });
}

async function recordAttempt(rt: Runtime, jobId: string, error: string): Promise<void> {
  await rt.db.transaction(async (tx) => {
    await markCardJobWriting(tx, jobId);
    await recordCardJobAttemptFailure(tx, jobId, error);
  });
}

async function failJob(rt: Runtime, jobId: string, error: string): Promise<void> {
  await rt.db.transaction(async (tx) => {
    await markCardJobFailed(tx, jobId, error);
  });
}

/** Single transaction: job still valid → fingerprint current → deterministic card inserts → job done → idempotency marker. */
export async function commitCardDraftBatch(
  rt: Pick<Runtime, "db" | "config">,
  contextPack: CardWriterContextPack,
  specs: QuestionSpec[],
): Promise<CardWriteResult> {
  const now = nowSeconds();
  return rt.db.transaction(async (tx: SqliteExecutor) => {
    const marker = await tx.get<{ result_json: string }>(
      "SELECT result_json FROM applied_tool_calls WHERE tool_task_id = ?",
      `card-batch-committed:${contextPack.job_id}`,
    );
    if (marker) return JSON.parse(marker.result_json) as CardWriteResult;

    const job = await tx.get<CardJobRow>("SELECT * FROM card_jobs WHERE job_id = ?", contextPack.job_id);
    if (!job || job.status === "cancelled") {
      await markCardJobDone(tx, contextPack.job_id, now).catch(() => {});
      return { status: "cancelled", inserted: 0 };
    }
    const path = await tx.get<{ map_json: string }>("SELECT map_json FROM paths WHERE path_id = ?", job.path_id);
    const map = path ? parsePathMap(path.map_json) : undefined;
    const kpFlat = map ? findKp(map, job.kp_id) : undefined;
    const currentFp = kpFlat ? objectiveFingerprint({ id: kpFlat.kp.id, name: kpFlat.kp.name, type: String(kpFlat.kp.type) }) : null;
    if (!currentFp || currentFp !== job.objective_fingerprint) {
      await tx.run("UPDATE card_jobs SET status = 'done', last_error = 'stale_objective', updated_at = ? WHERE job_id = ?", now, job.job_id);
      await tx.run(
        "INSERT OR IGNORE INTO applied_tool_calls (tool_task_id, tool_name, result_json, created_at) VALUES (?, 'card-batch-committed', ?, ?)",
        `card-batch-committed:${contextPack.job_id}`,
        JSON.stringify({ status: "stale_objective", inserted: 0 }),
        now,
      );
      return { status: "stale_objective", inserted: 0 };
    }
    const allStems = await tx.all<{ question_json: string }>(
      "SELECT question_json FROM review_cards WHERE path_id = ? AND kp_id = ? AND status = 'active'",
      job.path_id,
      job.kp_id,
    );
    const stems = new Set<string>();
    for (const row of allStems) {
      try {
        const parsed = JSON.parse(row.question_json) as { spec?: { prompt?: string }; prompt?: string };
        const prompt = parsed.spec?.prompt ?? parsed.prompt;
        if (prompt) stems.add(normalizeStem(prompt));
      } catch {
        // ignore
      }
    }
    let inserted = 0;
    const cardIds: string[] = [];
    for (let index = 0; index < specs.length; index++) {
      const spec = specs[index]!;
      if (stems.has(normalizeStem(spec.prompt))) continue;
      stems.add(normalizeStem(spec.prompt));
      const cardId = deterministicCardId(job.job_id, index);
      const changes = await tx.runCounted(
        `INSERT OR IGNORE INTO review_cards
          (card_id, path_id, kp_id, format, question_json, objective_fingerprint, difficulty, status, times_shown, last_shown_at, last_result, last_interaction_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 0, NULL, NULL, NULL, ?)`,
        cardId,
        job.path_id,
        job.kp_id,
        spec.format,
        JSON.stringify(spec),
        currentFp,
        spec.difficulty ?? "medium",
        now,
      );
      if (changes === 1) {
        inserted++;
        cardIds.push(cardId);
      }
    }
    await markCardJobDone(tx, job.job_id, now);
    const result: CardWriteResult = { status: "done", inserted };
    await tx.run(
      "INSERT OR IGNORE INTO applied_tool_calls (tool_task_id, tool_name, result_json, created_at) VALUES (?, 'card-batch-committed', ?, ?)",
      `card-batch-committed:${contextPack.job_id}`,
      JSON.stringify(result),
      now,
    );
    return result;
  });
}

function deterministicCardId(jobId: string, index: number): string {
  // sha256(job_id:index) — deterministic ids make batch commit idempotent twice over.
  return require_hash(`${jobId}:${index}`);
}

import { createHash } from "node:crypto";
function require_hash(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Dispatches queued card_jobs rows to durable background `review.card.write` tasks
 * (bounded by review.pool.max_parallel_jobs). Safe to call anytime; no polling loop.
 */
export async function dispatchCardJobs(rt: Runtime, pathId?: string): Promise<{ dispatched: number }> {
  const pool = rt.config.review.pool;
  const activeWithTask = await rt.db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM card_jobs WHERE status IN ('queued','writing') AND pi_task_id IS NOT NULL",
  );
  let slots = Math.max(0, pool.max_parallel_jobs - Number(activeWithTask?.n ?? 0));
  if (slots <= 0) return { dispatched: 0 };
  const queued = await rt.db.all<CardJobRow>(
    pathId
      ? "SELECT * FROM card_jobs WHERE status = 'queued' AND pi_task_id IS NULL AND path_id = ? ORDER BY created_at ASC LIMIT ?"
      : "SELECT * FROM card_jobs WHERE status = 'queued' AND pi_task_id IS NULL ORDER BY created_at ASC LIMIT ?",
    ...(pathId ? [pathId, slots] : [slots]),
  );
  let dispatched = 0;
  const writeTask = cardWriteTaskRef;
  if (!writeTask) return { dispatched: 0 };
  for (const job of queued) {
    if (slots <= 0) break;
    try {
      const anchor = await ensureCourseConversation(rt, job.path_id);
      const taskId = await rt.harness.commit(async (tx) => {
        return (await tx.createTask(writeTask as never, { job_id: job.job_id } as never, {
          ownership: { kind: "conversation" },
          conversationId: anchor.id,
          background: true,
        })) as unknown as number;
      }, rt.context);
      await rt.db.run("UPDATE card_jobs SET pi_task_id = ?, updated_at = ? WHERE job_id = ?", String(taskId), nowSeconds(), job.job_id);
      dispatched++;
      slots--;
    } catch (error) {
      await rt.db.run(
        "UPDATE card_jobs SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE job_id = ?",
        `dispatch failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
        nowSeconds(),
        job.job_id,
      );
    }
  }
  return { dispatched };
}

let cardWriteTaskRef: AnyTask | undefined;

/** Called once by openRuntime after buildCardWriter to register the task reference for dispatch. */
export function setCardWriteTask(task: AnyTask): void {
  cardWriteTaskRef = task;
}
