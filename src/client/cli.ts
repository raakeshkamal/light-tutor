#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../config.js";

export interface RunClientOptions {
  configPath?: string;
  argv?: string[];
  flags?: Map<string, string[]>;
  booleans?: Set<string>;
}

interface McpToolResult {
  content?: ({ type: string; text?: string; data?: string; mimeType?: string })[];
  isError?: boolean;
}

function flagLast(flags?: Map<string, string[]>, name?: string): string | undefined {
  if (!flags || !name) return undefined;
  return flags.get(name)?.at(-1);
}

function extractJson(result: unknown): unknown {
  const res = result as McpToolResult;
  const text = res?.content?.find((c) => c.type === "text")?.text;
  if (!text) return res;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function failText(result: unknown): string | undefined {
  const res = result as McpToolResult;
  if (!res?.isError) return undefined;
  return res.content?.find((c) => c.type === "text")?.text ?? "Tool error";
}

async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ raw: unknown; data: unknown; error?: string }> {
  const raw = await client.callTool({ name, arguments: args });
  return { raw, data: extractJson(raw), error: failText(raw) };
}

function printCard(card: Record<string, unknown>): void {
  const prompt = String(card["prompt"] ?? "");
  const kind = `[${card["format"]} · ${card["kind"]} · ${card["objective"] ?? card["kp_id"] ?? ""}]`;
  output.write(`\n${kind}\n${prompt}\n`);
  const options = card["options"] as { label: string; body: string }[] | undefined;
  if (Array.isArray(options)) {
    for (const opt of options) output.write(`  ${opt.label}) ${opt.body}\n`);
  }
  if (card["why_due"]) output.write(`  (${card["why_due"]})\n`);
  output.write(`  question_id: ${card["question_id"]}\n`);
}

function printReceipt(receipt: Record<string, unknown> | undefined): void {
  if (!receipt) return;
  const verdict = String(receipt["result"] ?? receipt["status"] ?? "");
  output.write(`\n=> ${verdict}\n`);
  if (receipt["feedback"]) output.write(`${receipt["feedback"]}\n`);
  if (receipt["reference_answer"]) output.write(`Reference: ${receipt["reference_answer"]}\n`);
  if (receipt["explanation"] && receipt["format"] === "choice") output.write(`Explanation: ${receipt["explanation"]}\n`);
}

function printEntries(entries: unknown[]): void {
  for (const entry of entries) {
    const e = entry as { role?: string; text?: string; tool_name?: string };
    if (!e.text) continue;
    if (e.role === "user") output.write(`\nyou> ${e.text}\n`);
    else if (e.role === "assistant") output.write(`\ntutor> ${e.text}\n`);
    else if (e.role === "tool") output.write(`\n  [tool ${e.tool_name ?? ""}] ${e.text.slice(0, 200)}\n`);
  }
}

