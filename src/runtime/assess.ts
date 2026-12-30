import { readFileSync } from "node:fs";
import {
  configure,
  defineExtension,
  defineTask,
  defineTool,
  type AgentChange,
  type AnyTask,
  type ConversationId,
  type Extension,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { arr, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Runtime } from "./state.js";
import { nowSeconds, refereeDeps, resultText } from "./state.js";
import { roleModelRef } from "./providers.js";
import { submitWithRoleFailover } from "./failover.js";
import { ensurePresentation, parseStoredQuestion } from "../domain/question-spec.js";
import { findKp, parsePathMap } from "../domain/policy.js";
import { applyVerdict, getReceipt, type InteractionRow, type Verdict } from "../domain/referee.js";
import { getAppliedToolCall, putAppliedToolCall } from "../db/database.js";
import { kbSearch } from "../kb/search.js";

interface AssessPinned {
  answer_id: string;
  path_id: string;
  parent_task_id: string;
}

function mapKey(conversationId: number): string {
  return `assess-child:${conversationId}`;
}

export async function setAssessPinned(rt: Runtime, conversationId: number, pinned: AssessPinned): Promise<void> {
  await rt.db.run(
    "INSERT OR IGNORE INTO applied_tool_calls (tool_task_id, tool_name, result_json, created_at) VALUES (?, 'assess-child-map', ?, ?)",
    mapKey(conversationId),
    JSON.stringify(pinned),
    nowSeconds(),
  );
}

async function readAssessPinned(rt: Runtime, conversationId: number): Promise<AssessPinned | undefined> {
  const row = await rt.db.get<{ result_json: string }>(
    "SELECT result_json FROM applied_tool_calls WHERE tool_task_id = ?",
    mapKey(conversationId),
  );
  if (!row) return undefined;
  try {
    return JSON.parse(row.result_json) as AssessPinned;
  } catch {
    return undefined;
  }
}

async function buildAssessmentPacket(rt: Runtime, answerId: string): Promise<Record<string, unknown>> {
  const interaction = await rt.db.get<InteractionRow>(
    "SELECT * FROM interactions WHERE interaction_id = ?",
    answerId,
  );
  if (!interaction) throw new Error(`Answer ${answerId} not found.`);
  const stored = parseStoredQuestion(interaction.question_json);
  const spec = stored.spec;
  const path = await rt.db.get<{ map_json: string; kb_name: string | null; name: string }>(
    "SELECT map_json, kb_name, name FROM paths WHERE path_id = ?",
    interaction.path_id,
  );
  const map = parsePathMap(path!.map_json);
  const kpFlat = findKp(map, interaction.kp_id);
  const maxChars = rt.config.tutor.assess_subagent.max_input_chars;
  const clip = (value: string) => (value.length > maxChars ? value.slice(0, maxChars) : value);
  const kbNames = path?.kb_name ? [path.kb_name] : [];
  const common = {
    answer_id: interaction.interaction_id,
    question_id: interaction.interaction_id,
    learner_answer: clip(interaction.user_answer ?? ""),
    objective: kpFlat?.kp.name ?? interaction.kp_id,
    kp_type: String(kpFlat?.kp.type ?? ""),
    course_name: path?.name ?? "",
    knowledge_bases: kbNames,
  };
  if (spec.format === "qualitative") {
    return {
      ...common,
      format: "qualitative",
      prompt: spec.prompt,
      key_points: spec.key_points,
      reference_answer: clip(spec.reference_answer),
      frozen_reference: spec.frozen_reference,
      accepted_terms: spec.accepted_terms,
      source_refs: [],
    };
  }
  // choice (choice_grading = assess)
  const { displayOptions } = ensurePresentation(stored, interaction.interaction_id);
  const expected = spec.options.find((o) => o.option_id === spec.expected_option_id);
  const expectedDisplay = displayOptions.find((d) => d.option_id === spec.expected_option_id);
  return {
    ...common,
    format: "choice",
    prompt: spec.prompt,
    options: displayOptions.map((d) => ({ label: d.label, body: d.body })),
    expected_option_id: spec.expected_option_id,
    expected_option_label: expectedDisplay?.label ?? "",
    expected_option_body: expected?.body ?? "",
    explanation: spec.explanation,
  };
}

export function buildAssess(rt: Runtime): {
  tools: ToolRegistration[];
  extension: Extension;
  task: AnyTask;
} {
  const getPacketTool = defineTool({
    name: "get_assessment_packet",
    description: "Read the locked assessment packet for the answer this subagent was spawned to grade. Only your own answer_id is accepted.",
    parameters: obj({ answer_id: str() }),
    replay: "safe",
    execute: async (args, api) => {
      const pinned = await readAssessPinned(rt, api.conversationId);
      if (!pinned) return resultText({ error: "No assessment is pinned to this conversation." }, true);
      if (args.answer_id !== pinned.answer_id) {
        return resultText({ error: `Refused: this subagent grades answer_id "${pinned.answer_id}" only.` }, true);
      }
      const packet = await buildAssessmentPacket(rt, pinned.answer_id);
      return resultText(packet);
    },
  });

  const kbSearchTool = defineTool({
    name: "kb_search",
    description: "Search the course knowledge base for a passage to check a factual claim. Hard-capped by config; only the attached course KB is allowed.",
    parameters: obj({ query: str(), top_k: opt(num()) }),
    replay: "safe",
    execute: async (args, api) => {
      const pinned = await readAssessPinned(rt, api.conversationId);
      if (!pinned) return resultText({ error: "No assessment is pinned to this conversation." }, true);
      const key = `assess-kb:${api.conversationId}:${api.taskId}`;
      const existing = await getAppliedToolCall<unknown>(rt.db, key);
      if (existing) return resultText(existing);
      const max = rt.config.assessment.qualitative_max_kb_lookups;
      const used = await rt.db.all<{ tool_task_id: string }>(
        "SELECT tool_task_id FROM applied_tool_calls WHERE tool_task_id LIKE ?",
        `assess-kb:${api.conversationId}:%`,
      );
      if (used.length >= max) {
        return resultText({ error: `KB lookup cap reached (${max}). Grade from the packet and your own knowledge; mention the missing source only if relevant.` }, true);
      }
      const interaction = await rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", pinned.answer_id);
      const path = interaction
        ? await rt.db.get<{ kb_name: string | null }>("SELECT kb_name FROM paths WHERE path_id = ?", interaction.path_id)
        : undefined;
      const kbName = path?.kb_name;
      if (!kbName) return resultText({ error: "This course has no knowledge base attached." }, true);
      const res = await kbSearch(rt.db, rt.config, kbName, args.query, {
        top_k: Math.max(1, Math.min(6, Math.floor(args.top_k ?? 4))),
      });
      const packed = {
        kb_name: kbName,
        error: res.error,
        results: res.results.map((r) => ({
          text: r.text.slice(0, 2500),
          file_name: r.file_name,
          page_index: r.page_index,
          page_label: r.page_label,
        })),
      };
      await putAppliedToolCall(rt.db, key, "assess_kb_search", packed);
      return resultText(packed);
    },
  });

  const submitVerdictTool = defineTool({
    name: "submit_verdict",
    description: "Save the grading verdict for the pinned answer. Only this tool commits a grade; never claim a grade was saved without its receipt.",
    parameters: obj({
      result: oneOf(["correct", "partial", "incorrect", "ungraded"]),
      feedback: str(),
      reference_answer: str(),
      confidence: num(),
      key_point_notes: opt(arr(str())),
      clarification_prompt: opt(str()),
    }),
    replay: "safe",
    execute: async (args, api) => {
      const pinned = await readAssessPinned(rt, api.conversationId);
      if (!pinned) return resultText({ error: "No assessment is pinned to this conversation." }, true);
      const verdict: Verdict = {
        result: args.result as Verdict["result"],
        feedback: args.feedback,
        reference_answer: args.reference_answer,
        confidence: args.confidence,
        key_point_notes: args.key_point_notes ?? [],
        clarification_prompt: args.clarification_prompt ?? "",
      };
      try {
        const outcome = await applyVerdict(rt.db, refereeDeps(rt.config), {
          interactionId: pinned.answer_id,
          verdict,
          markReported: false,
          now: nowSeconds(),
        });
        return resultText({ ok: true, saved: outcome.status !== "ungraded", outcome });
      } catch (error) {
        return resultText({ ok: false, error: error instanceof Error ? error.message : String(error) }, true);
      }
    },
  });

  const tools: ToolRegistration[] = [getPacketTool, kbSearchTool, submitVerdictTool];
  const extension: Extension = defineExtension({ name: "assess", tools, hooks: [] });
  rt.assessTools = tools;
  rt.assessExtension = extension;

  const task = defineTask<{ answer_id: string }, { phase: "run" }, { status: string }>(
    {
      name: "assess.answer",
      version: 1,
      initial: () => ({ phase: "run" }),
      phases: {
        run: async (task, runtime, context) => {
          let result: { status: string } = { status: "not_graded" };
          try {
            const outcome = await runAssessProcess(rt, runtime.taskId as unknown as number, task.input.answer_id);
            result = { status: outcome.status };
          } catch (error) {
            result = { status: `error: ${error instanceof Error ? error.message : String(error)}` };
          }
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result } }),
            context,
          );
        },
      },
      abort: async (_task, runtime, context) => {
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
      },
    },
  ) as unknown as AnyTask;

  return { tools, extension, task };
}

