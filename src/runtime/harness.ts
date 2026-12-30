import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { Harness, createRegistry, defineExtension } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import { loadConfig, type ResolvedConfig } from "../config.js";
import { openDatabase } from "../db/database.js";
import { createModelRegistry } from "./providers.js";
import type { Runtime } from "./state.js";
import { buildTutorTools } from "./tutor-tools.js";
import { buildAssess } from "./assess.js";
import { buildCardWriter, dispatchCardJobs, setCardWriteTask } from "./card-writer.js";
import { getBrief, listPaths } from "./brief.js";
import { openSession, sendMessage, getTurnUpdate, getMessages, cancelTurn, exportSession, searchPastTurnsForSession, listSessions, ensureCourseConversation } from "./sessions.js";

export interface OpenRuntimeOptions {
  configPath?: string;
  modelsOverride?: Models;
  /** Optional config transformation before opening (tests use this to point models at a fake provider). */
  mutateConfig?: (cfg: ResolvedConfig) => void;
}

/**
 * Opens the one Bun process runtime: shared SQLite file (pi_ + domain tables),
 * pi-ai model registry, tutor/assess/card-writer extensions, Harness + resume().
 */
export async function openRuntime(opts: OpenRuntimeOptions = {}): Promise<Runtime> {
  const config = loadConfig(opts.configPath);
  if (opts.mutateConfig) opts.mutateConfig(config);
  const db = await openDatabase(config.resolved.paths.dbPath, { synchronous: config.system.synchronous });
  const storage = await SqliteStorage.open(db, { prefix: "pi_" });
  const models = opts.modelsOverride ?? createModelRegistry(config);

  const rt = {
    config,
    db,
    models,
    context: BACKGROUND_CONTEXT,
    live: new Map(),
    closed: false,
  } as unknown as Runtime;
  rt.storage = storage as unknown as Runtime["storage"];

  const tutor = buildTutorTools(rt);
  const assess = buildAssess(rt);
  const writer = buildCardWriter(rt);
  setCardWriteTask(writer.task);
  rt.assessTask = assess.task;

  const backgroundTasksExtension = defineExtension({
    name: "background-tasks",
    tasks: [assess.task, writer.task] as never,
  });
  rt.backgroundTasksExtension = backgroundTasksExtension;

  const registry = createRegistry();
  registry.install(tutor.extension);
  registry.install(assess.extension);
  registry.install(writer.extension);
  registry.install(backgroundTasksExtension);
  rt.registry = registry;

  const timeouts = [config.models.tutor, config.models.assess, config.models.card_writer].map((r) => r.timeout_seconds);
  const settings = {
    extensions: [tutor.extension, backgroundTasksExtension],
    stream: { timeoutMs: Math.max(...timeouts) * 1000 },
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 250 },
    compaction: {
      enabled: config.tutor.compaction.enabled,
      reserveTokens: config.tutor.compaction.reserve_tokens,
      keepRecentTokens: config.tutor.compaction.keep_recent_tokens,
    },
    progress: { partialIntervalMs: 100, outputIntervalMs: 100, persistWithinMs: 1000 },
  };

  const harness = await Harness.open(storage, { models, registry, settings }, BACKGROUND_CONTEXT);
  rt.harness = harness;
  rt.close = async () => {
    if (rt.closed) return;
    rt.closed = true;
    await harness.close(rt.context).catch(() => {});
  };

  // Startup: resume interrupted runs/tasks from checkpoints, then dispatch any queued card jobs.
  harness.resume();
  await dispatchCardJobs(rt).catch(() => {});
  return rt;
}

/** Convenience facade used by MCP server and tests. */
export const runtimeApi = {
  getBrief,
  listPaths,
  openSession,
  sendMessage,
  getTurnUpdate,
  getMessages,
  cancelTurn,
  exportSession,
  searchPastTurnsForSession,
  listSessions,
  ensureCourseConversation,
};
