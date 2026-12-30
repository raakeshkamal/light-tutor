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
import { FakeModels } from "./fake-model.js";
import { baseConfigObject, choiceSpec, qualSpec, sampleDraft } from "./helpers.js";
import type { InteractionRow } from "../src/domain/referee.js";
import { openInteractionFromSpec } from "../src/domain/review.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch(() => {});
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function makeEnv(): Promise<{ rt: Runtime; client: Client; fake: FakeModels }> {
  const home = await mkdtemp(path.join(os.tmpdir(), "lt-mcp-test-"));
  const cfg = baseConfigObject(home) as any;
  cfg.providers.openrouter.api_key_env = null;
  cfg.providers.openrouter.api_key = "test-key";
  cfg.kb.embedding.api_key_env = null;
  cfg.kb.embedding.api_key = "test-key";
  cfg.kb.rerank.api_key_env = null;
  cfg.kb.rerank.api_key = "test-key";
  const configPath = path.join(home, "config.yaml");
  await writeFile(configPath, yamlStringify(cfg), "utf8");
  const fake = new FakeModels();
  const rt = await openRuntime({
    configPath,
    modelsOverride: fake.models,
    mutateConfig: (c) => {
      c.models.tutor.provider = "fake";
      c.models.tutor.model = "fake-tutor";
      c.models.assess.provider = "fake";
      c.models.assess.model = "fake-assess";
      c.models.card_writer.provider = "fake";
      c.models.card_writer.model = "fake-writer";
    },
  });
  const server = createMcpServer(rt);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "lt-mcp-test", version: "0.1.0" });
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await rt.close();
    await rm(home, { recursive: true, force: true });
  });
  return { rt, client, fake };
}

