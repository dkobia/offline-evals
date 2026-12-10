// offline-evals: evals for browser extensions that run on local models.
//
// A project writes suites (evals/suites/*.eval.ts) with defineSuite: cases,
// a run function that calls the project's own code (its engine clients, with
// the fetch the runner hands it), and graders that return measurements. The
// CLI runs them against local model targets, records and replays model
// replies, pools metrics, applies gates, compares against baselines, and
// writes a report.

export { defineSuite, grader, check, ratio, type Suite, type EvalCase, type Grader, type GradeInput, type Measurement, type RunContext, type Gates } from "./suite.js";
export {
  ENGINES,
  DEFAULT_ENDPOINTS,
  apiOf,
  parseTarget,
  isLocalEndpoint,
  probeEndpoint,
  checkTarget,
  TargetError,
  type Engine,
  type Target,
  type ProbeResult,
} from "./targets.js";
export {
  normalize,
  plainText,
  words,
  wordCount,
  sentences,
  sentenceCount,
  bulletItems,
  paragraphs,
  markdownTables,
  mentions,
  numbersIn,
  inventedNumbers,
  detectLanguage,
  primaryLanguage,
  DETECTABLE_LANGUAGES,
} from "./text.js";
export { runSuite, summarize, matchesFilter, NO_MODEL, COMPLETED, type Mode, type RunOptions, type SuiteResult, type TargetRun, type CaseRun, type MetricSummary } from "./runner.js";
export { Recorder, Player, ReplayMiss, compactStream, type RecordingFile, type RecordedReply } from "./recording.js";
export { renderMarkdown, renderSummary, percent, type RunResult } from "./report.js";
export { compareRuns } from "./compare.js";
export type { BaselineFile, BaselineEntry } from "./baseline.js";
