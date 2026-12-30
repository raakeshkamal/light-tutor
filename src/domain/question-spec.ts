import { z } from "zod";
import {
  displayOptionsFromOrder,
  parseOptions,
  positionalLabel,
  shuffleOptionsForDisplay,
  type DisplayOption,
} from "./choices.js";
import { CODE_TASKS, validateCodeChoice } from "./code-question.js";

export type { DisplayOption } from "./choices.js";

export const DifficultySchema = z.enum(["easy", "medium", "hard"]);
export type Difficulty = z.infer<typeof DifficultySchema>;

export const CodeTaskSchema = z.enum(["select_program", "predict_output", "debug_code"]);

export const ChoiceSpecSchema = z
  .object({
    format: z.literal("choice"),
    prompt: z.string().min(1).max(4000),
    options: z
      .array(
        z
          .object({
            option_id: z.string().min(1),
            body: z.string().min(1).max(2000),
          })
          .strict(),
      )
      .min(2)
      .max(6),
    expected_option_id: z.string().min(1),
    explanation: z.string().min(1).max(4000),
    difficulty: DifficultySchema.default("medium"),
    code_task: CodeTaskSchema.optional(),
  })
  .strict();

export const QualitativeSpecSchema = z
  .object({
    format: z.literal("qualitative"),
    prompt: z.string().min(1).max(4000),
    reference_answer: z.string().min(1).max(6000),
    key_points: z.array(z.string().min(1).max(300)).max(8).default([]),
    accepted_terms: z.array(z.string().min(1).max(200)).max(20).default([]),
    explanation: z.string().min(1).max(4000),
    difficulty: DifficultySchema.default("medium"),
    frozen_reference: z.boolean().default(false),
  })
  .strict();

export const QuestionSpecSchema = z.discriminatedUnion("format", [ChoiceSpecSchema, QualitativeSpecSchema]);

export type ChoiceSpec = z.infer<typeof ChoiceSpecSchema>;
export type QualitativeSpec = z.infer<typeof QualitativeSpecSchema>;
export type QuestionSpec = ChoiceSpec | QualitativeSpec;

export type ValidationResult =
  | { ok: true; spec: QuestionSpec }
  | { ok: false; errors: string[] };

function normalizeText(s: string): string {
  return s.replace(/\s+/gu, " ").trim().toLowerCase();
}

function clipForError(s: string): string {
  return s.length > 90 ? `${s.slice(0, 90)}…` : s;
}

function zodErrors(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`);
}

export function validateQuestionSpec(input: unknown): ValidationResult {
  const parsed = QuestionSpecSchema.safeParse(input);
  if (!parsed.success) return { ok: false, errors: zodErrors(parsed.error) };
  const spec = parsed.data;
  const errors: string[] = [];

  if (spec.format === "choice") {
    const ids = new Set<string>();
    const bodies = new Set<string>();
    for (const opt of spec.options) {
      if (ids.has(opt.option_id)) errors.push(`options: duplicate option_id "${opt.option_id}"`);
      ids.add(opt.option_id);
      const norm = normalizeText(opt.body);
      if (!norm) errors.push(`options: option ${opt.option_id} has an empty body`);
      if (bodies.has(norm)) errors.push(`options: duplicate option body "${opt.body.slice(0, 60)}"`);
      bodies.add(norm);
    }
    if (!ids.has(spec.expected_option_id)) {
      errors.push(`expected_option_id "${spec.expected_option_id}" is not one of the option ids (${[...ids].join(", ")})`);
    }
    const promptNorm = normalizeText(spec.prompt);
    for (const opt of spec.options) {
      const bodyNorm = normalizeText(opt.body);
      if (bodyNorm.length >= 20 && promptNorm.includes(bodyNorm)) {
        errors.push(`prompt must not echo option ${opt.option_id}'s body — ask the question alone, options are shown separately`);
      }
    }
    if (spec.code_task) {
      errors.push(
        ...validateCodeChoice({
          code_task: spec.code_task,
          prompt: spec.prompt,
          options: spec.options,
          expected_option_id: spec.expected_option_id,
        }),
      );
    }
  }

  if (errors.length) return { ok: false, errors };
  return { ok: true, spec };
}

