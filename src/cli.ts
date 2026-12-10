// The offline-evals command line: run, targets, compare.

import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { readBaseline, roundMetric, writeBaseline, type BaselineEntry } from "./baseline.js";
import { compareRuns } from "./compare.js";
import { findSuiteFiles, loadSuites, projectRoot } from "./load.js";
import { readRecording } from "./recording.js";
import { renderMarkdown, renderSummary, type RunResult } from "./report.js";
import { runSuite, type Mode, type SuiteResult } from "./runner.js";
import type { Suite } from "./suite.js";
import { DEFAULT_ENDPOINTS, ENGINES, TargetError, parseTarget, probeEndpoint, type Target } from "./targets.js";

const run = promisify(execFile);

const USAGE = `offline-evals: evals for extensions that run on local models

Usage:
  offline-evals run [suite files or dirs] [options]
  offline-evals targets
  offline-evals compare <before/results.json> <after/results.json>

run options:
  --target, -t <engine>/<model>  A local model to run model suites against; repeat for several.
                                 Engines: ${ENGINES.join(", ")}. Options after "?":
                                 endpoint=<url>, apiKeyEnv=<environment variable>.
                                 e.g. -t ollama/gemma4:26b -t lmstudio/google/gemma-4-e4b
  --record                       Run live and save every model reply under <evals>/recordings.
  --replay                       Grade the saved replies instead of calling a model; with no
                                 --target, replays every recording a suite has.
  --repeat, -n <count>           Run every case this many times (default 1).
  --case, -c <filter>            Only cases matching an id, a glob (mapping/*), or tag:<name>.
  --timeout <seconds>            Per-case timeout (default 300).
  --update-baseline              Save this run's scores as the baseline, for targets whose gates held.
  --fail-on-regression           Also fail any metric below its committed baseline. For deterministic
                                 runs: model-free suites and --replay (what CI runs).
  --evals-dir <dir>              Where suites/, recordings/, baselines/, results/ live (default evals).

Model-free suites run on every invocation, with or without targets. The run exits 1
when a gate fails or a target cannot run, 2 on a usage error.`;

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "run":
        return await runCommand(rest);
      case "targets":
        return await targetsCommand();
      case "compare":
        return await compareCommand(rest);
      case undefined:
      case "help":
      case "--help":
      case "-h":
        console.log(USAGE);
        return command === undefined ? 2 : 0;
      default:
        console.error(`unknown command "${command}"\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof UsageError || error instanceof TargetError) {
      console.error(`offline-evals: ${error.message}`);
      return 2;
    }
    throw error;
  }
}

class UsageError extends Error {}

async function runCommand(args: readonly string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        target: { type: "string", short: "t", multiple: true },
        record: { type: "boolean" },
        replay: { type: "boolean" },
        repeat: { type: "string", short: "n" },
        case: { type: "string", short: "c", multiple: true },
        timeout: { type: "string" },
        "update-baseline": { type: "boolean" },
        "fail-on-regression": { type: "boolean" },
        "evals-dir": { type: "string" },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.record && values.replay) {
    throw new UsageError("--record and --replay cannot be combined");
  }
  const mode: Mode = values.record ? "record" : values.replay ? "replay" : "live";
  const repeat = positiveInteger(values.repeat ?? "1", "--repeat");
  const timeoutMs = positiveInteger(values.timeout ?? "300", "--timeout") * 1000;
  const targets = (values.target ?? []).map((spec) => parseTarget(spec));
  if (mode === "record" && targets.length === 0) {
    throw new UsageError("--record needs at least one --target");
  }
  const filters = values.case ?? [];
  if (filters.length > 0 && values["fail-on-regression"]) {
    throw new UsageError("--fail-on-regression compares whole suites with their baselines; it cannot be combined with --case");
  }

  const root = await projectRoot(process.cwd());
  const evalsDir = resolve(root, values["evals-dir"] ?? "evals");
  const recordingsDir = join(evalsDir, "recordings");
  const baselinesDir = join(evalsDir, "baselines");
  const files = await findSuiteFiles(positionals.length > 0 ? positionals : [join(evalsDir, "suites")]);
  if (files.length === 0) {
    throw new UsageError(`no *.eval.ts files found in ${positionals.length > 0 ? positionals.join(", ") : relative(root, join(evalsDir, "suites"))}`);
  }

  const suites: Suite[] = [];
  for (const file of files) {
    suites.push(...(await loadSuites(file, root)));
  }
  const names = new Set<string>();
  for (const suite of suites) {
    if (names.has(suite.name)) {
      throw new UsageError(`two suites are named "${suite.name}"`);
    }
    names.add(suite.name);
  }

  const startedAt = new Date().toISOString();
  const git = await gitState(root);
  const results: SuiteResult[] = [];
  for (const suite of suites) {
    const suiteTargets = mode === "replay" && targets.length === 0 && suite.usesModel ? await recordedTargets(recordingsDir, suite.name) : targets;
    // Live, a model suite with no --target is left out on purpose (`pnpm eval`
    // runs the model-free suites). In replay it runs, and fails without a recording.
    if (suite.usesModel && suiteTargets.length === 0 && mode !== "replay") {
      console.error(`${suite.name}: skipped, it calls a model and no --target was given`);
      continue;
    }
    const result = await runSuite(suite, {
      targets: suiteTargets,
      mode,
      repeat,
      timeoutMs,
      filters,
      recordingsDir,
      baselinesDir,
      failOnRegression: values["fail-on-regression"] ?? false,
      // A live progress line on a terminal; nothing in CI logs.
      ...(process.stderr.isTTY ? { log: (line: string) => process.stderr.write(`\r\x1b[2K${line}`) } : {}),
    });
    if (process.stderr.isTTY) {
      process.stderr.write("\r\x1b[2K");
    }
    if (result) {
      results.push(result);
    }
  }
  if (results.length === 0) {
    throw new UsageError(
      filters.length > 0 ? `no case matches --case ${filters.join(", ")} in the suites that ran` : "nothing ran: every suite found calls a model; give --target or --replay",
    );
  }

  const result: RunResult = {
    format: 1,
    project: await projectName(root),
    startedAt,
    finishedAt: new Date().toISOString(),
    ...git,
    repeat,
    suites: results,
    passed: results.every((suite) => suite.targets.every((target) => target.passed)),
  };
  const outDir = join(evalsDir, "results", startedAt.replace(/[:]/g, "").replace(/\..*$/, ""));
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "results.json"), `${JSON.stringify(result, null, 2)}\n`);
  await writeFile(join(outDir, "report.md"), renderMarkdown(result));
  console.log(renderSummary(result));
  console.log(`\nReport: ${relative(process.cwd(), join(outDir, "report.md"))}`);
  if (mode === "record") {
    console.log(`Recordings: ${relative(process.cwd(), recordingsDir)}`);
  }

  if (values["update-baseline"]) {
    const filtered = (values.case ?? []).length > 0;
    if (filtered) {
      console.log("Baselines not updated: a --case filter measured only part of each suite.");
    } else {
      await updateBaselines(results, baselinesDir, repeat, startedAt, git.commit);
    }
  }
  return result.passed ? 0 : 1;
}

function positiveInteger(text: string, flag: string): number {
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) {
    throw new UsageError(`${flag} wants a positive whole number, got "${text}"`);
  }
  return value;
}

async function recordedTargets(recordingsDir: string, suite: string): Promise<Target[]> {
  let names: string[];
  try {
    names = (await readdir(join(recordingsDir, suite))).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const targets: Target[] = [];
  for (const name of names) {
    const recording = await readRecording(join(recordingsDir, suite, name));
    if (recording) {
      // The recording names the target; replay never reaches its endpoint.
      targets.push(parseTarget(recording.target, {}));
    }
  }
  return targets;
}

async function updateBaselines(results: readonly SuiteResult[], baselinesDir: string, repeat: number, date: string, commit: string | undefined): Promise<void> {
  for (const suite of results) {
    const path = join(baselinesDir, `${suite.suite}.json`);
    const existing = await readBaseline(path);
    const targets: Record<string, BaselineEntry> = { ...(existing?.targets ?? {}) };
    const updated: string[] = [];
    for (const target of suite.targets) {
      if (target.skipped) {
        continue;
      }
      if (target.mode === "live" || target.mode === "record") {
        // CI compares baselines with replays; a baseline from another run would not match them.
        console.log(`Baseline for ${suite.suite} · ${target.target} kept: baselines come from deterministic runs; replay the recording with --replay --update-baseline.`);
        continue;
      }
      if (!target.passed) {
        console.log(`Baseline for ${suite.suite} · ${target.target} kept: its gates failed.`);
        continue;
      }
      targets[target.target] = {
        mode: target.mode,
        metrics: Object.fromEntries(target.metrics.map((metric) => [metric.metric, roundMetric(metric.value)])),
        cases: suite.caseCount,
        repeat,
        date: date.slice(0, 10),
        ...(commit !== undefined ? { commit } : {}),
      };
      updated.push(target.target);
    }
    if (updated.length > 0) {
      await writeBaseline(path, { format: 1, suite: suite.suite, targets });
      console.log(`Baseline ${relative(process.cwd(), path)}: ${updated.join(", ")}`);
    }
  }
}

async function gitState(root: string): Promise<{ commit?: string; dirty?: boolean }> {
  try {
    const { stdout: head } = await run("git", ["rev-parse", "HEAD"], { cwd: root });
    const { stdout: status } = await run("git", ["status", "--porcelain"], { cwd: root });
    return { commit: head.trim(), dirty: status.trim().length > 0 };
  } catch {
    return {};
  }
}

async function projectName(root: string): Promise<string> {
  try {
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { name?: unknown };
    return typeof manifest.name === "string" ? manifest.name : "project";
  } catch {
    return "project";
  }
}

async function targetsCommand(): Promise<number> {
  const seen = new Set<string>();
  for (const engine of ENGINES) {
    const endpoint = DEFAULT_ENDPOINTS[engine];
    if (engine === "custom" || seen.has(endpoint)) {
      continue;
    }
    seen.add(endpoint);
    const result = await probeEndpoint(engine, endpoint);
    if (result.state === "ok") {
      console.log(`${engine} at ${endpoint}:`);
      for (const model of result.models) {
        console.log(`  -t ${engine}/${model}`);
      }
      if (result.models.length === 0) {
        console.log("  (no models)");
      }
    } else {
      console.log(`${engine} at ${endpoint}: ${result.state}`);
    }
  }
  return 0;
}

async function compareCommand(args: readonly string[]): Promise<number> {
  if (args.length !== 2) {
    throw new UsageError("compare wants two results.json files: before and after");
  }
  const [before, after] = await Promise.all(args.map(async (path) => JSON.parse(await readFile(path, "utf8")) as RunResult));
  console.log(compareRuns(before!, after!));
  return 0;
}
