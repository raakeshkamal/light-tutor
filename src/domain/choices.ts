import { createHash } from "node:crypto";

/** Option labels: A, B, C, … (kept simple for 2–6 options). */
export function positionalLabel(index: number): string {
  return index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
}

const OPTION_PREFIX_RE = /^\s*([A-Z])\s*[.:：、)）-]\s*([\s\S]+)$/iu;

function optionTexts(options: string[]): string[] {
  return options.map((raw) => String(raw ?? "").trim()).filter((t) => t.length > 0);
}

function splitLabelled(texts: string[]): { labels: string[]; bodies: string[] } | null {
  const labels: string[] = [];
  const bodies: string[] = [];
  for (const text of texts) {
    if (text.length === 1 && /[A-Za-z0-9]/.test(text)) {
      labels.push(text.toUpperCase());
      bodies.push(text);
      continue;
    }
    const match = OPTION_PREFIX_RE.exec(text);
    if (!match) return null;
    labels.push(match[1]!.toUpperCase());
    bodies.push(match[2]!.trim());
  }
  return { labels, bodies };
}

/** Map choice option strings to their stable {label: body} form. */
export function parseOptions(options: string[]): Record<string, string> {
  const texts = optionTexts(options);
  const split = splitLabelled(texts);
  if (split) {
    const canonical = new Set(texts.map((_, i) => positionalLabel(i)));
    if (split.labels[0] === "A" && new Set(split.labels).size === split.labels.length && split.labels.every((l) => canonical.has(l))) {
      const out: Record<string, string> = {};
      split.labels.forEach((label, index) => {
        out[label] = split.bodies[index]!;
      });
      return out;
    }
  }
  const out: Record<string, string> = {};
  texts.forEach((text, index) => {
    out[positionalLabel(index)] = text;
  });
  return out;
}

function squeezed(value: string): string {
  return String(value ?? "").replace(/\s+/gu, "").toLowerCase();
}