export interface AssessProcessResult {
  status: "graded" | "ungraded" | "not_graded";
  receipt?: unknown;
  draft?: unknown;
  message?: string;
  settled_status?: string;
}

/**
 * Runs the blind Assess subagent for one saved answer: durable owned child conversation
 * (fresh transcript, assess.md, 3 tools, maxTurns), fixed requestId across crash reruns.
 * Authoritative result is always read from SQLite, never parsed from child prose.
 */
export async function runAssessProcess(rt: Runtime, ownerTaskId: number, answerId: string): Promise<AssessProcessResult> {
  const interaction = await rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", answerId);
  if (!interaction) throw new Error(`Answer ${answerId} not found.`);
  if (interaction.status === "graded") {
    const receipt = await getReceipt(rt.db, answerId);
    if (receipt) return { status: "graded", receipt };
  }
  if (interaction.status === "abandoned" || interaction.voided) throw new Error("Interaction is not open for grading.");
  const userAnswer = (interaction.user_answer ?? "").trim();
  if (!userAnswer) throw new Error("Learner has not answered yet; nothing to assess.");

  const cfg = rt.config;
  let childId = 0 as ConversationId;
  const childChange: AgentChange = {
    model: roleModelRef(cfg.models.assess),
    thinkingLevel: cfg.models.assess.thinking as AgentChange["thinkingLevel"],
    instructions: readFileSync(cfg.resolved.paths.promptAssess, "utf8"),
    extensions: [rt.assessExtension],
    tools: rt.assessTools,
    modelTools: rt.assessTools,
    maxTurns: cfg.tutor.assess_subagent.max_tool_rounds,
  };
  await rt.harness.commit(async (tx) => {
    const existing = (await tx.scanConversations({ ownerTaskId: ownerTaskId as never }, 1)).items[0];
    if (existing) {
      childId = existing.id;
      return;
    }
    const created = await tx.createConversation({ ownership: { kind: "task", taskId: ownerTaskId as never } });
    await configure(tx, created.id, childChange);
    childId = created.id;
  }, rt.context);

  const existingPin = await readAssessPinned(rt, childId);
  if (existingPin && existingPin.answer_id !== answerId) {
    throw new Error(`Assess child conversation ${childId} is pinned to a different answer (${existingPin.answer_id}).`);
  }
  if (!existingPin) {
    await setAssessPinned(rt, childId, { answer_id: answerId, path_id: interaction.path_id, parent_task_id: String(ownerTaskId) });
  }

  const conversation = await rt.harness.conversation(childId, rt.context);
  if (!conversation) throw new Error("Assess child conversation is missing.");
  const maxLookups = cfg.assessment.qualitative_max_kb_lookups;
  const content =
    `Grade answer_id="${answerId}". ` +
    `Call get_assessment_packet first, optionally kb_search (at most ${maxLookups} lookups) if a factual claim needs checking, ` +
    `then call submit_verdict with your verdict. Do not reply with a verdict in prose; only submit_verdict saves a grade.`;
  const settled = await submitWithRoleFailover({
    conversation,
    role: cfg.models.assess,
    content,
    requestId: `assess:${ownerTaskId}`,
    context: rt.context,
  });

  const receipt = await getReceipt(rt.db, answerId);
  if (receipt) return { status: "graded", receipt };
  const fresh = await rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", answerId);
  if (fresh && fresh.status !== "graded" && fresh.result_json) {
    try {
      const parsed = JSON.parse(fresh.result_json) as { status?: string; clarification_prompt?: string; feedback?: string };
      if (parsed?.status === "ungraded") {
        // Never surface the reference answer while the question is still open.
        return {
          status: "ungraded",
          draft: {
            status: "ungraded",
            clarification_prompt: parsed.clarification_prompt ?? "",
            feedback: parsed.feedback ?? "",
          },
        };
      }
    } catch {
      // fall through
    }
  }
  return {
    status: "not_graded",
    message: "Not graded. Answer remains saved; no grade committed.",
    settled_status: settled.settled.status,
  };
}
