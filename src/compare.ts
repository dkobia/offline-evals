// Compares two runs' results.json: metric deltas per suite and target, and
// the cases that started or stopped failing. The usual use is a prompt
// change: run before, run after, compare.

import { delta, percent, type RunResult } from "./report.js";
import type { CaseRun, TargetRun } from "./runner.js";

export function compareRuns(before: RunResult, after: RunResult): string {
  const lines: string[] = [`# Compare: ${label(before)} → ${label(after)}`];
  for (const suite of after.suites) {
    const old = before.suites.find((candidate) => candidate.suite === suite.suite);
    for (const target of suite.targets) {
      const previous = old?.targets.find((candidate) => candidate.target === target.target);
      lines.push("");
      lines.push(`## ${suite.suite} · ${target.target}`);
      if (!previous || previous.skipped || target.skipped) {
        lines.push("");
        lines.push(target.skipped ? `Did not run: ${target.skipped}` : previous?.skipped ? `Did not run before: ${previous.skipped}` : "Not in the earlier run.");
        continue;
      }
      lines.push("");
      lines.push("| Metric | Before | After | Change |");
      lines.push("| --- | --- | --- | --- |");
      const names = [...new Set([...previous.metrics, ...target.metrics].map((metric) => metric.metric))];
      for (const name of names) {
        const a = previous.metrics.find((metric) => metric.metric === name)?.value ?? null;
        const b = target.metrics.find((metric) => metric.metric === name)?.value ?? null;
        lines.push(`| ${name} | ${percent(a)} | ${percent(b)} | ${a === null ? "" : delta(b, a)} |`);
      }
      const { broke, fixed } = flips(previous, target);
      if (broke.length > 0) {
        lines.push("");
        lines.push(`Now failing: ${broke.map((id) => `\`${id}\``).join(", ")}`);
      }
      if (fixed.length > 0) {
        lines.push("");
        lines.push(`Now passing: ${fixed.map((id) => `\`${id}\``).join(", ")}`);
      }
    }
  }
  lines.push("");
  return lines.join("\n");
}

function label(run: RunResult): string {
  return `${run.startedAt.slice(0, 16).replace("T", " ")}${run.commit ? ` (${run.commit.slice(0, 7)}${run.dirty ? "+" : ""})` : ""}`;
}

/** A case fails in a run when any of its repeats errored or missed a measurement with a note, as in the report. */
function failing(runs: readonly CaseRun[]): Set<string> {
  const out = new Set<string>();
  for (const run of runs) {
    if (!run.ok || run.measurements.some((measurement) => measurement.hits < measurement.total && measurement.note !== undefined)) {
      out.add(run.caseId);
    }
  }
  return out;
}

export function flips(before: TargetRun, after: TargetRun): { broke: string[]; fixed: string[] } {
  const was = failing(before.runs);
  const now = failing(after.runs);
  const beforeIds = new Set(before.runs.map((run) => run.caseId));
  const afterIds = new Set(after.runs.map((run) => run.caseId));
  return {
    broke: [...now].filter((id) => beforeIds.has(id) && !was.has(id)).sort(),
    fixed: [...was].filter((id) => afterIds.has(id) && !now.has(id)).sort(),
  };
}
