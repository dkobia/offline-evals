// Runs suites against targets: every case, every repeat, one at a time (a
// local runtime serves one request at a time anyway, and latency stays
// honest). Aggregates measurements into pooled metrics, applies gates, and
// attaches the committed baseline for comparison.

import { join } from "node:path";
import { readBaseline, type BaselineEntry, type BaselineFile } from "./baseline.js";
import { Player, Recorder, readRecording, writeRecording } from "./recording.js";
import type { EvalCase, Measurement, Suite } from "./suite.js";
import { checkTarget, type Target } from "./targets.js";

export type Mode = "live" | "record" | "replay";

/** The label a model-free suite runs under, in reports and baselines. */
export const NO_MODEL = "no-model";

export const COMPLETED = "completed";

export interface CaseRun {
  readonly caseId: string;
  readonly repeat: number;
  /** False when the run function or a grader threw, or the case timed out. */
  readonly ok: boolean;
  readonly error?: string;
  readonly latencyMs: number;
  readonly measurements: readonly Measurement[];
  /** The output as the suite shows it, clipped; kept for the report and for compare. */
  readonly output?: string;
}

export interface MetricSummary {
  readonly metric: string;
  readonly hits: number;
  readonly total: number;
  /** hits / total, or null when nothing was measured. */
  readonly value: number | null;
  /** Lowest and highest per-repeat value, when there were several repeats. */
  readonly range?: readonly [number, number];
  readonly gate?: number;
  /** Whether the gate held; absent when the metric has no gate, or a --case filter left it unmeasured. */
  readonly passed?: boolean;
  readonly baseline?: number;
  /** Below the baseline, or no longer measured, in a run that fails on regressions. */
  readonly regressed?: boolean;
}

export interface TargetRun {
  /** The target id, or NO_MODEL. */
  readonly target: string;
  readonly mode: Mode | "none";
  /** Set when the target could not run at all (server down, no recording); runs is then empty. */
  readonly skipped?: string;
  readonly runs: readonly CaseRun[];
  readonly metrics: readonly MetricSummary[];
  readonly latency?: { readonly p50: number; readonly p95: number };
  /** Why the target failed apart from its metrics (a baseline it cannot be compared with). */
  readonly problems?: readonly string[];
  readonly passed: boolean;
}

export interface SuiteResult {
  readonly suite: string;
  readonly description: string;
  readonly usesModel: boolean;
  readonly caseCount: number;
  readonly cases: readonly { readonly id: string; readonly description?: string; readonly tags?: readonly string[] }[];
  readonly targets: readonly TargetRun[];
}

export interface RunOptions {
  readonly targets: readonly Target[];
  readonly mode: Mode;
  readonly repeat: number;
  readonly timeoutMs: number;
  /** Case filters: an id, a glob with *, or tag:<name>. Empty runs everything. */
  readonly filters: readonly string[];
  readonly recordingsDir: string;
  readonly baselinesDir: string;
  /** Progress lines, for the CLI's stderr. */
  readonly log?: (line: string) => void;
  /**
   * Fail a metric that drops below its committed baseline. Right for runs
   * that are deterministic (model-free suites, replays); live model runs vary
   * between repeats and are judged by their gates.
   */
  readonly failOnRegression?: boolean;
  /** Injected for tests; defaults to the global fetch. */
  readonly fetch?: typeof fetch;
}

const OUTPUT_LIMIT = 4000;

/** A target whose first this-many cases all fail with one error is broken, not bad: stop and say so. */
export const BROKEN_TARGET_RUNS = 3;

