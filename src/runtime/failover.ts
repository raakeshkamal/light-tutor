import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { SettledSubmissionRecord, Submission } from "@earendil-works/pi-durable";
import type { RoleConfig } from "./providers.js";
import { roleModelRef } from "./providers.js";

const NON_RETRYABLE_DETAIL = /compaction failed|\b(400|401|403|404|422)\b|invalid[_\s-]?(schema|request|argument)|schema validation|authentication|unauthorized|forbidden/i;

/**
 * Whole-run failover eligibility: provider-side model_error only.
 * Never user aborts, policy turn limits, validation/schema/auth errors, or compaction failures.
 */
export function isProviderModelFailure(settled: Pick<SettledSubmissionRecord, "status" | "reason" | "detail">): boolean {
  if (settled.status !== "unanswered") return false;
  if (settled.reason !== "model_error") return false;
  const detail = String(settled.detail ?? "");
  if (NON_RETRYABLE_DETAIL.test(detail)) return false;
  return true;
}

export interface FailoverOptions {
  conversation: Pick<Conversation, "configure"> & { submit(draft: { type: "input"; content: string; requestId?: string }, context: Context): Promise<Submission> };
  role: RoleConfig;
  content: string;
  requestId: string;
  context: Context;
  /** Already-submitted primary submission (Tutor background flow). Otherwise omit and it is submitted here. */
  firstSubmission?: Submission;
}

export interface FailoverResult {
  settled: SettledSubmissionRecord;
  submissionId: number;
  usedFallback: boolean;
}

/**
 * Submits on the role's primary model and awaits the whole run. Retries ONCE on the role's
 * fallback {provider, model} only for provider-side model_error, with requestId `${requestId}:fb1`,
 * then restores the configured primary model for subsequent turns.
 */
export async function submitWithRoleFailover(opts: FailoverOptions): Promise<FailoverResult> {
  const { conversation, role, context } = opts;
  const first = opts.firstSubmission ?? (await conversation.submit({ type: "input", content: opts.content, requestId: opts.requestId }, context));
  const settled = await first.wait(context);
  if (!role.fallback || !isProviderModelFailure(settled)) {
    return { settled, submissionId: first.id, usedFallback: false };
  }

  // Switch to the fallback model for the retry run only.
  await conversation.configure(
    {
      model: { provider: role.fallback.provider, modelId: role.fallback.model },
      thinkingLevel: role.fallback.thinking ?? role.thinking,
    },
    context,
  );
  let retrySettled: SettledSubmissionRecord;
  let retryId: number;
  try {
    const retry = await conversation.submit(
      { type: "input", content: "Continue and answer the learner's request.", requestId: `${opts.requestId}:fb1` },
      context,
    );
    retryId = retry.id;
    retrySettled = await retry.wait(context);
  } finally {
    // Restore configured primary for the next turn.
    await conversation.configure(
      { model: roleModelRef(role), thinkingLevel: role.thinking },
      context,
    ).catch(() => {});
  }
  return { settled: retrySettled, submissionId: retryId, usedFallback: true };
}
