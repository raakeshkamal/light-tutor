import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { stringify as yamlStringify } from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openRuntime } from "../src/runtime/harness.js";
import type { Runtime } from "../src/runtime/state.js";
import { createMcpServer } from "../src/mcp/server.js";
import { FakeModels, type FakeResponse } from "./fake-model.js";
import { baseConfigObject, choiceSpec, qualSpec, sampleDraft } from "./helpers.js";
import { publishPath } from "../src/domain/paths.js";
import { openInteractionFromSpec, ensureCardPool } from "../src/domain/review.js";
import { saveAnswer, applyVerdict, getReceipt, type InteractionRow } from "../src/domain/referee.js";
import { commitCardDraftBatch, dispatchCardJobs, type CardWriterContextPack } from "../src/runtime/card-writer.js";
import { objectiveFingerprint } from "../src/domain/fingerprint.js";
import { findKp, parsePathMap } from "../src/domain/policy.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(cond: () => Promise<boolean> | boolean, timeoutMs = 10000, label = "condition"): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await sleep(40);
  }
}

async function writeTestConfig(home: string): Promise<string> {
  const cfg = baseConfigObject(home) as any;
  cfg.providers.openrouter.api_key_env = null;
  cfg.providers.openrouter.api_key = "test-key";
  cfg.kb.embedding.api_key_env = null;
  cfg.kb.embedding.api_key = "test-key";
  cfg.kb.rerank.api_key_env = null;
  cfg.kb.rerank.api_key = "test-key";
  delete process.env["OPENROUTER_API_KEY"];
  const file = path.join(home, "config.yaml");
  await writeFile(file, yamlStringify(cfg), "utf8");
  return file;
}

interface Env {
  home: string;
  configPath: string;
  fake: FakeModels;
  rt: Runtime;
  client: Client;
  mcpClose: () => Promise<void>;
}

async function setupEnv(opts: { fake?: FakeModels; configPath?: string; home?: string; openMcp?: boolean } = {}): Promise<Env> {
  const home = opts.home ?? (await mkdtemp(path.join(os.tmpdir(), "lt-rt-test-")));
  const configPath = opts.configPath ?? (await writeTestConfig(home));
  const fake = opts.fake ?? new FakeModels();
  const rt = await openRuntime({
    configPath,
    modelsOverride: fake.models,
    mutateConfig: (cfg) => {
      cfg.models.tutor.provider = "fake";
      cfg.models.tutor.model = "fake-tutor";
      cfg.models.tutor.thinking = "high";
      cfg.models.assess.provider = "fake";
      cfg.models.assess.model = "fake-assess";
      cfg.models.assess.thinking = "max";
      cfg.models.card_writer.provider = "fake";
      cfg.models.card_writer.model = "fake-writer";
      cfg.models.card_writer.thinking = "high";
    },
  });
  if (!opts.home) {
    cleanups.push(async () => {
      await rt.close();
      await rm(home, { recursive: true, force: true });
    });
  } else {
    cleanups.push(async () => {
      await rt.close();
      await rm(home, { recursive: true, force: true });
    });
  }

  let client: Client | null = null;
  let mcpClose = async () => {};
  if (opts.openMcp !== false) {
    const server = createMcpServer(rt);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: "lt-test-client", version: "0.1.0" });
    await client.connect(clientTransport);
    mcpClose = async () => {
      await client!.close().catch(() => {});
      await server.close().catch(() => {});
    };
  }
  return { home, configPath, fake, rt, client: client!, mcpClose };
}

async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const res = (await client.callTool({ name, arguments: args })) as { content?: { type: string; text?: string }[]; isError?: boolean };
  const text = res.content?.find((c) => c.type === "text")?.text ?? "";
  if (res.isError) throw new Error(`${name} failed: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function waitTurn(client: Client, sessionId: string, expectText: string, timeoutMs = 12000): Promise<{ entries: any[]; lastError: string | null }> {
  const start = Date.now();
  let cursor = 0;
  const entries: any[] = [];
  for (;;) {
    const update = (await callTool(client, "get_turn_update", { session_id: sessionId, cursor })) as {
      running: boolean;
      cursor: number;
      new_entries: any[];
      last_error?: string | null;
    };
    cursor = update.cursor ?? cursor;
    entries.push(...(update.new_entries ?? []));
    const assistantText = entries.filter((e) => e.role === "assistant").map((e) => e.text).join("\n");
    if (!update.running && assistantText.includes(expectText)) {
      return { entries, lastError: update.last_error ?? null };
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for turn. assistant="${assistantText}" last_error=${update.last_error}`);
    }
    await sleep(40);
  }
}

