import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { Runtime } from "../runtime/state.js";
import { nowSeconds, refereeDeps } from "../runtime/state.js";
import { openRuntime } from "../runtime/harness.js";
import {
  cancelTurn,
  exportSession,
  getMessages,
  getTurnUpdate,
  listPaths,
  listSessions,
  openSession,
  searchPastTurnsForSession,
  sendMessage,
} from "../runtime/sessions.js";
import { getBrief } from "../runtime/brief.js";
import { dispatchCardJobs } from "../runtime/card-writer.js";
import { ensureCourseConversation } from "../runtime/agent-config.js";
import { kbList, kbStatus } from "../kb/build.js";
import { kbSearch } from "../kb/search.js";
import { getKbToc, listKbDocuments, readPageImage, readSource } from "../kb/read.js";
import { cancelCardJobsForPath } from "../domain/card-jobs.js";
import {
  drawReview,
  ensureCardPool,
  getOutlineMarkdown,
  getProgress,
  releaseReview,
  retireReviewCard,
  reviewPile,
  reviewQueue,
  setReviewTarget,
  startReviewCard,
  sweepCardPools,
} from "../domain/review.js";
import { settingsFromConfig } from "../domain/retention.js";
import {
  getReceipt,
  submitAnswer,
  type GradeReceipt,
  type InteractionRow,
} from "../domain/referee.js";
import { previewPathRevision, publishPath, revisePath, validatePath } from "../domain/paths.js";
import { getKpContext } from "../domain/kp-context.js";

type ToolResponse = {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
};

function jsonResponse(value: unknown, isError = false): ToolResponse {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], ...(isError ? { isError: true } : {}) };
}

