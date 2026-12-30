import { createHash } from "node:crypto";

export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

/** Deterministic JSON stringify with sorted object keys. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

/**
 * Canonical objective fingerprint shared by runtime (quiz, referee commit fencing,
 * review_cards, card_jobs) and the migrator.
 * sha256(stableStringify({ kp_id, name: normalizeWhitespace(kp.name), type: kp.type }))
 */
export function objectiveFingerprint(kp: { id: string; name: string; type: string }): string {
  return createHash("sha256")
    .update(stableStringify({ kp_id: kp.id, name: normalizeWhitespace(kp.name), type: kp.type }))
    .digest("hex");
}

/** Deterministic short id from parts (used for card ids: sha256(job_id:idx)). */
export function deterministicId(...parts: (string | number)[]): string {
  return createHash("sha256").update(parts.join(":")).digest("hex");
}
