import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import { findKp, parsePathMap } from "./policy.js";
import type { KpStateRow } from "./policy.js";

export interface LegacyMessageHit {
  legacy_message_id: number | null;
  role: string;
  content: string;
  created_at: number;
}

const STOPWORDS = new Set([
  "about", "after", "again", "also", "and", "any", "are", "because", "been", "before", "being", "between", "both", "but", "can", "could",
  "create", "describe", "does", "each", "explain", "from", "have", "how", "into", "its", "just", "like", "make", "more", "most", "not",
  "only", "other", "over", "same", "should", "some", "state", "such", "than", "that", "their", "them", "then", "there", "these", "they",
  "this", "those", "through", "under", "using", "very", "want", "was", "were", "what", "when", "where", "which", "while", "will", "with",
  "would", "your", "you",
]);

function tokensOf(text: string): string[] {
  const raw = text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const token of raw) {
    if (token.length < 3 || STOPWORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= 12) break;
  }
  return out;
}

/** Full-text (LIKE-free instr) search over the imported legacy chat archive for one path. */
export async function searchLegacyMessages(
  db: Pick<SqliteExecutor, "all">,
  pathId: string,
  query: string,
  opts: { limit?: number; maxChars?: number } = {},
): Promise<LegacyMessageHit[]> {
  const limit = Math.max(1, Math.min(20, opts.limit ?? 5));
  const maxChars = opts.maxChars ?? 1600;
  const tokens = tokensOf(query);
  if (tokens.length === 0) return [];
  const clause = tokens.map(() => "instr(lower(content), ?) > 0").join(" OR ");
  const rows = await db.all<{ legacy_message_id: number | null; role: string; content: string; created_at: number }>(
    `SELECT legacy_message_id, role, content, created_at FROM legacy_messages
     WHERE path_id = ? AND role IN ('user', 'assistant') AND (${clause})
     ORDER BY created_at DESC, id DESC LIMIT 200`,
    pathId,
    ...tokens,
  );
  const ranked = rows
    .map((row) => {
      const lower = row.content.toLowerCase();
      let score = 0;
      for (const token of tokens) {
        if (lower.includes(token)) score++;
        // reward exact kp-ish tokens and phrase hits
      }
      // Prefer messages with richer content and assistant lesson messages slightly
      const lengthBonus = Math.min(1, Math.floor(row.content.length / 500) * 0.25);
      const roleBonus = row.role === "assistant" ? 0.35 : 0;
      return { row, score: score + lengthBonus + roleBonus };
    })
    .sort((a, b) => b.score - a.score || b.row.created_at - a.row.created_at)
    .slice(0, limit)
    .map(({ row }) => ({
      legacy_message_id: row.legacy_message_id ?? null,
      role: row.role,
      content: row.content.length > maxChars ? `${row.content.slice(0, maxChars)}…` : row.content,
      created_at: Number(row.created_at),
    }));
  return ranked;
}

async function searchLegacyForKp(
  db: Pick<SqliteExecutor, "all">,
  pathId: string,
  kpName: string,
  opts: { limit?: number } = {},
): Promise<LegacyMessageHit[]> {
  const limit = Math.max(1, Math.min(8, opts.limit ?? 5));
  const tokens = tokensOf(kpName);
  if (tokens.length === 0) return [];
  const clause = tokens.map(() => "instr(lower(content), ?) > 0").join(" OR ");
  const rows = await db.all<{ legacy_message_id: number | null; role: string; content: string; created_at: number }>(
    `SELECT legacy_message_id, role, content, created_at FROM legacy_messages
     WHERE path_id = ? AND role IN ('user', 'assistant') AND (${clause})
     ORDER BY created_at DESC, id DESC LIMIT 300`,
    pathId,
    ...tokens,
  );
  return rows
    .map((row) => {
      const lower = row.content.toLowerCase();
      let score = 0;
      for (const token of tokens) if (lower.includes(token)) score++;
      // Lesson-like assistant messages (longer) with multiple matches win.
      const roleBonus = row.role === "assistant" ? 0.4 : 0;
      const lengthBonus = Math.min(1.5, row.content.length / 4000);
      return { row, score: score + roleBonus + lengthBonus };
    })
    .sort((a, b) => b.score - a.score || b.row.created_at - a.row.created_at)
    .slice(0, limit)
    .map(({ row }) => ({
      legacy_message_id: row.legacy_message_id ?? null,
      role: row.role,
      content: row.content.length > 1400 ? `${row.content.slice(0, 1400)}…` : row.content,
      created_at: Number(row.created_at),
    }));
}

export interface KpContext {
  kp_id: string;
  name: string;
  type: string;
  module_id: string | null;
  gate_passed: boolean;
  mastery_score: number | null;
  qual_mastery: number | null;
  defer_note: string | null;
  explained: { summary: string; raw_excerpt?: string } | null;
  lesson_evidence: {
    status?: string;
    focus?: string;
    complete?: boolean;
    observations: string[];
    sources: { file?: string; page_index?: number | null; page_label?: string | null; kb?: string }[];
    created_at?: number | null;
  } | null;
  legacy_matches: LegacyMessageHit[];
  legacy_message_count: number;
}