export function matchesFilter(evalCase: { id: string; tags?: readonly string[] }, filters: readonly string[]): boolean {
  if (filters.length === 0) {
    return true;
  }
  return filters.some((filter) => {
    if (filter.startsWith("tag:")) {
      return evalCase.tags?.includes(filter.slice(4)) ?? false;
    }
    if (filter.includes("*")) {
      const pattern = new RegExp(`^${filter.split("*").map(escapeRegExp).join(".*")}$`);
      return pattern.test(evalCase.id);
    }
    return evalCase.id === filter;
  });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Runs one suite on every target. Undefined when a --case filter matches
 * none of its cases: a filtered run measures the suites it selects, not the
 * ones it leaves out.
 */
export async function runSuite(suite: Suite, options: RunOptions): Promise<SuiteResult | undefined> {
  const all = typeof suite.cases === "function" ? await suite.cases() : suite.cases;
  assertUniqueIds(suite.name, all);
  const cases = all.filter((evalCase) => matchesFilter(evalCase, options.filters));
  if (options.filters.length > 0 && cases.length === 0) {
    return undefined;
  }
  // A subset's scores are not comparable with the whole suite's baseline.
  const baseline = options.filters.length > 0 ? undefined : await readBaseline(join(options.baselinesDir, `${suite.name}.json`));
  const targets: TargetRun[] = [];
  if (!suite.usesModel) {
    targets.push(await runTarget(suite, cases, null, "none", options, baseline));
  } else if (options.targets.length === 0) {
    if (options.mode !== "replay") {
      throw new Error(`${suite.name} calls a model: give at least one --target, or --replay to use the recordings.`);
    }
    // A model suite with nothing to replay fails rather than vanishing from a CI run.
    targets.push(skippedRun("(no target)", "replay", `no recordings in ${join(options.recordingsDir, suite.name)}; record one with --record -t <target>`));
  } else {
    for (const target of options.targets) {
      targets.push(await runTarget(suite, cases, target, options.mode, options, baseline));
    }
  }
  const summary: SuiteResult = {
    suite: suite.name,
    description: suite.description,
    usesModel: suite.usesModel,
    caseCount: cases.length,
    cases: cases.map((evalCase) => ({
      id: evalCase.id,
      ...(evalCase.description !== undefined ? { description: evalCase.description } : {}),
      ...(evalCase.tags !== undefined ? { tags: evalCase.tags } : {}),
    })),
    targets,
  };
  return summary;
}

function assertUniqueIds(suite: string, cases: readonly EvalCase<unknown, unknown>[]): void {
  const seen = new Set<string>();
  for (const evalCase of cases) {
    if (seen.has(evalCase.id)) {
      throw new Error(`${suite}: case id "${evalCase.id}" is used twice`);
    }
    seen.add(evalCase.id);
  }
}

async function runTarget(
  suite: Suite,
  cases: readonly EvalCase<unknown, unknown>[],
  target: Target | null,
  mode: Mode | "none",
  options: RunOptions,
  baseline: BaselineFile | undefined,
): Promise<TargetRun> {
  const label = target?.id ?? NO_MODEL;
  const base = options.fetch ?? globalThis.fetch.bind(globalThis);
  const recordingPath = target ? join(options.recordingsDir, suite.name, `${target.slug}.json`) : "";
  let fetchFor: (caseId: string) => CaseFetch;
  let recorder: Recorder | undefined;
  if (!target) {
    const refuse: typeof fetch = async () => {
      throw new Error(`${suite.name} declares usesModel: false but made a network request`);
    };
    fetchFor = () => ({ fetch: refuse });
  } else if (mode === "replay") {
    const recording = await readRecording(recordingPath);
    if (!recording) {
      return skippedRun(label, mode, `no recording at ${recordingPath}; record one with --record`);
    }
    const player = new Player(recording);
    fetchFor = (caseId) => player.forCase(caseId);
  } else {
    try {
      await checkTarget(target, base);
    } catch (error) {
      return skippedRun(label, mode, error instanceof Error ? error.message : String(error));
    }
    if (mode === "record") {
      const active = new Recorder(base, target.model);
      recorder = active;
      fetchFor = (caseId) => ({ fetch: active.forCase(caseId) });
    } else {
      fetchFor = () => ({ fetch: base });
    }
  }

  const runs: CaseRun[] = [];
  const total = cases.length * options.repeat;
  let done = 0;
  for (let repeat = 0; repeat < options.repeat; repeat++) {
    for (const evalCase of cases) {
      done++;
      options.log?.(`${suite.name} · ${label} · ${done}/${total} ${evalCase.id}`);
      runs.push(await runCase(suite, evalCase, repeat, target, fetchFor(evalCase.id), suite.timeoutMs ?? options.timeoutMs));
      const broken = target ? brokenTarget(runs) : undefined;
      if (broken) {
        return skippedRun(label, mode, `the first ${runs.length} cases all failed with: ${broken}`);
      }
    }
  }

  if (recorder && target) {
    // A filtered run merges into the existing recording; a full run replaces it.
    const earlier = options.filters.length > 0 ? await readRecording(recordingPath) : undefined;
    await writeRecording(recordingPath, recorder.toFile(suite.name, target.id, earlier));
  }

  const failOnRegression = options.failOnRegression ?? false;
  const entry = baseline?.targets[label];
  const problems: string[] = [];
  let comparable: BaselineEntry | undefined = entry;
  if (entry && entry.repeat !== options.repeat) {
    // Pooled over a different number of repeats, the scores do not compare.
    comparable = undefined;
    if (failOnRegression) {
      problems.push(`the baseline was measured with --repeat ${entry.repeat} and this run used ${options.repeat}; run with --repeat ${entry.repeat}, or update the baseline`);
    }
  }
  const metrics = summarize(runs, options.repeat, suite.gates ?? {}, comparable?.metrics, failOnRegression, options.filters.length > 0);
  const latencies = runs.filter((run) => run.ok).map((run) => run.latencyMs);
  const result: TargetRun = {
    target: label,
    mode,
    runs,
    metrics,
    ...(problems.length > 0 ? { problems } : {}),
    passed: problems.length === 0 && metrics.every((metric) => metric.passed !== false && metric.regressed !== true),
    ...(target && mode !== "replay" && latencies.length > 0 ? { latency: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) } } : {}),
  };
  return result;
}

