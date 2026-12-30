import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Db } from "../db/database.js";
import { appendEvent, bumpPathRevision } from "../db/database.js";
import { objectiveFingerprint } from "./fingerprint.js";
import { KP_TYPES, parsePathMap, type MapKp, type MapModule, type PathMap } from "./policy.js";

export const DraftKpSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    type: z.enum(["memory", "procedure", "concept", "design"]),
    prerequisite_ids: z.array(z.string()).default([]),
    topic_source_ids: z.array(z.string()).default([]),
    required_visual_tasks: z.array(z.string()).default([]),
  })
  .passthrough();

export const DraftModuleSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    objective: z.string().min(1),
    order: z.number().int().min(0).optional(),
    pass_threshold: z.number().min(0).max(1).default(0.9),
    materials: z.array(z.string()).default([]),
    knowledge_points: z.array(DraftKpSchema).min(1),
  })
  .passthrough();

export const PathDraftSchema = z
  .object({
    modules: z.array(DraftModuleSchema),
  })
  .strict();

export type PathDraft = z.infer<typeof PathDraftSchema>;

export interface CoverageReport {
  total_docs: number;
  covered_docs: number;
  uncovered_files: string[];
}

export interface PathValidationResult {
  ok: boolean;
  errors: string[];
  coverage_report: CoverageReport;
  stats: { modules: number; knowledge_points: number };
}

export function validatePath(draft: unknown, opts: { availableDocuments?: string[]; enforceBounds?: boolean } = {}): PathValidationResult {
  const errors: string[] = [];
  const parsed = PathDraftSchema.safeParse(draft);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      errors.push(`${issue.path.join(".") || "(root)"}: ${issue.message}`);
    }
    const rawModules = (draft as { modules?: unknown[] } | null)?.modules;
    const rawKps = Array.isArray(rawModules) ? rawModules.flatMap((m) => ((m as { knowledge_points?: unknown[] })?.knowledge_points ?? [])) : [];
    return {
      ok: false,
      errors,
      coverage_report: { total_docs: 0, covered_docs: 0, uncovered_files: [] },
      stats: { modules: Array.isArray(rawModules) ? rawModules.length : 0, knowledge_points: rawKps.length },
    };
  }
  const modules = parsed.data.modules;

  if (opts.enforceBounds !== false) {
    if (modules.length < 1 || modules.length > 20) errors.push(`modules: expected 1..20 modules (got ${modules.length})`);
    for (const mod of modules) {
      const kpCount = mod.knowledge_points.length;
      if (kpCount < 1 || kpCount > 8) errors.push(`modules.${mod.id}: expected 1..8 knowledge points (got ${kpCount})`);
      if (!mod.objective.trim()) errors.push(`modules.${mod.id}.objective: must be a non-empty ability statement`);
    }
  }

  const moduleIds = new Set<string>();
  const orders: number[] = [];
  const kpIds = new Map<string, { moduleId: string; kp: z.infer<typeof DraftKpSchema> }>();
  for (let mi = 0; mi < modules.length; mi++) {
    const mod = modules[mi]!;
    if (moduleIds.has(mod.id)) errors.push(`modules: duplicate module id "${mod.id}"`);
    moduleIds.add(mod.id);
    const order = mod.order ?? mi;
    orders.push(order);
    for (const kp of mod.knowledge_points) {
      if (kpIds.has(kp.id)) errors.push(`knowledge_points: duplicate kp id "${kp.id}"`);
      kpIds.set(kp.id, { moduleId: mod.id, kp });
      if (!KP_TYPES.includes(kp.type as never)) errors.push(`knowledge_points.${kp.id}: invalid type "${kp.type}"`);
    }
  }
  const uniqueOrders = [...new Set(orders)].sort((a, b) => a - b);
  if (uniqueOrders.length !== orders.length) errors.push("modules: duplicate module order values");
  else if (uniqueOrders.some((o, i) => o !== i)) errors.push(`modules: order values must be contiguous 0..${orders.length - 1} (got ${uniqueOrders.join(",")})`);

  // prerequisite references exist
  for (const [kpId, entry] of kpIds) {
    for (const pid of entry.kp.prerequisite_ids) {
      if (!kpIds.has(pid)) errors.push(`knowledge_points.${kpId}: prerequisite_id "${pid}" does not exist in the draft`);
    }
  }

  // acyclic (topological sort, report cycle path)
  if (errors.length === 0) {
    const WHITE = 0;
    const GRAY = 1;
    const BLACK = 2;
    const color = new Map<string, number>();
    const stack: string[] = [];
    let cycle: string[] | undefined;
    const visit = (id: string): void => {
      if (cycle) return;
      color.set(id, GRAY);
      stack.push(id);
      for (const pid of kpIds.get(id)?.kp.prerequisite_ids ?? []) {
        const c = color.get(pid) ?? WHITE;
        if (c === GRAY) {
          const start = stack.indexOf(pid);
          cycle = [...stack.slice(start), pid];
          return;
        }
        if (c === WHITE) visit(pid);
      }
      stack.pop();
      color.set(id, BLACK);
    };
    for (const id of kpIds.keys()) {
      if ((color.get(id) ?? WHITE) === WHITE) visit(id);
      if (cycle) break;
    }
    if (cycle) errors.push(`prerequisites: cycle detected ${cycle.join(" -> ")}`);
  }

  // coverage
  const covered = new Set<string>();
  for (const mod of modules) for (const m of mod.materials) covered.add(m);
  const mentioned = [...covered];
  const available = opts.availableDocuments ?? mentioned;
  const uncovered = available.filter((doc) => !covered.has(doc));
  const coveredDocs = available.filter((doc) => covered.has(doc));

  return {
    ok: errors.length === 0,
    errors,
    coverage_report: {
      total_docs: available.length,
      covered_docs: coveredDocs.length,
      uncovered_files: uncovered,
    },
    stats: {
      modules: modules.length,
      knowledge_points: kpIds.size,
    },
  };
}

