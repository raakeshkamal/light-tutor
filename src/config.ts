import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ThinkingSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export type ThinkingLevel = z.infer<typeof ThinkingSchema>;

const ApiKeyFields = {
  api_key_env: z.string().min(1).nullable().default(null),
  // Optional inline key so the single config file can live outside the repo (chmod 600).
  // api_key_env takes precedence when set and present in the environment.
  api_key: z.string().min(1).nullable().default(null),
};

const OpenRouterProviderSchema = z
  .object({
    base_url: z.string().url().default("https://openrouter.ai/api/v1"),
    ...ApiKeyFields,
  })
  .strict();

const BedrockProviderSchema = z
  .object({
    enabled: z.boolean().default(false),
    // Optional: sets AWS_REGION for the AWS SDK credential chain.
    region: z.string().min(1).nullable().default(null),
    // Optional: name of an env var holding an Amazon Bedrock bearer token; sets AWS_BEARER_TOKEN_BEDROCK.
    bearer_token_env: z.string().min(1).nullable().default(null),
  })
  .strict();

const LitellmModelSchema = z
  .object({
    id: z.string().min(1),
    context_window: z.number().int().positive(),
    max_tokens: z.number().int().positive(),
    reasoning: z.boolean().default(false),
    input: z.array(z.enum(["text", "image"])).min(1).default(["text"]),
  })
  .strict();

const LitellmProviderSchema = z
  .object({
    enabled: z.boolean().default(false),
    base_url: z.string().url(),
    ...ApiKeyFields,
    models: z.array(LitellmModelSchema).default([]),
  })
  .strict();

const FallbackSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1),
    thinking: ThinkingSchema.optional(),
  })
  .strict();

const RoleSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1),
    thinking: ThinkingSchema,
    timeout_seconds: z.number().positive(),
    fallback: FallbackSchema.optional(),
  })
  .strict();

const ModelsSchema = z
  .object({
    tutor: RoleSchema,
    assess: RoleSchema,
    card_writer: RoleSchema,
  })
  .strict();

