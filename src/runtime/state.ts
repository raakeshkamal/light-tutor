import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import type { AnyTask, Extension, Harness, Registry, ToolRegistration } from "@earendil-works/pi-durable";
import type { Db } from "../db/database.js";
import type { ResolvedConfig } from "../config.js";
import type { RefereeDeps } from "../domain/referee.js";
import { settingsFromConfig } from "../domain/retention.js";
import { sha256Hex } from "../kb/build.js";

export interface LiveTurnState {
  sessionId: string;
  conversationId: number;
  running: boolean;
  lastError: string | null;
  startedAt: number;
}

export interface Runtime {
  config: ResolvedConfig;
  db: Db;
  models: Models;
  harness: Harness;
  registry: Registry;
  context: Context;
  tutorTools: ToolRegistration[];
  assessTools: ToolRegistration[];
  cardWriterTools: ToolRegistration[];
  tutorExtension: Extension;
  assessExtension: Extension;
  cardWriterExtension: Extension;
  backgroundTasksExtension: Extension;
  live: Map<string, LiveTurnState>;
  storage?: unknown;
  assessTask?: AnyTask;
  closed: boolean;
  close(): Promise<void>;
}

export function refereeDeps(cfg: ResolvedConfig): RefereeDeps {
  const graderConfigHash = sha256Hex(
    JSON.stringify({
      choice_grading: cfg.assessment.choice_grading,
      short_exact_fast_path: cfg.assessment.short_exact_fast_path,
      assess_model: `${cfg.models.assess.provider}/${cfg.models.assess.model}`,
    }),
  ).slice(0, 16);
  return {
    retention: settingsFromConfig(cfg.review),
    graderConfigHash,
    choiceGrading: cfg.assessment.choice_grading,
    shortExactFastPath: cfg.assessment.short_exact_fast_path,
  };
}

export function resultText(value: unknown, isError = false): {
  output: { type: "text"; text: string }[];
  isError?: boolean;
} {
  return {
    output: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function nowSeconds(): number {
  return Date.now() / 1000;
}