/** Flat LLM-friendly arguments accepted by `quiz` and `submit_card_drafts`. */
export interface FlatQuestionArgs {
  format?: unknown;
  prompt?: unknown;
  options?: unknown;
  expected?: unknown;
  expected_option_id?: unknown;
  expected_answer?: unknown;
  reference_answer?: unknown;
  key_points?: unknown;
  accepted_terms?: unknown;
  explanation?: unknown;
  difficulty?: unknown;
  code_task?: unknown;
  frozen_reference?: unknown;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === "string");
}

function parseOptionInputs(raw: unknown): { option_id?: string; label?: string; body: string }[] | null {
  if (!Array.isArray(raw)) return null;
  const out: { option_id?: string; label?: string; body: string }[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const match = /^\s*([A-Z])\s*[.:：、)）-]\s*([\s\S]+)$/iu.exec(item);
      if (match) out.push({ label: match[1]!.toUpperCase(), body: match[2]!.trim() });
      else out.push({ body: item.trim() });
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const body = asString(obj["body"]) ?? asString(obj["text"]);
      if (!body) return null;
      const option_id = asString(obj["option_id"]) ?? asString(obj["id"]);
      const label = asString(obj["label"]);
      out.push({ ...(option_id ? { option_id } : {}), ...(label ? { label } : {}), body });
    } else {
      return null;
    }
  }
  return out;
}

/**
 * Normalizes flat LLM tool args into canonical spec shape and validates.
 * `expected` may be an option label ("B"), an option_id ("o2"), or the exact option body.
 */
export function normalizeQuestionArgs(args: FlatQuestionArgs): ValidationResult {
  const prompt = asString(args.prompt) ?? "";
  const difficulty = asString(args.difficulty) ?? "medium";
  const format = args.format === "choice" || args.format === "qualitative" ? args.format : undefined;
  if (!format) return { ok: false, errors: ['format must be "choice" or "qualitative"'] };

  if (format === "qualitative") {
    if (args.options !== undefined && Array.isArray(args.options) && args.options.length > 0) {
      return { ok: false, errors: ["qualitative questions must not include options (use format 'choice' for multiple choice)"] };
    }
    const reference_answer = asString(args.reference_answer) ?? asString(args.expected_answer) ?? asString(args.expected) ?? "";
    return validateQuestionSpec({
      format: "qualitative",
      prompt,
      reference_answer,
      key_points: asStringArray(args.key_points) ?? [],
      accepted_terms: asStringArray(args.accepted_terms) ?? [],
      explanation: asString(args.explanation) ?? reference_answer,
      difficulty,
      frozen_reference: args.frozen_reference === true,
    });
  }

  // choice
  const parsedOptions = parseOptionInputs(args.options);
  if (!parsedOptions || parsedOptions.length === 0) {
    return { ok: false, errors: ["options: choice questions need an array of 2–6 option texts or {body} objects"] };
  }
  const options = parsedOptions.map((opt, index) => ({
    option_id: opt.option_id ?? `o${index + 1}`,
    body: opt.body,
  }));
  const labels: Record<string, string> = {};
  options.forEach((opt, index) => {
    labels[positionalLabel(index)] = opt.option_id;
    if (parsedOptions[index]?.label) labels[parsedOptions[index]!.label!.toUpperCase()] = opt.option_id;
  });

  const expectedRaw = (
    asString(args.expected_option_id) ?? asString(args.expected) ?? asString(args.expected_answer) ?? ""
  ).trim();

  // Resolve the correct option strictly: option_id, short label ("B"/"option B"), or
  // exact/unambiguous option body. Never guess from long prose (an English article "a"
  // must not be read as option label A) — an unmatched expected fails validation so the
  // model retries with the exact body or label instead of silently grading the wrong key.
  const resolveExpected = (raw: string): string | null => {
    if (!raw) return null;
    if (options.some((o) => o.option_id === raw)) return raw;
    const labelMatch = /^(?:option\s+)?([A-F])[.)]?$/iu.exec(raw);
    if (labelMatch) {
      const byLabel = labels[labelMatch[1]!.toUpperCase()];
      if (byLabel) return byLabel;
    }
    const expectedNorm = normalizeText(raw);
    if (!expectedNorm) return null;
    const exact = options.filter((o) => normalizeText(o.body) === expectedNorm);
    if (exact.length === 1) return exact[0]!.option_id;
    const contained = options.filter((o) => {
      const bodyNorm = normalizeText(o.body);
      if (bodyNorm.length < 12 || expectedNorm.length < 12) return false;
      return bodyNorm.includes(expectedNorm) || expectedNorm.includes(bodyNorm);
    });
    return contained.length === 1 ? contained[0]!.option_id : null;
  };
  const expectedId = resolveExpected(expectedRaw);
  if (!expectedId) {
    return {
      ok: false,
      errors: [
        expectedRaw
          ? `expected did not match any option exactly (pass the exact option body or its label, e.g. "B"): "${clipForError(expectedRaw)}"`
          : "expected is required: pass the correct option's exact body or its label",
      ],
    };
  }

  const spec: Record<string, unknown> = {
    format: "choice",
    prompt,
    options,
    expected_option_id: expectedId,
    explanation: asString(args.explanation) ?? "",
    difficulty,
  };
  if (asString(args.code_task) && CODE_TASKS.includes(asString(args.code_task) as never)) {
    spec["code_task"] = asString(args.code_task);
  }
  return validateQuestionSpec(spec);
}

