/**
 * Pure validation rules for choice questions tagged with `code_task`
 * (ported essence of legacy code_question.py / choice_format.py).
 */

export type CodeTask = "select_program" | "predict_output" | "debug_code";
export const CODE_TASKS: readonly CodeTask[] = ["select_program", "predict_output", "debug_code"];

const FENCED_CODE_RE = /```[a-zA-Z0-9_+-]+\s*[\s\S]*?```/u;

export interface CodeChoiceInput {
  code_task: CodeTask;
  prompt: string;
  options: { option_id: string; body: string }[];
  expected_option_id: string;
}

function normalize(s: string): string {
  return s.replace(/\s+/gu, " ").trim().toLowerCase();
}

export function validateCodeChoice(input: CodeChoiceInput): string[] {
  const errors: string[] = [];
  const expected = input.options.find((o) => o.option_id === input.expected_option_id);
  if (!expected) return errors; // covered by schema check

  // Program/output/debug tasks present candidate code as fenced blocks in the options.
  const fencedOptions = input.options.filter((o) => FENCED_CODE_RE.test(o.body));
  if (fencedOptions.length < 2) {
    errors.push("code_task requires at least two options with fenced code blocks (```lang ... ```)");
  }
  if (input.code_task === "select_program" || input.code_task === "debug_code") {
    if (!FENCED_CODE_RE.test(expected.body)) {
      errors.push(`code_task "${input.code_task}" requires the expected option to be a fenced code block`);
    }
  }
  if (input.code_task === "predict_output") {
    // The prompt should not leak the expected output verbatim as the whole option body.
    const expectedNorm = normalize(expected.body);
    if (!FENCED_CODE_RE.test(expected.body) && expectedNorm.length >= 8 && normalize(input.prompt).includes(expectedNorm)) {
      errors.push("code_task \"predict_output\" prompt must not leak the expected output");
    }
  }
  return errors;
}