/** The shared error when the run so far is exactly BROKEN_TARGET_RUNS failures with one message. */
function brokenTarget(runs: readonly CaseRun[]): string | undefined {
  if (runs.length !== BROKEN_TARGET_RUNS || runs.some((run) => run.ok)) {
    return undefined;
  }
  const errors = new Set(runs.map((run) => run.error));
  return errors.size === 1 ? runs[0]!.error : undefined;
}

function skippedRun(target: string, mode: Mode | "none", reason: string): TargetRun {
  return { target, mode, skipped: reason, runs: [], metrics: [], passed: false };
}

/** The fetch a case runs with, and in replay the requests the recording could not answer. */
interface CaseFetch {
  readonly fetch: typeof fetch;
  readonly misses?: readonly string[];
}

async function runCase(
  suite: Suite,
  evalCase: EvalCase<unknown, unknown>,
  repeat: number,
  target: Target | null,
  caseFetch: CaseFetch,
  timeoutMs: number,
): Promise<CaseRun> {
  const controller = new AbortController();
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
  });
  // A replay miss fails the case even when the suite's code caught it: the
  // case then ran a path the recording does not describe.
  const missed = (): string | undefined => (caseFetch.misses?.length ? `ReplayMiss: ${caseFetch.misses[0]}` : undefined);
  let output: unknown;
  try {
    output = await Promise.race([suite.run(evalCase.input, { target, fetch: caseFetch.fetch, signal: controller.signal }), timeout]);
  } catch (error) {
    return { caseId: evalCase.id, repeat, ok: false, error: missed() ?? describeError(error), latencyMs: performance.now() - started, measurements: [] };
  } finally {
    clearTimeout(timer);
  }
  const latencyMs = performance.now() - started;
  const miss = missed();
  if (miss) {
    return { caseId: evalCase.id, repeat, ok: false, error: miss, latencyMs, measurements: [] };
  }
  const shown = clip(show(suite, output));
  const measurements: Measurement[] = [];
  for (const grader of suite.graders) {
    try {
      measurements.push(...(await grader.grade({ case: evalCase, input: evalCase.input, output, expected: evalCase.expected })));
    } catch (error) {
      return { caseId: evalCase.id, repeat, ok: false, error: `grader ${grader.name} threw: ${describeError(error)}`, latencyMs, measurements: [], output: shown };
    }
  }
  return { caseId: evalCase.id, repeat, ok: true, latencyMs, measurements, output: shown };
}