async function seedPath(env: Env, draft = sampleDraft(), name = "Test Course"): Promise<string> {
  const res = await publishPath(env.rt.db, {
    draft,
    name,
    goal: "Learn things",
    kb_name: null,
    sources: [],
    learner_profile: { teaching_strategy: "probe_first" },
  });
  if (!res.ok || !res.path_id) throw new Error(`publish failed: ${res.errors?.join("; ")}`);
  return res.path_id;
}

const QUIZ_CHOICE_ARGS = {
  format: "choice",
  prompt: "Which command builds the project without running it?",
  options: ["cargo run", "cargo build", "cargo check --open", "cargo doc --serve"],
  expected: "cargo build",
  explanation: "cargo build compiles without running the binary.",
  kp_id: "t_m0_kp0",
  kind: "study",
};

describe("runtime: MCP turn flow", () => {
  it("open_session → Tutor quiz tool → public card open → submit_answer choice grades deterministically; requestId dedupe", async () => {
    const env = await setupEnv();
    const pathId = await seedPath(env);

    const opened = (await callTool(env.client, "open_session", { path_id: pathId })) as any;
    expect(opened.session_id).toBeTruthy();
    expect(opened.pi_conversation_id).toBeGreaterThan(0);
    expect(opened.study_next.action).toBe("probe");
    expect(opened.study_next.kp_id).toBe("t_m0_kp0");
    const sessionId = opened.session_id as string;

    env.fake.queue("fake-tutor", { kind: "toolCall", name: "quiz", arguments: QUIZ_CHOICE_ARGS }, { kind: "text", text: "Question posed. What do you think?" });
    const sent = (await callTool(env.client, "send_message", {
      session_id: sessionId,
      text: "Let's start studying.",
      client_msg_id: "msg-1",
    })) as { accepted: boolean; submission_id: number };
    expect(sent.accepted).toBe(true);
    const turn = await waitTurn(env.client, sessionId, "Question posed");
    expect(turn.lastError).toBeNull();
    expect(turn.entries.some((e) => e.role === "assistant" && e.tool_calls?.includes("quiz"))).toBe(true);

    // Public card from get_brief: no private keys, one open card
    const brief = (await callTool(env.client, "get_brief", { path_id: pathId, session_id: sessionId })) as any;
    expect(brief.open_cards.length).toBe(1);
    const card = brief.open_cards[0];
    expect(card.format).toBe("choice");
    expect(card.kp_id).toBe("t_m0_kp0");
    expect(card.options.map((o: any) => o.label)).toEqual(["A", "B", "C", "D"]);
    const cardJson = JSON.stringify(card);
    expect(cardJson).not.toContain("expected_option_id");
    expect(cardJson).not.toContain("cargo build\"".slice(0, 0) + "explanation");
    expect(cardJson).not.toContain("expected");

    const row = await env.rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.question_id);
    expect(row?.status).toBe("open");
    expect(row?.kind).toBe("study");
    expect(row?.counts_for_gate).toBe(1);
    expect(row?.format).toBe("choice");
    const stored = JSON.parse(row!.question_json);
    expect(stored.objective_fingerprint).toBeTruthy();
    expect(stored.spec.expected_option_id).toBeTruthy();

    // Submit the correct option body → deterministic receipt, evidence, BKT 0.5
    const graded = (await callTool(env.client, "submit_answer", {
      session_id: sessionId,
      interaction_id: card.question_id,
      answer: "cargo build",
      client_answer_id: "ans-1",
      wait: true,
    })) as any;
    expect(graded.status).toBe("graded");
    expect(graded.receipt.format).toBe("choice");
    expect(graded.receipt.is_correct).toBe(true);
    expect(graded.receipt.explanation).toContain("cargo build");
    expect(graded.gate_passed_now).toBe(false);
    const gradedRow = await env.rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.question_id);
    expect(gradedRow?.status).toBe("graded");
    expect(gradedRow?.reported_at).toBeTruthy();
    const ev = await env.rt.db.get<{ n: number; quality: number }>("SELECT COUNT(*) AS n, MAX(quality) AS quality FROM evidence WHERE path_id = ?", pathId);
    expect(Number(ev?.n)).toBe(1);
    expect(Number(ev?.quality)).toBe(1);
    const st = await env.rt.db.get<{ mastery_score: number; gate_passed: number }>("SELECT mastery_score, gate_passed FROM kp_state WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
    expect(st?.mastery_score).toBeCloseTo(0.5, 10);
    expect(st?.gate_passed).toBe(0);

    // requestId dedupe: same client_msg_id returns the same submission id and adds no new user entry
    const entriesBefore = await env.rt.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM pi_entries WHERE conversation_id = ? AND record LIKE '%\"pi.user\"%'", opened.pi_conversation_id);
    env.fake.queue("fake-tutor", { kind: "text", text: "Second answer." });
    const firstSend = (await callTool(env.client, "send_message", { session_id: sessionId, text: "Repeat check", client_msg_id: "dup-msg" })) as { submission_id: number };
    await waitTurn(env.client, sessionId, "Second answer.");
    const again = (await callTool(env.client, "send_message", { session_id: sessionId, text: "Repeat check", client_msg_id: "dup-msg" })) as { submission_id: number };
    expect(again.submission_id).toBe(firstSend.submission_id);
    await sleep(120);
    const entriesAfter = await env.rt.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM pi_entries WHERE conversation_id = ? AND record LIKE '%\"pi.user\"%'", opened.pi_conversation_id);
    expect(Number(entriesAfter?.n)).toBe(Number(entriesBefore?.n) + 1);
    await env.mcpClose();
  });

  it("Assess subagent: blind child transcript, 3-tool allowlist, DB receipt, concept gate passes", async () => {
    const env = await setupEnv();
    const pathId = await seedPath(env);
    const opened = (await callTool(env.client, "open_session", { path_id: pathId })) as any;
    const sessionId = opened.session_id as string;

    // A Tutor chat turn with a unique secret phrase (must never reach the Assess child)
    env.fake.queue("fake-tutor", { kind: "text", text: "TUTOR_SECRET_PHRASE acknowledged." });
    await callTool(env.client, "send_message", { session_id: sessionId, text: "TUTOR_SECRET_PHRASE remember this", client_msg_id: "secret-msg" });
    await waitTurn(env.client, sessionId, "TUTOR_SECRET_PHRASE acknowledged.");

    // Open a qualitative study card on the concept objective and save an answer
    const card = await openInteractionFromSpec(env.rt.db, {
      pathId,
      kpId: "t_m0_kp1",
      spec: qualSpec(),
      kind: "study",
      now: 1000,
    });
    const interactionId = card.interactions[0]!.interaction_id;
    await saveAnswer(env.rt.db, { interactionId, answer: "cargo check skips codegen and linking, so it only type-checks", now: 1001 });

    // Script the blind Assess child: packet → verdict → done
    const answerId = interactionId;
    env.fake.queue(
      "fake-assess",
      { kind: "toolCall", name: "get_assessment_packet", arguments: { answer_id: answerId } },
      {
        kind: "toolCall",
        name: "submit_verdict",
        arguments: {
          result: "correct",
          feedback: "You covered both key points.",
          reference_answer: "cargo check skips code generation and linking.",
          confidence: 0.92,
          key_point_notes: ["skips codegen", "skips linking"],
          clarification_prompt: "",
        },
      },
      { kind: "text", text: "Verdict submitted." },
    );
    // Script the Tutor: assess tool → final feedback
    env.fake.queue(
      "fake-tutor",
      { kind: "toolCall", name: "assess", arguments: { answer_id: answerId } },
      { kind: "text", text: "Great explanation — you covered both points." },
    );
    await callTool(env.client, "send_message", { session_id: sessionId, text: "Please grade my answer.", client_msg_id: "assess-msg" });
    const turn = await waitTurn(env.client, sessionId, "Great explanation");
    expect(turn.lastError).toBeNull();

    // Committed from SQLite: evidence + concept gate + retention row
    const row = await env.rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", interactionId);
    expect(row?.status).toBe("graded");
    const receipt = await getReceipt(env.rt.db, interactionId);
    expect(receipt?.format).toBe("qualitative");
    if (receipt?.format === "qualitative") {
      expect(receipt.result).toBe("correct");
      expect(receipt.key_point_notes.length).toBe(2);
    }
    const st = await env.rt.db.get<{ gate_passed: number; qual_mastery: number }>("SELECT gate_passed, qual_mastery FROM kp_state WHERE path_id = ? AND kp_id = 't_m0_kp1'", pathId);
    expect(st?.gate_passed).toBe(1);
    expect(st?.qual_mastery).toBe(1);
    expect(Number((await env.rt.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM kp_retention WHERE path_id = ? AND kp_id = 't_m0_kp1'", pathId))?.n)).toBe(1);

    // Blindness: Assess requests never contain the Tutor's secret phrase or Tutor chat text
    const assessCalls = env.fake.calls.filter((c) => c.modelId === "fake-assess");
    expect(assessCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of assessCalls) {
      const json = JSON.stringify(call.messages);
      expect(json).not.toContain("TUTOR_SECRET_PHRASE");
      expect(json).not.toContain("Please grade my answer");
      expect(json).toContain("Assess subagent");
    }
    // The packet tool returned private packet fields to Assess only
    const packetCall = assessCalls.find((c) => c.response.kind === "toolCall" && c.response.name === "get_assessment_packet");
    expect(packetCall).toBeTruthy();
    // Assess child ran with exactly the 3 assess tools and maxTurns
    const pinRow = await env.rt.db.get<{ tool_task_id: string; result_json: string }>(
      "SELECT tool_task_id, result_json FROM applied_tool_calls WHERE tool_task_id LIKE 'assess-child:%' LIMIT 1",
    );
    expect(pinRow).toBeTruthy();
    const childId = Number(pinRow!.tool_task_id.split(":")[1]);
    const childConv = await env.rt.harness.conversation(childId as never, env.rt.context);
    expect(childConv).toBeTruthy();
    const agent = await childConv!.agent(env.rt.context);
    expect(agent.tools.map((t: any) => t.name).sort()).toEqual(["get_assessment_packet", "kb_search", "submit_verdict"]);
    expect(agent.maxTurns).toBe(env.rt.config.tutor.assess_subagent.max_tool_rounds);
    expect(agent.instructions ?? "").toContain("Assess subagent");
    await env.mcpClose();
  });

  it("whole-run failover: provider model_error retries fallback once then restores primary; non-retryable failures never fall back", async () => {
    const env = await setupEnv();
    const cfg = env.rt.config;
    (cfg.models.tutor as any).fallback = { provider: "fake", model: "fake-fallback", thinking: "high" };
    const pathId = await seedPath(env);
    const opened = (await callTool(env.client, "open_session", { path_id: pathId })) as any;
    const sessionId = opened.session_id as string;

    env.fake.queue("fake-tutor", { kind: "error", error: "429 Too Many Requests from upstream" }, { kind: "error", error: "429 Too Many Requests from upstream" });
    env.fake.queue("fake-fallback", { kind: "text", text: "Recovered via fallback." });
    await callTool(env.client, "send_message", { session_id: sessionId, text: "Hello", client_msg_id: "failover-1" });
    const turn = await waitTurn(env.client, sessionId, "Recovered via fallback.");
    expect(turn.lastError).toBeNull();
    expect(env.fake.calls.filter((c) => c.modelId === "fake-fallback").length).toBe(1);
    // Primary model restored after the fallback run
    const conv = await env.rt.harness.conversation(opened.pi_conversation_id, env.rt.context);
    const agent = await conv!.agent(env.rt.context);
    expect((agent.model as any)?.modelId).toBe("fake-tutor");

    // Non-retryable 401 does NOT fall back
    env.fake.calls.length = 0;
    env.fake.queue("fake-tutor", { kind: "error", error: "401 Unauthorized: invalid api key" }, { kind: "error", error: "401 Unauthorized: invalid api key" });
    await callTool(env.client, "send_message", { session_id: sessionId, text: "Again", client_msg_id: "failover-2" });
    await waitFor(async () => {
      const live = await callTool(env.client, "get_turn_update", { session_id: sessionId, cursor: 0 });
      const failure = (live as any).last_error as string | null;
      return Boolean(failure && failure.includes("model_error"));
    }, 8000, "non-retryable failure settles");
    expect(env.fake.calls.filter((c) => c.modelId === "fake-fallback").length).toBe(0);
    await env.mcpClose();
  });

  it("card writer: pool sweep enqueues job → durable task drafts → validated cards committed; duplicate submits idempotent", async () => {
    const env = await setupEnv();
    const cfg = env.rt.config;
    cfg.review.pool.target_per_objective = 2;
    cfg.review.pool.min_unseen_per_format = 1;
    cfg.review.pool.format_mix = { choice: 0.5, qualitative: 0.5 };
    const pathId = await seedPath(env);
    // Acquire kp0 directly
    await env.rt.db.run(
      "UPDATE kp_state SET gate_passed = 1, mastery_score = 1, provenance = 'system', acquired_at = 10, updated_at = 10 WHERE path_id = ? AND kp_id = 't_m0_kp0'",
      pathId,
    );
    await env.rt.db.run(
      `INSERT INTO kp_retention (path_id, kp_id, due_at, stability, difficulty, state, learning_steps, reps, lapses, scheduled_days, last_review_at)
       VALUES (?, 't_m0_kp0', 1000, 5, 4, 'review', 0, 2, 0, 2, 900)`,
      pathId,
    );

    env.fake.queue(
      "fake-writer",
      {
        kind: "toolCall",
        name: "submit_card_drafts",
        arguments: {
          drafts: [
            {
              format: "choice",
              prompt: "Which tool compiles a Rust crate without executing it?",
              options: ["cargo run", "cargo build", "cargo clean", "cargo init"],
              expected: "cargo build",
              explanation: "cargo build compiles without running.",
            },
            {
              format: "qualitative",
              prompt: "In your own words, explain what cargo check skips compared with cargo build.",
              reference_answer: "It skips code generation and linking; only type checking runs.",
              key_points: ["skips codegen", "skips linking"],
              explanation: "cargo check only performs type checking.",
            },
          ],
        },
      },
      { kind: "text", text: "Drafts submitted." },
    );

    // review_pile triggers the lazy sweep + dispatch
    const pile = (await callTool(env.client, "review_pile", { path_id: pathId })) as any;
    expect(pile.path_id).toBe(pathId);
    await waitFor(async () => {
      const row = await env.rt.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM review_cards WHERE path_id = ? AND status = 'active'", pathId);
      const job = await env.rt.db.get<{ status: string }>("SELECT status FROM card_jobs WHERE path_id = ? ORDER BY created_at DESC LIMIT 1", pathId);
      return Number(row?.n) === 2 && job?.status === "done";
    }, 12000, "card writer commits 2 cards");

    const cards = await env.rt.db.all<{ card_id: string; format: string; question_json: string; objective_fingerprint: string }>(
      "SELECT card_id, format, question_json, objective_fingerprint FROM review_cards WHERE path_id = ? AND status = 'active' ORDER BY card_id",
      pathId,
    );
    expect(cards.length).toBe(2);
    expect(cards.map((c) => c.format).sort()).toEqual(["choice", "qualitative"]);
    const pathRow = await env.rt.db.get<{ map_json: string }>("SELECT map_json FROM paths WHERE path_id = ?", pathId);
    const kp = findKp(parsePathMap(pathRow!.map_json), "t_m0_kp0")!.kp;
    expect(cards[0]!.objective_fingerprint).toBe(objectiveFingerprint({ id: kp.id, name: kp.name, type: String(kp.type) }));
    const marker = await env.rt.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM applied_tool_calls WHERE tool_task_id LIKE 'card-batch-committed:%'");
    expect(Number(marker?.n)).toBe(1);

    // Duplicate submit_card_drafts calls never duplicate rows (staged marker)
    const draftMarker = await env.rt.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM applied_tool_calls WHERE tool_task_id LIKE 'card-drafts:%'");
    expect(Number(draftMarker?.n)).toBe(1);

    // commitCardDraftBatch twice with the same contextPack/specs is idempotent
    const job = await env.rt.db.get<{ job_id: string }>("SELECT job_id FROM card_jobs WHERE path_id = ? ORDER BY created_at DESC LIMIT 1", pathId);
    const pack: CardWriterContextPack = {
      job_id: job!.job_id,
      path_id: pathId,
      kp_id: "t_m0_kp0",
      kp_name: "Define alpha",
      kp_type: "memory",
      objective: "Define alpha",
      kb_name: null,
      requested_counts: { choice: 1, qualitative: 1 },
      existing_stems: [],
      misconceptions: [],
    };
    const specs = [choiceSpec(), qualSpec()];
    const again = await commitCardDraftBatch(env.rt, pack, specs);
    expect(again.status).toBe("done");
    const countAfter = await env.rt.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM review_cards WHERE path_id = ? AND status = 'active'", pathId);
    expect(Number(countAfter?.n)).toBe(2);
    await env.mcpClose();
  });
});

describe("runtime restart & resume", () => {
  it("reopening the process resumes the same conversation and dispatches queued card jobs on startup", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "lt-restart-test-"));
    const configPath = await writeTestConfig(home);
    const fake = new FakeModels();
    const mutate = (cfg: any) => {
      cfg.models.tutor.provider = "fake";
      cfg.models.tutor.model = "fake-tutor";
      cfg.models.assess.provider = "fake";
      cfg.models.assess.model = "fake-assess";
      cfg.models.card_writer.provider = "fake";
      cfg.models.card_writer.model = "fake-writer";
      cfg.review.pool.target_per_objective = 1;
      cfg.review.pool.min_unseen_per_format = 0;
    };
    const { openSession, sendMessage, getTurnUpdate, getMessages } = await import("../src/runtime/sessions.js");
    const { enqueueCardJob } = await import("../src/domain/card-jobs.js");
    const { findKp, parsePathMap } = await import("../src/domain/policy.js");
    const { objectiveFingerprint } = await import("../src/domain/fingerprint.js");

    const rt1 = await openRuntime({ configPath, modelsOverride: fake.models, mutateConfig: mutate });
    let rt2: Runtime | undefined;
    try {
      const pub = await publishPath(rt1.db, { draft: sampleDraft(), name: "Restart Course", goal: "g", kb_name: null });
      const pathId = pub.path_id as string;
      const opened = await openSession(rt1, { pathId });
      const sessionId = opened.session_id;
      fake.queue("fake-tutor", { kind: "text", text: "First runtime answer." });
      await sendMessage(rt1, { sessionId, text: "hello before restart", clientMsgId: "restart-m1" });
      await waitFor(async () => {
        const upd = await getTurnUpdate(rt1, { sessionId, cursor: 0 });
        return !upd.running && upd.new_entries.some((e) => e.role === "assistant" && e.text.includes("First runtime answer."));
      }, 8000, "first turn completes");

      // Acquire kp0 and leave a queued card job without a pi task (simulating a crash before dispatch)
      await rt1.db.run(
        "UPDATE kp_state SET gate_passed = 1, mastery_score = 1, provenance = 'system', acquired_at = 10, updated_at = 10 WHERE path_id = ? AND kp_id = 't_m0_kp0'",
        pathId,
      );
      const pathRow = await rt1.db.get<{ map_json: string }>("SELECT map_json FROM paths WHERE path_id = ?", pathId);
      const kp = findKp(parsePathMap(pathRow!.map_json), "t_m0_kp0")!.kp;
      const fp = objectiveFingerprint({ id: kp.id, name: kp.name, type: String(kp.type) });
      await rt1.db.transaction((tx) =>
        enqueueCardJob(tx, { job_id: "job-resume", path_id: pathId, kp_id: "t_m0_kp0", objective_fingerprint: fp, requested_counts: { choice: 1, qualitative: 0 }, now: 20 }),
      );
      await rt1.close();

      // Queue the writer's script before reopening: startup dispatch should pick the queued job up.
      fake.queue(
        "fake-writer",
        {
          kind: "toolCall",
          name: "submit_card_drafts",
          arguments: {
            drafts: [
              {
                format: "choice",
                prompt: "Resumed job: which command builds without running?",
                options: ["cargo run", "cargo build", "cargo check", "cargo new"],
                expected: "cargo build",
                explanation: "cargo build compiles without running the binary.",
              },
            ],
          },
        },
        { kind: "text", text: "Saved." },
      );

      rt2 = await openRuntime({ configPath, modelsOverride: fake.models, mutateConfig: mutate });
      const opened2 = await openSession(rt2, { pathId });
      expect(opened2.pi_conversation_id).toBe(opened.pi_conversation_id);
      const msgs = await getMessages(rt2, { sessionId, limit: 50 });
      expect(msgs.entries.some((m) => m.role === "assistant" && m.text.includes("First runtime answer."))).toBe(true);
      expect(opened2.recent_entries.some((m: any) => m.text?.includes("First runtime answer."))).toBe(true);

      // Startup dispatched job-resume → writer drafts → committed card
      await waitFor(async () => {
        const job = await rt2!.db.get<{ status: string }>("SELECT status FROM card_jobs WHERE job_id = 'job-resume'");
        const cards = await rt2!.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM review_cards WHERE path_id = ? AND status = 'active'", pathId);
        return job?.status === "done" && Number(cards?.n) === 1;
      }, 12000, "resumed queued card job completes");

      // The resumed conversation can take another turn
      fake.queue("fake-tutor", { kind: "text", text: "Second runtime answer." });
      await sendMessage(rt2, { sessionId, text: "hello after restart", clientMsgId: "restart-m2" });
      await waitFor(async () => {
        const upd = await getTurnUpdate(rt2!, { sessionId, cursor: 0 });
        return !upd.running && upd.new_entries.some((e) => e.role === "assistant" && e.text.includes("Second runtime answer."));
      }, 8000, "second turn completes after restart");
    } finally {
      await rt2?.close().catch(() => {});
      await rt1.close().catch(() => {});
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("failover classification", () => {
  it("only provider-side model_error is fallback-eligible", async () => {
    const { isProviderModelFailure } = await import("../src/runtime/failover.js");
    const base = { status: "unanswered" as const };
    expect(isProviderModelFailure({ ...base, reason: "model_error", detail: "429 rate limit" })).toBe(true);
    expect(isProviderModelFailure({ ...base, reason: "model_error", detail: "503 upstream unavailable" })).toBe(true);
    expect(isProviderModelFailure({ ...base, reason: "model_error", detail: "400 bad request" })).toBe(false);
    expect(isProviderModelFailure({ ...base, reason: "model_error", detail: "401 Unauthorized" })).toBe(false);
    expect(isProviderModelFailure({ ...base, reason: "model_error", detail: "Compaction failed: Context too long" })).toBe(false);
    expect(isProviderModelFailure({ ...base, reason: "aborted" })).toBe(false);
    expect(isProviderModelFailure({ ...base, reason: "turn_limit" })).toBe(false);
    expect(isProviderModelFailure({ ...base, reason: "interrupted" })).toBe(false);
    expect(isProviderModelFailure({ status: "done", reason: "model_error" } as never)).toBe(false);
  });
});


describe("runtime: fixes for deferred goals, auto_brief, card-writer fallback", () => {
  it("defer_objective closes the open question on that objective so the learner is not stuck", async () => {
    const env = await setupEnv();
    const pathId = await seedPath(env);
    const opened = (await callTool(env.client, "open_session", { path_id: pathId })) as any;
    const card = await openInteractionFromSpec(env.rt.db, { pathId, kpId: "t_m0_kp0", spec: qualSpec(), kind: "study", now: 1000 });
    env.fake.queue(
      "fake-tutor",
      { kind: "toolCall", name: "defer_objective", arguments: { kp_id: "t_m0_kp0", note: "come back later" } },
      { kind: "text", text: "Deferred for now." },
    );
    await callTool(env.client, "send_message", { session_id: opened.session_id, text: "defer this objective", client_msg_id: "defer-1" });
    const turn = await waitTurn(env.client, opened.session_id, "Deferred for now.");
    expect(turn.lastError).toBeNull();
    const row = await env.rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.interactions[0]!.interaction_id);
    expect(row?.status).toBe("abandoned");
    const st = await env.rt.db.get<{ defer_note: string }>("SELECT defer_note FROM kp_state WHERE path_id = ? AND kp_id = 't_m0_kp0'", pathId);
    expect(st?.defer_note).toBe("come back later");
    await env.mcpClose();
  });

  it("auto_brief gives the course state to the Tutor on every request when enabled", async () => {
    const env = await setupEnv();
    const pathId = await seedPath(env);
    const opened = (await callTool(env.client, "open_session", { path_id: pathId })) as any;
    env.rt.config.tutor.auto_brief = true;
    env.fake.queue("fake-tutor", { kind: "text", text: "AUTO BRIEF OK" });
    await callTool(env.client, "send_message", { session_id: opened.session_id, text: "hello", client_msg_id: "auto-brief-1" });
    const turn = await waitTurn(env.client, opened.session_id, "AUTO BRIEF OK");
    expect(turn.lastError).toBeNull();
    const tutorCall = env.fake.calls.find((c) => c.modelId === "fake-tutor");
    expect(tutorCall).toBeTruthy();
    const systemTexts = tutorCall!.messages
      .filter((m) => m.role === "system")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
    expect(systemTexts.some((s) => s.includes("COURSE STATE") && s.includes("t_m0_kp0"))).toBe(true);
    await env.mcpClose();
  });

  it("card writer uses its fallback model on provider model_error (same seam as Tutor)", async () => {
    const env = await setupEnv();
    const cfg = env.rt.config as any;
    cfg.review.pool.target_per_objective = 2;
    cfg.review.pool.min_unseen_per_format = 1;
    cfg.review.pool.format_mix = { choice: 0.5, qualitative: 0.5 };
    cfg.models.card_writer.fallback = { provider: "fake", model: "fake-fallback", thinking: "high" };
    const pathId = await seedPath(env);
    await env.rt.db.run(
      "UPDATE kp_state SET gate_passed = 1, mastery_score = 1, provenance = 'system', acquired_at = 10, updated_at = 10 WHERE path_id = ? AND kp_id = 't_m0_kp0'",
      pathId,
    );
    await env.rt.db.run(
      `INSERT INTO kp_retention (path_id, kp_id, due_at, stability, difficulty, state, learning_steps, reps, lapses, scheduled_days, last_review_at)
       VALUES (?, 't_m0_kp0', 1000, 5, 4, 'review', 0, 2, 0, 2, 900)`,
      pathId,
    );
    env.fake.queue(
      "fake-writer",
      { kind: "error", error: "429 Too Many Requests from upstream" },
      { kind: "error", error: "429 Too Many Requests from upstream" },
    );
    env.fake.queue(
      "fake-fallback",
      {
        kind: "toolCall",
        name: "submit_card_drafts",
        arguments: {
          drafts: [
            {
              format: "choice",
              prompt: "Fallback card: which tool compiles a crate without running it?",
              options: ["cargo run", "cargo build", "cargo clean", "cargo init"],
              expected: "cargo build",
              explanation: "cargo build compiles without running.",
            },
            {
              format: "qualitative",
              prompt: "Fallback card: what does cargo check skip compared with cargo build?",
              reference_answer: "It skips codegen and linking; only type checking runs.",
              key_points: ["skips codegen", "skips linking"],
              explanation: "Only type checking runs.",
            },
          ],
        },
      },
      { kind: "text", text: "Saved via fallback." },
    );
    await callTool(env.client, "review_pile", { path_id: pathId });
    await waitFor(async () => {
      const cards = await env.rt.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM review_cards WHERE path_id = ? AND status = 'active'", pathId);
      const job = await env.rt.db.get<{ status: string }>("SELECT status FROM card_jobs WHERE path_id = ? ORDER BY created_at DESC LIMIT 1", pathId);
      return Number(cards?.n) === 2 && job?.status === "done";
    }, 12000, "card writer fallback completes");
    expect(env.fake.calls.filter((c) => c.modelId === "fake-fallback").length).toBeGreaterThanOrEqual(1);
    await env.mcpClose();
  });
});
