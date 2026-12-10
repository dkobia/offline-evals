# Offline Evals

Evals for browser extensions that run on local models.

An extension keeps its suites, cases, and fixtures in an `evals/` folder.
Offline Evals runs them against the local models you name, records the replies so anyone can grade them again without a model, and writes a report.

- Suites call the extension's own code, so an eval measures exactly what ships.
- Graders are deterministic: counts, structure, language, facts, numbers.
- Metrics are pooled ratios (hits out of a total), with gates that fail the run.
- Recorded replies make the model suites replayable in CI.
- Baselines say what shipped; `--fail-on-regression` catches any drop.
- Local endpoints only: no prompt ever leaves the machine.

## Install

```sh
pnpm add -D offline-evals linkedom
```

`linkedom` is needed only for `offline-evals/dom`, which loads HTML fixtures as Documents.

## Write a suite

`evals/suites/summary.eval.ts`:

```ts
import { check, defineSuite, grader, wordCount } from "offline-evals";
// Your code: builds your extension's engine client with the fetch it is given.
import { summarize } from "../lib/summarize";

export default defineSuite<string, string, { maxWords: number }>({
  name: "summary-length",
  description: "Summaries stay within the word cap.",
  usesModel: true,
  cases: [{ id: "short-article", input: "Article text...", expected: { maxWords: 80 } }],
  run: (input, { target, fetch, signal }) => summarize(input, { target: target!, fetch, signal }),
  graders: [
    grader("length", ({ output, expected }) => {
      const words = wordCount(output);
      return [check("within-cap", words <= expected.maxWords, `${words} words`)];
    }),
  ],
  gates: { "within-cap": 0.9 },
});
```

Hand `fetch` from the context to your engine client: that is how replies are recorded and replayed.

## Run

```sh
offline-evals targets                                   # what local models are running
offline-evals run -t ollama/gemma4:26b                  # live
offline-evals run -t lmstudio/google/gemma-4-e4b --record
offline-evals run --replay --fail-on-regression         # no model needed: CI
offline-evals run --replay --update-baseline            # accept the recorded scores
offline-evals run -t ollama/gemma4:26b --case 'checkout/*'   # some cases: an id, a glob, or tag:<name>
offline-evals compare evals/results/A/results.json evals/results/B/results.json
```

Targets are `<engine>/<model>`: `ollama`, `lmstudio`, `llamacpp`, `omlx`, or `custom`.
Add `?endpoint=http://127.0.0.1:9000` for another port, and `?apiKeyEnv=NAME` to read an API key from an environment variable.

Model-free suites (`usesModel: false`) run every time.
Each run writes `evals/results/<time>/report.md` and `results.json`.

Baselines are written only from runs that replay exactly: a replay, or a model-free suite.
Record, then `--replay --update-baseline`, so CI's replay compares against the same numbers.
A `--case` run measures only the suites with a matching case, never updates baselines, and cannot be combined with `--fail-on-regression`.

## Layout in a project

```
evals/
  suites/       # *.eval.ts
  recordings/   # recorded replies, committed
  baselines/    # last accepted scores, committed
  results/      # run output, ignored
```

## License

MIT