export function normalizeDraftToMap(draft: PathDraft): PathMap {
  const sorted = draft.modules
    .map((mod, index) => ({ mod, order: mod.order ?? index }))
    .sort((a, b) => a.order - b.order);
  const knowledgeTypes: Record<string, string> = {};
  const modules: MapModule[] = sorted.map(({ mod, order }) => ({
    id: mod.id,
    name: mod.name,
    order,
    pass_threshold: mod.pass_threshold ?? 0.9,
    objective: mod.objective,
    materials: mod.materials ?? [],
    knowledge_points: mod.knowledge_points.map((kp) => {
      knowledgeTypes[kp.id] = kp.type;
      return {
        id: kp.id,
        name: kp.name,
        type: kp.type,
        module_id: mod.id,
        prerequisite_ids: kp.prerequisite_ids ?? [],
        topic_source_ids: kp.topic_source_ids ?? [],
        required_visual_tasks: kp.required_visual_tasks ?? [],
      };
    }),
  }));
  return { modules, knowledge_types: knowledgeTypes };
}

export interface PublishPathInput {
  draft: unknown;
  name: string;
  goal: string;
  kb_name: string | null;
  sources?: unknown[];
  learner_profile?: Record<string, unknown>;
  desired_retention?: number;
  now?: number;
}

export interface PublishPathResult {
  ok: boolean;
  errors?: string[];
  path_id?: string;
  name?: string;
  revision?: number;
}

function makePathId(): string {
  return `topic_${randomBytes(12).toString("hex")}`;
}

