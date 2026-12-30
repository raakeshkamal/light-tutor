import { createEmptyCard, fsrs, Rating, State, type Card, type FSRS, type Grade } from "ts-fsrs";
import type { GradeResult } from "./bkt.js";

export type RetentionState = "learning" | "review" | "relearning";

export interface RetentionRow {
  path_id: string;
  kp_id: string;
  due_at: number; // epoch seconds
  stability: number;
  difficulty: number; // native FSRS scale (1..10)
  state: RetentionState;
  learning_steps: number;
  reps: number;
  lapses: number;
  scheduled_days: number;
  last_review_at: number | null;
}

export interface RetentionSettings {
  desiredRetention: number;
  enableShortTerm: boolean;
  learningStepsMinutes: number[];
  relearningStepsMinutes: number[];
}

export const MIN_DESIRED_RETENTION = 0.7;
export const MAX_DESIRED_RETENTION = 0.99;

export function validateDesiredRetention(value: number): number {
  if (!Number.isFinite(value) || value < MIN_DESIRED_RETENTION || value > MAX_DESIRED_RETENTION) {
    throw new RangeError(`desired_retention must be within [${MIN_DESIRED_RETENTION}, ${MAX_DESIRED_RETENTION}] (got ${value})`);
  }
  return value;
}

function stateToEnum(state: RetentionState): State {
  if (state === "review") return State.Review;
  if (state === "relearning") return State.Relearning;
  return State.Learning;
}

function stateFromEnum(value: State | number): RetentionState {
  const n = Number(value);
  if (n === State.Review) return "review";
  if (n === State.Relearning) return "relearning";
  return "learning";
}

function minutesToStep(minutes: number): `${number}m` {
  return `${Math.max(1, Math.round(minutes))}m`;
}

export function makeScheduler(settings: RetentionSettings): FSRS {
  validateDesiredRetention(settings.desiredRetention);
  return fsrs({
    request_retention: settings.desiredRetention,
    enable_fuzz: false,
    enable_short_term: settings.enableShortTerm,
    learning_steps: settings.learningStepsMinutes.map(minutesToStep),
    relearning_steps: settings.relearningStepsMinutes.map(minutesToStep),
  });
}

export function cardFromRow(row: Pick<RetentionRow, "due_at" | "stability" | "difficulty" | "state" | "learning_steps" | "reps" | "lapses" | "scheduled_days" | "last_review_at">): Card {
  // Old migrated goals can lack last_review_at; ts-fsrs needs a valid Date in last_review, so count from the due date.
  const anchor = row.last_review_at !== null ? row.last_review_at : row.due_at;
  return {
    due: new Date(row.due_at * 1000),
    stability: row.stability,
    difficulty: row.difficulty,
    state: stateToEnum(row.state),
    learning_steps: row.learning_steps,
    reps: row.reps,
    lapses: row.lapses,
    scheduled_days: row.scheduled_days,
    last_review: new Date(anchor * 1000),
  } as Card;
}

function fieldsFromCard(card: Card, fallbackLastReview: number | null): Omit<RetentionRow, "path_id" | "kp_id"> {
  return {
    due_at: card.due.getTime() / 1000,
    stability: card.stability,
    difficulty: card.difficulty,
    state: stateFromEnum(card.state),
    learning_steps: card.learning_steps,
    reps: card.reps,
    lapses: card.lapses,
    scheduled_days: card.scheduled_days,
    last_review_at: card.last_review ? card.last_review.getTime() / 1000 : fallbackLastReview,
  };
}

/** Initial retention row created at acquisition (seed card + first Good review at `now`). */
export function initialRetention(now: number, settings: RetentionSettings): Omit<RetentionRow, "path_id" | "kp_id"> {
  const scheduler = makeScheduler(settings);
  const date = new Date(now * 1000);
  const empty = createEmptyCard(date);
  const next = scheduler.next(empty, date, Rating.Good).card;
  return fieldsFromCard(next, null);
}

export function ratingForResult(result: GradeResult, assisted: boolean): Grade {
  if (result === "incorrect") return Rating.Again;
  if (result === "partial") return Rating.Hard;
  return assisted ? Rating.Hard : Rating.Good;
}

/** Applies one review grade to a retention row; returns the updated fields. */
export function applyReview(
  row: Pick<RetentionRow, "due_at" | "stability" | "difficulty" | "state" | "learning_steps" | "reps" | "lapses" | "scheduled_days" | "last_review_at">,
  result: GradeResult,
  assisted: boolean,
  now: number,
  settings: RetentionSettings,
): Omit<RetentionRow, "path_id" | "kp_id"> {
  const scheduler = makeScheduler(settings);
  const card = cardFromRow(row);
  const rating = ratingForResult(result, assisted);
  const next = scheduler.next(card, new Date(now * 1000), rating).card;
  return fieldsFromCard(next, row.last_review_at);
}

