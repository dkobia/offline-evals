import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareRuns } from "./compare.js";
import { renderMarkdown, type RunResult } from "./report.js";
import { matchesFilter, runSuite, summarize, type RunOptions, type SuiteResult } from "./runner.js";
import { writeBaseline } from "./baseline.js";
import type { Suite } from "./suite.js";
import { check, defineSuite, grader, ratio } from "./suite.js";
import { parseTarget } from "./targets.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "offline-evals-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** runSuite for a suite the filters select: the result is always there. */
async function mustRun(suite: Suite, runOptions: RunOptions): Promise<SuiteResult> {
  const result = await runSuite(suite, runOptions);
  if (!result) {
    throw new Error("the suite did not run");
  }
  return result;
}

function options(overrides: Partial<RunOptions> = {}): RunOptions {
  return { targets: [], mode: "live", repeat: 1, timeoutMs: 5000, filters: [], recordingsDir: join(dir, "recordings"), baselinesDir: join(dir, "baselines"), ...overrides };
}

/** A fake Ollama: /api/tags lists "m", /api/chat upper-cases the prompt. */
const ollama: typeof fetch = async (input, init) => {
  const url = String(input);
  if (url.endsWith("/api/tags")) {
    return Response.json({ models: [{ name: "m" }] });
  }
  const body = JSON.parse(String(init?.body)) as { prompt: string };
  return Response.json({ message: { content: body.prompt.toUpperCase() } });
};

const upper = defineSuite<string, string, string>({
  name: "upper",
  description: "Upper-cases words.",
  usesModel: true,
  cases: [
    { id: "a", input: "abc", expected: "ABC" },
    { id: "b", input: "def", expected: "XYZ", tags: ["hard"] },
  ],
  async run(input, { target, fetch }) {
    const response = await fetch(`${target!.endpoint}/api/chat`, { method: "POST", body: JSON.stringify({ prompt: input }) });
    return ((await response.json()) as { message: { content: string } }).message.content;
  },
  graders: [grader("exact", ({ output, expected }) => [check("exact", output === expected, `got ${output}`)])],
  gates: { exact: 0.5 },
});

describe("summarize", () => {
  it("pools hits and totals across cases and repeats, and adds completed", () => {
    const metrics = summarize(
      [
        { caseId: "a", repeat: 0, ok: true, latencyMs: 1, measurements: [ratio("precision", 3, 4)] },
        { caseId: "b", repeat: 0, ok: true, latencyMs: 1, measurements: [ratio("precision", 1, 1)] },
        { caseId: "a", repeat: 1, ok: true, latencyMs: 1, measurements: [ratio("precision", 2, 4)] },
        { caseId: "b", repeat: 1, ok: false, error: "boom", latencyMs: 1, measurements: [] },
      ],
      2,
      { precision: 0.8 },
      { precision: 0.9 },
    );
    expect(metrics.map((metric) => metric.metric)).toEqual(["completed", "precision"]);
    expect(metrics[0]).toMatchObject({ hits: 3, total: 4, value: 0.75, gate: 1, passed: false, range: [0.5, 1] });
    expect(metrics[1]).toMatchObject({ hits: 6, total: 9, gate: 0.8, passed: false, baseline: 0.9, range: [0.5, 0.8] });
  });

  it("flags a drop below the baseline only when asked, at the baseline's precision", () => {
    const runs = [{ caseId: "a", repeat: 0, ok: true, latencyMs: 1, measurements: [ratio("precision", 2, 3)] }];
    expect(summarize(runs, 1, {}, { precision: 0.7 })[1]).not.toHaveProperty("regressed");
    expect(summarize(runs, 1, {}, { precision: 0.7 }, true)[1]).toMatchObject({ regressed: true });
    // 2/3 stored as 0.6667 is not a regression of 2/3.
    expect(summarize(runs, 1, {}, { precision: 0.6667 }, true)[1]).not.toHaveProperty("regressed");
  });

  it("lists a baselined metric that is no longer measured, and fails it only when asked", () => {
    const runs = [{ caseId: "a", repeat: 0, ok: true, latencyMs: 1, measurements: [] }];
    expect(summarize(runs, 1, {}, { coverage: 0.6, gone: null }).find((metric) => metric.metric === "coverage")).toMatchObject({ value: null, baseline: 0.6 });
    expect(summarize(runs, 1, {}, { coverage: 0.6 }, true).find((metric) => metric.metric === "coverage")).toMatchObject({ regressed: true });
    expect(summarize(runs, 1, {}, { gone: null }, true).map((metric) => metric.metric)).toEqual(["completed"]);
  });

  it("leaves a gated metric a filtered run never measured unjudged, but still judges completed", () => {
    const runs = [{ caseId: "a", repeat: 0, ok: false, error: "x", latencyMs: 1, measurements: [] }];
    const metrics = summarize(runs, 1, { recall: 0.9 }, undefined, false, true);
    expect(metrics.find((metric) => metric.metric === "recall")).not.toHaveProperty("passed");
    expect(metrics.find((metric) => metric.metric === "completed")).toMatchObject({ passed: false });
  });

  it("fails a gate on a metric that was never measured", () => {
    const metrics = summarize([{ caseId: "a", repeat: 0, ok: true, latencyMs: 1, measurements: [] }], 1, { recall: 0.9 });
    expect(metrics.find((metric) => metric.metric === "recall")).toMatchObject({ value: null, passed: false });
  });
});