async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = (await client.callTool({ name, arguments: args })) as any;
  const text = res.content?.find((c: any) => c.type === "text")?.text ?? "";
  if (res.isError) throw new Error(`${name} failed: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

describe("MCP surface", () => {
  it("exposes the full tool catalog with correct role boundaries and read-only resources", async () => {
    const { rt, client } = await makeEnv();
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name);
    for (const expected of [
      "list_paths", "list_sessions", "open_session", "send_message", "submit_answer", "get_turn_update", "get_messages", "cancel_turn", "export_session",
      "review_queue", "review_pile", "start_review_card", "draw_review", "release_review", "retire_review_card", "set_review_target", "cancel_review_preparation", "get_progress", "get_outline",
      "get_brief", "kb_search", "read_source", "read_page_image", "list_kb_documents", "get_kb_toc", "kb_list", "kb_status", "search_past_turns",
      "validate_path", "preview_path_revision", "publish_path", "revise_path",
    ]) {
      expect(names).toContain(expected);
    }
    // Tutor in-process tools: never path writes / KB build / model-set / compaction
    const tutorNames = rt.tutorTools.map((t) => t.name);
    expect(tutorNames).toContain("get_brief");
    expect(tutorNames).toContain("quiz");
    expect(tutorNames).toContain("assess");
    expect(tutorNames).toContain("give_hint");
    expect(tutorNames).toContain("draw_review");
    for (const forbidden of ["publish_path", "revise_path", "validate_path", "preview_path_revision", "compact", "set_model"]) {
      expect(tutorNames).not.toContain(forbidden);
    }
    // Assess: exactly 3 tools; Card writer: exactly 2
    expect(rt.assessTools.map((t) => t.name).sort()).toEqual(["get_assessment_packet", "kb_search", "submit_verdict"]);
    expect(rt.cardWriterTools.map((t) => t.name).sort()).toEqual(["kb_search", "submit_card_drafts"]);

    // Resources
    const resources = await client.listResources();
    expect(resources.resources.map((r) => r.uri)).toContain("deeptutor://paths");
    const pathsRead = await client.readResource({ uri: "deeptutor://paths" });
    const text = (pathsRead.contents[0] as { text?: string }).text ?? "[]";
    expect(Array.isArray(JSON.parse(text))).toBe(true);
  });

  it("skill path workflow: validate_path → publish_path → preview_path_revision → revise_path (CAS conflict)", async () => {
    const { rt, client } = await makeEnv();
    const draft = sampleDraft("s");
    const validation = await callTool(client, "validate_path", { draft });
    expect(validation.ok).toBe(true);
    expect(validation.stats).toEqual({ modules: 2, knowledge_points: 3 });

    const published = await callTool(client, "publish_path", {
      draft,
      name: "Skill Course",
      goal: "Master the basics",
      kb_name: null,
      learner_profile: { teaching_strategy: "teach_first" },
    });
    expect(published.ok).toBe(true);
    const pathId = published.path_id as string;
    const paths = await callTool(client, "list_paths", {});
    expect(paths.some((p: any) => p.path_id === pathId)).toBe(true);
    expect(paths.find((p: any) => p.path_id === pathId).progress).toEqual({ acquired_kps: 0, total_kps: 3 });

    const revised = sampleDraft("s");
    revised.modules[1]!.knowledge_points = [
      { id: "s_m1_kp1", name: "New objective", type: "concept", prerequisite_ids: ["s_m0_kp1"], topic_source_ids: [], required_visual_tasks: [] },
    ];
    const preview = await callTool(client, "preview_path_revision", { path_id: pathId, draft: revised });
    expect(preview.ok).toBe(true);
    expect(preview.diff.added_kps).toEqual(["s_m1_kp1"]);
    expect(preview.diff.removed_kps).toEqual(["s_m1_kp0"]);

    const conflict = await callTool(client, "revise_path", { path_id: pathId, draft: revised, base_revision: 7 });
    expect(conflict.ok).toBe(false);
    expect(conflict.conflict).toBe(true);
    const ok = await callTool(client, "revise_path", { path_id: pathId, draft: revised, base_revision: 1 });
    expect(ok.ok).toBe(true);
    expect(ok.revision).toBe(2);

    // Resource template read
    const progressRead = await client.readResource({ uri: `deeptutor://paths/${pathId}/progress` });
    const progress = JSON.parse((progressRead.contents[0] as { text: string }).text);
    expect(progress.path_id).toBe(pathId);
    expect(progress.total_kps).toBe(3);
    const outlineRead = await client.readResource({ uri: `deeptutor://paths/${pathId}/outline` });
    expect((outlineRead.contents[0] as { text: string }).text).toContain("Skill Course");
    void rt;
  });

  it("direct MCP submit_answer on a qualitative card runs the Assess task and returns the committed receipt", async () => {
    const { rt, client, fake } = await makeEnv();
    const draft = sampleDraft("q");
    const published = await callTool(client, "publish_path", { draft, name: "Qual Course", goal: "x", kb_name: null });
    const pathId = published.path_id as string;
    const opened = await callTool(client, "open_session", { path_id: pathId });
    const sessionId = opened.session_id as string;

    // Tutor poses a qualitative question on the concept KP via the quiz tool
    fake.queue(
      "fake-tutor",
      {
        kind: "toolCall",
        name: "quiz",
        arguments: {
          format: "qualitative",
          prompt: "Explain why cargo check is faster than cargo build.",
          reference_answer: "cargo check skips code generation and linking.",
          key_points: ["skips codegen", "skips linking"],
          explanation: "cargo check only type-checks.",
          kp_id: "q_m0_kp1",
          kind: "study",
        },
      },
      { kind: "text", text: "Please explain it in your own words." },
    );
    await callTool(client, "send_message", { session_id: sessionId, text: "Ask me something.", client_msg_id: "q-msg-1" });
    // wait for turn
    let cursor = 0;
    let settled = false;
    for (let i = 0; i < 200 && !settled; i++) {
      const upd = await callTool(client, "get_turn_update", { session_id: sessionId, cursor });
      cursor = upd.cursor;
      if (!upd.running && upd.new_entries?.some((e: any) => e.role === "assistant" && (e.text ?? "").includes("own words"))) settled = true;
      else await sleep(40);
    }
    expect(settled).toBe(true);
    const brief = await callTool(client, "get_brief", { path_id: pathId, session_id: sessionId });
    expect(brief.open_cards.length).toBe(1);
    const card = brief.open_cards[0];
    expect(card.format).toBe("qualitative");
    expect(JSON.stringify(card)).not.toContain("skips codegen");

    // Script Assess for the direct submit_answer path
    fake.queue(
      "fake-assess",
      { kind: "toolCall", name: "get_assessment_packet", arguments: { answer_id: card.question_id } },
      {
        kind: "toolCall",
        name: "submit_verdict",
        arguments: {
          result: "correct",
          feedback: "You got both points.",
          reference_answer: "cargo check skips codegen and linking.",
          confidence: 0.9,
          key_point_notes: ["skips codegen", "skips linking"],
          clarification_prompt: "",
        },
      },
      { kind: "text", text: "Done." },
    );
    const result = await callTool(client, "submit_answer", {
      session_id: sessionId,
      interaction_id: card.question_id,
      answer: "cargo check skips codegen and linking, only type-checking",
      client_answer_id: "q-answer-1",
      wait: true,
    });
    expect(result.status).toBe("graded");
    expect(result.receipt.format).toBe("qualitative");
    expect(result.receipt.result).toBe("correct");
    expect(result.receipt.feedback).toBe("You got both points.");
    const row = await rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", card.question_id);
    expect(row?.status).toBe("graded");
    const st = await rt.db.get<{ gate_passed: number; qual_mastery: number }>("SELECT gate_passed, qual_mastery FROM kp_state WHERE path_id = ? AND kp_id = 'q_m0_kp1'", pathId);
    expect(st?.gate_passed).toBe(1);
    expect(st?.qual_mastery).toBe(1);
  });
});