// ---------------------------------------------------------------------------
// Stored question_json + public cards

export interface StoredQuestionJson {
  spec: QuestionSpec;
  display_options?: DisplayOption[];
  choice_map?: Record<string, string>;
  objective_fingerprint?: string;
  legacy?: unknown;
}

/** Build the question_json stored on an interaction (choice gets a one-time presentation). */
export function storeQuestionForInteraction(
  spec: QuestionSpec,
  opts: {
    seed?: string;
    displayOptions?: DisplayOption[];
    choiceMap?: Record<string, string>;
    objectiveFingerprint?: string;
    legacy?: unknown;
  } = {},
): StoredQuestionJson {
  const base: StoredQuestionJson = { spec };
  if (spec.format === "choice") {
    if (opts.displayOptions && opts.choiceMap) {
      base.display_options = opts.displayOptions;
      base.choice_map = opts.choiceMap;
    } else {
      const presented = shuffleOptionsForDisplay(spec.options, opts.seed ?? `seed:${Math.random()}`);
      base.display_options = presented.display_options;
      base.choice_map = presented.choice_map;
    }
  }
  if (opts.objectiveFingerprint) base.objective_fingerprint = opts.objectiveFingerprint;
  if (opts.legacy !== undefined) base.legacy = opts.legacy;
  return base;
}

export function parseStoredQuestion(raw: string | StoredQuestionJson | null | undefined): StoredQuestionJson {
  if (!raw) throw new Error("Missing question_json");
  const parsed = (typeof raw === "string" ? JSON.parse(raw) : raw) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== "object") throw new Error("Invalid stored question_json");
  // Accept either a wrapper { spec, ... } or a bare canonical QuestionSpec (pool cards store bare spec).
  if (parsed["format"] === "choice" || parsed["format"] === "qualitative") {
    return { spec: parsed as unknown as QuestionSpec };
  }
  const wrapper = parsed as unknown as StoredQuestionJson;
  if (!wrapper.spec) throw new Error("Invalid stored question_json");
  return wrapper;
}