async function pollTurn(client: Client, sessionId: string, cursor: number, opts: { quiet?: boolean } = {}): Promise<{ cursor: number; running: boolean; lastError: string | null; finalText: string }> {
  let lastCursor = cursor;
  let finalText = "";
  let lastPrintedLen = 0;
  for (;;) {
    const { data, error } = await callTool(client, "get_turn_update", { session_id: sessionId, cursor: lastCursor });
    if (error) throw new Error(error);
    const update = data as {
      running: boolean;
      cursor: number;
      new_entries: unknown[];
      partial_text?: string;
      last_error?: string | null;
    };
    lastCursor = update.cursor;
    if (update.new_entries?.length) {
      printEntries(update.new_entries);
      for (const entry of update.new_entries) {
        const e = entry as { role?: string; text?: string };
        if (e.role === "assistant" && e.text) finalText = e.text;
      }
      lastPrintedLen = 0;
    } else if (update.partial_text && update.partial_text.length > lastPrintedLen && !opts.quiet) {
      // live partial line (overwrite)
      output.write(`\r\x1b[K… ${update.partial_text.slice(-160).replace(/\n/g, " ")}`);
      lastPrintedLen = update.partial_text.length;
    }
    if (!update.running) {
      if (lastPrintedLen > 0) output.write("\n");
      return { cursor: lastCursor, running: false, lastError: update.last_error ?? null, finalText };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function runNonInteractive(client: Client, flags: Map<string, string[]> | undefined): Promise<number> {
  const message = flagLast(flags, "message");
  if (!message) return 2;
  let sessionId = flagLast(flags, "session");
  const pathId = flagLast(flags, "path");
  if (!sessionId && pathId) {
    const opened = await callTool(client, "open_session", { path_id: pathId });
    if (opened.error) throw new Error(opened.error);
    sessionId = String((opened.data as { session_id: string }).session_id);
  }
  if (!sessionId) {
    const paths = (await callTool(client, "list_paths")).data as { path_id: string }[];
    if (!paths.length) throw new Error("No paths exist yet.");
    const opened = await callTool(client, "open_session", { path_id: paths[0]!.path_id });
    if (opened.error) throw new Error(opened.error);
    sessionId = String((opened.data as { session_id: string }).session_id);
  }
  const opened = await callTool(client, "open_session", { session_id: sessionId });
  if (opened.error) throw new Error(opened.error);
  let cursor = 0;
  const sent = await callTool(client, "send_message", { session_id: sessionId, text: message, client_msg_id: randomUUID() });
  if (sent.error) throw new Error(sent.error);
  const done = await pollTurn(client, sessionId, cursor, { quiet: true });
  cursor = done.cursor;
  const summary = { session_id: sessionId, answer: done.finalText, last_error: done.lastError, cursor };
  output.write(`${JSON.stringify(summary)}\n`);
  return done.lastError ? 1 : 0;
}

export async function runClient(opts: RunClientOptions = {}): Promise<number> {
  const cfg = loadConfig(opts.configPath);
  const url = `http://${cfg.mcp.host}:${cfg.mcp.port}/mcp`;
  const client = new Client({ name: "light-tutor-client", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));

  try {
    if (opts.flags?.has("message")) {
      return await runNonInteractive(client, opts.flags);
    }

    // Interactive thin client (no LLM inside).
    let sessionId: string | null = null;
    let pathId: string | null = null;
    let cursor = 0;
    let mode: "chat" | "review" = "chat";

    async function openPath(idOrName: string, newThread = false): Promise<void> {
      const paths = (await callTool(client, "list_paths")).data as { path_id: string; name: string }[];
      const match =
        paths.find((p) => p.path_id === idOrName) ??
        paths.find((p) => p.name.toLowerCase() === idOrName.toLowerCase()) ??
        paths.find((p) => p.name.toLowerCase().includes(idOrName.toLowerCase())) ??
        paths[Number.parseInt(idOrName, 10) - 1];
      if (!match) {
        output.write(`No course matches "${idOrName}".\n`);
        return;
      }
      const opened = await callTool(client, "open_session", { path_id: match.path_id, ...(newThread ? { new_thread: true } : {}) });
      if (opened.error) {
        output.write(`Error: ${opened.error}\n`);
        return;
      }
      const data = opened.data as {
        session_id: string;
        path_id: string;
        title: string;
        study_next: { action: string; kp_name?: string; reason?: string };
        due_review_count: number;
        open_cards: Record<string, unknown>[];
        recent_entries: unknown[];
      };
      sessionId = data.session_id;
      pathId = data.path_id;
      cursor = 0;
      output.write(`\nOpened: ${data.title} (session ${data.session_id})\n`);
      output.write(`Study next: ${data.study_next?.action} ${data.study_next?.kp_name ?? ""} — ${data.study_next?.reason ?? ""}\n`);
      output.write(`Due reviews: ${data.due_review_count}\n`);
      for (const card of data.open_cards ?? []) printCard(card);
      if (data.recent_entries?.length) {
        output.write("\n--- recent ---\n");
        printEntries(data.recent_entries.slice(-10));
      }
    }

    async function showInfo(): Promise<void> {
      output.write(
        JSON.stringify(
          {
            tutor: `${cfg.models.tutor.provider}/${cfg.models.tutor.model} (thinking ${cfg.models.tutor.thinking})`,
            assess: `${cfg.models.assess.provider}/${cfg.models.assess.model} (thinking ${cfg.models.assess.thinking})`,
            card_writer: `${cfg.models.card_writer.provider}/${cfg.models.card_writer.model} (thinking ${cfg.models.card_writer.thinking})`,
            desired_retention_default: cfg.review.desired_retention_default,
            format_mix: cfg.review.pool.format_mix,
          },
          null,
          2,
        ) + "\n",
      );
    }

    async function submitToOpenCard(answer: string): Promise<void> {
      if (!sessionId || !pathId) {
        output.write("Open a course first (/open <name>).\n");
        return;
      }
      const pile = await callTool(client, "review_pile", { path_id: pathId });
      if (pile.error) {
        output.write(`Error: ${pile.error}\n`);
        return;
      }
      const openCards = (pile.data as { open_cards: { question_id: string }[] }).open_cards ?? [];
      if (!openCards.length) {
        output.write("No open card to answer. Use /answer after a question is posed.\n");
        return;
      }
      const res = await callTool(client, "submit_answer", {
        session_id: sessionId,
        interaction_id: openCards[0]!.question_id,
        answer,
        client_answer_id: randomUUID(),
        wait: true,
      });
      if (res.error) {
        output.write(`Error: ${res.error}\n`);
        return;
      }
      const data = res.data as Record<string, unknown>;
      if (data["status"] === "needs_choice") output.write(`${String(data["message"] ?? "Could not map that choice — try a label like B.")}\n`);
      else if (data["status"] === "graded") printReceipt(data["receipt"] as Record<string, unknown>);
      else if (data["status"] === "ungraded") {
        output.write(`\nClarification needed: ${String((data as { clarification_prompt?: string }).clarification_prompt ?? "")}\n`);
      } else printReceipt(data);
    }

    async function reviewPileLoop(rl: ReturnType<typeof createInterface>): Promise<void> {
      if (!pathId) {
        output.write("Open a course first (/open <name>).\n");
        return;
      }
      const pile = await callTool(client, "review_pile", { path_id: pathId });
      if (pile.error) {
        output.write(`Error: ${pile.error}\n`);
        return;
      }
      const data = pile.data as {
        due_review_kp_count: number;
        cards: Record<string, unknown>[];
        preparing_jobs: number;
        open_cards: Record<string, unknown>[];
      };
      output.write(`\n[review] due KPs: ${data.due_review_kp_count}, pool cards: ${data.cards.length}, preparing jobs: ${data.preparing_jobs}\n`);
      if (data.open_cards?.length) {
        for (const c of data.open_cards) printCard(c);
        output.write("Type your answer (or /skip), or /chat to return to chat.\n");
      } else if (data.cards.length === 0) {
        output.write("No pool cards ready yet. Cards are being prepared in the background; try /review again shortly or use chat.\n");
        return;
      } else {
        const first = data.cards[0]! as { card_id: string; format: string; objective_name?: string; prompt: string; difficulty?: string };
        output.write(`Top card: [${first.format}] ${first.objective_name ?? ""} — ${first.prompt.slice(0, 120)}…\n`);
        output.write("Type /next to draw the top card, or /chat to return.\n");
      }
      for (;;) {
        const line = (await rl.question("[review] ")).trim();
        if (!line) continue;
        if (line === "/chat" || line === "/quit") return;
        if (line === "/next" || line === "/draw") {
          const drawn = await callTool(client, "draw_review", { path_id: pathId });
          if (drawn.error) output.write(`Error: ${drawn.error}\n`);
          else {
            const d = drawn.data as { status: string; card?: Record<string, unknown>; cards?: Record<string, unknown>[]; message?: string };
            if (d.status === "ok" && d.card) printCard(d.card);
            else if (d.status === "ok" && d.cards?.length) printCard(d.cards[0]!);
            else output.write(`${d.message ?? d.status}\n`);
          }
          continue;
        }
        if (line === "/skip") {
          const cards = (await callTool(client, "review_pile", { path_id: pathId })).data as { open_cards?: { question_id: string }[] };
          const qid = cards.open_cards?.[0]?.question_id;
          if (qid) {
            await callTool(client, "release_review", { interaction_id: qid });
            output.write("Released.\n");
          }
          continue;
        }
        await submitToOpenCard(line);
      }
    }

    const rl = createInterface({ input, output });
    output.write("LightTutor thin client (no LLM). /help for commands.\n");
    const paths = (await callTool(client, "list_paths")).data as { path_id: string; name: string; progress?: { acquired_kps: number; total_kps: number } }[];
    if (paths.length) {
      paths.forEach((p, i) => output.write(`  ${i + 1}. ${p.name} (${p.progress?.acquired_kps ?? 0}/${p.progress?.total_kps ?? 0}) — ${p.path_id}\n`));
      output.write("Open a course with /open <name|number|id>.\n");
    } else {
      output.write("No courses yet. Build one with the path-builder skill, or ask the Tutor once a path exists.\n");
    }

    for (;;) {
      const prompt = `${mode === "chat" ? "[chat]" : "[review]"}${sessionId ? "" : " (no course open)"}> `;
      const line = (await rl.question(prompt)).trim();
      if (!line) continue;
      if (line === "/quit" || line === "/exit") break;
      if (line === "/help") {
        output.write(
          `Commands:
  /paths                     list courses
  /open <name|#|id> [new]    open course (optionally a new thread)
  /sessions                  list sessions for the open course
  /review                    enter direct review-pile mode
  /due                       show due review queue
  /answer <text>             submit answer to the open card
  /progress                  course progress
  /outline                   course outline
  /info                      read-only model config
  /cancel                    abort running turn
  /export [md|jsonl]         export transcript
  /skills                    how to run kb-builder / path-builder
  /help /quit
Chat-mode typed lines go to the Tutor via send_message; /answer submits to an open card via submit_answer.`,
        );
        continue;
      }
      if (line === "/paths") {
        const list = (await callTool(client, "list_paths")).data as { path_id: string; name: string; progress?: { acquired_kps: number; total_kps: number }; due_review_count: number }[];
        for (const p of list) output.write(`${p.path_id}  ${p.name}  (${p.progress?.acquired_kps ?? 0}/${p.progress?.total_kps ?? 0}, due ${p.due_review_count})\n`);
        continue;
      }
      if (line.startsWith("/open")) {
        const parts = line.split(/\s+/u).slice(1);
        if (parts.length === 0) {
          output.write("Usage: /open <name|#|id> [new]\n");
          continue;
        }
        await openPath(parts[0]!, parts.includes("new"));
        continue;
      }
      if (line === "/sessions") {
        const sessions = (await callTool(client, "list_sessions", pathId ? { path_id: pathId } : {})).data as { session_id: string; title: string; is_default: boolean; running: boolean }[];
        for (const s of sessions) output.write(`${s.session_id}  ${s.title}${s.is_default ? " *" : ""}${s.running ? " (running)" : ""}\n`);
        continue;
      }
      if (line === "/skills") {
        output.write(
          "Skills run OUTSIDE the Tutor in their own harness sessions:\n" +
            "  kb-builder:   read skills/kb-builder/SKILL.md and run the kb CLI (bun src/cli.ts kb build <kb> --files ...)\n" +
            "  path-builder: read skills/path-builder/SKILL.md in a separate session connected to this MCP server; it calls validate_path/publish_path/revise_path.\n",
        );
        continue;
      }
      if (line === "/info") {
        await showInfo();
        continue;
      }
      if (line === "/cancel") {
        if (!sessionId) {
          output.write("No open session.\n");
          continue;
        }
        const res = await callTool(client, "cancel_turn", { session_id: sessionId });
        output.write(`${JSON.stringify(res.data)}\n`);
        continue;
      }
      if (line.startsWith("/export")) {
        if (!sessionId) {
          output.write("No open session.\n");
          continue;
        }
        const fmt = line.includes("jsonl") ? "jsonl" : "markdown";
        const res = await callTool(client, "export_session", { session_id: sessionId, format: fmt });
        output.write(`${JSON.stringify(res.data)}\n`);
        continue;
      }
      if (!sessionId || !pathId) {
        output.write("Open a course first (/open <name>).\n");
        continue;
      }
      if (line === "/due") {
        const res = await callTool(client, "review_queue", { path_id: pathId, limit: 10 });
        const q = res.data as { items: { kp_name: string; reason: string; forgetting_risk: number }[] };
        for (const item of q.items ?? []) output.write(`- ${item.kp_name} (risk ${(item.forgetting_risk ?? 0).toFixed(2)}): ${item.reason}\n`);
        if (!q.items?.length) output.write("Nothing due right now.\n");
        continue;
      }
      if (line === "/progress") {
        const res = await callTool(client, "get_progress", { path_id: pathId });
        const p = res.data as { name: string; acquired_kps: number; total_kps: number; due_review_count: number; modules: { name: string; acquired: number; total: number }[] };
        output.write(`${p.name}: ${p.acquired_kps}/${p.total_kps} acquired, due ${p.due_review_count}\n`);
        for (const m of p.modules ?? []) output.write(`  - ${m.name}: ${m.acquired}/${m.total}\n`);
        continue;
      }
      if (line === "/outline") {
        const res = await callTool(client, "get_outline", { path_id: pathId });
        output.write(`${String((res.data as { markdown?: string }).markdown ?? "")}\n`);
        continue;
      }
      if (line === "/review") {
        mode = "review";
        await reviewPileLoop(rl);
        mode = "chat";
        continue;
      }
      if (line.startsWith("/answer")) {
        const answer = line.slice("/answer".length).trim();
        if (!answer) {
          output.write("Usage: /answer <text>\n");
          continue;
        }
        await submitToOpenCard(answer);
        continue;
      }
      if (line.startsWith("/")) {
        output.write(`Unknown command ${line.split(/\s/u)[0]}. /help for commands.\n`);
        continue;
      }
      // Chat-mode: typed line → send_message, poll turn update
      const sent = await callTool(client, "send_message", { session_id: sessionId, text: line, client_msg_id: randomUUID() });
      if (sent.error) {
        output.write(`Error: ${sent.error}\n`);
        continue;
      }
      try {
        const done = await pollTurn(client, sessionId, cursor);
        cursor = done.cursor;
        if (done.lastError) output.write(`\n(last turn: ${done.lastError})\n`);
        const brief = await callTool(client, "get_brief", { path_id: pathId, session_id: sessionId });
        const openCards = (brief.data as { open_cards?: Record<string, unknown>[] }).open_cards ?? [];
        for (const card of openCards) {
          printCard(card);
          output.write("Answer with /answer <text> (or type /answer B for choice cards).\n");
        }
      } catch (error) {
        output.write(`Error polling turn: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    rl.close();
    return 0;
  } finally {
    await client.close().catch(() => {});
  }
}
