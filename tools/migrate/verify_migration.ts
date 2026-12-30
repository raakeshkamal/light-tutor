import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Database } from "bun:sqlite";
import { computeMastery } from "../../src/domain/bkt.js";
import { objectiveFingerprint } from "../../src/domain/fingerprint.js";
import { QuestionSpecSchema } from "../../src/domain/question-spec.js";
import { parsePathMap } from "../../src/domain/policy.js";
import { initialRetention, retrievability } from "../../src/domain/retention.js";
import {
  flattenLegacyModules,
  legacyMastered,
  legacyMasteryFromAttempts,
  legacyRetentionStartingValues,
  resolveEvidenceId,
  type BundleManifest,
  type LegacyInteractionRow,
  type LegacyPathRow,
  type LegacyReviewCardRow,
  type LegacySourceRow,
  type LegacyState,
} from "./common.js";

export interface VerifyOptions {
  snapshotPath: string;
  bundleDir: string;
  targetDbPath: string;
  log?: (line: string) => void;
}

export interface VerifyCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface VerifyReport {
  ok: boolean;
  passed: number;
  failed: number;
  checks: VerifyCheck[];
  summary: Record<string, unknown>;
}

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (text === null || text === undefined || text === "") return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export async function runVerify(opts: VerifyOptions): Promise<VerifyReport> {
  const log = opts.log ?? (() => {});
  const checks: VerifyCheck[] = [];
  const check = (name: string, ok: boolean, detail?: string) => {
    checks.push({ name, ok, ...(detail && !ok ? { detail } : {}) });
    if (!ok) log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  };

  const bundleDir = path.resolve(opts.bundleDir);
  const manifest = JSON.parse(await readFile(path.join(bundleDir, "manifest.json"), "utf8")) as BundleManifest;
  const targetDir = path.dirname(path.resolve(opts.targetDbPath));
  const targetKbRoot = path.join(targetDir, "knowledge_bases");

  const sdb = new Database(opts.snapshotPath);
  const tdb = new Database(opts.targetDbPath);

  try {
    // Items the importer intentionally left behind (recorded in migration_archive) are not counted as missing.
    const skippedArchive = tdb
      .prepare("SELECT kind, payload_json FROM migration_archive WHERE kind IN ('skipped_question', 'skipped_review_card')")
      .all() as { kind: string; payload_json: string }[];
    const excludedInteractionIds = new Set<string>();
    const excludedCardIds = new Set<string>();
    for (const row of skippedArchive) {
      const payload = parseJson<{ expected_interaction_id?: string; card_id?: string }>(row.payload_json, {});
      if (row.kind === "skipped_question" && payload.expected_interaction_id) excludedInteractionIds.add(payload.expected_interaction_id);
      if (row.kind === "skipped_review_card" && payload.card_id) excludedCardIds.add(payload.card_id);
    }

    // ------------------ load source snapshot ------------------
    const srcPaths = sdb.prepare("SELECT * FROM mastery_paths ORDER BY path_id").all() as unknown as LegacyPathRow[];
    const srcSources = sdb.prepare("SELECT * FROM mastery_topic_sources ORDER BY path_id, position").all() as unknown as LegacySourceRow[];
    const srcInteractions = sdb.prepare("SELECT * FROM mastery_interactions ORDER BY path_id, created_at ASC, interaction_id ASC").all() as unknown as LegacyInteractionRow[];
    const srcCards = sdb.prepare("SELECT * FROM review_cards ORDER BY path_id, card_id").all() as unknown as LegacyReviewCardRow[];
    const sourcesByPath = new Map<string, LegacySourceRow[]>();
    for (const s of srcSources) {
      const arr = sourcesByPath.get(s.path_id) ?? [];
      arr.push(s);
      sourcesByPath.set(s.path_id, arr);
    }
    const interactionsByPath = new Map<string, LegacyInteractionRow[]>();
    for (const r of srcInteractions) {
      const arr = interactionsByPath.get(r.path_id) ?? [];
      arr.push(r);
      interactionsByPath.set(r.path_id, arr);
    }
    const cardsByPath = new Map<string, LegacyReviewCardRow[]>();
    for (const r of srcCards) {
      const arr = cardsByPath.get(r.path_id) ?? [];
      arr.push(r);
      cardsByPath.set(r.path_id, arr);
    }

    // State-derived expectations
    const stateByPath = new Map<string, LegacyState>();
    const expectedKpTotal = new Map<string, number>();
    const expectedGateByPath = new Map<string, number>();
    for (const p of srcPaths) {
      const state = JSON.parse(p.state_json) as LegacyState;
      stateByPath.set(p.path_id, state);
      const flat = flattenLegacyModules(state);
      expectedKpTotal.set(p.path_id, flat.length);
      let g = 0;
      for (const kp of flat) if (legacyMastered(kp, state).mastered) g++;
      expectedGateByPath.set(p.path_id, g);
    }

    // ------------------ KB checks ------------------
    const kbRows = tdb.prepare("SELECT * FROM knowledge_bases ORDER BY kb_name").all() as Record<string, unknown>[];
    check("kbs.count", kbRows.length === manifest.knowledge_bases.length, `target ${kbRows.length} vs manifest ${manifest.knowledge_bases.length}`);
    check("kbs.all_ready", kbRows.every((r) => r["status"] === "ready"), "some KB not ready");
    const kbNames = new Set(kbRows.map((r) => String(r["kb_name"])));
    let chunkTotal = 0;
    let kbMismatch: string[] = [];
    let badBlobs = 0;
    let badNorm = 0;
    let missingRaw = 0;
    let ftsMismatch: string[] = [];
    let needsOcrTotal = 0;
    for (const kb of manifest.knowledge_bases) {
      const row = kbRows.find((r) => r["kb_name"] === kb.kb_name);
      if (!row) {
        kbMismatch.push(`${kb.kb_name}: missing row`);
        continue;
      }
      if (row["embedding_model"] !== kb.embedding_model || Number(row["embedding_dim"]) !== kb.embedding_dim || row["embedding_signature"] !== kb.embedding_signature) {
        kbMismatch.push(`${kb.kb_name}: embedding metadata mismatch`);
      }
      if (Number(row["chunk_count"]) !== kb.searchable_chunks) kbMismatch.push(`${kb.kb_name}: chunk_count ${row["chunk_count"]} != searchable ${kb.searchable_chunks}`);
      const counts = tdb
        .prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN page_status='searchable' THEN 1 ELSE 0 END) AS s, SUM(CASE WHEN page_status='needs_ocr' THEN 1 ELSE 0 END) AS o FROM kb_chunks WHERE kb_name = ?")
        .get(kb.kb_name) as { total: number; s: number; o: number };
      const total = Number(counts.total);
      chunkTotal += total;
      needsOcrTotal += Number(counts.o ?? 0);
      if (total !== kb.chunk_count || Number(counts.s ?? 0) !== kb.searchable_chunks || Number(counts.o ?? 0) !== kb.needs_ocr_chunks) {
        kbMismatch.push(`${kb.kb_name}: chunks ${total}/${counts.s}/${counts.o} != manifest ${kb.chunk_count}/${kb.searchable_chunks}/${kb.needs_ocr_chunks}`);
      }
      const fts = tdb
        .prepare("SELECT COUNT(*) AS n FROM kb_chunks_fts f JOIN kb_chunks c ON c.chunk_id = f.rowid WHERE c.kb_name = ?")
        .get(kb.kb_name) as { n: number };
      if (Number(fts.n) !== total) ftsMismatch.push(`${kb.kb_name}: fts ${fts.n} != chunks ${total}`);

      const docs = tdb.prepare("SELECT * FROM kb_documents WHERE kb_name = ?").all(kb.kb_name) as Record<string, unknown>[];
      if (docs.length !== kb.documents.length) kbMismatch.push(`${kb.kb_name}: docs ${docs.length} != manifest ${kb.documents.length}`);
      for (const doc of docs) {
        const rel = String(doc["rel_raw_path"] ?? "");
        const filePath = path.join(targetKbRoot, kb.kb_name, rel);
        const st = await stat(filePath).catch(() => null);
        if (!st || !st.isFile() || st.size === 0) {
          missingRaw++;
        }
      }
      // blob checks
      const blobs = tdb.prepare("SELECT embedding FROM kb_chunks WHERE kb_name = ?").all(kb.kb_name) as { embedding: Uint8Array | null }[];
      for (const b of blobs) {
        if (!b.embedding || b.embedding.byteLength !== kb.embedding_dim * 4) {
          badBlobs++;
          continue;
        }
        const buf = Buffer.from(b.embedding.buffer, b.embedding.byteOffset, b.embedding.byteLength);
        let sum = 0;
        for (let j = 0; j < kb.embedding_dim; j++) {
          const v = buf.readFloatLE(j * 4);
          sum += v * v;
        }
        const norm = Math.sqrt(sum);
        if (!(Math.abs(norm - 1) <= 1e-4)) badNorm++;
      }
    }
    check("kbs.rows_match_manifest", kbMismatch.length === 0, kbMismatch.slice(0, 5).join("; "));
    check("kbs.chunk_total", chunkTotal === manifest.totals.chunks, `total ${chunkTotal} vs manifest ${manifest.totals.chunks}`);
    check("kbs.fts_synced", ftsMismatch.length === 0, ftsMismatch.slice(0, 5).join("; "));
    check("kbs.embedding_blobs_size", badBlobs === 0, `${badBlobs} bad blobs`);
    check("kbs.embedding_norms", badNorm === 0, `${badNorm} vectors not unit norm`);
    check("kbs.raw_files_exist", missingRaw === 0, `${missingRaw} missing/empty raw files`);
    const resolvedKb = tdb
      .prepare("SELECT p.path_id, p.kb_name FROM paths p LEFT JOIN knowledge_bases k ON k.kb_name = p.kb_name WHERE p.kb_name IS NOT NULL AND k.kb_name IS NULL")
      .all() as { path_id: string; kb_name: string }[];
    check("paths.kb_name_resolve", resolvedKb.length === 0, resolvedKb.map((r) => `${r.path_id}->${r.kb_name}`).join(", "));
    log(`kb checks: ${chunkTotal} chunks, ${needsOcrTotal} needs_ocr chunks`);

    // ------------------ paths & state ------------------
    const tPaths = tdb.prepare("SELECT * FROM paths ORDER BY path_id").all() as Record<string, unknown>[];
    check("paths.count_set", tPaths.length === srcPaths.length && srcPaths.every((sp) => tPaths.some((tp) => tp["path_id"] === sp.path_id)), `${tPaths.length} vs ${srcPaths.length}`);
    const pathRevsMismatch: string[] = [];
    const mapMismatch: string[] = [];
    const profileMismatch: string[] = [];
    const kpStateMismatch: string[] = [];
    let totalKpState = 0;
    let totalGatePassed = 0;
    let totalDefer = 0;
    let totalExplained = 0;
    let provenanceLearner = 0;
    for (const sp of srcPaths) {
      const pathId = sp.path_id;
      const state = stateByPath.get(pathId)!;
      const tp = tPaths.find((p) => p["path_id"] === pathId);
      if (!tp) continue;
      if (Number(tp["revision"]) !== sp.revision) pathRevsMismatch.push(`${pathId}: rev ${tp["revision"]} != ${sp.revision}`);
      const tMap = parsePathMap(String(tp["map_json"]));
      const srcMods = state.modules ?? [];
      const tMods = tMap.modules.filter((m) => !(m as { archived?: boolean }).archived);
      if (srcMods.length !== tMods.length) mapMismatch.push(`${pathId}: modules ${tMods.length} != ${srcMods.length}`);
      else {
        for (let mi = 0; mi < srcMods.length; mi++) {
          const sm = srcMods[mi]!;
          const tm = tMods[mi]!;
          if (sm.id !== tm.id || sm.name !== tm.name || (sm.knowledge_points ?? []).length !== tm.knowledge_points.filter((k) => !k.archived).length) {
            mapMismatch.push(`${pathId}: module ${sm.id} mismatch`);
            break;
          }
          const sKps = sm.knowledge_points ?? [];
          const tKps = tm.knowledge_points.filter((k) => !k.archived);
          for (let ki = 0; ki < sKps.length; ki++) {
            if (sKps[ki]!.id !== tKps[ki]!.id || sKps[ki]!.name !== tKps[ki]!.name || sKps[ki]!.type !== tKps[ki]!.type) {
              mapMismatch.push(`${pathId}: kp ${sKps[ki]!.id} mismatch`);
              break;
            }
          }
        }
      }
      const tProfile = parseJson<Record<string, unknown>>(String(tp["profile_json"]), {});
      if (JSON.stringify(tProfile) !== JSON.stringify(state.learner_profile ?? {})) profileMismatch.push(pathId);

      const stRows = tdb.prepare("SELECT * FROM kp_state WHERE path_id = ?").all(pathId) as Record<string, unknown>[];
      totalKpState += stRows.length;
      if (stRows.length !== expectedKpTotal.get(pathId)) kpStateMismatch.push(`${pathId}: kp_state rows ${stRows.length} != ${expectedKpTotal.get(pathId)}`);
      const flat = flattenLegacyModules(state);
      let gate = 0;
      for (const kp of flat) {
        const row = stRows.find((r) => r["kp_id"] === kp.id);
        if (!row) {
          kpStateMismatch.push(`${pathId}/${kp.id}: missing kp_state`);
          continue;
        }
        const info = legacyMastered(kp, state);
        if (Number(row["gate_passed"]) !== (info.mastered ? 1 : 0)) kpStateMismatch.push(`${pathId}/${kp.id}: gate ${row["gate_passed"]} != ${info.mastered ? 1 : 0}`);
        if (info.mastered) gate++;
        if (row["provenance"] !== info.provenance) kpStateMismatch.push(`${pathId}/${kp.id}: provenance ${row["provenance"]} != ${info.provenance}`);
        if (row["provenance"] === "learner") provenanceLearner++;
        if (Math.abs(Number(row["mastery_score"] ?? 0) - info.masteryScore) > 1e-9) kpStateMismatch.push(`${pathId}/${kp.id}: mastery_score mismatch`);
        if (Number(row["qual_mastery"] ?? 0) !== info.qualMastery) kpStateMismatch.push(`${pathId}/${kp.id}: qual_mastery mismatch`);
        if (row["defer_note"] !== null && row["defer_note"] !== undefined) totalDefer++;
        if (row["explained_json"] !== null && row["explained_json"] !== undefined) totalExplained++;
      }
      if (gate !== expectedGateByPath.get(pathId)) kpStateMismatch.push(`${pathId}: gate passed ${gate} != ${expectedGateByPath.get(pathId)}`);
      totalGatePassed += gate;
    }
    check("paths.revisions", pathRevsMismatch.length === 0, pathRevsMismatch.slice(0, 5).join("; "));
    check("paths.map_parity", mapMismatch.length === 0, mapMismatch.slice(0, 5).join("; "));
    check("paths.profile_deep_equal", profileMismatch.length === 0, profileMismatch.slice(0, 5).join("; "));
    check("kp_state.count_parity", totalKpState === [...expectedKpTotal.values()].reduce((a, b) => a + b, 0) && kpStateMismatch.length === 0, kpStateMismatch.slice(0, 5).join("; "));
    check("kp_state.gate_passed_total", totalGatePassed === [...expectedGateByPath.values()].reduce((a, b) => a + b, 0), `${totalGatePassed} vs expected`);

    // deferrals / explained counts
    const expDefer = srcPaths.reduce((sum, p) => sum + Object.keys(stateByPath.get(p.path_id)!.deferred_objectives ?? {}).length, 0);
    const expExplained = srcPaths.reduce((sum, p) => sum + Object.keys(stateByPath.get(p.path_id)!.explained_objectives ?? {}).length, 0);
    check("kp_state.deferral_count", totalDefer === expDefer, `${totalDefer} vs ${expDefer}`);
    check("kp_state.explained_count", totalExplained === expExplained, `${totalExplained} vs ${expExplained}`);

    // ------------------ BKT replay parity ------------------
    const bktMismatch: string[] = [];
    const legacyDrift: string[] = [];
    let bktChecked = 0;
    for (const sp of srcPaths) {
      const pathId = sp.path_id;
      const state = stateByPath.get(pathId)!;
      const flat = flattenLegacyModules(state);
      const attempts = state.quiz_attempts ?? [];
      for (const kp of flat) {
        if (kp.type !== "memory" && kp.type !== "procedure") continue;
        bktChecked++;
        const expected = legacyMasteryFromAttempts(attempts, kp.id).score;
        const legacyStored = Number(state.mastery_levels?.[kp.id] ?? 0);
        // Observed legacy drift (historically stored mastery differs from a fresh replay of quiz_attempts,
        // e.g. after a qualitative override). Preserve legacy value in kp_state; report drift informationally.
        if (Math.abs(expected - legacyStored) > 1e-9) {
          legacyDrift.push(`${pathId}/${kp.id}: stored ${legacyStored} vs replay ${expected}`);
        }
        // replay from target interactions
        const rows = tdb
          .prepare(
            `SELECT result_json FROM interactions
             WHERE path_id = ? AND kp_id = ? AND status = 'graded' AND voided = 0
               AND kind IN ('study','probe') AND counts_for_gate = 1 AND assisted = 0
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(pathId, kp.id) as { result_json: string | null }[];
        const outcomes: number[] = [];
        for (const r of rows) {
          const parsed = parseJson<{ result?: string } | null>(r.result_json, null);
          const result = parsed?.result;
          outcomes.push(result === "correct" ? 1 : result === "partial" ? 0.5 : 0);
        }
        const replay = computeMastery(outcomes);
        if (Math.abs(replay - expected) > 1e-9) {
          bktMismatch.push(`${pathId}/${kp.id}: target replay ${replay} != expected ${expected} (attempts ${outcomes.length})`);
        }
        const tState = tdb.prepare("SELECT mastery_score FROM kp_state WHERE path_id = ? AND kp_id = ?").get(pathId, kp.id) as { mastery_score: number } | undefined;
        if (!tState || Math.abs(Number(tState.mastery_score ?? 0) - legacyStored) > 1e-9) {
          bktMismatch.push(`${pathId}/${kp.id}: kp_state mastery_score ${tState?.mastery_score} != legacy stored ${legacyStored}`);
        }
      }
    }
    check("bkt.replay_parity", bktMismatch.length === 0, bktMismatch.slice(0, 6).join("; "));
    log(`bkt checked ${bktChecked} memory/procedure objectives; legacy stored-vs-replay drift on ${legacyDrift.length} KP(s): ${legacyDrift.slice(0, 5).join("; ")}`);

    // ------------------ kp_retention ------------------
    const retMismatch: string[] = [];
    let expectedRetCount = 0;
    const retentionSettings = {
      desiredRetention: 0.9,
      enableShortTerm: true,
      learningStepsMinutes: [1, 10],
      relearningStepsMinutes: [10],
    };
    const tRetRows = tdb.prepare("SELECT * FROM kp_retention").all() as Record<string, unknown>[];
    const tRetKeys = new Set(tRetRows.map((r) => `${r["path_id"]}|${r["kp_id"]}`));
    const expectedRetKeys = new Set<string>();
    for (const sp of srcPaths) {
      const pathId = sp.path_id;
      const state = stateByPath.get(pathId)!;
      const flat = flattenLegacyModules(state);
      const mastered = new Map(flat.map((kp) => [kp.id, legacyMastered(kp, state).mastered]));
      const tPath = tdb.prepare("SELECT desired_retention FROM paths WHERE path_id = ?").get(pathId) as { desired_retention: number } | undefined;
      const desired = Number(tPath?.desired_retention ?? 0.9);
      const sourceDesired =
        typeof state.desired_retention === "number" && state.desired_retention >= 0.7 && state.desired_retention <= 0.99
          ? state.desired_retention
          : 0.9;
      const startingRetention = initialRetention(0, {
        desiredRetention: sourceDesired,
        enableShortTerm: true,
        learningStepsMinutes: [1, 10],
        relearningStepsMinutes: [10],
      });
      for (const [kpId, stRaw] of Object.entries(state.repetition_states ?? {})) {
        const st = stRaw as Record<string, unknown>;
        if (!mastered.get(kpId)) continue;
        expectedRetCount++;
        const key = `${pathId}|${kpId}`;
        expectedRetKeys.add(key);
        const t = tRetRows.find((r) => r["path_id"] === pathId && r["kp_id"] === kpId);
        if (!t) {
          retMismatch.push(`${key}: missing kp_retention`);
          continue;
        }
        const dueAt = Number(st["next_review_at"]);
        if (Math.abs(Number(t["due_at"]) - dueAt) > 1e-3) retMismatch.push(`${key}: due_at ${t["due_at"]} != ${dueAt}`);
        const expectedRet = legacyRetentionStartingValues(st, startingRetention);
        if (Math.abs(Number(t["stability"]) - expectedRet.stability) > 1e-6) retMismatch.push(`${key}: stability ${t["stability"]} != ${expectedRet.stability}`);
        if (Math.abs(Number(t["difficulty"]) - expectedRet.difficulty) > 1e-6) retMismatch.push(`${key}: difficulty ${t["difficulty"]} != ${expectedRet.difficulty}`);
        const phaseRaw = st["fsrs_phase"];
        const reviewCount = Number(st["review_count"] ?? 0);
        const learningStep = Number(st["learning_step"] ?? 0);
        const expPhase =
          phaseRaw === "learning" || phaseRaw === "review" || phaseRaw === "relearning"
            ? phaseRaw
            : st["scheduled_after_failure"]
              ? "relearning"
              : reviewCount === 0 || learningStep > 0
                ? "learning"
                : "review";
        if (t["state"] !== expPhase) retMismatch.push(`${key}: phase ${t["state"]} != ${expPhase}`);
        if (Number(t["learning_steps"]) !== Math.max(0, Math.trunc(learningStep))) retMismatch.push(`${key}: learning_steps`);
        if (Number(t["reps"]) !== Math.max(0, Math.trunc(reviewCount))) retMismatch.push(`${key}: reps`);
        if (Number(t["lapses"]) !== Math.max(0, Math.trunc(Number(st["lapse_count"] ?? 0)))) retMismatch.push(`${key}: lapses`);
        if (st["last_review_at"] !== undefined && st["last_review_at"] !== null) {
          if (Math.abs(Number(t["last_review_at"]) - Number(st["last_review_at"])) > 1e-3) retMismatch.push(`${key}: last_review_at`);
        } else if (t["last_review_at"] !== null) retMismatch.push(`${key}: last_review_at expected null`);
        const row = {
          due_at: Number(t["due_at"]),
          stability: Number(t["stability"]),
          difficulty: Number(t["difficulty"]),
          state: String(t["state"]) as "learning" | "review" | "relearning",
          learning_steps: Number(t["learning_steps"]),
          reps: Number(t["reps"]),
          lapses: Number(t["lapses"]),
          scheduled_days: Number(t["scheduled_days"]),
          last_review_at: t["last_review_at"] === null ? null : Number(t["last_review_at"]),
        };
        const r = retrievability(row, Date.now() / 1000, { ...retentionSettings, desiredRetention: desired });
        if (!Number.isFinite(r) || r < 0 || r > 1) retMismatch.push(`${key}: retrievability ${r}`);
      }
    }
    for (const key of tRetKeys) if (!expectedRetKeys.has(key)) retMismatch.push(`${key}: unexpected kp_retention row`);
    check("kp_retention.parity", expectedRetCount === tRetRows.length && retMismatch.length === 0, `${tRetRows.length} rows vs ${expectedRetCount}; ${retMismatch.slice(0, 6).join("; ")}`);
    log(`kp_retention: ${expectedRetCount} rows checked`);

    // ------------------ interactions coverage & open slots ------------------
    const expectedInteractionIds = new Set<string>();
    const openExpectedByPath = new Map<string, Set<string>>(); // path -> slot keys
    const expectedOpenLeafIds = new Set<string>();
    const openChoiceExpectedLabels = new Map<string, string[]>(); // interaction_id -> legacy labels
    let expectedLeaves = 0;
    let expectedOpenSlots = 0;
    for (const sp of srcPaths) {
      const pathId = sp.path_id;
      for (const leg of interactionsByPath.get(pathId) ?? []) {
        const q = parseJson<Record<string, unknown>>(leg.question_json, {});
        const qt = String(q["question_type"] ?? "");
        if (qt === "group" && Array.isArray(q["questions"])) {
          const leaves = q["questions"] as Record<string, unknown>[];
          leaves.forEach((leaf, idx) => {
            const leafId = String(leaf["question_id"]);
            const id = `${leg.interaction_id}:${leafId}`;
            if (excludedInteractionIds.has(id)) return;
            expectedInteractionIds.add(id);
            expectedLeaves++;
            if (leg.status === "awaiting_input") {
              const uaMap = parseJson<Record<string, unknown>>(leg.user_answer, {});
              const ua = typeof uaMap[leafId] === "string" ? String(uaMap[leafId]) : String((leaf["learner_answer"] as string) ?? "");
              if (!ua.trim()) {
                expectedOpenLeafIds.add(id);
                const slot = new Set(openExpectedByPath.get(pathId) ?? []);
                slot.add(leg.interaction_id);
                openExpectedByPath.set(pathId, slot);
                if (leaf["question_type"] === "choice" && Array.isArray(leaf["options"])) {
                  const labels = (leaf["options"] as Record<string, unknown>[]).map((o, i) => String(o["label"] ?? String.fromCharCode(65 + i)));
                  openChoiceExpectedLabels.set(id, labels);
                }
              }
              void idx;
            }
          });
        } else {
          if (excludedInteractionIds.has(leg.interaction_id)) continue;
          expectedInteractionIds.add(leg.interaction_id);
          expectedLeaves++;
          if (leg.status === "awaiting_input" && !(leg.user_answer ?? "").trim()) {
            expectedOpenLeafIds.add(leg.interaction_id);
            const slot = new Set(openExpectedByPath.get(pathId) ?? []);
            slot.add(leg.interaction_id);
            openExpectedByPath.set(pathId, slot);
            if (q["question_type"] === "choice" && Array.isArray(q["options"])) {
              const labels = (q["options"] as Record<string, unknown>[]).map((o, i) => String(o["label"] ?? String.fromCharCode(65 + i)));
              openChoiceExpectedLabels.set(leg.interaction_id, labels);
            }
          }
        }
      }
      const slots = openExpectedByPath.get(pathId)?.size ?? 0;
      expectedOpenSlots += slots;
    }
    const tInteractions = tdb.prepare("SELECT * FROM interactions").all() as Record<string, unknown>[];
    const tIds = new Set(tInteractions.map((r) => String(r["interaction_id"])));
    const missingIds = [...expectedInteractionIds].filter((id) => !tIds.has(id));
    check("interactions.source_coverage", missingIds.length === 0, `${missingIds.length} legacy interactions not represented (e.g. ${missingIds.slice(0, 3).join(", ")})`);

    // open slot invariants
    const tOpen = tInteractions.filter((r) => r["status"] === "open" || r["status"] === "answered");
    const tSlots = new Set(tOpen.map((r) => `${r["path_id"]}|${r["group_id"] ?? r["interaction_id"]}`));
    const tOpenPaths = new Set(tOpen.map((r) => String(r["path_id"])));
    const expectedOpenPaths = new Set([...openExpectedByPath.entries()].filter(([, v]) => v.size > 0).map(([k]) => k));
    check(
      "open_slots.count_and_paths",
      tSlots.size === expectedOpenSlots && tOpenPaths.size === expectedOpenPaths.size && [...expectedOpenPaths].every((p) => tOpenPaths.has(p)),
      `slots ${tSlots.size} vs ${expectedOpenSlots}; paths ${tOpenPaths.size} vs ${expectedOpenPaths.size}`,
    );
    check("open_slots.leaf_count", tOpen.length === expectedOpenLeafIds.size, `${tOpen.length} vs ${expectedOpenLeafIds.size}`);
    const openLabelMismatch: string[] = [];
    for (const [iid, labels] of openChoiceExpectedLabels) {
      const row = tInteractions.find((r) => r["interaction_id"] === iid);
      if (!row) {
        openLabelMismatch.push(`${iid}: missing`);
        continue;
      }
      const qj = parseJson<{ display_options?: { label: string; option_id: string; body: string }[]; spec?: { options?: { option_id: string; body: string }[] } }>(String(row["question_json"]), {});
      const gotLabels = (qj.display_options ?? []).map((d) => d.label);
      if (JSON.stringify(gotLabels) !== JSON.stringify(labels)) openLabelMismatch.push(`${iid}: labels ${gotLabels.join(",")} != ${labels.join(",")}`);
      const byId = new Map((qj.spec?.options ?? []).map((o) => [o.option_id, o.body]));
      for (const d of qj.display_options ?? []) {
        if (byId.get(d.option_id) !== d.body) openLabelMismatch.push(`${iid}: display body mismatch`);
      }
      if (!row["question_json"] || !String(row["question_json"]).includes("objective_fingerprint")) openLabelMismatch.push(`${iid}: missing fingerprint`);
    }
    check("open_slots.choice_labels_preserved", openLabelMismatch.length === 0, openLabelMismatch.slice(0, 5).join("; "));
    const triggers = tdb.prepare("SELECT name FROM sqlite_master WHERE type IN ('trigger','index')").all() as { name: string }[];
    const triggerNames = new Set(triggers.map((t) => t.name));
    check(
      "open_slots.db_constraints",
      triggerNames.has("interactions_one_slot_insert") && triggerNames.has("interactions_one_slot_update") && triggerNames.has("one_open_group_leaf"),
      "missing open-slot trigger/index",
    );

    // attempts coverage
    const attemptKeyCounts = new Map<string, number>();
    for (const sp of srcPaths) {
      const state = stateByPath.get(sp.path_id)!;
      for (const a of state.quiz_attempts ?? []) {
        const key = `${sp.path_id}|${a.question_id}|${a.timestamp}|${a.result ?? ""}|${a.independent !== false}`;
        attemptKeyCounts.set(key, (attemptKeyCounts.get(key) ?? 0) + 1);
      }
    }
    const targetAttemptKeys = new Map<string, number>();
    for (const row of tInteractions) {
      const rj = parseJson<{ legacy_attempt?: { question_id: string; timestamp: number; result?: string; independent?: boolean } } | null>(row["result_json"] as string | null, null);
      const la = rj?.legacy_attempt;
      if (!la) continue;
      const key = `${row["path_id"]}|${la.question_id}|${la.timestamp}|${la.result ?? ""}|${la.independent !== false}`;
      targetAttemptKeys.set(key, (targetAttemptKeys.get(key) ?? 0) + 1);
    }
    let attemptCoverageProblems = 0;
    for (const [key, n] of attemptKeyCounts) {
      if ((targetAttemptKeys.get(key) ?? 0) < n) attemptCoverageProblems++;
    }
    check("interactions.quiz_attempt_coverage", attemptCoverageProblems === 0, `${attemptCoverageProblems} attempt keys missing in target`);

    // all interactions question_json specs valid
    const qSpecProblems: string[] = [];
    for (const row of tInteractions) {
      const qj = parseJson<{ spec?: unknown; objective_fingerprint?: string } | null>(row["question_json"] as string | null, null);
      if (!qj || !qj.spec) {
        qSpecProblems.push(`${row["interaction_id"]}: missing spec`);
        continue;
      }
      const parsed = QuestionSpecSchema.safeParse(qj.spec);
      if (!parsed.success) qSpecProblems.push(`${row["interaction_id"]}: invalid spec`);
      if (!qj.objective_fingerprint) qSpecProblems.push(`${row["interaction_id"]}: missing objective_fingerprint`);
      if (row["format"] === "choice") {
        const q = parsed.success ? parsed.data : null;
        if (q && q.format === "choice") {
          const expectedId = q.expected_option_id;
          if (!q.options.some((o) => o.option_id === expectedId)) qSpecProblems.push(`${row["interaction_id"]}: expected_option_id invalid`);
        }
      }
      if (qSpecProblems.length > 20) break;
    }
    check("interactions.question_specs_valid", qSpecProblems.length === 0, qSpecProblems.slice(0, 6).join("; "));

    // ------------------ evidence ------------------
    const expectedEvidence = new Map<string, { path_id: string; kp_id: string; question_id: string | null; result: string; quality: number; assisted: number; voided: number; created_at: number; kind: string }>();
    for (const sp of srcPaths) {
      const state = stateByPath.get(sp.path_id)!;
      const evs = state.learning_evidence ?? [];
      for (let ord = 0; ord < evs.length; ord++) {
        const ev = evs[ord]!;
        const id = resolveEvidenceId(ev, sp.path_id, ord);
        const resRaw = ev.result;
        const result = resRaw === "correct" || resRaw === "partial" || resRaw === "incorrect" ? resRaw : ev.quality && ev.quality >= 0.5 ? "partial" : "incorrect";
        const quality = typeof ev.quality === "number" && Number.isFinite(ev.quality) ? ev.quality : result === "correct" ? 1 : result === "partial" ? 0.5 : 0;
        expectedEvidence.set(id, {
          path_id: sp.path_id,
          kp_id: String(ev.knowledge_point_id ?? ""),
          question_id: ev.question_id ? String(ev.question_id) : null,
          result,
          quality,
          assisted: (ev.hints_used ?? 0) > 0 ? 1 : 0,
          voided: ev.voided ? 1 : 0,
          created_at: Number(ev.timestamp ?? 0),
          kind: ev.assessment_type === "review" ? "review" : "study",
        });
      }
    }
    const tEvidence = tdb.prepare("SELECT * FROM evidence WHERE grader_config_hash = 'legacy-import'").all() as Record<string, unknown>[];
    const evProblems: string[] = [];
    if (tEvidence.length !== expectedEvidence.size) evProblems.push(`count ${tEvidence.length} != ${expectedEvidence.size}`);
    const tEvIds = new Set<string>();
    for (const row of tEvidence) {
      const id = String(row["evidence_id"]);
      tEvIds.add(id);
      const exp = expectedEvidence.get(id);
      if (!exp) {
        evProblems.push(`${id}: unexpected evidence id`);
        continue;
      }
      if (row["path_id"] !== exp.path_id || row["kp_id"] !== exp.kp_id) evProblems.push(`${id}: path/kp mismatch`);
      if (row["result"] !== exp.result) evProblems.push(`${id}: result ${row["result"]} != ${exp.result}`);
      if (Math.abs(Number(row["quality"]) - exp.quality) > 1e-9) evProblems.push(`${id}: quality`);
      if (Number(row["assisted"]) !== exp.assisted) evProblems.push(`${id}: assisted`);
      if (Number(row["voided"]) !== exp.voided) evProblems.push(`${id}: voided`);
      if (Math.abs(Number(row["created_at"]) - exp.created_at) > 1e-3) evProblems.push(`${id}: created_at`);
      if ((row["legacy_question_id"] ?? null) !== exp.question_id) evProblems.push(`${id}: legacy_question_id`);
      if (row["kind"] !== exp.kind) evProblems.push(`${id}: kind`);
    }
    for (const id of expectedEvidence.keys()) if (!tEvIds.has(id)) evProblems.push(`${id}: missing`);
    check("evidence.parity", evProblems.length === 0, evProblems.slice(0, 6).join("; "));
    log(`evidence: ${expectedEvidence.size} expected, ${tEvidence.length} imported`);

    // ------------------ review cards ------------------
    const tCards = tdb.prepare("SELECT * FROM review_cards").all() as Record<string, unknown>[];
    const cardProblems: string[] = [];
    const expectedSourceCards = srcCards.filter((c) => !excludedCardIds.has(c.card_id));
    const expectedCardIds = new Set(expectedSourceCards.map((c) => c.card_id));
    if (tCards.length !== expectedSourceCards.length) cardProblems.push(`count ${tCards.length} != ${expectedSourceCards.length}`);
    let tChoice = 0;
    let tQual = 0;
    for (const row of tCards) {
      const cardId = String(row["card_id"]);
      if (!expectedCardIds.has(cardId)) cardProblems.push(`${cardId}: unexpected`);
      if (row["status"] !== "active") cardProblems.push(`${cardId}: status ${row["status"]}`);
      if (Number(row["times_shown"]) !== 0) cardProblems.push(`${cardId}: times_shown != 0`);
      const spec = parseJson<unknown>(String(row["question_json"]), null);
      const parsed = QuestionSpecSchema.safeParse(spec);
      if (!parsed.success) {
        cardProblems.push(`${cardId}: invalid spec`);
        continue;
      }
      if (parsed.data.format === "choice") {
        tChoice++;
        const expectedOptionId = parsed.data.expected_option_id;
        if (!parsed.data.options.some((o) => o.option_id === expectedOptionId)) cardProblems.push(`${cardId}: expected option id invalid`);
      } else {
        tQual++;
      }
      if (row["format"] !== parsed.data.format) cardProblems.push(`${cardId}: format column mismatch`);
      const srcCard = srcCards.find((c) => c.card_id === cardId);
      if (srcCard) {
        const srcState = stateByPath.get(srcCard.path_id)!;
        const flat = flattenLegacyModules(srcState);
        const kp = flat.find((k) => k.id === srcCard.knowledge_point_id);
        const expectedFp = objectiveFingerprint({ id: srcCard.knowledge_point_id, name: kp?.name ?? srcCard.objective_text ?? srcCard.knowledge_point_id, type: kp?.type ?? "memory" });
        // Use target map (should match source) to derive fingerprint so rename doesn't break; parity with shared function:
        const tPath = tdb.prepare("SELECT map_json FROM paths WHERE path_id = ?").get(srcCard.path_id) as { map_json: string } | undefined;
        const tMap = tPath ? parsePathMap(tPath.map_json) : undefined;
        const tKp = tMap ? flattenLegacyModules({ modules: tMap.modules.map((m) => ({ id: m.id, name: m.name, order: m.order, knowledge_points: m.knowledge_points.filter((k) => !k.archived).map((k) => ({ id: k.id, name: k.name, type: String(k.type) })) })) }).find((k) => k.id === srcCard.knowledge_point_id) : undefined;
        const fpTarget = objectiveFingerprint({ id: srcCard.knowledge_point_id, name: tKp?.name ?? kp?.name ?? srcCard.objective_text, type: tKp?.type ?? kp?.type ?? "memory" });
        if (row["objective_fingerprint"] !== fpTarget) cardProblems.push(`${cardId}: fingerprint mismatch`);
        void expectedFp;
      }
    }
    // expected format split from source
    let srcChoice = 0;
    let srcQual = 0;
    for (const c of expectedSourceCards) {
      const opts = parseJson<unknown[]>(c.options_json, []);
      if (Array.isArray(opts) && opts.length > 0) srcChoice++;
      else srcQual++;
    }
    check("review_cards.parity", cardProblems.length === 0 && tChoice === srcChoice && tQual === srcQual, `${tCards.length} cards (${tChoice}c/${tQual}q vs ${srcChoice}c/${srcQual}q); ${cardProblems.slice(0, 6).join("; ")}`);

    // ------------------ archive & events & sessions ------------------
    const fullStateArchive = tdb.prepare("SELECT COUNT(*) AS n FROM migration_archive WHERE kind = 'full_state_json'").get() as { n: number };
    check("archive.full_state_json", Number(fullStateArchive.n) === srcPaths.length, `${fullStateArchive.n} vs ${srcPaths.length}`);
    let expectedUnacquired = 0;
    for (const sp of srcPaths) {
      const state = stateByPath.get(sp.path_id)!;
      const flat = flattenLegacyModules(state);
      const mastered = new Map(flat.map((kp) => [kp.id, legacyMastered(kp, state).mastered]));
      for (const kpId of Object.keys(state.repetition_states ?? {})) if (!mastered.get(kpId)) expectedUnacquired++;
    }
    const archived = tdb.prepare("SELECT payload_json FROM migration_archive WHERE kind = 'unacquired_repetition_state'").all() as { payload_json: string }[];
    const archivedKeys = new Set(archived.map((r) => {
      const p = parseJson<{ path_id?: string; kp_id?: string }>(r.payload_json, {});
      return `${p.path_id}|${p.kp_id}`;
    }));
    check("archive.unacquired_repetition_states", archived.length === expectedUnacquired, `${archived.length} vs ${expectedUnacquired}`);
    // verify archived keys match source unacquired keys
    const expectedUnacqKeys = new Set<string>();
    for (const sp of srcPaths) {
      const state = stateByPath.get(sp.path_id)!;
      const flat = flattenLegacyModules(state);
      const mastered = new Map(flat.map((kp) => [kp.id, legacyMastered(kp, state).mastered]));
      for (const kpId of Object.keys(state.repetition_states ?? {})) if (!mastered.get(kpId)) expectedUnacqKeys.add(`${sp.path_id}|${kpId}`);
    }
    check("archive.unacquired_keys", [...expectedUnacqKeys].every((k) => archivedKeys.has(k)) && archivedKeys.size === expectedUnacqKeys.size, "archived key set mismatch");

    const migrationEvents = tdb.prepare("SELECT path_id, revision, payload_json FROM events WHERE type = 'migration.imported'").all() as { path_id: string; revision: number; payload_json: string }[];
    const eventOk = migrationEvents.length === srcPaths.length && srcPaths.every((sp) => {
      const ev = migrationEvents.find((e) => e.path_id === sp.path_id);
      return ev && Number(ev.revision) === sp.revision;
    });
    check("events.migration_anchors", eventOk, `${migrationEvents.length} anchors for ${srcPaths.length} paths`);

    const sessions = tdb.prepare("SELECT path_id, pi_conversation_id, is_default, title FROM mastery_sessions").all() as { path_id: string; pi_conversation_id: string | null; is_default: number; title: string }[];
    const sessionOk = sessions.length === srcPaths.length && srcPaths.every((sp) => {
      const s = sessions.find((x) => x.path_id === sp.path_id);
      return s && Number(s.is_default) === 1 && s.pi_conversation_id === null;
    });
    check("sessions.default_rows", sessionOk, `${sessions.length} rows vs ${srcPaths.length}`);

    const failed = checks.filter((c) => !c.ok);
    const report: VerifyReport = {
      ok: failed.length === 0,
      passed: checks.length - failed.length,
      failed: failed.length,
      checks,
      summary: {
        paths: tPaths.length,
        kps: totalKpState,
        gate_passed: totalGatePassed,
        kp_retention: tRetRows.length,
        evidence: tEvidence.length,
        review_cards: { total: tCards.length, choice: tChoice, qualitative: tQual },
        interactions: tInteractions.length,
        open_leaves: tOpen.length,
        open_slots: tSlots.size,
        skipped_questions: excludedInteractionIds.size,
        skipped_review_cards: excludedCardIds.size,
        chunks: chunkTotal,
        kbs: kbRows.length,
      },
    };
    log(`verify: ${report.passed} passed, ${report.failed} failed`);
    return report;
  } finally {
    sdb.close();
    tdb.close();
  }
}
