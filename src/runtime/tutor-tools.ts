import {
  GenerationTask,
  ToolTask,
  defineExtension,
  defineTool,
  hook,
  type Extension,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { arr, bool, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Runtime } from "./state.js";
import { nowSeconds, refereeDeps, resultText } from "./state.js";
import { sessionForConversation } from "./agent-config.js";
import { collectConversationEntries } from "./sessions.js";
import { getBrief, listPaths } from "./brief.js";
import { runAssessProcess } from "./assess.js";
import { dispatchCardJobs } from "./card-writer.js";
import { appliedToolCall, appendEvent, bumpPathRevision } from "../db/database.js";
import { findKp, nextStudyStep, parsePathMap } from "../domain/policy.js";
import { kbSearch } from "../kb/search.js";
import { readPageImage, readSource } from "../kb/read.js";
import { openInteractionFromSpecTx, getOpenCards, releaseReview, drawReview, reviewQueue, setReviewTarget, getProgress, getOutlineMarkdown } from "../domain/review.js";
import { normalizeQuestionArgs, storeQuestionForInteraction, type FlatQuestionArgs, type PublicCard } from "../domain/question-spec.js";
import { markHinted, type InteractionRow } from "../domain/referee.js";
import { settingsFromConfig } from "../domain/retention.js";
import { getKpContext, searchLegacyMessages } from "../domain/kp-context.js";

async function pathForConversation(rt: Runtime, conversationId: number): Promise<{ pathId: string; sessionId: string }> {
  const session = await sessionForConversation(rt, conversationId);
  return { pathId: session.path_id, sessionId: session.session_id };
}

function ensureSamePath(sessionPath: string, passed?: string): string {
  if (passed && passed !== sessionPath) {
    throw new Error(`path_id "${passed}" does not match this session's bound course (${sessionPath}).`);
  }
  return sessionPath;
}

function extractTextFromMessages(messages: readonly { role?: string; content?: unknown }[] | undefined): string {
  if (!messages) return "";
  const parts: string[] = [];
  for (const msg of messages) {
    if (msg.role !== "assistant" && msg.role !== "user") continue;
    const content = msg.content;
    if (typeof content === "string") {
      parts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content as { type?: string; text?: string }[]) {
        if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
      }
    }
  }
  return parts.join("\n").trim();
}

