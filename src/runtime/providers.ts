import { createModels, createProvider, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { amazonBedrockProvider } from "@earendil-works/pi-ai/providers/amazon-bedrock";
import { stream as openaiStream, streamSimple as openaiStreamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import type { ResolvedConfig } from "../config.js";

export type RoleName = "tutor" | "assess" | "card_writer";
export type RoleConfig = ResolvedConfig["models"][RoleName];

export function createLitellmProvider(cfg: ResolvedConfig): Provider {
  const baseUrl = cfg.providers.litellm.base_url;
  const apiKey = cfg.resolved.secrets.litellmApiKey || "local-provider-key";
  return createProvider({
    id: "litellm",
    name: "LiteLLM",
    baseUrl,
    auth: {
      apiKey: {
        name: "Alternative provider",
        resolve: async () => ({ auth: { apiKey } }),
      },
    },
    models: cfg.providers.litellm.models.map((m) => ({
      id: m.id,
      name: m.id,
      api: "openai-completions" as const,
      provider: "litellm",
      baseUrl,
      input: m.input,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: m.reasoning,
      contextWindow: m.context_window,
      maxTokens: m.max_tokens,
    })),
    api: {
      "openai-completions": {
        stream: openaiStream as never,
        streamSimple: openaiStreamSimple as never,
      },
    },
  });
}

export interface ModelRegistryResult {
  models: Models;
}

/**
 * Builds the pi-ai Models collection: openrouterProvider() + optional LiteLLM peer provider,
 * then cross-checks every configured role model and fallback resolves.
 */
export function createModelRegistry(cfg: ResolvedConfig): Models {
  const models = createModels();
  // OpenRouter is only registered when a key exists (no forced OpenRouter key).
  if (cfg.resolved.secrets.openrouterApiKey) models.setProvider(openrouterProvider());
  if (cfg.providers.litellm.enabled) models.setProvider(createLitellmProvider(cfg));
  if (cfg.providers.bedrock.enabled) models.setProvider(amazonBedrockProvider() as never);

  const errors: string[] = [];
  for (const role of ["tutor", "assess", "card_writer"] as const) {
    const rc = cfg.models[role];
    if (!models.getModel(rc.provider, rc.model)) {
      errors.push(`models.${role}: ${rc.provider}/${rc.model} is not in the provider catalog`);
    }
    if (rc.fallback && !models.getModel(rc.fallback.provider, rc.fallback.model)) {
      errors.push(`models.${role}.fallback: ${rc.fallback.provider}/${rc.fallback.model} is not in the provider catalog`);
    }
  }
  if (errors.length > 0) throw new Error(`Model configuration error:\n${errors.join("\n")}`);
  return models;
}

export function roleModelRef(role: RoleConfig): { provider: string; modelId: string } {
  return { provider: role.provider, modelId: role.model };
}