function mentionedLabels(text: string, labels: Iterable<string>, caseInsensitive = true): string[] {
  const found: string[] = [];
  for (const label of labels) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?<![0-9A-Za-z])${escaped}(?![0-9A-Za-z])`, caseInsensitive ? "iu" : "u");
    if (re.test(text)) found.push(label);
  }
  return found;
}

const LONG_PROSE = 40;

/** An explicit letter after a choosing phrase ("I choose C", "the answer is B", "option D"). */
function explicitLabel(candidate: string, options: Record<string, string>): string | null {
  const match = /\b(?:answer(?:\s+is)?|choose|pick|select|option)\s*([A-F])\b/iu.exec(candidate);
  if (!match) return null;
  const label = match[1]!.toUpperCase();
  return label in options ? label : null;
}

/**
 * Resolve a learner submission to the option label it picked, or "".
 * Accepts a bare label, labelled answer, exact body, or unequivocal prose naming one label.
 * Ambiguous (two labels named, body fragment matching several) → "" (caller must treat as needs_choice).
 * Ported from legacy `pending.py::resolve_choice_submission`.
 */
export function resolveChoiceSubmission(answer: string, options: Record<string, string>): string {
  const candidate = String(answer ?? "").trim();
  if (!candidate) return "";
  const key = candidate.toUpperCase();
  if (key in options) return key;

  const prefixMatch = OPTION_PREFIX_RE.exec(candidate);
  if (prefixMatch) {
    const label = prefixMatch[1]!.toUpperCase();
    if (label in options) return label;
  }

  const needle = squeezed(candidate);
  const exact = Object.entries(options).filter(([, body]) => squeezed(body) === needle).map(([label]) => label);
  if (exact.length === 1) return exact[0]!;

  // Long prose (e.g. a paragraph answer) must not treat an English article "a" as label A.
  if (candidate.length > LONG_PROSE) {
    return explicitLabel(candidate, options) ?? "";
  }
  const mentioned = mentionedLabels(candidate, Object.keys(options));
  return mentioned.length === 1 ? mentioned[0]! : "";
}

export function mentionsSeveralChoiceLabels(answer: string, options: Record<string, string>): boolean {
  const text = String(answer ?? "");
  const labels = Object.keys(options);
  const found = text.length > LONG_PROSE ? mentionedLabels(text, labels, false) : mentionedLabels(text, labels);
  return found.length > 1;
}

/** Whether the answer identifies exactly one option (not a clarifying question). */
export function isReadableChoiceAnswer(answer: string, options: string[] | Record<string, string>): boolean {
  const optionMap = Array.isArray(options) ? parseOptions(options) : options;
  if (Object.keys(optionMap).length === 0) return false;
  const candidate = String(answer ?? "").trim();
  const resolved = resolveChoiceSubmission(candidate, optionMap);
  if (!resolved) return false;

  if (new RegExp(`^${resolved.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[。.!！]?$`, "iu").test(candidate)) return true;
  const prefixMatch = OPTION_PREFIX_RE.exec(candidate);
  if (prefixMatch && prefixMatch[1]!.toUpperCase() === resolved) return true;
  if (squeezed(candidate) === squeezed(optionMap[resolved]!)) return true;

  if (/[?]|\b(?:why|what|how|can|could|would|explain)\b/iu.test(candidate)) return false;

  const label = resolved.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `\\b(?:answer(?:\\s+is)?|choose|pick|select|think(?:\\s+it(?:'s|\\s+is))?|go\\s+with)\\s*(?:option\\s*)?${label}\\b`,
    "iu",
  ).test(candidate);
}

export interface DisplayOption {
  label: string;
  option_id: string;
  body: string;
}

/** Deterministic shuffle (mulberry32 seeded by sha256(seed)); returns options in display order. */
export function shuffleOptionsForDisplay(
  options: readonly { option_id: string; body: string }[],
  seed: string,
): { display_options: DisplayOption[]; choice_map: Record<string, string> } {
  const digest = createHash("sha256").update(seed).digest();
  let state = digest.readUInt32LE(0) || 1;
  const rand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const arr = options.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  }
  const display_options: DisplayOption[] = arr.map((opt, index) => ({
    label: positionalLabel(index),
    option_id: opt.option_id,
    body: opt.body,
  }));
  const choice_map: Record<string, string> = {};
  for (const d of display_options) choice_map[d.label] = d.option_id;
  return { display_options, choice_map };
}

/** Preserve an explicit display order (used by migrated open cards to keep legacy labels). */
export function displayOptionsFromOrder(
  ordered: readonly { option_id: string; body: string }[],
): { display_options: DisplayOption[]; choice_map: Record<string, string> } {
  const display_options: DisplayOption[] = ordered.map((opt, index) => ({
    label: positionalLabel(index),
    option_id: opt.option_id,
    body: opt.body,
  }));
  const choice_map: Record<string, string> = {};
  for (const d of display_options) choice_map[d.label] = d.option_id;
  return { display_options, choice_map };
}

export type ResolvedChoice =
  | { status: "resolved"; selected_option_id: string; selected_label: string; selected_body: string }
  | { status: "needs_choice"; message: string };

/**
 * Resolve a learner's answer against a presented choice card (display labels + choice_map).
 * Returns the stable option_id. Ambiguous/empty → needs_choice (never graded wrong).
 */
export function resolveToOptionId(
  answer: string,
  displayOptions: readonly DisplayOption[],
  choiceMap: Record<string, string>,
): ResolvedChoice {
  const labelToBody: Record<string, string> = {};
  for (const opt of displayOptions) labelToBody[opt.label] = opt.body;

  const candidate = String(answer ?? "").trim();
  if (!candidate) {
    return { status: "needs_choice", message: "No answer given. Reply with one option label (A–F) or the option text." };
  }

  // Direct option_id answer
  const direct = displayOptions.find((o) => o.option_id === candidate);
  if (direct) {
    return { status: "resolved", selected_option_id: direct.option_id, selected_label: direct.label, selected_body: direct.body };
  }

  if (mentionsSeveralChoiceLabels(candidate, labelToBody)) {
    return {
      status: "needs_choice",
      message: "That mentions more than one option. Pick exactly one option label, or repeat the full text of the single option you mean.",
    };
  }
  const label = resolveChoiceSubmission(candidate, labelToBody);
  if (!label) {
    return {
      status: "needs_choice",
      message: "Could not tell which option you picked. Reply with one option label (A–F) or the exact option text.",
    };
  }
  const optionId = choiceMap[label] ?? displayOptions.find((o) => o.label === label)?.option_id;
  if (!optionId) {
    return { status: "needs_choice", message: `Option ${label} is not part of this card.` };
  }
  return {
    status: "resolved",
    selected_option_id: optionId,
    selected_label: label,
    selected_body: labelToBody[label] ?? "",
  };
}