export function createMcpServer(rt: Runtime): McpServer {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const server = new McpServer({ name: "light-tutor", version: "0.1.0" }) as any;

  function register(
    name: string,
    description: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    schema: any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fn: (args: any) => Promise<unknown>,
  ): void {
    server.registerTool(name, { description, inputSchema: schema }, async (args: unknown) => {
      try {
        const result = await fn(args);
        if (result && typeof result === "object" && "__mcp" in (result as Record<string, unknown>)) {
          return (result as { __mcp: ToolResponse }).__mcp;
        }
        return jsonResponse(result);
      } catch (error) {
        return jsonResponse(`Error: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    });
  }

  // ---- A. Session / chat tools --------------------------------------------
  register("list_paths", "List active courses with progress, due review count and open card count.", z.object({}), async () => listPaths(rt, nowSeconds()));

  register("list_sessions", "List mastery sessions (optionally for one course).", z.object({ path_id: z.string().optional() }), async (args) => listSessions(rt, args.path_id));

  register(
    "open_session",
    "Open (or reacquire) a Tutor session: creates or resumes the pi-durable conversation, returns open cards, study_next, due review count and recent messages.",
    z.object({ session_id: z.string().optional(), path_id: z.string().optional(), new_thread: z.boolean().optional(), title: z.string().optional() }),
    async (args) =>
      openSession(rt, {
        ...(args.session_id ? { sessionId: args.session_id } : {}),
        ...(args.path_id ? { pathId: args.path_id } : {}),
        ...(args.new_thread ? { newThread: true } : {}),
        ...(args.title ? { title: args.title } : {}),
      }),
  );

  register(
    "send_message",
    "Send a learner message to the Tutor conversation. Returns immediately (submission_id); poll get_turn_update for the answer. client_msg_id makes retries idempotent.",
    z.object({
      session_id: z.string(),
      text: z.string(),
      client_msg_id: z.string(),
      mode: z.enum(["queue", "steer"]).optional(),
    }),
    async (args) =>
      sendMessage(rt, {
        sessionId: args.session_id,
        text: args.text,
        clientMsgId: args.client_msg_id,
        ...(args.mode ? { mode: args.mode } : {}),
      }),
  );

  register(
    "submit_answer",
    "Submit the learner's answer to an open card. Choice cards grade deterministically and return the full receipt immediately. Qualitative cards save the answer, run the blind Assess subagent, and return the committed receipt (or an ungraded clarification draft).",
    z.object({
      session_id: z.string(),
      interaction_id: z.string(),
      answer: z.string(),
      client_answer_id: z.string(),
      wait: z.boolean().optional(),
    }),
    async (args): Promise<unknown> => {
      const session = await rt.db.get<{ session_id: string; path_id: string }>(
        "SELECT session_id, path_id FROM mastery_sessions WHERE session_id = ?",
        args.session_id,
      );
      if (!session) throw new Error(`Session not found: ${args.session_id}`);
      const interaction = await rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", args.interaction_id);
      if (!interaction || interaction.path_id !== session.path_id) throw new Error("Interaction not found on this session's course.");
      if (interaction.conversation_id === null) {
        const convRow = await rt.db.get<{ pi_conversation_id: string | null }>("SELECT pi_conversation_id FROM mastery_sessions WHERE session_id = ?", args.session_id);
        if (convRow?.pi_conversation_id) {
          await rt.db.run("UPDATE interactions SET conversation_id = COALESCE(conversation_id, ?) WHERE interaction_id = ?", convRow.pi_conversation_id, args.interaction_id);
        }
      }
      const deps = refereeDeps(rt.config);
      const result = await submitAnswer(rt.db, deps, {
        interactionId: args.interaction_id,
        answer: args.answer,
        clientAnswerId: args.client_answer_id,
        markReported: true,
        now: nowSeconds(),
        sessionId: args.session_id,
      });
      if (result.status === "needs_choice") return result;
      if (result.status === "graded") {
        await afterGradeRefill(rt, result.path_id, result.kp_id);
        return result;
      }
      // needs_assessment → run the durable assess.answer background task and wait for the DB outcome.
      const anchor = await ensureCourseConversation(rt, result.path_id);
      const task = (rt as unknown as { assessTask?: unknown }).assessTask;
      if (!task) throw new Error("Assess task definition missing");
      const taskId = await rt.harness.commit(async (tx) => {
        return (await tx.createTask(task as never, { answer_id: args.interaction_id } as never, {
          ownership: { kind: "conversation" },
          conversationId: anchor.id,
          background: true,
        })) as unknown as number;
      }, rt.context);
      if (args.wait === false) {
        return { status: "needs_assessment", interaction_id: args.interaction_id, task_id: taskId, message: "Answer saved; assessment started." };
      }
      await rt.harness.waitForTask(taskId as never, rt.context);
      const receipt = await getReceipt(rt.db, args.interaction_id);
      if (receipt) {
        await afterGradeRefill(rt, result.path_id, result.kp_id);
        return {
          status: "graded",
          receipt: { ...receipt, interaction_id: args.interaction_id } as GradeReceipt,
          interaction_id: args.interaction_id,
          path_id: result.path_id,
          kp_id: result.kp_id,
        };
      }
      const fresh = await rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", args.interaction_id);
      if (fresh && fresh.status !== "graded" && fresh.result_json) {
        try {
          const draft = JSON.parse(fresh.result_json) as { status?: string; clarification_prompt?: string; feedback?: string };
          if (draft.status === "ungraded") {
            return {
              status: "ungraded",
              interaction_id: args.interaction_id,
              clarification_prompt: draft.clarification_prompt ?? "",
              feedback: draft.feedback ?? "",
            };
          }
        } catch {
          // fall through
        }
      }
      return { status: "not_graded", interaction_id: args.interaction_id, message: "Not graded. Answer remains saved; no grade committed." };
    },
  );

  register(
    "get_turn_update",
    "Poll committed conversation deltas since a cursor: new messages, live partial text, tool activity, and running state.",
    z.object({ session_id: z.string(), cursor: z.number().optional() }),
    async (args) => getTurnUpdate(rt, { sessionId: args.session_id, ...(args.cursor !== undefined ? { cursor: args.cursor } : {}) }),
  );

  register(
    "get_messages",
    "Read committed transcript messages for a session (paginated, newest page by default).",
    z.object({ session_id: z.string(), limit: z.number().optional(), before_entry_id: z.number().optional() }),
    async (args) =>
      getMessages(rt, {
        sessionId: args.session_id,
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.before_entry_id !== undefined ? { beforeEntryId: args.before_entry_id } : {}),
      }),
  );

  register("cancel_turn", "Abort the running Tutor turn and its owned Assess children.", z.object({ session_id: z.string() }), async (args) =>
    cancelTurn(rt, { sessionId: args.session_id }),
  );

  register("export_session", "Export a session transcript to <data_dir>/exports as markdown or jsonl.", z.object({ session_id: z.string(), format: z.enum(["markdown", "jsonl"]).optional() }), async (args) =>
    exportSession(rt, { sessionId: args.session_id, ...(args.format ? { format: args.format } : {}) }),
  );

  // ---- B. Review & progress tools -----------------------------------------
  register("review_queue", "Live spaced-repetition queue: due acquired objectives with forgetting risk, retrievability and reason.", z.object({ path_id: z.string(), limit: z.number().optional() }), async (args) =>
    reviewQueue(rt.db, args.path_id, {
      dueOnly: true,
      limit: args.limit ?? 10,
      now: nowSeconds(),
      retention: settingsFromConfig(rt.config.review),
    }),
  );

  register("review_pile", "Direct review pile: due counts, active pool card metadata (key-free), preparing/failed jobs, open cards.", z.object({ path_id: z.string() }), async (args) => {
    try {
      const sweep = await sweepCardPools(rt.db, { pathId: args.path_id, pool: rt.config.review.pool, now: nowSeconds() });
      if (sweep.enqueued.length > 0) await dispatchCardJobs(rt, args.path_id);
    } catch {
      // ignore pool errors in read path
    }
    return reviewPile(rt.db, args.path_id, { now: nowSeconds(), retention: settingsFromConfig(rt.config.review) });
  });

  register("start_review_card", "Open one pool card as this path's single open card (returns the existing open card instead of stacking).", z.object({ path_id: z.string(), card_id: z.string() }), async (args) => {
    const res = await startReviewCard(rt.db, { pathId: args.path_id, cardId: args.card_id, now: nowSeconds(), pool: rt.config.review.pool });
    await dispatchCardJobs(rt, args.path_id).catch(() => {});
    return res;
  });

  register(
    "draw_review",
    "Draw the best pool card for a due objective (or a given kp_id/prefer_format) and open it. Returns preparing_cards when the pool is still being written.",
    z.object({ path_id: z.string(), kp_id: z.string().optional(), prefer_format: z.enum(["choice", "qualitative"]).optional() }),
    async (args) => {
      const res = await drawReview(rt.db, {
        pathId: args.path_id,
        ...(args.kp_id ? { kpId: args.kp_id } : {}),
        ...(args.prefer_format ? { preferFormat: args.prefer_format } : {}),
        now: nowSeconds(),
        retention: settingsFromConfig(rt.config.review),
        pool: rt.config.review.pool,
      });
      await dispatchCardJobs(rt, args.path_id).catch(() => {});
      return res;
    },
  );

  register("release_review", "Abandon an open ungraded card (or group) so the slot frees cleanly. No grade is written.", z.object({ interaction_id: z.string() }), async (args) =>
    releaseReview(rt.db, { interactionId: args.interaction_id, now: nowSeconds() }),
  );

  register("retire_review_card", "Permanently retire a pool card. Grades/mastery are never touched.", z.object({ card_id: z.string(), release_if_open: z.boolean().optional() }), async (args) =>
    retireReviewCard(rt.db, { cardId: args.card_id, ...(args.release_if_open ? { releaseIfOpen: true } : {}) }),
  );

  register("set_review_target", "Set the course's desired recall retention (0.7–0.99). Affects future intervals only.", z.object({ path_id: z.string(), desired_retention: z.number() }), async (args) =>
    setReviewTarget(rt.db, { pathId: args.path_id, desiredRetention: args.desired_retention, now: nowSeconds() }),
  );

  register("cancel_review_preparation", "Cancel queued/running card-writer jobs for a path (or one KP) and abort their durable tasks.", z.object({ path_id: z.string(), kp_id: z.string().optional() }), async (args) => {
    const res = await cancelCardJobsForPath(rt.db, args.path_id, { ...(args.kp_id ? { kpId: args.kp_id } : {}), now: nowSeconds() });
    for (const taskId of res.piTaskIds) {
      await rt.harness.abortTask(Number(taskId) as never, rt.context).catch(() => {});
    }
    return res;
  });

  register("get_progress", "Course progress: acquired/total objectives, per-module counts, deferred, due reviews, open cards.", z.object({ path_id: z.string() }), async (args) =>
    getProgress(rt.db, args.path_id, nowSeconds()),
  );

  register("get_outline", "Whole course outline with acquisition status per objective (JSON + Markdown).", z.object({ path_id: z.string() }), async (args) => ({
    path_id: args.path_id,
    markdown: await getOutlineMarkdown(rt.db, args.path_id),
  }));

  // ---- C. General read / search tools -------------------------------------
  register("get_brief", "Compact session brief from the database: study_next, open cards, ungraded answers, unreported receipts, prefs, deferrals, review summary.", z.object({ path_id: z.string(), session_id: z.string().optional() }), async (args) => {
    const session = args.session_id
      ? await rt.db.get<{ session_id: string; path_id: string; pi_conversation_id: string | null }>(
          "SELECT session_id, path_id, pi_conversation_id FROM mastery_sessions WHERE session_id = ?",
          args.session_id,
        )
      : undefined;
    if (args.path_id !== (session?.path_id ?? args.path_id)) throw new Error("session_id does not belong to path_id");
    return getBrief(rt, args.path_id, {
      ...(session?.session_id ? { sessionId: session.session_id } : {}),
      ...(session?.pi_conversation_id ? { conversationId: Number(session.pi_conversation_id) } : {}),
      now: nowSeconds(),
    });
  });

  register(
    "kb_search",
    "Hybrid retrieval over a knowledge base (embedding consistency guard, vector + BM25 + RRF + rerank, budget packing). Returns passages with file/page locators.",
    z.object({
      kb_name: z.string(),
      query: z.string(),
      top_k: z.number().optional(),
      token_budget: z.number().optional(),
      mode: z.enum(["hybrid", "vector", "bm25"]).optional(),
    }),
    async (args) =>
      kbSearch(rt.db, rt.config, args.kb_name, args.query, {
        ...(args.top_k !== undefined ? { top_k: args.top_k } : {}),
        ...(args.token_budget !== undefined ? { token_budget: args.token_budget } : {}),
        ...(args.mode ? { mode: args.mode } : {}),
      }),
  );

  register(
    "read_source",
    "Paginated source reads by document/page/chunk with locators and next_offset.",
    z.object({
      kb_name: z.string(),
      doc_id: z.string().optional(),
      page_index: z.number().optional(),
      chunk_id: z.number().optional(),
      offset: z.number().optional(),
      limit_chars: z.number().optional(),
    }),
    async (args) =>
      readSource(rt.db, rt.config, {
        kbName: args.kb_name,
        ...(args.doc_id ? { docId: args.doc_id } : {}),
        ...(args.page_index !== undefined ? { pageIndex: args.page_index } : {}),
        ...(args.chunk_id !== undefined ? { chunkId: args.chunk_id } : {}),
        ...(args.offset !== undefined ? { offset: args.offset } : {}),
        ...(args.limit_chars !== undefined ? { limitChars: args.limit_chars } : {}),
      }),
  );

  register("read_page_image", "Render a PDF page as a PNG image (cached), returning an MCP image block plus locator metadata.", z.object({ kb_name: z.string(), doc_id: z.string(), page_index: z.number() }), async (args) => {
    const img = await readPageImage(rt.db, rt.config, { kbName: args.kb_name, docId: args.doc_id, pageIndex: args.page_index });
    if (img.error) return jsonResponse({ error: img.error }, true);
    const meta = {
      kb_name: img.kb_name,
      file_name: img.file_name,
      page_index: img.page_index,
      page_label: img.page_label,
      width: img.width,
      height: img.height,
      mime_type: "image/png",
    };
    return {
      __mcp: {
        content: [
          { type: "text", text: JSON.stringify(meta) },
          { type: "image", data: img.image_base64!, mimeType: "image/png" },
        ],
      },
    };
  });

  register("list_kb_documents", "List source documents of a knowledge base.", z.object({ kb_name: z.string() }), async (args) => listKbDocuments(rt.db, args.kb_name));
  register("get_kb_toc", "PDF bookmark outline (mupdf) or sampled section headings for a knowledge base.", z.object({ kb_name: z.string(), doc_id: z.string().optional() }), async (args) =>
    getKbToc(rt.db, rt.config, { kbName: args.kb_name, ...(args.doc_id ? { docId: args.doc_id } : {}) }),
  );
  register("kb_list", "List knowledge bases with status and chunk counts.", z.object({}), async () => kbList(rt.db));
  register("kb_status", "Show one knowledge base's status, embedding metadata, documents and recent jobs.", z.object({ kb_name: z.string() }), async (args) => {
    const status = await kbStatus(rt.db, args.kb_name);
    if (!status) throw new Error(`Knowledge base "${args.kb_name}" not found.`);
    return status;
  });
  register("get_kp_context", "Read one objective's full context: gate state, explained summary, legacy lesson evidence (observations + source pages), and matching legacy Tutor/learner messages.", z.object({ path_id: z.string(), kp_id: z.string() }), async (args) => getKpContext(rt.db, args.path_id, args.kp_id));
  register(
    "search_past_turns",
    "Search a conversation's raw past messages (including turns summarized by compaction) for a phrase.",
    z.object({ session_id: z.string(), query: z.string(), limit: z.number().optional() }),
    async (args) => searchPastTurnsForSession(rt, { sessionId: args.session_id, query: args.query, ...(args.limit !== undefined ? { limit: args.limit } : {}) }),
  );

  // ---- D. Path-skill write tools (external skill sessions only) -----------
  register("validate_path", "Deterministically validate a path draft (ids, kp types, prerequisites DAG, coverage) — no LLM calls.", z.object({ draft: z.any(), available_documents: z.array(z.string()).optional() }), async (args) =>
    validatePath(args.draft, { ...(args.available_documents ? { availableDocuments: args.available_documents } : {}) }),
  );
  register("preview_path_revision", "Preview a path revision: added/removed/changed modules/KPs, preserved acquisitions, affected open cards and defer notes.", z.object({ path_id: z.string(), draft: z.any() }), async (args) =>
    previewPathRevision(rt.db, args.path_id, args.draft),
  );
  register(
    "publish_path",
    "Publish a new validated path (course) into SQLite.",
    z.object({
      draft: z.any(),
      name: z.string(),
      goal: z.string(),
      kb_name: z.string().nullable(),
      sources: z.array(z.any()).optional(),
      learner_profile: z.record(z.string(), z.any()).optional(),
      desired_retention: z.number().optional(),
    }),
    async (args) =>
      publishPath(rt.db, {
        draft: args.draft,
        name: args.name,
        goal: args.goal,
        kb_name: args.kb_name,
        ...(args.sources ? { sources: args.sources } : {}),
        ...(args.learner_profile ? { learner_profile: args.learner_profile } : {}),
        ...(args.desired_retention !== undefined ? { desired_retention: args.desired_retention } : {}),
      }),
  );
  register("revise_path", "Revise an existing path with CAS (base_revision) and soft-archive merge preserving kp_state/history.", z.object({ path_id: z.string(), draft: z.any(), base_revision: z.number() }), async (args) =>
    revisePath(rt.db, { pathId: args.path_id, draft: args.draft, baseRevision: args.base_revision, now: nowSeconds() }),
  );

  // ---- Read-only MCP resources --------------------------------------------
  server.registerResource(
    "paths",
    "deeptutor://paths",
    { description: "Active courses summary", mimeType: "application/json" },
    async (uri: URL) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await listPaths(rt, nowSeconds())) }],
    }),
  );
  server.registerResource(
    "path-progress",
    new ResourceTemplate("deeptutor://paths/{path_id}/progress", { list: undefined }),
    { description: "Course progress report", mimeType: "application/json" },
    async (uri: URL, variables: { path_id?: string | string[] }) => {
      const pathId = Array.isArray(variables.path_id) ? variables.path_id[0]! : String(variables.path_id);
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await getProgress(rt.db, pathId, nowSeconds())) }],
      };
    },
  );
  server.registerResource(
    "path-outline",
    new ResourceTemplate("deeptutor://paths/{path_id}/outline", { list: undefined }),
    { description: "Course outline tree with gate status", mimeType: "text/markdown" },
    async (uri: URL, variables: { path_id?: string | string[] }) => {
      const pathId = Array.isArray(variables.path_id) ? variables.path_id[0]! : String(variables.path_id);
      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: await getOutlineMarkdown(rt.db, pathId) }],
      };
    },
  );

  return server as McpServer;
}

async function afterGradeRefill(rt: Runtime, pathId: string, kpId: string): Promise<void> {
  try {
    const ensure = await ensureCardPool(rt.db, { pathId, kpId, pool: rt.config.review.pool, now: nowSeconds() });
    if (ensure.enqueued) await dispatchCardJobs(rt, pathId);
  } catch {
    // pool refill never blocks grading
  }
}

function readRequestBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

export interface RunServerOptions {
  configPath?: string;
  host?: string;
  port?: number;
}

/** Starts the MCP server (Streamable HTTP on 127.0.0.1:8765 by default, or stdio). */
export async function runServer(opts: RunServerOptions = {}): Promise<number> {
  const rt = await openRuntime({ configPath: opts.configPath });
  if (opts.host) rt.config.mcp.host = opts.host;
  if (opts.port) rt.config.mcp.port = opts.port;

  if (rt.config.mcp.transport === "stdio") {
    const server = createMcpServer(rt);
    await server.connect(new StdioServerTransport());
    await new Promise<void>((resolve) => {
      process.on("SIGINT", () => resolve());
      process.on("SIGTERM", () => resolve());
    });
    await rt.close();
    return 0;
  }

  const transports = new Map<string, StreamableHTTPServerTransport>();
  const authEnv = rt.config.mcp.auth_token_env;
  const expectedToken = authEnv ? (process.env[authEnv] ?? "") : null;

  const httpServer = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (expectedToken !== null) {
        const header = req.headers["authorization"];
        if (header !== `Bearer ${expectedToken}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null }));
          return;
        }
      }
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      if (url.pathname !== "/mcp") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found. MCP endpoint is /mcp" }));
        return;
      }
      let body: unknown = undefined;
      if (req.method === "POST") body = await readRequestBody(req);
      const sessionId = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;
      let transport = sessionId ? transports.get(sessionId) : undefined;
      if (sessionId && !transport) {
        // Unknown/expired session (e.g. the server process restarted): tell the client 404 so it re-initializes.
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null }));
        return;
      }
      if (!transport) {
        if (req.method !== "POST") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Missing mcp-session-id" }, id: null }));
          return;
        }
        const server = createMcpServer(rt);
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id: string) => {
            transports.set(id, transport!);
          },
        });
        transport.onclose = () => {
          if (transport?.sessionId) transports.delete(transport.sessionId);
        };
        await server.connect(transport);
      }
      await transport.handleRequest(req, res, body);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: error instanceof Error ? error.message : String(error) }, id: null }));
    }
  });

  const host = rt.config.mcp.host;
  const port = rt.config.mcp.port;
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => resolve());
  });
  process.stderr.write(`LightTutor MCP server listening on http://${host}:${port}/mcp\n`);

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      httpServer.close(() => resolve());
      for (const t of transports.values()) t.close().catch(() => {});
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  await rt.close();
  return 0;
}

