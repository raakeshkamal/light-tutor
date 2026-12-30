import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml, stringify as yamlStringify } from "yaml";
import { loadConfig } from "../src/config.js";
import { openRuntime } from "../src/runtime/harness.js";
import { getTurnUpdate, openSession, sendMessage } from "../src/runtime/sessions.js";
import { listPaths } from "../src/runtime/brief.js";
import { reviewPile, reviewQueue } from "../src/domain/review.js";
import { settingsFromConfig } from "../src/domain/retention.js";
import { kbSearch } from "../src/kb/search.js";
import { readPageImage, readSource } from "../src/kb/read.js";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const configPathArg = argv.includes("--config") ? argv[argv.indexOf("--config") + 1] : undefined;
  const withLlm = argv.includes("--llm");
  const productionConfig =
    configPathArg ?? process.env["LIGHT_TUTOR_CONFIG"] ?? path.join(os.homedir(), "light-tutor", "config.yaml");

  // Smoke config: same data dir + key, but card-pool refill disabled so read-only checks
  // do not start background writer LLM jobs on the real courses.
  const raw = parseYaml(await readFile(productionConfig, "utf8")) as Record<string, any>;
  raw.review.pool.target_per_objective = 0;
  raw.review.pool.min_unseen_per_format = 0;
  const tmp = await mkdtemp(path.join(os.tmpdir(), "lt-smoke-cfg-"));
  const smokeConfigPath = path.join(tmp, "config.yaml");
  await writeFile(smokeConfigPath, yamlStringify(raw), "utf8");

  const cfg = loadConfig(smokeConfigPath);
  const report: Record<string, unknown> = {};
  try {
    const rt = await openRuntime({ configPath: smokeConfigPath });

    const paths = await listPaths(rt);
    report.paths = paths.length;
    if (paths.length === 0) throw new Error("No active paths found; nothing to smoke.");

    const openCounts: { path_id: string; name: string; cards: number; study_action: string }[] = [];
    let sessionByPath = new Map<string, string>();
    for (const p of paths) {
      const opened = await openSession(rt, { pathId: p.path_id });
      sessionByPath.set(p.path_id, opened.session_id);
      openCounts.push({
        path_id: p.path_id,
        name: p.name,
        cards: opened.open_cards.length,
        study_action: (opened.study_next as { action?: string }).action ?? "?",
      });
    }
    const totalOpen = openCounts.reduce((s, c) => s + c.cards, 0);
    const cardDistribution = openCounts.filter((c) => c.cards > 0).map((c) => c.cards).sort((a, b) => a - b);
    report.open_cards = { total: totalOpen, distribution: cardDistribution, courses_with_open: cardDistribution.length };
    if (totalOpen !== totalOpen) throw new Error("unreachable");

    // Review data checks (read-only)
    let totalPoolCards = 0;
    let samplePile: unknown = null;
    for (const p of paths) {
      const pile = await reviewPile(rt.db, p.path_id, { now: Date.now() / 1000, retention: settingsFromConfig(rt.config.review) });
      totalPoolCards += pile.cards.length;
      if (pile.open_cards.length > 0 && !samplePile) samplePile = { path_id: p.path_id, open_cards: pile.open_cards.map((c: any) => ({ format: c.format, kp_id: c.kp_id, options: c.options?.map((o: any) => o.label) })) };
      if (p.due_review_count > 0 && !report.due_queue_sample) {
        const q = await reviewQueue(rt.db, p.path_id, { dueOnly: true, limit: 3, now: Date.now() / 1000, retention: settingsFromConfig(rt.config.review) });
        report.due_queue_sample = { path_id: p.path_id, due_count: q.due_count, top: q.items.slice(0, 2).map((i) => ({ kp: i.kp_name, risk: Number(i.forgetting_risk.toFixed(3)), reason: i.reason })) };
      }
    }
    report.pool_cards_listed = totalPoolCards;
    report.open_card_sample = samplePile;
    const totalCardsDb = await rt.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM review_cards WHERE status = 'active'");
    report.pool_cards_total = Number(totalCardsDb?.n ?? 0);

    // Real kb_search across the KBs, one per source format present (PDF / EPUB / Markdown).
    // The query is sampled from each KB's own chunk text so this works for any content.
    // Homogeneous KBs only (all indexed docs share one format) so the page-locator assertions are unambiguous.
    const formatRows = await rt.db.all<{ kb_name: string; format: string }>(
      `SELECT k.kb_name, MIN(d.format) AS format FROM knowledge_bases k JOIN kb_documents d ON d.kb_name = k.kb_name
       WHERE k.status = 'ready' AND d.status = 'indexed'
       GROUP BY k.kb_name HAVING COUNT(*) > 0 AND MIN(d.format) = MAX(d.format) ORDER BY k.kb_name`,
    );
    const picks: { kbName: string; format: string }[] = [];
    for (const format of ["pdf", "epub", "md"]) {
      const found = formatRows.find((r) => r.format === format);
      if (found) picks.push({ kbName: found.kb_name, format });
      if (picks.length >= 3) break;
    }
    const searches: Record<string, unknown>[] = [];
    for (const pick of picks) {
      const sample = await rt.db.get<{ text: string }>(
        "SELECT text FROM kb_chunks WHERE kb_name = ? AND page_status = 'searchable' AND length(text) >= 80 ORDER BY chunk_id LIMIT 1",
        pick.kbName,
      );
      if (!sample) continue;
      const query = sample.text.replace(/\s+/g, " ").trim().slice(0, 160);
      const t0 = Date.now();
      const res = await kbSearch(rt.db, rt.config, pick.kbName, query, { top_k: 3 });
      const ms = Date.now() - t0;
      if (res.error) throw new Error(`kb_search ${pick.kbName} failed: ${res.error}`);
      if (res.results.length === 0) throw new Error(`kb_search ${pick.kbName} returned no results`);
      if (rt.config.kb.rerank.enabled !== false && res.rerank_used !== true) {
        throw new Error(`kb_search ${pick.kbName}: rerank is enabled but was not used${res.rerank_error ? `: ${res.rerank_error}` : ""}`);
      }
      const first = res.results[0]!;
      if (pick.format === "pdf") {
        const pdfHit = res.results.find((r) => r.page_index !== null) ?? first;
        if (pdfHit.page_index === null) throw new Error(`kb_search ${pick.kbName}: PDF results missing page_index`);
        searches.push({
          kb: pick.kbName,
          format: pick.format,
          ms,
          results: res.results.length,
          top: { file: pdfHit.file_name, page_index: pdfHit.page_index, page_label: pdfHit.page_label, score: Number(pdfHit.score.toFixed(4)), text: pdfHit.text.slice(0, 120) },
        });
        // read_source + read_page_image on a PDF hit
        const chunkRead = await readSource(rt.db, rt.config, { kbName: pick.kbName, chunkId: pdfHit.chunk_id, limitChars: 300 });
        if (chunkRead.error || !chunkRead.text) throw new Error("read_source failed on migrated chunk");
        const img = await readPageImage(rt.db, rt.config, { kbName: pick.kbName, docId: pdfHit.doc_id, pageIndex: pdfHit.page_index! });
        if (img.error) throw new Error(`read_page_image failed: ${img.error}`);
        const bytes = Buffer.from(img.image_base64!, "base64");
        if (bytes.subarray(0, 4).toString("hex") !== "89504e47") throw new Error("read_page_image PNG magic mismatch");
        const cached = await stat(img.cache_path!);
        report.read_tools = { source_chars: chunkRead.text.length, page_image: { width: img.width, height: img.height, png_bytes: bytes.length, cached: cached.isFile(), cache_path: img.cache_path } };
      } else {
        if (first.page_index !== null) throw new Error(`kb_search ${pick.kbName}: expected null page_index for ${pick.format} source, got ${first.page_index}`);
        searches.push({
          kb: pick.kbName,
          format: pick.format,
          ms,
          results: res.results.length,
          top: { file: first.file_name, page_index: first.page_index, page_label: first.page_label, score: Number(first.score.toFixed(4)), text: first.text.slice(0, 120) },
        });
      }
    }
    report.kb_search = searches;

    // Optional real read-only Tutor turn (no grades written)
    if (withLlm) {
      const firstPath = paths[0]!;
      const sessionId = sessionByPath.get(firstPath.path_id)!;
      const clientMsgId = `smoke-${randomUUID()}`;
      await sendMessage(rt, { sessionId, text: "Reply with exactly: SMOKE OK", clientMsgId });
      let finalText = "";
      let lastError: string | null = null;
      const start = Date.now();
      let cursor = 0;
      for (;;) {
        const upd = await getTurnUpdate(rt, { sessionId, cursor });
        cursor = upd.cursor;
        for (const e of upd.new_entries) {
          if (e.role === "assistant" && e.text.trim()) finalText = e.text;
        }
        lastError = upd.last_error ?? lastError;
        if (!upd.running && (finalText.trim().length > 0 || lastError)) break;
        if (Date.now() - start > 90000) throw new Error("timed out waiting for real LLM turn");
        await sleep(250);
      }
      report.llm_turn = { ok: !lastError, model: `${rt.config.models.tutor.provider}/${rt.config.models.tutor.model}`, reply: finalText.slice(0, 200), last_error: lastError };
      if (lastError) throw new Error(`real LLM turn failed: ${lastError}`);
    }

    await rt.close();

    // Restart check: reopen the same DB and verify the same pi conversation resumes.
    const rt2 = await openRuntime({ configPath: smokeConfigPath });
    const reopened = await openSession(rt2, { pathId: paths[0]!.path_id });
    report.restart = { same_session_id: reopened.session_id === sessionByPath.get(paths[0]!.path_id), pi_conversation_id: reopened.pi_conversation_id };
    await rt2.close();
    report.ok = true;
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  process.stderr.write(`SMOKE FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
