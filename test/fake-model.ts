import { createModels, createProvider, type Provider } from "@earendil-works/pi-ai/models";
type ModelsRegistry = ReturnType<typeof createModels>;
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

export type FakeResponse =
  | { kind: "text"; text: string }
  | { kind: "toolCall"; name: string; arguments: Record<string, unknown>; id?: string }
  | { kind: "error"; error: string };

export interface FakeCall {
  modelId: string;
  messages: { role?: string; content?: unknown }[];
  response: FakeResponse;
}

const DEFAULT_MODEL_IDS = ["fake-tutor", "fake-assess", "fake-writer", "fake-fallback"];

/**
 * Scripted fake pi-ai Provider for tests: registers models that respond with queued
 * text, tool-call, or error responses — exercising the real pi-durable loop with zero keys.
 */
export class FakeModels {
  readonly calls: FakeCall[] = [];
  private queues = new Map<string, FakeResponse[]>();
  private fallbackHandlers = new Map<string, (messages: { role?: string; content?: unknown }[]) => FakeResponse>();
  private toolCallCounter = 0;
  private readonly modelIds: string[];
  private readonly modelObjects: Record<string, unknown>[];
  private readonly modelRegistry: ModelsRegistry;

  constructor(modelIds: string[] = DEFAULT_MODEL_IDS) {
    this.modelIds = modelIds;
    const baseUrl = "http://127.0.0.1:1";
    this.modelObjects = modelIds.map((id) => ({
      id,
      name: id,
      api: "openai-completions" as const,
      provider: "fake",
      baseUrl,
      input: ["text", "image"] as ("text" | "image")[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 128000,
      maxTokens: 16384,
    }));
    const handler = (model: { id: string; provider: string; api: string }, context: { messages?: { role?: string; content?: unknown }[] }) => this.stream(model, context);
    const provider: Provider = createProvider({
      id: "fake",
      name: "Fake",
      baseUrl,
      auth: { apiKey: { name: "fake key", resolve: async () => ({ auth: { apiKey: "fake-key" } }) } },
      models: this.modelObjects as never,
      api: {
        "openai-completions": {
          stream: handler as never,
          streamSimple: handler as never,
        },
      },
    });
    this.modelRegistry = createModels();
    this.modelRegistry.setProvider(provider);
  }

  get models(): ModelsRegistry {
    return this.modelRegistry;
  }

  queue(modelId: string, ...responses: FakeResponse[]): void {
    const q = this.queues.get(modelId) ?? [];
    q.push(...responses);
    this.queues.set(modelId, q);
  }

  clearQueues(): void {
    this.queues.clear();
  }

  onEmpty(modelId: string, fn: (messages: { role?: string; content?: unknown }[]) => FakeResponse): void {
    this.fallbackHandlers.set(modelId, fn);
  }

  private nextResponse(modelId: string, messages: { role?: string; content?: unknown }[]): FakeResponse {
    const q = this.queues.get(modelId);
    if (q && q.length > 0) return q.shift()!;
    const handler = this.fallbackHandlers.get(modelId);
    if (handler) return handler(messages);
    return { kind: "text", text: `(no scripted response for ${modelId})` };
  }

  private stream(model: { id: string; provider: string; api: string }, context: { messages?: { role?: string; content?: unknown }[] }) {
    const es = createAssistantMessageEventStream();
    const modelId = model.id;
    const messages = context.messages ?? [];
    const response = this.nextResponse(modelId, messages);
    this.calls.push({ modelId, messages, response });

    const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const baseMsg = {
      role: "assistant" as const,
      api: model.api,
      provider: model.provider,
      model: modelId,
      usage,
      timestamp: Date.now(),
    };

    queueMicrotask(() => {
      if (response.kind === "error") {
        const msg = { ...baseMsg, content: [], stopReason: "error", errorMessage: response.error };
        es.push({ type: "start", partial: { ...msg, content: [] } } as never);
        es.push({ type: "error", reason: "error", error: msg } as never);
        es.end();
        return;
      }
      if (response.kind === "text") {
        const textBlock = { type: "text" as const, text: response.text };
        const msg = { ...baseMsg, content: [textBlock], stopReason: "stop" };
        es.push({ type: "start", partial: { ...msg, content: [] } } as never);
        es.push({ type: "text_start", contentIndex: 0, partial: { ...msg, content: [] } } as never);
        es.push({ type: "text_delta", contentIndex: 0, delta: response.text, partial: msg } as never);
        es.push({ type: "text_end", contentIndex: 0, content: response.text, partial: msg } as never);
        es.push({ type: "done", reason: "stop", message: msg } as never);
        es.end(msg as never);
        return;
      }
      // toolCall
      this.toolCallCounter++;
      const toolCall = {
        type: "toolCall" as const,
        id: response.id ?? `call_${this.toolCallCounter}`,
        name: response.name,
        arguments: response.arguments,
      };
      const msg = { ...baseMsg, content: [toolCall], stopReason: "toolUse" };
      const partialWithCall = msg;
      es.push({ type: "start", partial: { ...msg, content: [] } } as never);
      es.push({ type: "toolcall_start", contentIndex: 0, partial: { ...msg, content: [] } } as never);
      es.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(response.arguments), partial: partialWithCall } as never);
      es.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: partialWithCall } as never);
      es.push({ type: "done", reason: "toolUse", message: msg } as never);
      es.end(msg as never);
    });
    return es;
  }
}