function clipText(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Everything the Tutor should know before resuming/teaching one objective:
 * migrated acquisition state, the old Tutor's explained summary, lesson evidence
 * (model observations + source pages), and matching messages from the legacy chat archive.
 */
export async function getKpContext(
  db: Pick<SqliteExecutor, "get" | "all">,
  pathId: string,
  kpId: string,
): Promise<KpContext> {
  const path = await db.get<{ map_json: string }>("SELECT map_json FROM paths WHERE path_id = ?", pathId);
  if (!path) throw new Error(`Path not found: ${pathId}`);
  const map = parsePathMap(path.map_json);
  const flat = findKp(map, kpId);
  if (!flat) throw new Error(`Objective ${kpId} not found in this path.`);
  const state = await db.get<KpStateRow>("SELECT * FROM kp_state WHERE path_id = ? AND kp_id = ?", pathId, kpId);

  let explained: KpContext["explained"] = null;
  if (state?.explained_json) {
    try {
      const parsed = JSON.parse(state.explained_json) as Record<string, unknown>;
      const summary = String(parsed["summary"] ?? parsed["text"] ?? parsed["explanation"] ?? "").trim();
      if (summary) explained = { summary: clipText(summary, 1800) };
      else explained = { summary: clipText(parsed, 1800) };
    } catch {
      explained = { summary: clipText(state.explained_json, 1800) };
    }
  }

  let lesson_evidence: KpContext["lesson_evidence"] = null;
  if (state?.lesson_evidence_json) {
    try {
      const le = JSON.parse(state.lesson_evidence_json) as Record<string, unknown>;
      const observationsRaw = Array.isArray(le["model_observations"]) ? (le["model_observations"] as unknown[]) : [];
      const observations = observationsRaw
        .map((obs) => {
          if (typeof obs === "string") return obs;
          if (obs && typeof obs === "object") {
            const o = obs as Record<string, unknown>;
            return String(o["interpretation"] ?? o["text"] ?? o["summary"] ?? JSON.stringify(o));
          }
          return String(obs);
        })
        .filter((s) => s.trim().length > 0)
        .map((s) => clipText(s, 500));
      const sourcesRaw = Array.isArray(le["sources"]) ? (le["sources"] as unknown[]) : [];
      const sources = sourcesRaw.slice(0, 8).map((src) => {
        const ref = (src && typeof src === "object" ? (src as Record<string, unknown>)["ref"] : undefined) as Record<string, unknown> | undefined;
        const r = ref ?? {};
        return {
          file: typeof r["document_key"] === "string" ? r["document_key"] : typeof r["kb_ref"] === "string" ? r["kb_ref"] : undefined,
          page_index: typeof r["page_index"] === "number" ? r["page_index"] : null,
          page_label: typeof r["page_label"] === "string" ? r["page_label"] : null,
          kb: typeof r["kb_ref"] === "string" ? r["kb_ref"] : undefined,
        };
      });
      const coverage = (le["coverage"] && typeof le["coverage"] === "object" ? (le["coverage"] as Record<string, unknown>) : {}) as Record<string, unknown>;
      lesson_evidence = {
        ...(typeof le["status"] === "string" ? { status: le["status"] } : {}),
        ...(typeof coverage["focus"] === "string" ? { focus: clipText(coverage["focus"], 400) } : {}),
        ...(typeof coverage["complete"] === "boolean" ? { complete: coverage["complete"] } : {}),
        observations,
        sources,
        ...(typeof le["created_at"] === "number" ? { created_at: le["created_at"] } : {}),
      };
    } catch {
      // ignore malformed legacy pair
    }
  }

  const legacyCountRow = await db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM legacy_messages WHERE path_id = ? AND role IN ('user','assistant')",
    pathId,
  );
  const legacy_matches = await searchLegacyForKp(db, pathId, String(flat.kp.name ?? ""), { limit: 5 });

  return {
    kp_id: kpId,
    name: flat.kp.name,
    type: String(flat.kp.type),
    module_id: flat.module.id ?? null,
    gate_passed: state?.gate_passed === 1,
    mastery_score: state?.mastery_score ?? null,
    qual_mastery: state?.qual_mastery ?? null,
    defer_note: state?.defer_note ?? null,
    explained,
    lesson_evidence,
    legacy_matches,
    legacy_message_count: Number(legacyCountRow?.n ?? 0),
  };
}

export async function countLegacyMessages(db: Pick<SqliteExecutor, "get">, pathId: string): Promise<number> {
  const row = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM legacy_messages WHERE path_id = ?", pathId);
  return Number(row?.n ?? 0);
}