describe("matchesFilter", () => {
  it("matches ids, globs, and tags", () => {
    const evalCase = { id: "mapping/ats", tags: ["injection"] };
    expect(matchesFilter(evalCase, [])).toBe(true);
    expect(matchesFilter(evalCase, ["mapping/ats"])).toBe(true);
    expect(matchesFilter(evalCase, ["mapping/*"])).toBe(true);
    expect(matchesFilter(evalCase, ["tag:injection"])).toBe(true);
    expect(matchesFilter(evalCase, ["mapping"])).toBe(false);
  });
});

describe("runSuite", () => {
  it("runs every case on every target and grades the outputs", async () => {
    const result = await mustRun(upper, options({ targets: [parseTarget("ollama/m")], fetch: ollama }));
    const [target] = result.targets;
    expect(target?.target).toBe("ollama/m");
    expect(target?.metrics.find((metric) => metric.metric === "exact")).toMatchObject({ hits: 1, total: 2, passed: true });
    expect(target?.passed).toBe(true);
    expect(target?.latency).toBeDefined();
    expect(target?.runs.find((run) => run.caseId === "b")?.measurements[0]?.note).toBe("got DEF");
  });

  it("skips a target whose server is down, with the reason", async () => {
    const down: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    const result = await mustRun(upper, options({ targets: [parseTarget("ollama/m")], fetch: down }));
    expect(result.targets[0]?.skipped).toMatch(/unreachable/);
    expect(result.targets[0]?.passed).toBe(false);
  });

  it("records, then replays without the model, and misses on a changed request", async () => {
    const target = parseTarget("ollama/m");
    const recorded = await mustRun(upper, options({ targets: [target], mode: "record", fetch: ollama }));
    const noModel: typeof fetch = async () => {
      throw new Error("the model must not be called on replay");
    };
    const replayed = await mustRun(upper, options({ targets: [target], mode: "replay", fetch: noModel }));
    expect(replayed.targets[0]?.metrics).toEqual(recorded.targets[0]?.metrics.map(({ ...metric }) => metric));
    expect(replayed.targets[0]?.latency).toBeUndefined();

    const changed = defineSuite({ ...upper, cases: [{ id: "a", input: "changed", expected: "CHANGED" }] });
    const missed = await mustRun(changed, options({ targets: [target], mode: "replay", fetch: noModel }));
    expect(missed.targets[0]?.runs[0]?.error).toMatch(/re-record/);
    expect(missed.targets[0]?.passed).toBe(false);
  });

  it("stops a target whose first cases all fail with one error", async () => {
    let calls = 0;
    const broken: typeof fetch = async (input) => {
      if (String(input).endsWith("/api/tags")) {
        return Response.json({ models: [{ name: "m" }] });
      }
      calls++;
      return Response.json({ error: "model failed to load" }, { status: 500 });
    };
    const many = defineSuite({ ...upper, cases: ["a", "b", "c", "d", "e"].map((id) => ({ id, input: id, expected: id.toUpperCase() })) });
    const result = await mustRun(many, options({ targets: [parseTarget("ollama/m")], fetch: broken }));
    expect(calls).toBe(3);
    expect(result.targets[0]?.skipped).toMatch(/first 3 cases all failed with: /);
  });

  it("keeps going when failures differ or a case succeeds", async () => {
    let n = 0;
    const flaky: typeof fetch = async (input, init) => (String(input).endsWith("/api/tags") || ++n % 2 === 0 ? ollama(input, init) : Response.json({}, { status: 500 }));
    const many = defineSuite({ ...upper, cases: ["a", "b", "c", "d"].map((id) => ({ id, input: id, expected: id.toUpperCase() })) });
    const result = await mustRun(many, options({ targets: [parseTarget("ollama/m")], fetch: flaky }));
    expect(result.targets[0]?.skipped).toBeUndefined();
    expect(result.targets[0]?.runs).toHaveLength(4);
  });

  it("skips replay for a target with no recording", async () => {
    const result = await mustRun(upper, options({ targets: [parseTarget("ollama/m")], mode: "replay" }));
    expect(result.targets[0]?.skipped).toMatch(/no recording/);
  });

  it("fails a case whose replay missed, even when the suite caught the error", async () => {
    const target = parseTarget("ollama/m");
    const forgiving = defineSuite<string, string, string>({
      ...upper,
      async run(input, context) {
        // Like an engine client's context-length probe: a failure falls back.
        await context.fetch(`${context.target!.endpoint}/api/ps`).catch(() => undefined);
        return upper.run(input, context);
      },
    });
    await mustRun(upper, options({ targets: [target], mode: "record", fetch: ollama }));
    const result = await mustRun(forgiving, options({ targets: [target], mode: "replay" }));
    expect(result.targets[0]?.runs.every((run) => !run.ok && /ReplayMiss: no recorded reply for GET \/api\/ps/.test(run.error ?? ""))).toBe(true);
    expect(result.targets[0]?.passed).toBe(false);
  });

  it("replays a recording of some cases merged into the full one", async () => {
    const target = parseTarget("ollama/m");
    await mustRun(upper, options({ targets: [target], mode: "record", fetch: ollama }));
    await mustRun(upper, options({ targets: [target], mode: "record", fetch: ollama, filters: ["b"] }));
    const result = await mustRun(upper, options({ targets: [target], mode: "replay" }));
    expect(result.targets[0]?.runs.map((run) => run.ok)).toEqual([true, true]);
  });

  it("fails a model suite with nothing to replay instead of leaving it out", async () => {
    const result = await mustRun(upper, options({ mode: "replay" }));
    expect(result.targets[0]?.skipped).toMatch(/no recordings in .*upper; record one/);
    expect(result.targets[0]?.passed).toBe(false);
  });

  it("returns nothing for a suite a filter matches no case of", async () => {
    expect(await runSuite(upper, options({ targets: [parseTarget("ollama/m")], fetch: ollama, filters: ["nothing-here"] }))).toBeUndefined();
  });

  it("fails on regression when the baseline was measured over a different number of repeats", async () => {
    await writeBaseline(join(dir, "baselines", "upper.json"), {
      format: 1,
      suite: "upper",
      targets: { "ollama/m": { mode: "replay", metrics: { completed: 1, exact: 0.5 }, cases: 2, repeat: 3, date: "2026-12-10" } },
    });
    const run = (failOnRegression: boolean) => mustRun(upper, options({ targets: [parseTarget("ollama/m")], fetch: ollama, failOnRegression }));
    const strict = await run(true);
    expect(strict.targets[0]?.problems?.[0]).toMatch(/--repeat 3 and this run used 1/);
    expect(strict.targets[0]?.passed).toBe(false);
    const lenient = await run(false);
    expect(lenient.targets[0]?.problems).toBeUndefined();
    expect(lenient.targets[0]?.metrics.find((metric) => metric.metric === "exact")).not.toHaveProperty("baseline");
  });

  it("filters cases", async () => {
    const result = await mustRun(upper, options({ targets: [parseTarget("ollama/m")], fetch: ollama, filters: ["tag:hard"] }));
    expect(result.cases.map((evalCase) => evalCase.id)).toEqual(["b"]);
  });

  it("times out a slow case and counts it against completed", async () => {
    const slow = defineSuite<string, string, string>({
      ...upper,
      name: "slow",
      usesModel: false,
      cases: [{ id: "a", input: "x", expected: "X" }],
      run: () => new Promise(() => undefined),
      timeoutMs: 20,
    });
    const result = await mustRun(slow, options());
    expect(result.targets[0]?.target).toBe("no-model");
    expect(result.targets[0]?.runs[0]?.error).toMatch(/timed out/);
    expect(result.targets[0]?.metrics[0]).toMatchObject({ metric: "completed", value: 0, passed: false });
  });

  it("refuses network access in a suite that declares no model", async () => {
    const sneaky = defineSuite<string, string, string>({
      ...upper,
      name: "sneaky",
      usesModel: false,
      cases: [{ id: "a", input: "x", expected: "X" }],
      run: async (input, { fetch }) => (await fetch("http://localhost:11434/api/chat", { method: "POST", body: input })).text(),
    });
    const result = await mustRun(sneaky, options());
    expect(result.targets[0]?.runs[0]?.error).toMatch(/usesModel: false but made a network request/);
  });

  it("turns a grader that throws into a case error", async () => {
    const broken = defineSuite<string, string, string>({
      ...upper,
      name: "broken",
      usesModel: false,
      cases: [{ id: "a", input: "x", expected: "X" }],
      run: async (input) => input,
      graders: [
        grader("explodes", () => {
          throw new Error("bad grader");
        }),
      ],
    });
    const result = await mustRun(broken, options());
    expect(result.targets[0]?.runs[0]?.error).toBe("grader explodes threw: bad grader");
  });

  it("rejects duplicate case ids", async () => {
    const first = { id: "a", input: "abc", expected: "ABC" };
    const duplicated = defineSuite({ ...upper, cases: [first, first] });
    await expect(runSuite(duplicated, options({ targets: [parseTarget("ollama/m")], fetch: ollama }))).rejects.toThrow(/used twice/);
  });
});