/** Ensure a choice stored question has a presentation (for legacy rows missing it). */
export function ensurePresentation(stored: StoredQuestionJson, interactionId: string): { displayOptions: DisplayOption[]; choiceMap: Record<string, string> } {
  const spec = stored.spec;
  if (spec.format !== "choice") return { displayOptions: [], choiceMap: {} };
  if (stored.display_options && stored.choice_map) {
    return { displayOptions: stored.display_options, choiceMap: stored.choice_map };
  }
  const presented = stored.display_options
    ? displayOptionsFromOrder(stored.display_options.map((d) => ({ option_id: d.option_id, body: d.body })))
    : shuffleOptionsForDisplay(spec.options, interactionId);
  return { displayOptions: presented.display_options, choiceMap: presented.choice_map };
}

export type PublicChoiceCard = {
  question_id: string;
  format: "choice";
  kind: "study" | "review" | "probe";
  kp_id: string;
  objective: string;
  prompt: string;
  options: { label: string; body: string }[];
  difficulty: Difficulty;
  assisted: boolean;
  group_id?: string;
  why_due?: string;
};

export type PublicQualitativeCard = {
  question_id: string;
  format: "qualitative";
  kind: "study" | "review" | "probe";
  kp_id: string;
  objective: string;
  prompt: string;
  difficulty: Difficulty;
  assisted: boolean;
  group_id?: string;
  why_due?: string;
};

export type PublicCard = PublicChoiceCard | PublicQualitativeCard;

export interface PublicCardSource {
  interaction_id: string;
  format: "choice" | "qualitative";
  kind: "study" | "review" | "probe";
  kp_id: string;
  objective: string;
  question_json: string | StoredQuestionJson;
  difficulty?: Difficulty | null;
  assisted?: number | boolean;
  group_id?: string | null;
  why_due?: string;
}

/**
 * Key-free public card: choice → prompt + {label, body} options only;
 * qualitative → prompt only. Never includes expected_option_id, explanation,
 * reference_answer, key_points, accepted_terms.
 */
export function toPublicCard(source: PublicCardSource): PublicCard {
  const stored = parseStoredQuestion(source.question_json);
  const spec = stored.spec;
  const base = {
    question_id: source.interaction_id,
    kind: source.kind,
    kp_id: source.kp_id,
    objective: source.objective,
    prompt: spec.prompt,
    difficulty: (source.difficulty ?? spec.difficulty ?? "medium") as Difficulty,
    assisted: Boolean(source.assisted),
    ...(source.group_id ? { group_id: source.group_id } : {}),
    ...(source.why_due ? { why_due: source.why_due } : {}),
  };
  if (spec.format === "choice") {
    const { displayOptions } = ensurePresentation(stored, source.interaction_id);
    return {
      ...base,
      format: "choice",
      options: displayOptions.map((d) => ({ label: d.label, body: d.body })),
    };
  }
  return { ...base, format: "qualitative" };
}

/** Public metadata for a pool card (review_pile) — never leaks keys. */
export function toPublicPoolCard(card: {
  card_id: string;
  path_id: string;
  kp_id: string;
  format: "choice" | "qualitative";
  question_json: string;
  difficulty: string;
  times_shown: number;
  last_shown_at: number | null;
  effective_due_at?: number | null;
  objective_name?: string;
}): Record<string, unknown> {
  const stored = parseStoredQuestion(card.question_json);
  return {
    card_id: card.card_id,
    path_id: card.path_id,
    kp_id: card.kp_id,
    format: card.format,
    objective_name: card.objective_name ?? "",
    prompt: stored.spec.prompt,
    difficulty: stored.spec.difficulty ?? card.difficulty,
    times_shown: card.times_shown,
    last_shown_at: card.last_shown_at,
    effective_due_at: card.effective_due_at ?? null,
  };
}

/** Convert flat option strings (legacy `options_json`) into stable spec options. */
export function optionsFromLegacyStrings(options: string[]): { option_id: string; body: string }[] {
  const map = parseOptions(options);
  const labels = Object.keys(map).sort();
  return labels.map((label, index) => ({ option_id: `o${index + 1}`, body: map[label]! }));
}