export function retrievability(
  row: Pick<RetentionRow, "due_at" | "stability" | "difficulty" | "state" | "learning_steps" | "reps" | "lapses" | "scheduled_days" | "last_review_at">,
  now: number,
  settings: RetentionSettings,
): number {
  const scheduler = makeScheduler(settings);
  const card = cardFromRow(row);
  const value = Number(scheduler.retrievability(card, new Date(now * 1000)));
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export interface RiskOptions {
  recentMiss?: boolean;
}

/**
 * forgetting_risk = (1 - retrievability)
 *  + overdue bonus min(overdue_days / 7, 0.25)
 *  + lapse bonus min(0.1 * lapses, 0.2)
 *  + recent-miss bonus 0.2 if last 2 non-voided evidence rows are non-correct
 * clamped [0, 1].
 */
export function forgettingRisk(
  row: Pick<RetentionRow, "due_at" | "stability" | "difficulty" | "state" | "learning_steps" | "reps" | "lapses" | "scheduled_days" | "last_review_at">,
  now: number,
  settings: RetentionSettings,
  opts: RiskOptions = {},
): number {
  const recall = retrievability(row, now, settings);
  let risk = 1 - recall;
  if (now > row.due_at) {
    const overdueDays = (now - row.due_at) / 86400;
    risk += Math.min(overdueDays / 7, 0.25);
  }
  if (row.lapses) risk += Math.min(0.1 * row.lapses, 0.2);
  if (opts.recentMiss) risk += 0.2;
  return Math.min(1, Math.max(0, risk));
}

function formatSpan(days: number): string {
  if (days >= 1) {
    const d = Math.floor(days);
    return `${d}d`;
  }
  const hours = days * 24;
  if (hours >= 1) return `${Math.round(hours)}h`;
  return `${Math.max(1, Math.round(hours * 60))}m`;
}

export interface ReasonOptions extends RiskOptions {
  desiredRetention: number;
  latestResult?: GradeResult | null;
}

export function reviewReason(
  row: Pick<RetentionRow, "due_at" | "stability" | "difficulty" | "state" | "learning_steps" | "reps" | "lapses" | "scheduled_days" | "last_review_at">,
  now: number,
  settings: RetentionSettings,
  opts: ReasonOptions,
): string {
  const recall = retrievability(row, now, settings);
  const parts: string[] = [];
  const delta = now - row.due_at;
  if (delta >= 86400) parts.push(`due ${formatSpan(delta / 86400)} ago`);
  else if (delta >= 0) parts.push("due now");
  else parts.push(`due in ${formatSpan(-delta / 86400)}`);
  const desired = opts.desiredRetention;
  if (recall + 1e-9 < desired) parts.push(`retrievability ${Math.round(recall * 100)}% below ${Math.round(desired * 100)}% target`);
  else parts.push(`retrievability ${Math.round(recall * 100)}%`);
  if (row.lapses) parts.push(`${row.lapses} lapse${row.lapses === 1 ? "" : "s"}`);
  else if (opts.recentMiss) parts.push("recent failure");
  if (opts.latestResult) parts.push(`latest assessment: ${opts.latestResult}`);
  return `${parts.join("; ")}.`;
}

export interface QueueCandidate {
  due_at: number;
  forgetting_risk: number;
}

/** Sort: higher forgetting risk, then more overdue (earlier due_at first). */
export function compareReviewCandidates(a: QueueCandidate, b: QueueCandidate): number {
  if (b.forgetting_risk !== a.forgetting_risk) return b.forgetting_risk - a.forgetting_risk;
  return a.due_at - b.due_at;
}

export function isDue(row: Pick<RetentionRow, "due_at">, now: number): boolean {
  return row.due_at <= now;
}

/** Convert a legacy normalized difficulty (0.05..0.95) back to native FSRS scale. */
export function legacyDifficultyToNative(d: number): number {
  return Math.min(0.95, Math.max(0.05, d)) * 9 + 1;
}

export function settingsFromConfig(review: {
  desired_retention_default: number;
  enable_short_term: boolean;
  learning_steps_minutes: number[];
  relearning_steps_minutes: number[];
}): RetentionSettings {
  return {
    desiredRetention: review.desired_retention_default,
    enableShortTerm: review.enable_short_term,
    learningStepsMinutes: review.learning_steps_minutes,
    relearningStepsMinutes: review.relearning_steps_minutes,
  };
}