export async function publishPath(db: Db, input: PublishPathInput): Promise<PublishPathResult> {
  const validation = validatePath(input.draft, { enforceBounds: true });
  if (!validation.ok) return { ok: false, errors: validation.errors };
  const draft = input.draft as PathDraft;
  const now = input.now ?? Date.now() / 1000;
  const map = normalizeDraftToMap(draft);
  const desired = input.desired_retention ?? 0.9;
  if (!Number.isFinite(desired) || desired < 0.7 || desired > 0.99) {
    return { ok: false, errors: [`desired_retention must be within [0.7, 0.99]`] };
  }
  if (input.kb_name) {
    const kb = await db.get<{ kb_name: string }>("SELECT kb_name FROM knowledge_bases WHERE kb_name = ?", input.kb_name);
    if (!kb) return { ok: false, errors: [`kb_name "${input.kb_name}" does not exist in knowledge_bases`] };
  }

  const pathId = makePathId();
  const firstModule = map.modules[0];
  const firstKp = firstModule?.knowledge_points[0];
  const profile = {
    prior_knowledge: "",
    target_level: "",
    time_budget: "",
    preferences: "",
    teaching_strategy: "probe_first",
    notes: "",
    ...(input.learner_profile ?? {}),
  };

  await db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO paths
        (path_id, name, goal, kb_name, sources_json, status, map_json, profile_json, desired_retention,
         current_module_id, current_kp_id, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, 1, ?, ?)`,
      pathId,
      input.name,
      input.goal,
      input.kb_name,
      JSON.stringify(input.sources ?? []),
      JSON.stringify(map),
      JSON.stringify(profile),
      desired,
      firstModule?.id ?? null,
      firstKp?.id ?? null,
      now,
      now,
    );
    for (const mod of map.modules) {
      for (const kp of mod.knowledge_points) {
        await tx.run(
          "INSERT INTO kp_state (path_id, kp_id, gate_passed, updated_at) VALUES (?, ?, 0, ?)",
          pathId,
          kp.id,
          now,
        );
      }
    }
    await appendEvent(tx, {
      pathId,
      revision: 1,
      type: "path.published",
      payload: { name: input.name, kb_name: input.kb_name, modules: map.modules.length, kps: validation.stats.knowledge_points },
      now,
    });
  });

  return { ok: true, path_id: pathId, name: input.name, revision: 1 };
}

export interface PathRevisionDiff {
  added_modules: string[];
  removed_modules: string[];
  changed_modules: string[];
  reordered_modules: string[];
  added_kps: string[];
  removed_kps: string[];
  changed_kps: string[];
  preserved_acquired: number;
  open_cards_affected: string[];
  defer_notes_affected: string[];
}

export interface PreviewRevisionResult {
  ok: boolean;
  errors?: string[];
  diff?: PathRevisionDiff;
}

export async function previewPathRevision(db: Db, pathId: string, draft: unknown): Promise<PreviewRevisionResult> {
  const validation = validatePath(draft, { enforceBounds: false });
  if (!validation.ok) return { ok: false, errors: validation.errors };
  const path = await db.get<{ map_json: string }>("SELECT map_json FROM paths WHERE path_id = ?", pathId);
  if (!path) return { ok: false, errors: [`Path not found: ${pathId}`] };
  const oldMap = parsePathMap(path.map_json);
  const newMap = normalizeDraftToMap(draft as PathDraft);

  const oldModules = new Map(oldMap.modules.map((m) => [m.id, m]));
  const newModules = new Map(newMap.modules.map((m) => [m.id, m]));
  const oldKps = new Map<string, MapKp>();
  for (const m of oldMap.modules) for (const k of m.knowledge_points) oldKps.set(k.id, k);
  const newKps = new Map<string, MapKp>();
  for (const m of newMap.modules) for (const k of m.knowledge_points) newKps.set(k.id, k);

  const added_modules = [...newModules.keys()].filter((id) => !oldModules.has(id));
  const removed_modules = [...oldModules.keys()].filter((id) => !newModules.has(id));
  const changed_modules: string[] = [];
  const reordered_modules: string[] = [];
  for (const [id, m] of newModules) {
    const old = oldModules.get(id);
    if (!old) continue;
    if (old.name !== m.name || old.objective !== m.objective || (old.pass_threshold ?? 0.9) !== (m.pass_threshold ?? 0.9)) changed_modules.push(id);
    if (old.order !== m.order) reordered_modules.push(id);
  }

  const added_kps = [...newKps.keys()].filter((id) => !oldKps.has(id));
  const removed_kps = [...oldKps.keys()].filter((id) => !newKps.has(id) && !oldKps.get(id)?.archived);
  const changed_kps: string[] = [];
  let preserved_acquired = 0;
  const states = await db.all<{ kp_id: string; gate_passed: number; defer_note: string | null }>(
    "SELECT kp_id, gate_passed, defer_note FROM kp_state WHERE path_id = ?",
    pathId,
  );
  const byKp = new Map(states.map((s) => [s.kp_id, s]));
  for (const [id, kp] of newKps) {
    const old = oldKps.get(id);
    if (!old) continue;
    if (old.name !== kp.name || String(old.type) !== String(kp.type) || JSON.stringify(old.prerequisite_ids ?? []) !== JSON.stringify(kp.prerequisite_ids ?? [])) {
      changed_kps.push(id);
    }
    if (byKp.get(id)?.gate_passed === 1) preserved_acquired++;
  }

  const open = await db.all<{ interaction_id: string; kp_id: string }>(
    "SELECT interaction_id, kp_id FROM interactions WHERE path_id = ? AND status IN ('open','answered') AND voided = 0",
    pathId,
  );
  const open_cards_affected = open
    .filter((row) => removed_kps.includes(row.kp_id) || changed_kps.includes(row.kp_id))
    .map((row) => row.interaction_id);
  const defer_notes_affected = states
    .filter((s) => s.defer_note && (removed_kps.includes(s.kp_id) || changed_kps.includes(s.kp_id)))
    .map((s) => s.kp_id);

  return {
    ok: true,
    diff: {
      added_modules,
      removed_modules,
      changed_modules,
      reordered_modules,
      added_kps,
      removed_kps,
      changed_kps,
      preserved_acquired,
      open_cards_affected,
      defer_notes_affected,
    },
  };
}

export type RevisePathResult =
  | { ok: true; path_id: string; revision: number; added_kp_ids: string[]; archived_kp_ids: string[]; preserved_acquired: number }
  | { ok: false; conflict: true; current_revision: number }
  | { ok: false; conflict?: false; error: string; open_interactions?: string[]; };

export async function revisePath(
  db: Db,
  input: { pathId: string; draft: unknown; baseRevision: number; now?: number },
): Promise<RevisePathResult> {
  const validation = validatePath(input.draft, { enforceBounds: false });
  if (!validation.ok) return { ok: false, error: validation.errors.join("; ") };
  const now = input.now ?? Date.now() / 1000;
  const draft = input.draft as PathDraft;

  return db.transaction(async (tx) => {
    const path = await tx.get<{ map_json: string; revision: number }>(
      "SELECT map_json, revision FROM paths WHERE path_id = ?",
      input.pathId,
    );
    if (!path) return { ok: false as const, error: `Path not found: ${input.pathId}` };
    if (path.revision !== input.baseRevision) {
      return { ok: false as const, conflict: true as const, current_revision: path.revision };
    }

    const oldMap = parsePathMap(path.map_json);
    const newMap = normalizeDraftToMap(draft);
    const oldKps = new Map<string, { kp: MapKp; module: MapModule }>();
    for (const m of oldMap.modules) for (const k of m.knowledge_points) oldKps.set(k.id, { kp: k, module: m });
    const newKpIds = new Set<string>();
    for (const m of newMap.modules) for (const k of m.knowledge_points) newKpIds.add(k.id);

    const removedKpIds = [...oldKps.keys()].filter((id) => !newKpIds.has(id) && !oldKps.get(id)?.kp.archived);
    if (removedKpIds.length > 0) {
      const placeholders = removedKpIds.map(() => "?").join(",");
      const open = await tx.all<{ interaction_id: string; kp_id: string }>(
        `SELECT interaction_id, kp_id FROM interactions WHERE path_id = ? AND status IN ('open','answered') AND voided = 0 AND kp_id IN (${placeholders})`,
        input.pathId,
        ...removedKpIds,
      );
      if (open.length > 0) {
        return {
          ok: false as const,
          error: `Cannot archive objective ${open[0]!.kp_id} while open card ${open[0]!.interaction_id} is awaiting an answer.`,
          open_interactions: open.map((o) => o.interaction_id),
        };
      }
    }

    // Merge: active modules from draft, removed modules kept archived, removed KPs soft-archived.
    const archivedKps: Map<string, MapKp[]> = new Map();
    for (const id of removedKpIds) {
      const old = oldKps.get(id)!;
      const oldModId = old.kp.module_id ?? old.module.id;
      const list = archivedKps.get(oldModId) ?? [];
      list.push({ ...old.kp, archived: true });
      archivedKps.set(oldModId, list);
    }
    const newModuleIds = new Set(newMap.modules.map((m) => m.id));
    for (const mod of newMap.modules) {
      const extras = archivedKps.get(mod.id);
      if (extras && extras.length) mod.knowledge_points = [...mod.knowledge_points, ...extras];
    }
    const archivedModules: MapModule[] = [];
    for (const oldMod of oldMap.modules) {
      if (newModuleIds.has(oldMod.id)) continue;
      const extras = archivedKps.get(oldMod.id) ?? oldMod.knowledge_points.filter((k) => !newKpIds.has(k.id) && !k.archived).map((k) => ({ ...k, archived: true }));
      archivedModules.push({ ...oldMod, archived: true, knowledge_points: extras });
    }
    const mergedMap: PathMap = {
      ...oldMap,
      modules: [...newMap.modules, ...archivedModules],
      knowledge_types: { ...(oldMap.knowledge_types ?? {}), ...(newMap.knowledge_types ?? {}) },
    };

    const addedKpIds: string[] = [];
    let preservedAcquired = 0;
    const stateRows = await tx.all<{ kp_id: string; gate_passed: number }>(
      "SELECT kp_id, gate_passed FROM kp_state WHERE path_id = ?",
      input.pathId,
    );
    const stateByKp = new Map(stateRows.map((r) => [r.kp_id, r]));
    for (const mod of newMap.modules) {
      for (const kp of mod.knowledge_points) {
        const st = stateByKp.get(kp.id);
        if (!st) {
          addedKpIds.push(kp.id);
          await tx.run(
            "INSERT OR IGNORE INTO kp_state (path_id, kp_id, gate_passed, updated_at) VALUES (?, ?, 0, ?)",
            input.pathId,
            kp.id,
            now,
          );
        } else if (st.gate_passed === 1) {
          preservedAcquired++;
        }
      }
    }

    // Retire active pool cards whose objective was archived or whose fingerprint changed.
    const allNewKps = new Map<string, MapKp>();
    for (const m of mergedMap.modules) for (const k of m.knowledge_points) allNewKps.set(k.id, k);
    const activeCards = await tx.all<{ card_id: string; kp_id: string; objective_fingerprint: string }>(
      "SELECT card_id, kp_id, objective_fingerprint FROM review_cards WHERE path_id = ? AND status = 'active'",
      input.pathId,
    );
    for (const card of activeCards) {
      const kp = allNewKps.get(card.kp_id);
      if (!kp || kp.archived) {
        await tx.run("UPDATE review_cards SET status = 'retired' WHERE card_id = ?", card.card_id);
        continue;
      }
      const fp = objectiveFingerprint({ id: kp.id, name: kp.name, type: String(kp.type) });
      if (fp !== card.objective_fingerprint) {
        await tx.run("UPDATE review_cards SET status = 'retired' WHERE card_id = ?", card.card_id);
      }
    }

    await tx.run("UPDATE paths SET map_json = ? WHERE path_id = ?", JSON.stringify(mergedMap), input.pathId);
    const nextRevision = await bumpPathRevision(tx, input.pathId, path.revision, now);
    await appendEvent(tx, {
      pathId: input.pathId,
      revision: nextRevision,
      type: "path.revised",
      payload: {
        added_kp_ids: addedKpIds,
        archived_kp_ids: removedKpIds,
        preserved_acquired: preservedAcquired,
      },
      now,
    });

    return {
      ok: true as const,
      path_id: input.pathId,
      revision: nextRevision,
      added_kp_ids: addedKpIds,
      archived_kp_ids: removedKpIds,
      preserved_acquired: preservedAcquired,
    };
  });
}
