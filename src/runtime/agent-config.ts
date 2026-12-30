import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { AgentChange, Conversation } from "@earendil-works/pi-durable";
import type { Runtime } from "./state.js";
import { roleModelRef } from "./providers.js";

export interface SessionRow {
  session_id: string;
  path_id: string;
  pi_conversation_id: string | null;
  title: string;
  is_default: number;
  created_at: number;
  last_active_at: number;
}

export function tutorAgentChange(rt: Runtime): AgentChange {
  const cfg = rt.config;
  const role = cfg.models.tutor;
  return {
    model: roleModelRef(role),
    thinkingLevel: role.thinking as AgentChange["thinkingLevel"],
    instructions: readFileSync(cfg.resolved.paths.promptTutor, "utf8"),
    extensions: [rt.tutorExtension, rt.backgroundTasksExtension],
    tools: rt.tutorTools,
    modelTools: rt.tutorTools,
    maxTurns: cfg.tutor.max_turns,
  };
}

export async function ensureDefaultSession(rt: Runtime, pathId: string): Promise<SessionRow> {
  const existing = await rt.db.get<SessionRow>(
    "SELECT * FROM mastery_sessions WHERE path_id = ? AND is_default = 1",
    pathId,
  );
  if (existing) return existing;
  const path = await rt.db.get<{ name: string }>("SELECT name FROM paths WHERE path_id = ?", pathId);
  if (!path) throw new Error(`Path not found: ${pathId}`);
  const now = Date.now() / 1000;
  const sessionId = randomUUID();
  await rt.db.run(
    "INSERT INTO mastery_sessions (session_id, path_id, pi_conversation_id, title, is_default, created_at, last_active_at) VALUES (?, ?, NULL, ?, 1, ?, ?)",
    sessionId,
    pathId,
    path.name,
    now,
    now,
  );
  const row = await rt.db.get<SessionRow>("SELECT * FROM mastery_sessions WHERE session_id = ?", sessionId);
  if (!row) throw new Error("Failed to create default mastery session");
  return row;
}

/**
 * Ensures the session row has a pi-durable conversation and returns the live handle.
 * Creates the conversation lazily on first use (no OS process).
 */
export async function ensureConversationForSession(rt: Runtime, session: SessionRow): Promise<Conversation> {
  const ctx = rt.context;
  const existingId = session.pi_conversation_id !== null ? Number(session.pi_conversation_id) : Number.NaN;
  if (Number.isSafeInteger(existingId)) {
    const existing = await rt.harness.conversation(existingId as never, ctx);
    if (existing) {
      await existing.configure(tutorAgentChange(rt), ctx);
      return existing;
    }
  }
  const conv = await rt.harness.createConversation(
    { ownership: { kind: "ownerless" }, agent: tutorAgentChange(rt) },
    ctx,
  );
  await rt.db.run(
    "UPDATE mastery_sessions SET pi_conversation_id = ?, last_active_at = ? WHERE session_id = ?",
    String(conv.id),
    Date.now() / 1000,
    session.session_id,
  );
  session.pi_conversation_id = String(conv.id);
  return conv;
}

/** Gets (or lazily creates) the course default session + conversation (used as background task anchor). */
export async function ensureCourseConversation(rt: Runtime, pathId: string): Promise<Conversation> {
  const session = await ensureDefaultSession(rt, pathId);
  return ensureConversationForSession(rt, session);
}

export async function sessionForConversation(
  rt: Pick<Runtime, "db">,
  conversationId: number,
): Promise<SessionRow> {
  const row = await rt.db.get<SessionRow>(
    "SELECT * FROM mastery_sessions WHERE pi_conversation_id = ?",
    String(conversationId),
  );
  if (!row) throw new Error(`Conversation ${conversationId} is not bound to a mastery session.`);
  return row;
}
