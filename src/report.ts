// The run's report: one Markdown file a person reads (metrics per target,
// gates, baseline deltas, then every failing case with its output), and one
// JSON file a program reads (compare, CI artifacts).

import type { MetricSummary, SuiteResult, TargetRun } from "./runner.js";

export interface RunResult {
  readonly format: 1;
  /** The project the suites belong to (its package.json name). */
  readonly project: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly commit?: string;
  /** Uncommitted changes in the project when the run started. */
  readonly dirty?: boolean;
  readonly repeat: number;
  readonly suites: readonly SuiteResult[];
  readonly passed: boolean;
}

/** "93.8%" with one decimal, "-" for nothing measured. */
export function percent(value: number | null | undefined): string {
  if (value === null || value === undefined) {
    return "-";
  }
  const rounded = Math.round(value * 1000) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

/** Signed percentage-point delta, "" when there is nothing to compare. */
export function delta(value: number | null, baseline: number | undefined): string {
  if (value === null || baseline === undefined) {
    return "";
  }
  const points = Math.round((value - baseline) * 1000) / 10;
  if (points === 0) {
    return "±0";
  }
  return `${points > 0 ? "+" : "-"}${Math.abs(points).toFixed(Number.isInteger(points) ? 0 : 1)}`;
}

function cell(metric: MetricSummary | undefined): string {
  if (!metric) {
    return "";
  }
  if (metric.value === null) {
    if (metric.regressed) {
      return `no longer measured (baseline ${percent(metric.baseline ?? null)}) ✗`;
    }
    return metric.passed === false ? "never measured ✗" : "-";
  }
  const parts = [`${percent(metric.value)} (${metric.hits}/${metric.total})`];
  if (metric.range) {
    parts.push(`range ${percent(metric.range[0])}-${percent(metric.range[1])}`);
  }
  const change = delta(metric.value, metric.baseline);
  if (change) {
    parts.push(`${change} vs baseline`);
  }
  if (metric.passed === false) {
    parts.push("✗");
  }
  if (metric.regressed) {
    parts.push("✗ regressed");
  }
  return parts.join(" · ");
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderMarkdown(result: RunResult): string {
  const lines: string[] = [];
  const verdict = result.passed ? "all gates held" : "gates failed";
  lines.push(`# ${result.project} evals`);
  lines.push("");
  const commit = result.commit ? `commit ${result.commit.slice(0, 7)}${result.dirty ? " with uncommitted changes" : ""}` : "no commit";
  lines.push(`${result.startedAt.replace("T", " ").slice(0, 16)} UTC · ${commit} · repeat ${result.repeat} · ${verdict}`);

  for (const suite of result.suites) {
    lines.push("");
    lines.push(`## ${suite.suite}`);
    lines.push("");
    lines.push(suite.description);
    lines.push("");
    lines.push(`${suite.caseCount} cases.`);
    const ran = suite.targets.filter((target) => !target.skipped);
    for (const target of suite.targets.filter((target) => target.skipped)) {
      lines.push("");
      lines.push(`**${target.target}** did not run: ${target.skipped}`);
    }
    for (const target of suite.targets.filter((target) => target.problems?.length)) {
      for (const problem of target.problems ?? []) {
        lines.push("");
        lines.push(`**${target.target}** ✗ ${problem}`);
      }
    }
    if (ran.length === 0) {
      continue;
    }
    const metricNames = [...new Set(ran.flatMap((target) => target.metrics.map((metric) => metric.metric)))];
    lines.push("");
    lines.push(`| Metric | Gate | ${ran.map((target) => `${escapeCell(target.target)}${modeNote(target)}`).join(" | ")} |`);
    lines.push(`| --- | --- | ${ran.map(() => "---").join(" | ")} |`);
    for (const name of metricNames) {
      const gate = ran.map((target) => target.metrics.find((metric) => metric.metric === name)?.gate).find((value) => value !== undefined);
      lines.push(`| ${name} | ${gate !== undefined ? `≥ ${percent(gate)}` : ""} | ${ran.map((target) => cell(target.metrics.find((metric) => metric.metric === name))).join(" | ")} |`);
    }
    const timed = ran.filter((target) => target.latency);
    if (timed.length > 0) {
      lines.push("");
      lines.push(`Latency per case: ${timed.map((target) => `${target.target} p50 ${seconds(target.latency!.p50)}, p95 ${seconds(target.latency!.p95)}`).join("; ")}.`);
    }
    const failures = ran.flatMap((target) => failuresOf(target, suite));
    if (failures.length > 0) {
      lines.push("");
      lines.push("### Failures");
      lines.push(...failures);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function modeNote(target: TargetRun): string {
  return target.mode === "replay" ? " (replay)" : target.mode === "record" ? " (recorded)" : "";
}

function seconds(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function failuresOf(target: TargetRun, suite: SuiteResult): string[] {
  const out: string[] = [];
  const multiRepeat = target.runs.some((run) => run.repeat > 0);
  for (const run of target.runs) {
    const missed = run.measurements.filter((measurement) => measurement.hits < measurement.total && measurement.note !== undefined);
    if (run.ok && missed.length === 0) {
      continue;
    }
    const description = suite.cases.find((evalCase) => evalCase.id === run.caseId)?.description;
    out.push("");
    out.push(`#### ${target.target} · \`${run.caseId}\`${multiRepeat ? ` · repeat ${run.repeat + 1}` : ""}`);
    if (description) {
      out.push("");
      out.push(description);
    }
    out.push("");
    if (!run.ok) {
      out.push(`- error: ${run.error ?? "unknown"}`);
    }
    for (const measurement of missed) {
      out.push(`- ${measurement.metric} ${measurement.hits}/${measurement.total}${measurement.note ? `: ${measurement.note}` : ""}`);
    }
    if (run.output !== undefined && run.output.length > 0) {
      out.push("");
      out.push("<details><summary>Output</summary>");
      out.push("");
      out.push("```");
      out.push(run.output.replace(/```/g, "ˋˋˋ"));
      out.push("```");
      out.push("");
      out.push("</details>");
    }
  }
  return out;
}

/** One line per suite and target, for the terminal. */
export function renderSummary(result: RunResult): string {
  const lines: string[] = [];
  for (const suite of result.suites) {
    for (const target of suite.targets) {
      if (target.skipped) {
        lines.push(`✗ ${suite.suite} · ${target.target}: did not run - ${target.skipped}`);
        continue;
      }
      const shown = target.metrics
        .filter((metric) => metric.value !== null || metric.passed === false || metric.regressed)
        .map((metric) => `${metric.metric} ${percent(metric.value)}${metric.passed === false ? " ✗" : ""}${metric.regressed ? " ✗ regressed" : ""}`)
        .join(", ");
      lines.push(`${target.passed ? "✓" : "✗"} ${suite.suite} · ${target.target}${modeNote(target)}: ${shown}`);
      for (const problem of target.problems ?? []) {
        lines.push(`  ✗ ${problem}`);
      }
    }
  }
  return lines.join("\n");
}