const ConfigSchema = z
  .object({
    system: z
      .object({
        home: z.string().min(1),
        data_dir: z.string().min(1).optional(),
        synchronous: z.enum(["NORMAL", "FULL"]).default("NORMAL"),
      })
      .strict(),
    mcp: z
      .object({
        host: z.string().min(1).default("127.0.0.1"),
        port: z.number().int().min(1).max(65535).default(8765),
        transport: z.enum(["streamable_http", "stdio"]).default("streamable_http"),
        auth_token_env: z.string().min(1).nullable().default(null),
      })
      .strict(),
    providers: z
      .object({
        // All provider blocks are optional: the OpenRouter key is not forced when another provider is used.
        openrouter: OpenRouterProviderSchema.optional(),
        litellm: LitellmProviderSchema.optional(),
        bedrock: BedrockProviderSchema.optional(),
      })
      .strict(),
    models: ModelsSchema,
    assessment: z
      .object({
        choice_grading: z.enum(["deterministic", "assess"]).default("deterministic"),
        qualitative_max_kb_lookups: z.number().int().min(0).default(2),
        short_exact_fast_path: z.boolean().default(false),
      })
      .strict(),
    tutor: z
      .object({
        max_turns: z.number().int().min(1).default(14),
        auto_brief: z.boolean().default(false),
        compaction: z
          .object({
            enabled: z.boolean().default(true),
            reserve_tokens: z.number().int().min(0).default(32768),
            keep_recent_tokens: z.number().int().min(0).default(24000),
          })
          .strict(),
        assess_subagent: z
          .object({
            max_tool_rounds: z.number().int().min(1).default(6),
            max_input_chars: z.number().int().min(1000).default(10000),
          })
          .strict(),
      })
      .strict(),
    prompts: z
      .object({
        tutor: z.string().min(1),
        assess: z.string().min(1),
        card_writer: z.string().min(1),
        skills_dir: z.string().min(1),
      })
      .strict(),
    review: z
      .object({
        desired_retention_default: z.number().min(0.7).max(0.99).default(0.9),
        scheduler: z.literal("ts-fsrs").default("ts-fsrs"),
        enable_short_term: z.boolean().default(true),
        learning_steps_minutes: z.array(z.number().positive()).default([1, 10]),
        relearning_steps_minutes: z.array(z.number().positive()).default([10]),
        pool: z
          .object({
            target_per_objective: z.number().int().min(0).default(10),
            min_unseen_per_format: z.number().int().min(0).default(2),
            format_mix: z
              .object({
                choice: z.number().min(0).max(1).default(0.5),
                qualitative: z.number().min(0).max(1).default(0.5),
              })
              .strict(),
            max_attempts: z.number().int().min(1).default(3),
            retry_base_seconds: z.number().positive().default(60),
            max_parallel_jobs: z.number().int().min(1).default(1),
          })
          .strict(),
      })
      .strict(),
    kb: z
      .object({
        embedding: z
          .object({
            model: z.string().min(1),
            dimensions: z.number().int().positive(),
            // Optional OpenAI-compatible endpoint (e.g. a LiteLLM proxy); defaults to providers.openrouter.base_url.
            base_url: z.string().url().nullable().default(null),
            batch_size: z.number().int().positive().default(64),
            timeout_seconds: z.number().positive().default(120),
            ...ApiKeyFields,
          })
          .strict(),
        chunking: z
          .object({
            target_tokens: z.number().int().positive().default(700),
            overlap_tokens: z.number().int().min(0).default(100),
            chars_per_token: z.number().positive().default(4),
          })
          .strict(),
        search: z
          .object({
            vector_top_k: z.number().int().positive().default(30),
            bm25_top_k: z.number().int().positive().default(30),
            rrf_k: z.number().int().positive().default(60),
            rerank_top_k: z.number().int().positive().default(20),
            default_return_chunks: z.number().int().positive().default(5),
            max_context_tokens: z.number().int().positive().default(3000),
            vector_cache_max_mb: z.number().positive().default(512),
          })
          .strict(),
        rerank: z
          .object({
            enabled: z.boolean().default(true),
            model: z.string().min(1).default("cohere/rerank-5-fast"),
            url: z.string().url().default("https://openrouter.ai/api/v1/rerank"),
            timeout_seconds: z.number().positive().default(20),
            min_score: z.number().min(-1).max(1).default(0),
            ...ApiKeyFields,
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

type ParsedConfig = z.infer<typeof ConfigSchema>;
type OpenRouterConfig = z.infer<typeof OpenRouterProviderSchema>;
type LitellmConfig = z.infer<typeof LitellmProviderSchema>;
type BedrockConfig = z.infer<typeof BedrockProviderSchema>;

export type ConfigInput = Omit<ParsedConfig, "providers"> & {
  providers: { openrouter: OpenRouterConfig; litellm: LitellmConfig; bedrock: BedrockConfig };
};

export interface ResolvedPaths {
  configFile: string;
  home: string;
  dataDir: string;
  dbPath: string;
  kbDir: string;
  pagesDir: string;
  rawAssetsDir: string;
  exportsDir: string;
  promptTutor: string;
  promptAssess: string;
  promptCardWriter: string;
  skillsDir: string;
}

export interface ResolvedSecrets {
  openrouterApiKey: string;
  litellmApiKey: string;
  kbEmbeddingApiKey: string;
  kbRerankApiKey: string;
}

export type ResolvedConfig = ConfigInput & {
  resolved: {
    paths: ResolvedPaths;
    secrets: ResolvedSecrets;
  };
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function formatIssues(issues: z.ZodIssue[]): string {
  return issues
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`)
    .join("\n");
}

export function resolveConfigPath(explicitPath?: string): string {
  if (explicitPath) return path.resolve(explicitPath);
  if (process.env["DEEPTUTOR_CONFIG"]) return path.resolve(process.env["DEEPTUTOR_CONFIG"]!);
  const home = process.env["LIGHT_TUTOR_HOME"] ?? path.join(os.homedir(), "light-tutor");
  return path.join(home, "config.yaml");
}

function resolveEnvOrInline(opts: {
  where: string;
  envName: string | null | undefined;
  inline: string | null | undefined;
  fallback?: string;
  required: boolean;
  allowDummy?: boolean;
}): string {
  const envName = opts.envName ?? null;
  if (envName) {
    const value = process.env[envName];
    if (value && value.trim()) return value.trim();
  }
  if (opts.inline && opts.inline.trim()) return opts.inline.trim();
  if (opts.fallback && opts.fallback.trim()) return opts.fallback.trim();
  if (opts.allowDummy) return "local-provider-key";
  if (opts.required) {
    const hint = envName ? `set environment variable ${envName}` : "set api_key (or api_key_env naming a non-empty env var)";
    throw new ConfigError(`Missing secret for ${opts.where}: ${hint}.`);
  }
  return "";
}

function resolveRepoOrAbsolute(p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(REPO_ROOT, p);
}

export function parseConfigObject(raw: unknown, configFile: string): ResolvedConfig {
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(`Invalid config (${configFile}):\n${formatIssues(parsed.error.issues)}`);
  }
  const rawCfg = parsed.data;
  const openrouter: OpenRouterConfig = rawCfg.providers.openrouter ?? {
    base_url: "https://openrouter.ai/api/v1",
    api_key_env: null,
    api_key: null,
  };
  const litellm: LitellmConfig = rawCfg.providers.litellm ?? {
    enabled: false,
    base_url: "http://127.0.0.1:4000/v1",
    api_key_env: null,
    api_key: null,
    models: [],
  };
  const bedrock: BedrockConfig = rawCfg.providers.bedrock ?? { enabled: false, region: null, bearer_token_env: null };
  const cfg: ConfigInput = { ...rawCfg, providers: { openrouter, litellm, bedrock } };

  const openrouterApiKey = resolveEnvOrInline({
    where: "providers.openrouter",
    envName: openrouter.api_key_env,
    inline: openrouter.api_key,
    required: false,
  });
  const litellmApiKey = litellm.enabled
    ? resolveEnvOrInline({
        where: "providers.litellm",
        envName: litellm.api_key_env,
        inline: litellm.api_key,
        required: false,
        allowDummy: true,
      })
    : "";

  const providerConfigured = (provider: string): boolean => {
    if (provider === "openrouter") return openrouterApiKey.length > 0;
    if (provider === "litellm") return litellm.enabled;
    if (provider === "amazon-bedrock") return bedrock.enabled;
    return false;
  };
  const errors: string[] = [];
  for (const roleName of ["tutor", "assess", "card_writer"] as const) {
    const role = cfg.models[roleName];
    if (!providerConfigured(role.provider)) {
      errors.push(
        role.provider === "openrouter"
          ? `models.${roleName}.provider "openrouter" is used but no OpenRouter key is configured (set providers.openrouter.api_key_env or api_key)`
          : `models.${roleName}.provider "${role.provider}" is not a configured/enabled provider`,
      );
    }
    if (role.fallback && !providerConfigured(role.fallback.provider)) {
      errors.push(
        role.fallback.provider === "openrouter"
          ? `models.${roleName}.fallback.provider "openrouter" is used but no OpenRouter key is configured`
          : `models.${roleName}.fallback.provider "${role.fallback.provider}" is not a configured/enabled provider`,
      );
    }
  }
  if (litellm.enabled && litellm.models.length === 0) {
    errors.push("providers.litellm.enabled is true but providers.litellm.models is empty");
  }
  if (bedrock.enabled && bedrock.bearer_token_env) {
    const token = process.env[bedrock.bearer_token_env];
    if (!token || !token.trim()) errors.push(`providers.bedrock.bearer_token_env names ${bedrock.bearer_token_env} but the environment variable is empty`);
  }
  const mixSum = cfg.review.pool.format_mix.choice + cfg.review.pool.format_mix.qualitative;
  if (Math.abs(mixSum - 1) > 1e-6) errors.push(`review.pool.format_mix must sum to 1.0 (got ${mixSum})`);
  if (cfg.review.desired_retention_default < 0.7 || cfg.review.desired_retention_default > 0.99) {
    errors.push("review.desired_retention_default must be within [0.7, 0.99]");
  }
  const isLoopback = cfg.mcp.host === "127.0.0.1" || cfg.mcp.host === "::1";
  const authEnv = cfg.mcp.auth_token_env;
  const authValue = authEnv ? process.env[authEnv] : undefined;
  if (!isLoopback && !(authEnv && authValue && authValue.trim())) {
    errors.push(`mcp.host "${cfg.mcp.host}" is not loopback and no mcp.auth_token_env is set (set the env var too)`);
  }
  if (authEnv && !authValue) {
    errors.push(`mcp.auth_token_env names ${authEnv} but the environment variable is empty`);
  }
  if (errors.length) throw new ConfigError(`Invalid config (${configFile}):\n${errors.join("\n")}`);

  const home = cfg.system.home;
  const dataDir = cfg.system.data_dir ?? path.join(home, "data");
  const paths: ResolvedPaths = {
    configFile,
    home,
    dataDir,
    dbPath: path.join(dataDir, "deeptutor.sqlite"),
    kbDir: path.join(dataDir, "knowledge_bases"),
    pagesDir: path.join(dataDir, "page_images"),
    rawAssetsDir: path.join(dataDir, "raw_assets"),
    exportsDir: path.join(dataDir, "exports"),
    promptTutor: resolveRepoOrAbsolute(cfg.prompts.tutor),
    promptAssess: resolveRepoOrAbsolute(cfg.prompts.assess),
    promptCardWriter: resolveRepoOrAbsolute(cfg.prompts.card_writer),
    skillsDir: resolveRepoOrAbsolute(cfg.prompts.skills_dir),
  };


  const kbApiFallback = openrouterApiKey || litellmApiKey;
  const kbEmbeddingApiKey = resolveEnvOrInline({
    where: "kb.embedding",
    envName: cfg.kb.embedding.api_key_env,
    inline: cfg.kb.embedding.api_key,
    fallback: kbApiFallback,
    required: false,
  });
  const kbRerankApiKey = resolveEnvOrInline({
    where: "kb.rerank",
    envName: cfg.kb.rerank.api_key_env,
    inline: cfg.kb.rerank.api_key,
    fallback: kbApiFallback,
    required: false,
  });

  // pi-ai providers read their credentials from the environment.
  if (openrouterApiKey) process.env["OPENROUTER_API_KEY"] = openrouterApiKey;
  if (bedrock.region) process.env["AWS_REGION"] = bedrock.region;
  if (bedrock.enabled && bedrock.bearer_token_env) {
    process.env["AWS_BEARER_TOKEN_BEDROCK"] = process.env[bedrock.bearer_token_env]!.trim();
  }

  return { ...cfg, resolved: { paths, secrets: { openrouterApiKey, litellmApiKey, kbEmbeddingApiKey, kbRerankApiKey } } };
}

export function loadConfigFile(configFile: string): ResolvedConfig {
  let text: string;
  try {
    text = readFileSync(configFile, "utf8");
  } catch (error) {
    throw new ConfigError(`Cannot read config file ${configFile}: ${(error as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    throw new ConfigError(`Invalid YAML in ${configFile}: ${(error as Error).message}`);
  }
  return parseConfigObject(raw, configFile);
}

export function loadConfig(explicitPath?: string): ResolvedConfig {
  return loadConfigFile(resolveConfigPath(explicitPath));
}
