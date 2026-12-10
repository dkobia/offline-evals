# AGENTS.md

## What Offline Evals is

Offline Evals is the eval framework for browser extensions that run on local models.
Each extension ships its own suites, cases, fixtures, recorded model replies, and baselines in an `evals/` folder, and runs them with this package's CLI.
Suites call the extension's own code (its engine clients, with the fetch the runner hands them), so an eval measures exactly the requests the extension sends.

Naming: "Offline Evals" in prose, `offline-evals` everywhere else (repo, package, CLI).
Never mix forms.

## Layout

```
src/
  suite.ts       # defineSuite, grader, check, ratio: the types a suite is written against
  targets.ts     # <engine>/<model> specs, default endpoints, local-only rule, probing
  recording.ts   # Recorder and Player: fetch wrappers that record and replay model replies
  runner.ts      # runs suites x targets x repeats, pools metrics, gates, baselines
  baseline.ts    # the committed per-suite baseline files
  report.ts      # report.md and results.json
  compare.ts     # two results.json side by side
  load.ts        # finds *.eval.ts files and bundles them with esbuild for Node
  text.ts        # deterministic text measures for graders
  dom.ts         # HTML fixtures through linkedom (optional peer dependency)
  cli.ts         # run, targets, compare
bin/             # the offline-evals executable (imports dist/cli.js)
```

## Commands

```sh
pnpm install
pnpm build        # dist/
pnpm test
pnpm typecheck
```

## Concepts

- A suite is cases, a `run` function, graders, and gates.
  `run` gets the input and a `RunContext` (target, fetch, abort signal), never the expected answer; grading belongs to graders.
- A grader returns measurements: hits out of a total for a named metric.
  Metrics pool by summing hits and totals across cases and repeats, so a precision over 40 fields weighs each field once.
  A pass/fail is 0 or 1 out of 1 (`check`).
- A measurement's `note` says why it missed; only misses with a note list their case under the report's failures.
  Leave the note off expected misses (a coverage ratio), so the failure list holds only what someone should read.
- `completed` (cases that ran without an error, a timeout, or a grader throwing) is always measured and gated at 1.
- `usesModel: false` suites run once, with no target and a fetch that throws; they belong in CI.
  `usesModel: true` suites run once per `--target`.
- Gates are quality floors, set in the suite with a comment saying why.
  Baselines (`evals/baselines/<suite>.json`) are what shipped: `--update-baseline` writes them only from deterministic runs whose gates held (a replay, or a model-free suite), so CI's replay reproduces them exactly.
  `--fail-on-regression` fails any metric below its baseline, any baselined metric no longer measured, and a baseline taken over a different `--repeat`.
  Use it only for deterministic runs: model-free suites and replays.
- `--case` filters (an id, a glob, `tag:<name>`) run only the suites with a matching case; a gated metric the subset never measures is left unjudged, and baselines are neither compared nor written.
- Recordings (`evals/recordings/<suite>/<target-slug>.json`) keep each case's replies apart, keyed by method, path, a hash of the request body, and occurrence within the case.
  A request every case makes (a model list) then replays the same whatever cases run, and recording some cases replaces only those cases in the file.
  The prompt is in the body, so a prompt change makes replay miss with a message to re-record: a recorded answer to a different prompt is not evidence about the new one.
  A miss fails its case even when the suite's own code caught the error, so a fallback path never passes for the recorded one.
  A model suite with no recording fails a `--replay` run rather than dropping out of it.
  Streamed replies (Ollama NDJSON, OpenAI-style SSE) are stored compacted to one content chunk and the final message.
  Request headers are never stored, so an API key never reaches a recording.

## Invariants

- Endpoints are local only (`isLocalEndpoint`), as in the extensions: an eval never sends a prompt off the machine.
  An API key is named on the command line as an environment variable (`?apiKeyEnv=NAME`), never written there.
- The browser's built-in model is not a target: it runs only inside the browser.
- Graders are deterministic.
  A grader that is itself fuzzy makes a score nobody can trust; `text.ts` measures stay simple and predictable, and each has tests.
- No telemetry, no network access beyond the targets the user names.
- Runtime dependencies stay minimal: esbuild only (to load TypeScript suites), linkedom as an optional peer for `offline-evals/dom`.
- The CLI's output format (results.json, recordings, baselines) carries a `format` number; a breaking change bumps it and reads the old one or says how to migrate.

## Testing

- Vitest, colocated `*.test.ts`.
- `cli.test.ts` drives the real CLI end to end against a throwaway project with a TypeScript suite that imports its own sources extensionlessly and reads a fixture through `import.meta.url`.
- Behavior changes require new or updated tests.

## Releasing

- Bump `version` in `package.json` in its own small change, tag it (`v0.1.0`), and `pnpm publish` from a clean checkout; `prepack` builds `dist/`.
- The extensions depend on a published version; a breaking change is a new major version, and each extension moves to it in its own change.

## Style

- TypeScript strict mode, ESM, pnpm.
- One sentence per line in Markdown; no em dashes.
- Run `pnpm test`, `pnpm typecheck`, and `pnpm build` before committing.