function show(suite: Suite, output: unknown): string {
  if (suite.show) {
    return suite.show(output);
  }
  if (typeof output === "string") {
    return output;
  }
  return JSON.stringify(output, null, 2) ?? String(output);
}

function clip(text: string): string {
  return text.length > OUTPUT_LIMIT ? `${text.slice(0, OUTPUT_LIMIT)}\n... (${text.length - OUTPUT_LIMIT} more characters)` : text;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
    return `${error.name === "Error" ? "" : `${error.name}: `}${error.message}${cause}`;
  }
  return String(error);
}

/**
 * Pools measurements per metric, adds `completed`, and applies gates and the
 * baseline. A metric the baseline has a score for is always listed, so one
 * that stops being measured is seen (and is a regression when failing on
 * them). `partial` is a --case filtered run: a gated metric its subset never
 * measured is left unjudged rather than failed.
 */
export function summarize(
  runs: readonly CaseRun[],
  repeats: number,
  gates: Readonly<Record<string, number>>,
  baseline?: Readonly<Record<string, number | null>>,
  failOnRegression = false,
  partial = false,
): MetricSummary[] {
  const byRepeat = new Map<string, { hits: number; total: number }[]>();
  const add = (metric: string, repeat: number, hits: number, total: number): void => {
    const perRepeat = byRepeat.get(metric) ?? Array.from({ length: repeats }, () => ({ hits: 0, total: 0 }));
    const slot = perRepeat[repeat]!;
    slot.hits += hits;
    slot.total += total;
    byRepeat.set(metric, perRepeat);
  };
  add(COMPLETED, 0, 0, 0);
  for (const run of runs) {
    add(COMPLETED, run.repeat, run.ok ? 1 : 0, 1);
    for (const measurement of run.measurements) {
      add(measurement.metric, run.repeat, measurement.hits, measurement.total);
    }
  }
  const allGates: Record<string, number> = { [COMPLETED]: 1, ...gates };
  const baselined = Object.entries(baseline ?? {})
    .filter(([, value]) => typeof value === "number")
    .map(([metric]) => metric);
  for (const metric of [...Object.keys(allGates), ...baselined]) {
    if (!byRepeat.has(metric)) {
      byRepeat.set(metric, Array.from({ length: repeats }, () => ({ hits: 0, total: 0 })));
    }
  }
  const order = (metric: string): string => (metric === COMPLETED ? "" : metric);
  return [...byRepeat.entries()]
    .sort(([a], [b]) => order(a).localeCompare(order(b)))
    .map(([metric, perRepeat]) => {
      const hits = perRepeat.reduce((sum, slot) => sum + slot.hits, 0);
      const total = perRepeat.reduce((sum, slot) => sum + slot.total, 0);
      const value = total > 0 ? hits / total : null;
      const values = perRepeat.filter((slot) => slot.total > 0).map((slot) => slot.hits / slot.total);
      const gate = allGates[metric];
      const base = baseline?.[metric];
      // Baselines are stored rounded to 4 places; compare at that precision.
      const regressed = failOnRegression && typeof base === "number" && (value === null || Math.round(value * 10_000) < Math.round(base * 10_000));
      const judged = gate !== undefined && !(partial && value === null && metric !== COMPLETED);
      return {
        metric,
        hits,
        total,
        value,
        ...(values.length > 1 ? { range: [Math.min(...values), Math.max(...values)] as const } : {}),
        ...(gate !== undefined ? { gate } : {}),
        ...(judged ? { passed: value !== null && value >= gate - 1e-9 } : {}),
        ...(typeof base === "number" ? { baseline: base } : {}),
        ...(regressed ? { regressed: true } : {}),
      };
    });
}

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return Math.round(sorted[index]!);
}
