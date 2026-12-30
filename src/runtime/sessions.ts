import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { LiveDoc, type Conversation, type EntryRecord, type Submission } from "@earendil-works/pi-durable";
import type { Runtime } from "./state.js";
import { nowSeconds } from "./state.js";
import {
  ensureConversationForSession,
  ensureCourseConversation,
  ensureDefaultSession,
  sessionForConversation,
  type SessionRow,
} from "./agent-config.js";
import { getBrief, listPaths } from "./brief.js";
import { submitWithRoleFailover } from "./failover.js";
import { sweepCardPools } from "../domain/review.js";
import { dispatchCardJobs } from "./card-writer.js";
import { markReceiptsReported } from "../domain/referee.js";
import { searchLegacyMessages } from "../domain/kp-context.js";

/**
 * Reads committed entries in ascending order, paging from `minEntryId` with minEntryId advances
 * so long conversations (> page size) never freeze at the first page.
 */
export async function collectConversationEntries(
  conv: Conversation,
  context: Runtime["context"],
  opts: { minEntryId?: number; maxEntries?: number; pageSize?: number } = {},
): Promise<EntryRecord[]> {
  const pageSize = Math.min(500, Math.max(1, opts.pageSize ?? 500));
  const maxEntries = opts.maxEntries ?? 50_000;
  const items: EntryRecord[] = [];
  let minEntryId = opts.minEntryId;
  for (;;) {
    const query = { order: "ascending" as const, ...(minEntryId !== undefined ? { minEntryId: minEntryId as never } : {}) };
    const page = await conv.entries(query, pageSize, undefined, context);
    items.push(...page.items);
    if (page.items.length < pageSize || items.length >= maxEntries) break;
    const last = page.items[page.items.length - 1];
    if (!last) break;
    minEntryId = last.id + 1;
    if (minEntryId > 50_000 && items.length === 0) break;
  }
  return items.slice(0, maxEntries);
}

