// End to end: a throwaway project with a TypeScript suite that imports its
// own sources extensionlessly and reads a fixture through import.meta.url,
// run through the CLI's main(). Its source depends on a package installed
// beside that source only (as a workspace package's dependency is), not at
// the project root, and on a CommonJS helper that require()s an installed
// package, so both import and require of installed code are covered.

import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { main } from "./cli.js";

const here = dirname(fileURLToPath(import.meta.url));
let project: string;
let cwd: string;

beforeAll(async () => {
  project = await mkdtemp(join(tmpdir(), "offline-evals-project-"));
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "demo-extension", type: "module" }));
  await mkdir(join(project, "src"));
  await writeFile(
    join(project, "src", "shout.ts"),
    'import { loud } from "loud";\nimport { hush } from "./legacy.cjs";\n\nexport function shout(text: string): string {\n  return loud(hush(text));\n}\n',
  );
  await writeFile(join(project, "src", "legacy.cjs"), 'const { trim } = require("trimmer");\n\nmodule.exports = { hush: (text) => trim(text) };\n');
  await mkdir(join(project, "src", "node_modules", "trimmer"), { recursive: true });
  await writeFile(join(project, "src", "node_modules", "trimmer", "package.json"), JSON.stringify({ name: "trimmer", main: "index.js" }));
  await writeFile(join(project, "src", "node_modules", "trimmer", "index.js"), "module.exports = { trim: (text) => text.trim() };\n");
  await mkdir(join(project, "src", "node_modules", "loud"), { recursive: true });
  await writeFile(join(project, "src", "node_modules", "loud", "package.json"), JSON.stringify({ name: "loud", type: "module", exports: "./index.js" }));
  await writeFile(join(project, "src", "node_modules", "loud", "index.js"), "export const loud = (text) => text.toUpperCase();\n");
  await mkdir(join(project, "evals", "suites"), { recursive: true });
  await mkdir(join(project, "evals", "cases"), { recursive: true });
  await writeFile(join(project, "evals", "cases", "words.txt"), "abc\ndef\n");
  // The project installs offline-evals: link this package in as node_modules/offline-evals.
  await mkdir(join(project, "node_modules"), { recursive: true });
  await symlink(resolve(here, ".."), join(project, "node_modules", "offline-evals"), "dir");
  await writeFile(
    join(project, "evals", "suites", "shout.eval.ts"),
    `import { readFileSync } from "node:fs";
import { check, defineSuite, grader } from "offline-evals";
import { shout } from "../../src/shout";

const words = readFileSync(new URL("../cases/words.txt", import.meta.url), "utf8").trim().split("\\n");

export default defineSuite<string, string, string>({
  name: "shout",
  description: "Shouts words.",
  usesModel: false,
  cases: words.map((word) => ({ id: word, input: word, expected: word.toUpperCase() })),
  run: async (input) => shout(input),
  graders: [grader("exact", ({ output, expected }) => [check("exact", output === expected)])],
  gates: { exact: 1 },
});
`,
  );
  cwd = process.cwd();
  process.chdir(project);
});

afterAll(async () => {
  process.chdir(cwd);
  await rm(project, { recursive: true, force: true });
});

describe("offline-evals run", () => {
  it("bundles a TypeScript suite, runs it, writes the report, and saves a baseline", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const code = await main(["run", "--update-baseline"]);
    const printed = log.mock.calls.map((call) => String(call[0])).join("\n");
    log.mockRestore();
    expect(printed).toContain("✓ shout · no-model: completed 100%, exact 100%");
    expect(code).toBe(0);
    const [stamp] = await readdir(join(project, "evals", "results"));
    const report = await readFile(join(project, "evals", "results", stamp!, "report.md"), "utf8");
    expect(report).toContain("# demo-extension evals");
    expect(report).toContain("| exact | ≥ 100% | 100% (2/2) |");
    const baseline = JSON.parse(await readFile(join(project, "evals", "baselines", "shout.json"), "utf8"));
    expect(baseline.targets["no-model"].metrics).toEqual({ completed: 1, exact: 1 });
    expect(await readdir(join(project, "node_modules", ".cache", "offline-evals"))).toEqual([]);
  });

  it("runs the cases a filter selects, and judges them on their own", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const code = await main(["run", "--case", "abc", "--update-baseline"]);
    const printed = log.mock.calls.map((call) => String(call[0])).join("\n");
    log.mockRestore();
    expect(code).toBe(0);
    expect(printed).toContain("✓ shout · no-model: completed 100%, exact 100%");
    expect(printed).toContain("Baselines not updated: a --case filter measured only part of each suite.");
  });

  it("exits 2 on a usage error", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await main(["run", "--record"])).toBe(2);
    expect(await main(["run", "-t", "nope/x"])).toBe(2);
    expect(await main(["run", "--case", "nothing"])).toBe(2);
    expect(error.mock.calls.map((call) => String(call[0])).join("\n")).toContain("no case matches --case nothing");
    expect(await main(["run", "--case", "abc", "--fail-on-regression"])).toBe(2);
    error.mockRestore();
  });
});