export function buildTutorTools(rt: Runtime): { tools: ToolRegistration[]; extension: Extension } {
  // ---- Read / orientation tools -------------------------------------------
  const getBriefTool = defineTool({
    name: "get_brief",
    description:
      "Read the current session brief from the database: study_next, open cards (key-free), ungraded saved answers, unreported grade receipts, learner preferences, defer notes, and the review summary. Call at session start/resume, after compaction, and whenever unsure what to do next.",
    parameters: obj({ path_id: opt(str()) }),
    execute: async (args, api) => {
      const { pathId, sessionId } = await pathForConversation(rt, api.conversationId);
      ensureSamePath(pathId, args.path_id);
      const brief = await getBrief(rt, pathId, { sessionId, conversationId: api.conversationId, now: nowSeconds() });
      const legacyCount = await rt.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM legacy_messages WHERE path_id = ?", pathId).catch(() => undefined);
      return resultText({ ...brief, legacy_archive_messages: Number(legacyCount?.n ?? 0) });
    },
  });

  const kbSearchTool = defineTool({
    name: "kb_search",
    description: "Search the course knowledge base (hybrid vector + BM25 + rerank). Returns source passages with file_name and exact page locators. Multi-hop: call again with refined queries.",
    parameters: obj({
      query: str(),
      kb_name: opt(str()),
      top_k: opt(num()),
      token_budget: opt(num()),
      mode: opt(oneOf(["hybrid", "vector", "bm25"])),
    }),
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      const path = await rt.db.get<{ kb_name: string | null }>("SELECT kb_name FROM paths WHERE path_id = ?", pathId);
      const kbName = args.kb_name ?? path?.kb_name;
      if (!kbName) return resultText({ error: "No knowledge base attached to this course." }, true);
      if (path?.kb_name && args.kb_name && args.kb_name !== path.kb_name) {
        return resultText({ error: `Only this course's knowledge base "${path.kb_name}" is available to the Tutor.` }, true);
      }
      const res = await kbSearch(rt.db, rt.config, kbName, args.query, {
        ...(args.top_k !== undefined ? { top_k: Math.floor(args.top_k) } : {}),
        ...(args.token_budget !== undefined ? { token_budget: Math.floor(args.token_budget) } : {}),
        ...(args.mode ? { mode: args.mode as "hybrid" | "vector" | "bm25" } : {}),
      });
      return resultText(res);
    },
  });

  const readSourceTool = defineTool({
    name: "read_source",
    description: "Read paginated source text by document, page, or chunk id with locators and next_offset. Use after kb_search when a passage needs more context.",
    parameters: obj({
      doc_id: opt(str()),
      page_index: opt(num()),
      chunk_id: opt(num()),
      offset: opt(num()),
      limit_chars: opt(num()),
      kb_name: opt(str()),
    }),
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      const path = await rt.db.get<{ kb_name: string | null }>("SELECT kb_name FROM paths WHERE path_id = ?", pathId);
      const kbName = path?.kb_name;
      if (!kbName) return resultText({ error: "No knowledge base attached to this course." }, true);
      const res = await readSource(rt.db, rt.config, {
        kbName,
        ...(args.doc_id ? { docId: args.doc_id } : {}),
        ...(args.page_index !== undefined ? { pageIndex: Math.floor(args.page_index) } : {}),
        ...(args.chunk_id !== undefined ? { chunkId: Math.floor(args.chunk_id) } : {}),
        ...(args.offset !== undefined ? { offset: Math.floor(args.offset) } : {}),
        ...(args.limit_chars !== undefined ? { limitChars: Math.floor(args.limit_chars) } : {}),
      });
      return resultText(res);
    },
  });

  const readPageImageTool = defineTool({
    name: "read_page_image",
    description: "Render a PDF page from the course source as a PNG image (cached). For diagrams, figures and plots only — cite file and page. Refuses non-PDF documents.",
    parameters: obj({ doc_id: str(), page_index: num(), kb_name: opt(str()) }),
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      const path = await rt.db.get<{ kb_name: string | null }>("SELECT kb_name FROM paths WHERE path_id = ?", pathId);
      const kbName = path?.kb_name;
      if (!kbName) return resultText({ error: "No knowledge base attached to this course." }, true);
      const img = await readPageImage(rt.db, rt.config, { kbName, docId: args.doc_id, pageIndex: Math.floor(args.page_index) });
      if (img.error) return resultText({ error: img.error }, true);
      const meta = {
        kb_name: img.kb_name,
        file_name: img.file_name,
        page_index: img.page_index,
        page_label: img.page_label,
        width: img.width,
        height: img.height,
        mime_type: img.mime_type,
      };
      return {
        output: [
          { type: "text" as const, text: JSON.stringify(meta) },
          { type: "image" as const, data: img.image_base64!, mimeType: "image/png" },
        ],
      };
    },
  });

  // ---- Mastery tools -------------------------------------------------------
  const quizTool = defineTool({
    name: "quiz",
    description:
      "Pose ONE question to the learner and open it as the path's single open card. format='choice' (2-6 options, private expected + explanation) or format='qualitative' (own words; private reference_answer + key_points). Returns the public card (never the answer key) with question_id. If a card is already open, returns it instead of stacking. Defaults: kind='study', counts_for_gate=1 for study (0 for probe/review and for choice on concept/design).",
    parameters: obj({
      format: oneOf(["choice", "qualitative"]),
      prompt: str(),
      kp_id: opt(str()),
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
      kind: opt(oneOf(["study", "probe", "review"])),
      counts_for_gate: opt(bool()),
      cued: opt(bool()),
    }),
    replay: "safe",
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      const validation = normalizeQuestionArgs(args as FlatQuestionArgs);
      if (!validation.ok) return resultText({ ok: false, errors: validation.errors });
      const spec = validation.spec;

      let kpId = args.kp_id ?? undefined;
      if (!kpId) {
        const step = await nextStudyStep(rt.db, pathId, { now: nowSeconds() });
        if (!step.kp_id) return resultText({ ok: false, errors: ["No kp_id given and the study frontier has no objective (course may be complete). Pass kp_id explicitly."] });
        kpId = step.kp_id;
      }
      const path = await rt.db.get<{ map_json: string }>("SELECT map_json FROM paths WHERE path_id = ?", pathId);
      const map = parsePathMap(path!.map_json);
      const kpFlat = findKp(map, kpId);
      if (!kpFlat || kpFlat.kp.archived) return resultText({ ok: false, errors: [`Objective "${kpId}" does not exist in this path.`] });

      const kind = (args.kind ?? "study") as "study" | "probe" | "review";
      const countsForGate = args.counts_for_gate === undefined ? undefined : args.counts_for_gate ? 1 : 0;
      const seed = `${api.conversationId}:${api.taskId}:${Date.now()}`;
      const call = await appliedToolCall(rt.db, { toolTaskId: `tool:${api.taskId}`, toolName: "quiz", now: nowSeconds() }, async (tx) => {
        const opened = await openInteractionFromSpecTx(tx, {
          pathId,
          kpId,
          spec,
          kind,
          ...(countsForGate !== undefined ? { countsForGate } : {}),
          assisted: args.cued ? 1 : 0,
          seed,
          conversationId: String(api.conversationId),
          now: nowSeconds(),
        });
        if (!opened.created) {
          return { ok: true, already_open: true, cards: opened.cards, message: "An open card already exists on this path; handle it before posing another." };
        }
        const publicCard = opened.cards[0]!;
        return { ok: true, card: publicCard, question_id: publicCard.question_id };
      });
      return resultText(call.result);
    },
  });

  const assessTool = defineTool({
    name: "assess",
    description:
      "Grade a saved qualitative answer (or a choice answer when choice_grading=assess) with the blind Assess subagent. Give the answer_id (interaction_id). Returns the committed receipt, an ungraded draft, or not_graded. The grade is committed by the referee, never by prose.",
    parameters: obj({ answer_id: str() }),
    replay: "safe",
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      const interaction = await rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", args.answer_id);
      if (!interaction || interaction.path_id !== pathId) {
        return resultText({ ok: false, error: `Answer ${args.answer_id} does not belong to this course.` }, true);
      }
      const result = await runAssessProcess(rt, api.taskId, args.answer_id);
      return resultText(result);
    },
  });

  const giveHintTool = defineTool({
    name: "give_hint",
    description: "Give the learner a hint on an open question and mark that interaction assisted (its grade no longer counts for the acquisition gate; a correct assisted answer is quality-damped). One transaction, logged.",
    parameters: obj({ question_id: str(), hint_text: str() }),
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      const row = await rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", args.question_id);
      if (!row || row.path_id !== pathId) return resultText({ ok: false, error: "Question not found on this course." }, true);
      if (row.status !== "open" && row.status !== "answered") return resultText({ ok: false, error: "That question is no longer open." }, true);
      await markHinted(rt.db, { interactionId: args.question_id, hint: args.hint_text, now: nowSeconds() });
      return resultText({ ok: true, question_id: args.question_id, assisted: true, hint: args.hint_text });
    },
  });

  const reviewQueueTool = defineTool({
    name: "review_queue",
    description: "Read the live spaced-repetition queue (System 2): due acquired objectives with forgetting risk, retrievability and a plain-English reason. Pure read.",
    parameters: obj({ limit: opt(num()) }),
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      const queue = await reviewQueue(rt.db, pathId, {
        dueOnly: true,
        limit: Math.max(1, Math.min(50, Math.floor(args.limit ?? 5))),
        now: nowSeconds(),
        retention: settingsFromConfig(rt.config.review),
      });
      return resultText(queue);
    },
  });

  const drawReviewTool = defineTool({
    name: "draw_review",
    description: "Draw ONE pre-written review card from the pool for a due objective (or a given kp_id / prefer_format) and open it as this path's single open card. If the pool is empty it returns preparing_cards so you can pose a live quiz(kind='review') instead. Returns the key-free public card.",
    parameters: obj({
      kp_id: opt(str()),
      prefer_format: opt(oneOf(["choice", "qualitative"])),
    }),
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      const result = await drawReview(rt.db, {
        pathId,
        ...(args.kp_id ? { kpId: args.kp_id } : {}),
        ...(args.prefer_format ? { preferFormat: args.prefer_format as "choice" | "qualitative" } : {}),
        now: nowSeconds(),
        retention: settingsFromConfig(rt.config.review),
        pool: rt.config.review.pool,
      });
      await dispatchCardJobs(rt, pathId).catch(() => {});
      return resultText(result);
    },
  });

  const skipQuestionTool = defineTool({
    name: "skip_question",
    description: "Abandon an open, ungraded question (or group) so the slot frees cleanly. No grade is written.",
    parameters: obj({ interaction_id: str() }),
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      const row = await rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", args.interaction_id);
      if (!row || row.path_id !== pathId) return resultText({ released: false, error: "Question not found on this course." }, true);
      const res = await releaseReview(rt.db, { interactionId: args.interaction_id, now: nowSeconds() });
      return resultText({ ...res, interaction_id: args.interaction_id });
    },
  });

  const deferObjectiveTool = defineTool({
    name: "defer_objective",
    description: "Defer an objective with a short note (skipped by the study frontier into the deferred fallback), or clear its defer note with clear=true. Defer notes are never cleared by wrong answers.",
    parameters: obj({ kp_id: str(), note: opt(str()), clear: opt(bool()) }),
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      const now = nowSeconds();
      await rt.db.transaction(async (tx) => {
        const path = await tx.get<{ map_json: string; revision: number }>("SELECT map_json, revision FROM paths WHERE path_id = ?", pathId);
        if (!path) throw new Error("Path not found");
        const map = parsePathMap(path.map_json);
        if (!findKp(map, args.kp_id)) throw new Error(`Objective ${args.kp_id} not found`);
        await tx.run("INSERT OR IGNORE INTO kp_state (path_id, kp_id, gate_passed, updated_at) VALUES (?, ?, 0, ?)", pathId, args.kp_id, now);
        let closed = 0;
        if (args.clear) {
          await tx.run("UPDATE kp_state SET defer_note = NULL, defer_json = NULL, updated_at = ? WHERE path_id = ? AND kp_id = ?", now, pathId, args.kp_id);
        } else {
          const note = (args.note ?? "").trim() || "Deferred by learner";
          await tx.run(
            "UPDATE kp_state SET defer_note = ?, defer_json = ?, updated_at = ? WHERE path_id = ? AND kp_id = ?",
            note,
            JSON.stringify({ note, at: now }),
            now,
            pathId,
            args.kp_id,
          );
          // Deferring the objective also closes any open/answered card on it, so the learner is not stuck on answer_pending.
          closed = await tx.runCounted(
            "UPDATE interactions SET status = 'abandoned', revision = revision + 1, updated_at = ? WHERE path_id = ? AND kp_id = ? AND status IN ('open', 'answered') AND voided = 0",
            now,
            pathId,
            args.kp_id,
          );
        }
        const nextRevision = await bumpPathRevision(tx, pathId, path.revision, now);
        await appendEvent(tx, {
          pathId,
          revision: nextRevision,
          type: args.clear ? "objective.undeferred" : "objective.deferred",
          payload: { kp_id: args.kp_id, note: args.clear ? null : args.note ?? "", closed_interactions: closed },
          now,
        });
      });
      return resultText({ ok: true, kp_id: args.kp_id, deferred: !args.clear });
    },
  });

  const setProfileTool = defineTool({
    name: "set_profile",
    description: "Record what you learned about the learner: update any of prior_knowledge, target_level, time_budget, preferences, teaching_strategy (probe_first|teach_first), notes. Only provided fields change.",
    parameters: obj({
      prior_knowledge: opt(str()),
      target_level: opt(str()),
      time_budget: opt(str()),
      preferences: opt(str()),
      teaching_strategy: opt(oneOf(["probe_first", "teach_first"])),
      notes: opt(str()),
    }),
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      const now = nowSeconds();
      const updated = await rt.db.transaction(async (tx) => {
        const path = await tx.get<{ profile_json: string; revision: number }>(
          "SELECT profile_json, revision FROM paths WHERE path_id = ?",
          pathId,
        );
        if (!path) throw new Error("Path not found");
        const profile = JSON.parse(path.profile_json || "{}") as Record<string, unknown>;
        for (const key of ["prior_knowledge", "target_level", "time_budget", "preferences", "teaching_strategy", "notes"] as const) {
          const value = args[key];
          if (value !== undefined) profile[key] = String(value).slice(0, 600);
        }
        await tx.run("UPDATE paths SET profile_json = ? WHERE path_id = ?", JSON.stringify(profile), pathId);
        const nextRevision = await bumpPathRevision(tx, pathId, path.revision, now);
        await appendEvent(tx, { pathId, revision: nextRevision, type: "profile.updated", payload: { fields: Object.keys(args) }, now });
        return profile;
      });
      return resultText({ ok: true, profile: updated });
    },
  });

  const setReviewTargetTool = defineTool({
    name: "set_review_target",
    description: "Change the course's desired recall retention (0.7–0.99; default 0.9). Affects future intervals only — existing due dates are not rewritten.",
    parameters: obj({ desired_retention: num() }),
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      try {
        const res = await setReviewTarget(rt.db, { pathId, desiredRetention: args.desired_retention, now: nowSeconds() });
        return resultText({ ok: true, ...res });
      } catch (error) {
        return resultText({ ok: false, error: error instanceof Error ? error.message : String(error) }, true);
      }
    },
  });

  const getOutlineTool = defineTool({
    name: "get_outline",
    description: "Read the whole course map as Markdown with acquisition status per objective.",
    parameters: obj({}),
    execute: async (_args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      const markdown = await getOutlineMarkdown(rt.db, pathId);
      return resultText({ path_id: pathId, markdown });
    },
  });

  const getProgressTool = defineTool({
    name: "get_progress",
    description: "Read course progress: acquired/total objectives, per-module counts, deferred count, due reviews, open cards.",
    parameters: obj({}),
    execute: async (_args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      return resultText(await getProgress(rt.db, pathId, nowSeconds()));
    },
  });

  const listPathsTool = defineTool({
    name: "list_paths",
    description: "List the active courses with progress, due review count and open card count (cross-course read).",
    parameters: obj({}),
    execute: async () => resultText(await listPaths(rt, nowSeconds())),
  });

  const searchPastTurnsTool = defineTool({
    name: "search_past_turns",
    description: "Search past messages for a phrase or keyword: this new conversation's raw turns (including compacted ones) AND the migrated legacy Tutor/learner chat archive for this course. Use it whenever the learner says continue / where were we / what did we cover.",
    parameters: obj({ query: str(), limit: opt(num()) }),
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      const query = args.query.trim().toLowerCase();
      if (!query) return resultText({ query: args.query, matches: [] });
      const limit = Math.max(1, Math.min(20, Math.floor(args.limit ?? 5)));
      const conv = await rt.harness.conversation(api.conversationId, rt.context);
      const matches: { source: string; entry_id?: number; legacy_message_id?: number | null; role: string; text: string; created_at?: number }[] = [];
      if (conv) {
        const entries = await collectConversationEntries(conv, rt.context, { maxEntries: 50_000 });
        for (const entry of entries) {
          if (entry.kind !== "pi.user" && entry.kind !== "pi.assistant") continue;
          const text = extractTextFromMessages(entry.model as unknown as { role?: string; content?: unknown }[]);
          if (!text) continue;
          if (text.toLowerCase().includes(query)) {
            matches.push({ source: "conversation", entry_id: entry.id, role: entry.kind === "pi.user" ? "user" : "assistant", text: text.slice(0, 800) });
          }
        }
      }
      const legacy = await searchLegacyMessages(rt.db, pathId, args.query, { limit, maxChars: 1200 });
      for (const hit of legacy) {
        matches.push({ source: "legacy", legacy_message_id: hit.legacy_message_id, role: hit.role, text: hit.content, created_at: hit.created_at });
      }
      const conversationMatches = matches.filter((m) => m.source === "conversation").slice(-limit);
      const legacyMatches = matches.filter((m) => m.source === "legacy");
      return resultText({ query: args.query, matches: [...conversationMatches, ...legacyMatches] });
    },
  });

  const getKpContextTool = defineTool({
    name: "get_kp_context",
    description: "Read one objective's full context before resuming or teaching it: migrated gate/mastery state, the learner's earlier explained summary, the old Tutor's lesson evidence (model observations + source pages), and matching messages from the migrated legacy Tutor/learner chat archive. Call this before teaching a KP or re-asking old questions so you continue from what was already covered.",
    parameters: obj({ kp_id: str() }),
    execute: async (args, api) => {
      const { pathId } = await pathForConversation(rt, api.conversationId);
      try {
        const context = await getKpContext(rt.db, pathId, args.kp_id);
        return resultText(context);
      } catch (error) {
        return resultText({ error: error instanceof Error ? error.message : String(error) }, true);
      }
    },
  });

  const tools: ToolRegistration[] = [
    getBriefTool,
    getKpContextTool,
    kbSearchTool,
    readSourceTool,
    readPageImageTool,
    quizTool,
    assessTool,
    giveHintTool,
    reviewQueueTool,
    drawReviewTool,
    skipQuestionTool,
    deferObjectiveTool,
    setProfileTool,
    setReviewTargetTool,
    getOutlineTool,
    getProgressTool,
    listPathsTool,
    searchPastTurnsTool,
  ];

  const allowed = new Set(tools.map((t) => t.name));
  const extension: Extension = defineExtension({
    name: "tutor",
    tools,
    hooks: [
      hook(ToolTask, {
        beforeTool: (call) => {
          if (!allowed.has(call.name)) return { block: `Tutor is not allowed to call tool "${call.name}".` };
          return undefined;
        },
      }),
      hook(GenerationTask, {
        beforeRequest: async (request, api) => {
          if (!rt.config.tutor.auto_brief) return undefined;
          const session = await rt.db
            .get<{ path_id: string; session_id: string }>(
              "SELECT path_id, session_id FROM mastery_sessions WHERE pi_conversation_id = ?",
              String(api.conversationId),
            )
            .catch(() => undefined);
          if (!session) return undefined;
          const brief = await getBrief(rt, session.path_id, {
            sessionId: session.session_id,
            conversationId: api.conversationId,
            now: nowSeconds(),
          });
          const legacyCount = await rt.db
            .get<{ n: number }>("SELECT COUNT(*) AS n FROM legacy_messages WHERE path_id = ?", session.path_id)
            .catch(() => undefined);
          const state = { ...brief, legacy_archive_messages: Number(legacyCount?.n ?? 0) };
          return {
            messages: [
              ...request.messages,
              {
                role: "system" as const,
                timestamp: api.now(),
                content:
                  "COURSE STATE (fresh from the database for this turn — authoritative; call get_kp_context for per-objective legacy context):\n" +
                  JSON.stringify(state),
              },
            ],
          };
        },
      }),
    ],
  });

  rt.tutorTools = tools;
  rt.tutorExtension = extension;
  return { tools, extension };
}
