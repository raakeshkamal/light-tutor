import { describe, expect, it } from "bun:test";
import { ConfigError, parseConfigObject } from "../src/config.js";

function baseConfig(): any {
  return {
    system: { home: "/tmp/lt-home", synchronous: "NORMAL" },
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
      embedding: { model: "cohere/embed-5-fast", dimensions: 2048, batch_size: 64, timeout_seconds: 120, api_key_env: "TEST_OR_KEY", api_key: null },
      chunking: { target_tokens: 700, overlap_tokens: 100, chars_per_token: 4 },
      search: { vector_top_k: 30, bm25_top_k: 30, rrf_k: 60, rerank_top_k: 20, default_return_chunks: 5, max_context_tokens: 3000, vector_cache_max_mb: 512 },
      rerank: { model: "cohere/rerank-5-fast", url: "https://openrouter.ai/api/v1/rerank", timeout_seconds: 20, min_score: 0, api_key_env: "TEST_OR_KEY", api_key: null },
    },
  };
}

describe("strict config loader", () => {
  it("resolves secrets from env, derives paths, and sets OPENROUTER_API_KEY", () => {
    process.env["TEST_OR_KEY"] = "test-key-123";
    const resolved = parseConfigObject(baseConfig(), "/tmp/cfg.yaml");
    expect(resolved.resolved.secrets.openrouterApiKey).toBe("test-key-123");
    expect(resolved.resolved.secrets.kbEmbeddingApiKey).toBe("test-key-123");
    expect(resolved.resolved.secrets.kbRerankApiKey).toBe("test-key-123");
    expect(process.env["OPENROUTER_API_KEY"]).toBe("test-key-123");
    expect(resolved.resolved.paths.dbPath).toBe("/tmp/lt-home/data/deeptutor.sqlite");
    expect(resolved.resolved.paths.kbDir).toBe("/tmp/lt-home/data/knowledge_bases");
    expect(resolved.system.data_dir ?? "/tmp/lt-home/data").toBe("/tmp/lt-home/data");
  });

  it("accepts an inline api_key when the env var is absent", () => {
    delete process.env["TEST_OR_KEY"];
    const cfg = baseConfig();
    cfg.providers.openrouter.api_key = "inline-key-456";
    const resolved = parseConfigObject(cfg, "/tmp/cfg.yaml");
    expect(resolved.resolved.secrets.openrouterApiKey).toBe("inline-key-456");
  });

  it("rejects unknown keys with the exact field path", () => {
    const cfg = baseConfig() as Record<string, any>;
    cfg["review"]["pool"]["minUnseen"] = 2;
    expect(() => parseConfigObject(cfg, "/tmp/cfg.yaml")).toThrow(ConfigError);
    try {
      parseConfigObject(cfg, "/tmp/cfg.yaml");
    } catch (e) {
      expect((e as Error).message).toMatch(/review\.pool/);
    }
  });

  it("rejects format_mix not summing to 1 and invalid desired retention", () => {
    const cfg = baseConfig();
    cfg.review.pool.format_mix = { choice: 0.7, qualitative: 0.7 };
    expect(() => parseConfigObject(cfg, "/tmp/cfg.yaml")).toThrow(/format_mix/);

    const cfg2 = baseConfig();
    cfg2.review.desired_retention_default = 0.5;
    expect(() => parseConfigObject(cfg2, "/tmp/cfg.yaml")).toThrow(ConfigError);
  });

  it("requires loopback bind unless an auth token env is set", () => {
    process.env["TEST_OR_KEY"] = "test-key-123";
    const cfg = baseConfig();
    cfg.mcp.host = "0.0.0.0";
    expect(() => parseConfigObject(cfg, "/tmp/cfg.yaml")).toThrow(/not loopback/);

    process.env["TEST_MCP_TOKEN"] = "secret-token";
    cfg.mcp.auth_token_env = "TEST_MCP_TOKEN";
    const resolved = parseConfigObject(cfg, "/tmp/cfg.yaml");
    expect(resolved.mcp.host).toBe("0.0.0.0");
  });

  it("rejects unknown provider refs and missing secrets", () => {
    delete process.env["TEST_OR_KEY"];
    const cfg = baseConfig();
    expect(() => parseConfigObject(cfg, "/tmp/cfg.yaml")).toThrow(/Missing secret/);

    process.env["TEST_OR_KEY"] = "k";
    const cfg2 = baseConfig();
    cfg2.models.tutor.provider = "litellm"; // disabled
    expect(() => parseConfigObject(cfg2, "/tmp/cfg.yaml")).toThrow(/not a configured/);
  });
});