describe("MCP fixes: ungraded leak + choice second opinion", () => {
  it("ungraded qualitative verdict returns status ungraded (not graded) and never leaks the reference answer", async () => {
    const { rt, client, fake } = await makeEnv();
    const draft = sampleDraft("u");
    const published = await callTool(client, "publish_path", { draft, name: "Ungraded Course", goal: "x", kb_name: null });
    const pathId = published.path_id as string;
    const opened = await callTool(client, "open_session", { path_id: pathId });
    const card = await openInteractionFromSpec(rt.db, { pathId, kpId: "u_m0_kp0", spec: qualSpec(), kind: "study", now: 1000 });
    const interactionId = card.interactions[0]!.interaction_id;
    fake.queue(
      "fake-assess",
      { kind: "toolCall", name: "get_assessment_packet", arguments: { answer_id: interactionId } },
      {
        kind: "toolCall",
        name: "submit_verdict",
        arguments: {
          result: "ungraded",
          clarification_prompt: "What do you mean by faster?",
          feedback: "The learner asked a question instead of answering.",
          reference_answer: "SECRET REFERENCE skips codegen and linking.",
          confidence: 0.2,
          key_point_notes: [],
        },
      },
      { kind: "text", text: "Ungraded." },
    );
    const res = await callTool(client, "submit_answer", {
      session_id: opened.session_id,
      interaction_id: interactionId,
      answer: "what do you mean by faster?",
      client_answer_id: "ungraded-1",
      wait: true,
    });
    expect(res.status).toBe("ungraded");
    expect(res.status).not.toBe("graded");
    expect(JSON.stringify(res)).not.toContain("SECRET REFERENCE");
    const row = await rt.db.get<InteractionRow>("SELECT * FROM interactions WHERE interaction_id = ?", interactionId);
    expect(row?.status).toBe("open");
    expect(row?.result_json ?? "").not.toContain("SECRET REFERENCE");
  });

  it("a wrong deterministic choice gets an Assess second opinion through MCP submit_answer", async () => {
    const { rt, client, fake } = await makeEnv();
    const draft = sampleDraft("c");
    const published = await callTool(client, "publish_path", { draft, name: "Choice Course", goal: "x", kb_name: null });
    const pathId = published.path_id as string;
    const opened = await callTool(client, "open_session", { path_id: pathId });
    const card = await openInteractionFromSpec(rt.db, { pathId, kpId: "c_m0_kp0", spec: choiceSpec(), kind: "study", now: 1000 });
    const interactionId = card.interactions[0]!.interaction_id;
    fake.queue(
      "fake-assess",
      { kind: "toolCall", name: "get_assessment_packet", arguments: { answer_id: interactionId } },
      {
        kind: "toolCall",
        name: "submit_verdict",
        arguments: {
          result: "incorrect",
          feedback: "cargo run executes the crate; cargo build only compiles.",
          reference_answer: "cargo build",
          confidence: 0.92,
          key_point_notes: [],
          clarification_prompt: "",
        },
      },
      { kind: "text", text: "Second opinion: incorrect." },
    );
    const res = await callTool(client, "submit_answer", {
      session_id: opened.session_id,
      interaction_id: interactionId,
      answer: "cargo run",
      client_answer_id: "choice-wrong-1",
      wait: true,
    });
    expect(res.status).toBe("graded");
    expect(res.receipt.result).toBe("incorrect");
    expect(fake.calls.some((c) => c.modelId === "fake-assess")).toBe(true);
    const ev = await rt.db.get<{ result: string; learner_answer: string }>("SELECT result, learner_answer FROM evidence WHERE interaction_id = ?", interactionId);
    expect(ev?.result).toBe("incorrect");
    expect(ev?.learner_answer).toBe("cargo run");
  });
});