export interface PublicMessage {
  entry_id: number;
  kind: string;
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  tool_name?: string;
  tool_calls?: string[];
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content as { type?: string; text?: string }[]) {
    if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

export function entryToPublicMessage(entry: EntryRecord): PublicMessage {
  const messages = (entry.model ?? []) as unknown as { role?: string; content?: unknown; toolName?: string; toolCallId?: string }[];
  if (entry.kind === "pi.user") {
    const user = messages.find((m) => m.role === "user");
    return { entry_id: entry.id, kind: entry.kind, role: "user", text: contentToText(user?.content) };
  }
  if (entry.kind === "pi.assistant") {
    const assistant = messages.find((m) => m.role === "assistant");
    let text = "";
    const toolCalls: string[] = [];
    if (Array.isArray(assistant?.content)) {
      for (const block of assistant!.content as { type?: string; text?: string; name?: string }[]) {
        if (block?.type === "text" && typeof block.text === "string") text += (text ? "\n" : "") + block.text;
        if (block?.type === "toolCall" && typeof block.name === "string") toolCalls.push(block.name);
      }
    } else if (typeof assistant?.content === "string") {
      text = assistant.content;
    }
    return {
      entry_id: entry.id,
      kind: entry.kind,
      role: "assistant",
      text,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    };
  }
  if (entry.kind === "pi.tool-result") {
    const tool = messages[0];
    const text = contentToText(tool?.content);
    return {
      entry_id: entry.id,
      kind: entry.kind,
      role: "tool",
      text: text.length > 1200 ? `${text.slice(0, 1200)}…` : text,
      ...(tool?.toolName ? { tool_name: tool.toolName } : {}),
    };
  }
  return { entry_id: entry.id, kind: entry.kind, role: "system", text: "" };
}

function messagesFromEntries(entries: readonly EntryRecord[], includeSystem = false): PublicMessage[] {
  const out: PublicMessage[] = [];
  for (const entry of entries) {
    const msg = entryToPublicMessage(entry);
    if (msg.role === "system" && !includeSystem) continue;
    out.push(msg);
  }
  return out;
}

export interface OpenSessionArgs {
  sessionId?: string;
  pathId?: string;
  newThread?: boolean;
  title?: string;
}

export interface OpenSessionResult {
  session_id: string;
  path_id: string;
  title: string;
  pi_conversation_id: number;
  open_cards: unknown[];
  study_next: unknown;
  due_review_count: number;
  running: boolean;
  recent_entries: PublicMessage[];
}

async function isConversationRunning(rt: Runtime, conversationId: number): Promise<boolean> {
  const live = await rt.harness.snapshot(LiveDoc, conversationId as never, rt.context);
  return Boolean(live?.run);
}

export async function openSession(rt: Runtime, args: OpenSessionArgs): Promise<OpenSessionResult> {
  let session: SessionRow;
  if (args.sessionId) {
    const row = await rt.db.get<SessionRow>("SELECT * FROM mastery_sessions WHERE session_id = ?", args.sessionId);
    if (!row) throw new Error(`Session not found: ${args.sessionId}`);
    session = row;
  } else if (args.pathId) {
    const pathRow = await rt.db.get<{ name: string }>("SELECT name FROM paths WHERE path_id = ?", args.pathId);
    if (!pathRow) throw new Error(`Path not found: ${args.pathId}`);
    if (args.newThread) {
      const id = randomUUID();
      const now = nowSeconds();
      const title = args.title?.trim() || `${pathRow.name} (thread)`;
      await rt.db.run(
        "INSERT INTO mastery_sessions (session_id, path_id, pi_conversation_id, title, is_default, created_at, last_active_at) VALUES (?, ?, NULL, ?, 0, ?, ?)",
        id,
        args.pathId,
        title,
        now,
        now,
      );
      session = (await rt.db.get<SessionRow>("SELECT * FROM mastery_sessions WHERE session_id = ?", id))!;
    } else {
      session = await ensureDefaultSession(rt, args.pathId);
    }
  } else {
    throw new Error("open_session needs session_id or path_id");
  }

  const conv = await ensureConversationForSession(rt, session);
  const now = nowSeconds();
  await rt.db.run("UPDATE mastery_sessions SET last_active_at = ? WHERE session_id = ?", now, session.session_id);
  session.last_active_at = now;

  const brief = await getBrief(rt, session.path_id, { sessionId: session.session_id, conversationId: conv.id, now });

  // Lazy card-pool catch-up sweep (pure DB checks, no polling loop).
  try {
    const sweep = await sweepCardPools(rt.db, { pathId: session.path_id, pool: rt.config.review.pool, now });
    if (sweep.enqueued.length > 0) await dispatchCardJobs(rt, session.path_id);
  } catch {
    // pool catch-up must never block opening a session
  }

  const running = await isConversationRunning(rt, conv.id);
  const recentPage = await conv.entries({ order: "descending" }, 30, undefined, rt.context);
  const recent = messagesFromEntries(recentPage.items.slice().reverse());

  return {
    session_id: session.session_id,
    path_id: session.path_id,
    title: session.title,
    pi_conversation_id: conv.id,
    open_cards: brief.open_cards,
    study_next: brief.study_next,
    due_review_count: brief.review.due_review_count,
    running,
    recent_entries: recent,
  };
}

export async function listSessions(
  rt: Runtime,
  pathId?: string,
): Promise<{ session_id: string; path_id: string; title: string; is_default: boolean; last_active_at: number; running: boolean; pi_conversation_id: number | null }[]> {
  const rows = await rt.db.all<SessionRow>(
    pathId
      ? "SELECT * FROM mastery_sessions WHERE path_id = ? ORDER BY is_default DESC, last_active_at DESC"
      : "SELECT * FROM mastery_sessions ORDER BY last_active_at DESC",
    ...(pathId ? [pathId] : []),
  );
  const out = [];
  for (const row of rows) {
    const running = row.pi_conversation_id !== null ? await isConversationRunning(rt, Number(row.pi_conversation_id)) : false;
    out.push({
      session_id: row.session_id,
      path_id: row.path_id,
      title: row.title,
      is_default: row.is_default === 1,
      last_active_at: row.last_active_at,
      running,
      pi_conversation_id: row.pi_conversation_id !== null ? Number(row.pi_conversation_id) : null,
    });
  }
  return out;
}

export interface SendMessageArgs {
  sessionId: string;
  text: string;
  clientMsgId: string;
  mode?: "queue" | "steer";
}

export interface SendMessageResult {
  accepted: true;
  submission_id: number;
  session_id: string;
  turn_id: number;
}

async function markConversationReceiptsReported(rt: Runtime, conversationId: number): Promise<void> {
  const session = await rt.db.get<SessionRow>("SELECT * FROM mastery_sessions WHERE pi_conversation_id = ?", String(conversationId));
  if (!session) return;
  const rows = await rt.db.all<{ interaction_id: string }>(
    "SELECT interaction_id FROM interactions WHERE path_id = ? AND status = 'graded' AND reported_at IS NULL AND conversation_id = ? AND voided = 0",
    session.path_id,
    String(conversationId),
  );
  if (rows.length > 0) await markReceiptsReported(rt.db, rows.map((r) => r.interaction_id), nowSeconds());
}

export async function sendMessage(rt: Runtime, args: SendMessageArgs): Promise<SendMessageResult> {
  const session = await rt.db.get<SessionRow>("SELECT * FROM mastery_sessions WHERE session_id = ?", args.sessionId);
  if (!session) throw new Error(`Session not found: ${args.sessionId}`);
  const conv = await ensureConversationForSession(rt, session);
  if (!args.text.trim()) throw new Error("Message text is empty");
  if (!args.clientMsgId.trim()) throw new Error("client_msg_id is required for idempotency");

  const submission: Submission = await conv.submit(
    {
      type: "input",
      content: args.text,
      requestId: args.clientMsgId,
      ...(args.mode === "steer" ? { whenBusy: "steer" as const } : {}),
    },
    rt.context,
  );

  const live = {
    sessionId: session.session_id,
    conversationId: conv.id,
    running: true,
    lastError: null as string | null,
    startedAt: Date.now(),
  };
  rt.live.set(session.session_id, live);

  // Background whole-run failover + reporting bookkeeping (MCP returns immediately).
  void (async () => {
    try {
      const result = await submitWithRoleFailover({
        conversation: conv,
        role: rt.config.models.tutor,
        content: args.text,
        requestId: args.clientMsgId,
        context: rt.context,
        firstSubmission: submission,
      });
      live.running = false;
      if (result.settled.status === "done") {
        live.lastError = null;
        await markConversationReceiptsReported(rt, conv.id).catch(() => {});
        // Post-turn card pool check (cheap DB sweep; dispatches durable writer tasks).
        try {
          const sweep = await sweepCardPools(rt.db, { pathId: session.path_id, pool: rt.config.review.pool, now: nowSeconds() });
          if (sweep.enqueued.length > 0) await dispatchCardJobs(rt, session.path_id);
        } catch {
          // ignore
        }
      } else {
        live.lastError = result.settled.reason ? `${result.settled.reason}${result.settled.detail ? `: ${result.settled.detail}` : ""}` : "unanswered";
      }
    } catch (error) {
      live.running = false;
      live.lastError = error instanceof Error ? error.message : String(error);
    }
  })();

  return { accepted: true, submission_id: submission.id, session_id: session.session_id, turn_id: submission.id };
}

export interface TurnUpdate {
  running: boolean;
  cursor: number;
  new_entries: PublicMessage[];
  partial_text: string;
  tool_activity: { call_id: string; name: string; status: string; output?: string }[];
  latest_receipts: (Record<string, unknown> & { interaction_id: string })[];
  last_error: string | null;
}

export async function getTurnUpdate(rt: Runtime, args: { sessionId: string; cursor?: number }): Promise<TurnUpdate> {
  const session = await rt.db.get<SessionRow>("SELECT * FROM mastery_sessions WHERE session_id = ?", args.sessionId);
  if (!session) throw new Error(`Session not found: ${args.sessionId}`);
  if (session.pi_conversation_id === null) {
    return { running: false, cursor: args.cursor ?? 0, new_entries: [], partial_text: "", tool_activity: [], latest_receipts: [], last_error: null };
  }
  const convId = Number(session.pi_conversation_id);
  const conv = await rt.harness.conversation(convId as never, rt.context);
  if (!conv) throw new Error(`Conversation ${convId} missing`);
  const liveDoc = await rt.harness.snapshot(LiveDoc, convId as never, rt.context);
  const running = Boolean(liveDoc?.run);

  let partialText = "";
  const genMessage = liveDoc?.generation?.message as { content?: { type?: string; text?: string }[] } | undefined;
  if (genMessage?.content) {
    for (const block of genMessage.content) {
      if (block?.type === "text" && typeof block.text === "string") partialText += block.text;
    }
  }
  const toolActivity = (liveDoc?.tools ?? []).map((t) => ({
    call_id: t.callId,
    name: t.name,
    status: t.status,
    ...(t.output ? { output: t.output.slice(0, 600) } : {}),
  }));

  const cursor = args.cursor ?? 0;
  const allNew = await collectConversationEntries(conv, rt.context, {
    minEntryId: cursor > 0 ? cursor + 1 : 1,
    maxEntries: 50_000,
  });
  const freshEntries = allNew.filter((e) => e.id > cursor);
  const newEntries = messagesFromEntries(freshEntries);
  const newCursor = freshEntries.length > 0 ? Math.max(cursor, freshEntries[freshEntries.length - 1]!.id) : cursor;

  const receiptRows = await rt.db.all<{ interaction_id: string; result_json: string | null }>(
    "SELECT interaction_id, result_json FROM interactions WHERE path_id = ? AND status = 'graded' AND reported_at IS NULL AND voided = 0 AND result_json IS NOT NULL ORDER BY updated_at DESC LIMIT 5",
    session.path_id,
  );
  const latestReceipts: (Record<string, unknown> & { interaction_id: string })[] = [];
  for (const row of receiptRows) {
    try {
      latestReceipts.push({ ...(JSON.parse(row.result_json!) as Record<string, unknown>), interaction_id: row.interaction_id });
    } catch {
      // ignore malformed
    }
  }

  const failure = liveDoc?.runFailure;
  const liveState = rt.live.get(session.session_id);
  const lastError = failure
    ? `${failure.reason}${failure.detail ? `: ${failure.detail}` : ""}`
    : (!running ? liveState?.lastError ?? null : null);

  return {
    running,
    cursor: newCursor,
    new_entries: newEntries,
    partial_text: partialText,
    tool_activity: toolActivity,
    latest_receipts: latestReceipts,
    last_error: lastError,
  };
}

export async function getMessages(
  rt: Runtime,
  args: { sessionId: string; limit?: number; beforeEntryId?: number },
): Promise<{ entries: PublicMessage[]; has_older: boolean }> {
  const session = await rt.db.get<SessionRow>("SELECT * FROM mastery_sessions WHERE session_id = ?", args.sessionId);
  if (!session) throw new Error(`Session not found: ${args.sessionId}`);
  if (session.pi_conversation_id === null) return { entries: [], has_older: false };
  const conv = await rt.harness.conversation(Number(session.pi_conversation_id) as never, rt.context);
  if (!conv) return { entries: [], has_older: false };
  const limit = Math.max(1, Math.min(200, Math.floor(args.limit ?? 30)));
  const query: { order: "descending"; maxEntryId?: number } = { order: "descending" };
  if (args.beforeEntryId !== undefined) query.maxEntryId = args.beforeEntryId - 1;
  const page = await conv.entries(query as never, limit + 1, undefined, rt.context);
  const hasOlder = page.items.length > limit;
  const items = page.items.slice(0, limit).reverse();
  return { entries: messagesFromEntries(items, true), has_older: hasOlder };
}

export async function cancelTurn(rt: Runtime, args: { sessionId: string }): Promise<{ aborted: boolean; withdrawn: number }> {
  const session = await rt.db.get<SessionRow>("SELECT * FROM mastery_sessions WHERE session_id = ?", args.sessionId);
  if (!session) throw new Error(`Session not found: ${args.sessionId}`);
  if (session.pi_conversation_id === null) return { aborted: false, withdrawn: 0 };
  const conv = await rt.harness.conversation(Number(session.pi_conversation_id) as never, rt.context);
  if (!conv) return { aborted: false, withdrawn: 0 };
  const res = await conv.abort(rt.context);
  const live = rt.live.get(session.session_id);
  if (live) {
    live.running = false;
    live.lastError = "aborted";
  }
  const withdrawn = Array.isArray((res as { withdrawn?: unknown[] }).withdrawn) ? (res as { withdrawn: unknown[] }).withdrawn.length : 0;
  return { aborted: true, withdrawn };
}

export async function exportSession(
  rt: Runtime,
  args: { sessionId: string; format?: "markdown" | "jsonl" },
): Promise<{ path: string; format: string; entry_count: number }> {
  const session = await rt.db.get<SessionRow>("SELECT * FROM mastery_sessions WHERE session_id = ?", args.sessionId);
  if (!session) throw new Error(`Session not found: ${args.sessionId}`);
  if (session.pi_conversation_id === null) throw new Error("Session has no conversation yet");
  const conv = await rt.harness.conversation(session.pi_conversation_id as never, rt.context);
  if (!conv) throw new Error("Conversation missing");
  const entries = await collectConversationEntries(conv, rt.context, { maxEntries: 50_000 });
  const messages = messagesFromEntries(entries, true);
  const format = args.format ?? "markdown";
  await mkdir(rt.config.resolved.paths.exportsDir, { recursive: true });
  const ext = format === "jsonl" ? "jsonl" : "md";
  const filePath = path.join(rt.config.resolved.paths.exportsDir, `session-${session.session_id}.${ext}`);
  if (format === "jsonl") {
    await writeFile(filePath, messages.map((m) => JSON.stringify(m)).join("\n") + "\n", "utf8");
  } else {
    const md = [`# ${session.title}`, "", `Session: ${session.session_id}`, `Path: ${session.path_id}`, ""];
    for (const m of messages) {
      if (!m.text) continue;
      md.push(`## ${m.role}${m.tool_name ? ` (${m.tool_name})` : ""}`, "", m.text, "");
    }
    await writeFile(filePath, md.join("\n"), "utf8");
  }
  return { path: filePath, format, entry_count: messages.length };
}

export async function searchPastTurnsForSession(
  rt: Runtime,
  args: { sessionId: string; query: string; limit?: number },
): Promise<{ query: string; matches: { source: string; entry_id?: number; legacy_message_id?: number | null; role: string; text: string; created_at?: number }[] }> {
  const session = await rt.db.get<SessionRow>("SELECT * FROM mastery_sessions WHERE session_id = ?", args.sessionId);
  if (!session) throw new Error(`Session not found: ${args.sessionId}`);
  if (session.pi_conversation_id === null) return { query: args.query, matches: [] };
  const conv = await rt.harness.conversation(session.pi_conversation_id as never, rt.context);
  if (!conv) return { query: args.query, matches: [] };
  const needle = args.query.trim().toLowerCase();
  const limit = Math.max(1, Math.min(20, Math.floor(args.limit ?? 5)));
  if (!needle) return { query: args.query, matches: [] };
  const entries = await collectConversationEntries(conv, rt.context, { maxEntries: 50_000 });
  const matches: { source: string; entry_id?: number; legacy_message_id?: number | null; role: string; text: string; created_at?: number }[] = [];
  for (const entry of entries) {
    if (entry.kind !== "pi.user" && entry.kind !== "pi.assistant") continue;
    const m = entryToPublicMessage(entry);
    if (m.text && m.text.toLowerCase().includes(needle)) {
      matches.push({ source: "conversation", entry_id: m.entry_id, role: m.role, text: m.text.slice(0, 800) });
    }
  }
  const legacy = await searchLegacyMessages(rt.db, session.path_id, args.query, { limit, maxChars: 1200 });
  for (const hit of legacy) {
    matches.push({ source: "legacy", legacy_message_id: hit.legacy_message_id, role: hit.role, text: hit.content, created_at: hit.created_at });
  }
  const conversation = matches.filter((m) => m.source === "conversation").slice(-limit);
  const legacyMatches = matches.filter((m) => m.source === "legacy");
  return { query: args.query, matches: [...conversation, ...legacyMatches] };
}

export { ensureCourseConversation, ensureDefaultSession, sessionForConversation, listPaths };
