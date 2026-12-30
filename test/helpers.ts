import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { openDatabase, type Db } from "../src/db/database.js";
import { publishPath, type PathDraft } from "../src/domain/paths.js";
import { openInteractionFromSpec } from "../src/domain/review.js";
import type { RefereeDeps } from "../src/domain/referee.js";
import type { RetentionSettings } from "../src/domain/retention.js";
import type { PoolConfig } from "../src/domain/review.js";
import type { QuestionSpec } from "../src/domain/question-spec.js";

export interface TestDb {
  db: Db;
  dir: string;
  file: string;
  cleanup: () => Promise<void>;
}

export async function makeTempDb(): Promise<TestDb> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "light-tutor-test-"));
  const file = path.join(dir, "test.sqlite");
  const db = await openDatabase(file);
  return {
    db,
    dir,
    file,
    cleanup: async () => {
      await db.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export const testRetention: RetentionSettings = {
  desiredRetention: 0.9,
  enableShortTerm: true,
  learningStepsMinutes: [1, 10],
  relearningStepsMinutes: [10],
};

export const testPool: PoolConfig = {
  target_per_objective: 4,
  min_unseen_per_format: 1,
  format_mix: { choice: 0.5, qualitative: 0.5 },
  max_attempts: 3,
  retry_base_seconds: 60,
  max_parallel_jobs: 1,
};

export const testDeps: RefereeDeps = {
  retention: testRetention,
  graderConfigHash: "test-grader-v1",
  choiceGrading: "deterministic",
  shortExactFastPath: false,
};

export function sampleDraft(prefix = "t"): PathDraft {
  return {
    modules: [
      {
        id: `${prefix}_m0`,
        name: "Module Zero",
        objective: "Explain the basics.",
        order: 0,
        pass_threshold: 0.9,
        materials: [],
        knowledge_points: [
          { id: `${prefix}_m0_kp0`, name: "Define alpha", type: "memory", prerequisite_ids: [], topic_source_ids: [], required_visual_tasks: [] },
          { id: `${prefix}_m0_kp1`, name: "Reason about beta", type: "concept", prerequisite_ids: [`${prefix}_m0_kp0`], topic_source_ids: [], required_visual_tasks: [] },
        ],
      },
      {
        id: `${prefix}_m1`,
        name: "Module One",
        objective: "Apply the basics.",
        order: 1,
        pass_threshold: 0.9,
        materials: [],
        knowledge_points: [
          { id: `${prefix}_m1_kp0`, name: "Build gamma", type: "procedure", prerequisite_ids: [`${prefix}_m0_kp1`], topic_source_ids: [], required_visual_tasks: [] },
        ],
      },
    ],
  };
}

export async function seedCourse(db: Db, opts: { name?: string; draft?: PathDraft } = {}): Promise<{ pathId: string; draft: PathDraft }> {
  const draft = opts.draft ?? sampleDraft();
  const res = await publishPath(db, {
    draft,
    name: opts.name ?? "Test Course",
    goal: "Learn things",
    kb_name: null,
    sources: [],
    learner_profile: { teaching_strategy: "probe_first" },
  });
  if (!res.ok || !res.path_id) throw new Error(`publishPath failed: ${res.errors?.join("; ")}`);
  return { pathId: res.path_id, draft };
}

export function choiceSpec(overrides: Partial<Extract<QuestionSpec, { format: "choice" }>> = {}): Extract<QuestionSpec, { format: "choice" }> {
  return {
    format: "choice",
    prompt: "Which command builds the project without running it?",
    options: [
      { option_id: "o1", body: "cargo run" },
      { option_id: "o2", body: "cargo build" },
      { option_id: "o3", body: "cargo check --open" },
      { option_id: "o4", body: "cargo doc --serve" },
    ],
    expected_option_id: "o2",
    explanation: "cargo build compiles without running the binary.",
    difficulty: "medium",
    ...overrides,
  };
}

export function qualSpec(overrides: Partial<Extract<QuestionSpec, { format: "qualitative" }>> = {}): Extract<QuestionSpec, { format: "qualitative" }> {
  return {
    format: "qualitative",
    prompt: "Explain why cargo check is faster than cargo build.",
    reference_answer: "cargo check skips code generation and linking, only type-checking.",
    key_points: ["skips codegen", "skips linking"],
    accepted_terms: [],
    explanation: "cargo check performs only type checking.",
    difficulty: "medium",
    frozen_reference: false,
    ...overrides,
  };
}

export async function openStudyCard(
  db: Db,
  args: { pathId: string; kpId: string; spec: QuestionSpec; kind?: "study" | "probe" | "review"; countsForGate?: number; now?: number },
) {
  const result = await openInteractionFromSpec(db, {
    pathId: args.pathId,
    kpId: args.kpId,
    spec: args.spec,
    kind: args.kind ?? "study",
    ...(args.countsForGate !== undefined ? { countsForGate: args.countsForGate } : {}),
    now: args.now ?? 1000,
  });
  return result.interactions[0]!;
}

import { parseConfigObject, type ResolvedConfig } from "../src/config.js";

export function baseConfigObject(home: string): Record<string, unknown> {
  return {
    system: { home, synchronous: "NORMAL" },
    mcp: { host: "127.0.0.1", port: 8765, transport: "streamable_http", auth_token_env: null },
    providers: {
      openrouter: { base_url: "https://openrouter.ai/api/v1", api_key_env: "TEST_OR_KEY", api_key: null },
      litellm: { enabled: false, base_url: "http://127.0.0.1:4000/v1", api_key_env: null, api_key: null, models: [] },
    },
    models: {
      tutor: { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1214", thinking: "high", timeout_seconds: 300 },
      assess: { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1214", thinking: "max", timeout_seconds: 180 },
      card_writer: { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1214", thinking: "high", timeout_seconds: 240 },
    },
    assessment: { choice_grading: "deterministic", qualitative_max_kb_lookups: 2, short_exact_fast_path: false },
    tutor: {
      max_turns: 14,
      auto_brief: false,
      compaction: { enabled: true, reserve_tokens: 32768, keep_recent_tokens: 24000 },
      assess_subagent: { max_tool_rounds: 6, max_input_chars: 10000 },
    },
    prompts: { tutor: "./prompts/tutor.md", assess: "./prompts/assess.md", card_writer: "./prompts/card_writer.md", skills_dir: "./skills" },
    review: {
      desired_retention_default: 0.9,
      scheduler: "ts-fsrs",
      enable_short_term: true,
      learning_steps_minutes: [1, 10],
      relearning_steps_minutes: [10],
      pool: {
        target_per_objective: 10,
        min_unseen_per_format: 2,
        format_mix: { choice: 0.5, qualitative: 0.5 },
        max_attempts: 3,
        retry_base_seconds: 60,
        max_parallel_jobs: 1,
      },
    },
    kb: {
      embedding: { model: "cohere/embed-5-fast", dimensions: 8, batch_size: 3, timeout_seconds: 30, api_key_env: "TEST_OR_KEY", api_key: null },
      chunking: { target_tokens: 40, overlap_tokens: 8, chars_per_token: 4 },
      search: { vector_top_k: 10, bm25_top_k: 10, rrf_k: 60, rerank_top_k: 10, default_return_chunks: 5, max_context_tokens: 2000, vector_cache_max_mb: 64 },
      rerank: { model: "cohere/rerank-5-fast", url: "https://openrouter.ai/api/v1/rerank", timeout_seconds: 10, min_score: 0, api_key_env: "TEST_OR_KEY", api_key: null },
    },
  };
}

export function testConfig(home: string): ResolvedConfig {
  process.env["TEST_OR_KEY"] = "test-key";
  return parseConfigObject(baseConfigObject(home), `${home}/config.yaml`);
}

/** Deterministic 8-d unit vector based on keywords — no network. */
export function fakeEmbedVectors(texts: readonly string[]): Float32Array[] {
  const dims = 8;
  return texts.map((text) => {
    const v = new Float32Array(dims);
    const lower = text.toLowerCase();
    const keys: [string, number][] = [
      ["zephyr", 0], ["thread", 1], ["mutex", 2], ["cargo", 3],
      ["rust", 4], ["scheduler", 5], ["kernel", 6], ["hello", 7],
    ];
    for (const [kw, idx] of keys) v[idx] = (v[idx] ?? 0) + (lower.split(kw).length - 1);
    for (let i = 0; i < dims; i++) v[i] = (v[i] ?? 0) + 0.01;
    let s = 0;
    for (let i = 0; i < dims; i++) s += v[i]! * v[i]!;
    const inv = 1 / Math.sqrt(s);
    for (let i = 0; i < dims; i++) v[i] = v[i]! * inv;
    return v;
  });
}
