// The shape of an eval suite. A suite is a list of cases, a function that
// runs one case (usually through the extension's own engine client, so the
// eval measures exactly what ships), and graders that turn each output into
// measurements. The runner owns everything else: targets, repeats, timeouts,
// recorded replies, aggregation, gates, and the report.

import type { Target } from "./targets.js";

/** One input with what a correct output looks like. */
export interface EvalCase<Input, Expected> {
  /** Stable, unique within the suite; used in reports, baselines, and --case filters. */
  readonly id: string;
  /** One line on what the case checks, shown beside its failures. */
  readonly description?: string;
  /** Free-form labels for filtering (--case tag:injection) and for reading the report. */
  readonly tags?: readonly string[];
  readonly input: Input;
  readonly expected: Expected;
}

/**
 * A count of successes out of attempts for one metric. Metrics aggregate by
 * summing hits and totals across every case and repeat (a pooled ratio), so
 * precision over 40 fields weighs each field once whatever case it sits in.
 * A per-case pass/fail is simply hits 0 or 1 out of 1.
 */
export interface Measurement {
  readonly metric: string;
  readonly hits: number;
  readonly total: number;
  /**
   * Why some attempts missed. A miss with a note lists its case under the
   * report's failures; a miss without one only counts. Leave the note off
   * for misses that are expected (a coverage ratio, say) so the failure list
   * holds only what someone should read.
   */
  readonly note?: string;
}

/** What a run function receives beside its input. */
export interface RunContext {
  /** The model target, or null for a suite that runs without a model. */
  readonly target: Target | null;
  /**
   * fetch to hand to engine clients: it records replies (--record), serves
   * recorded ones (--replay), or passes through. Use it for every model call,
   * or recording and replay silently miss those calls.
   */
  readonly fetch: typeof fetch;
  /** Aborted when the case times out. */
  readonly signal: AbortSignal;
}

export interface GradeInput<Input, Output, Expected> {
  readonly case: EvalCase<Input, Expected>;
  readonly input: Input;
  readonly output: Output;
  readonly expected: Expected;
}

export interface Grader<Input, Output, Expected> {
  /** Short name; shown when a grader throws. */
  readonly name: string;
  grade(args: GradeInput<Input, Output, Expected>): Measurement[] | Promise<Measurement[]>;
}

/** A metric's floor. The run fails when the pooled ratio is below it. */
export type Gates = Readonly<Record<string, number>>;

export interface Suite<Input = unknown, Output = unknown, Expected = unknown> {
  /** kebab-case; names the suite's recordings and baseline files. */
  readonly name: string;
  /** One or two sentences on what the suite measures, printed atop its report section. */
  readonly description: string;
  /**
   * Whether the suite calls a model. A suite that does not runs once, with no
   * target, and belongs in CI; one that does runs once per --target.
   */
  readonly usesModel: boolean;
  readonly cases: readonly EvalCase<Input, Expected>[] | (() => readonly EvalCase<Input, Expected>[] | Promise<readonly EvalCase<Input, Expected>[]>);
  run(input: Input, context: RunContext): Promise<Output>;
  readonly graders: readonly Grader<Input, Output, Expected>[];
  /**
   * Floors for the pooled metrics. `completed` (cases that ran without an
   * error or a timeout) is always measured and gated at 1 unless set here.
   */
  readonly gates?: Gates;
  /** Renders an output for the report's failure list; defaults to JSON. */
  show?(output: Output): string;
  /** Per-case timeout in milliseconds; defaults to the runner's (--timeout). */
  readonly timeoutMs?: number;
}

/** Identity at runtime; gives the suite file full type inference. */
export function defineSuite<Input, Output, Expected>(suite: Suite<Input, Output, Expected>): Suite<Input, Output, Expected> {
  return suite;
}

/** Shorthand for a grader. */
export function grader<Input, Output, Expected>(
  name: string,
  grade: (args: GradeInput<Input, Output, Expected>) => Measurement[] | Promise<Measurement[]>,
): Grader<Input, Output, Expected> {
  return { name, grade };
}

/** A pass/fail measurement. */
export function check(metric: string, ok: boolean, note?: string): Measurement {
  return note !== undefined && !ok ? { metric, hits: ok ? 1 : 0, total: 1, note } : { metric, hits: ok ? 1 : 0, total: 1 };
}

/** A count measurement; a note is kept only when something missed. */
export function ratio(metric: string, hits: number, total: number, note?: string): Measurement {
  if (!Number.isInteger(hits) || !Number.isInteger(total) || hits < 0 || total < 0 || hits > total) {
    throw new Error(`ratio ${metric}: hits ${hits} / total ${total} is not a count`);
  }
  return note !== undefined && hits < total ? { metric, hits, total, note } : { metric, hits, total };
}

/** Loose structural test for a module's default export, used by the loader. */
export function isSuite(value: unknown): value is Suite {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const suite = value as Partial<Suite>;
  return (
    typeof suite.name === "string" &&
    typeof suite.description === "string" &&
    typeof suite.usesModel === "boolean" &&
    typeof suite.run === "function" &&
    Array.isArray(suite.graders) &&
    (Array.isArray(suite.cases) || typeof suite.cases === "function")
  );
}