describe("report and compare", () => {
  it("renders metrics, gates, and failures, and compares two runs", async () => {
    const target = parseTarget("ollama/m");
    const before = await mustRun(upper, options({ targets: [target], fetch: ollama }));
    const fixed: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
      return String(input).endsWith("/api/tags") ? ollama(input, init) : Response.json({ message: { content: body.prompt === "def" ? "XYZ" : "ABC" } });
    };
    const after = await mustRun(upper, options({ targets: [target], fetch: fixed }));
    const run = (suite: typeof before): RunResult => ({ format: 1, project: "demo", startedAt: "2026-12-10T10:00:00.000Z", finishedAt: "2026-12-10T10:01:00.000Z", repeat: 1, suites: [suite], passed: true });

    const markdown = renderMarkdown(run(before));
    expect(markdown).toContain("| exact | ≥ 50% | 50% (1/2) |");
    expect(markdown).toContain("#### ollama/m · `b`");
    expect(markdown).toContain("- exact 0/1: got DEF");
    expect(markdown).not.toContain("`a`");

    const comparison = compareRuns(run(before), run(after));
    expect(comparison).toContain("| exact | 50% | 100% | +50 |");
    expect(comparison).toContain("Now passing: `b`");
  });
});

describe("failure listing", () => {
  it("lists a case only for misses that carry a note", async () => {
    const quiet = defineSuite<string, string, string>({
      name: "quiet",
      description: "Coverage misses are expected; precision misses are not.",
      usesModel: false,
      cases: [
        { id: "expected-miss", input: "a", expected: "a" },
        { id: "real-miss", input: "b", expected: "b" },
      ],
      run: async (input) => input,
      graders: [
        grader("coverage", () => [ratio("coverage", 0, 1)]),
        grader("precision", ({ case: evalCase }) => [check("precision", evalCase.id !== "real-miss", "wrong key")]),
      ],
    });
    const result = await mustRun(quiet, options());
    const markdown = renderMarkdown({ format: 1, project: "demo", startedAt: "2026-12-10T10:00:00.000Z", finishedAt: "2026-12-10T10:00:01.000Z", repeat: 1, suites: [result], passed: true });
    expect(markdown).toContain("`real-miss`");
    expect(markdown).not.toContain("`expected-miss`");
    expect(markdown).not.toContain("- coverage");
  });
});
