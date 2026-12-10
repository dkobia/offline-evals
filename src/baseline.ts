// Baselines: the metrics a suite last scored on each target, committed next
// to the suite so a change is read against what shipped ("precision 91%,
// baseline 96%") rather than against memory. Written only on request
// (--update-baseline), from a deterministic run (a replay, or a model-free
// suite) whose gates held, so CI's replay reproduces it exactly.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface BaselineEntry {
  /** How the scores were measured: "replay" for a model suite, "none" for a model-free one. */
  readonly mode: "replay" | "none";
  /** Pooled metric values; null for a metric that measured nothing. */
  readonly metrics: Readonly<Record<string, number | null>>;
  readonly cases: number;
  readonly repeat: number;
  /** ISO date of the run. */
  readonly date: string;
  /** The commit the run measured, when known. */
  readonly commit?: string;
}

export interface BaselineFile {
  readonly format: 1;
  readonly suite: string;
  /** Target id (or "no-model") -> its last accepted scores. */
  readonly targets: Readonly<Record<string, BaselineEntry>>;
}

export async function readBaseline(path: string): Promise<BaselineFile | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  const parsed = JSON.parse(text) as BaselineFile;
  if (parsed.format !== 1 || typeof parsed.targets !== "object" || parsed.targets === null) {
    throw new Error(`${path}: not a baseline file`);
  }
  return parsed;
}

export async function writeBaseline(path: string, file: BaselineFile): Promise<void> {
  const sorted: BaselineFile = {
    ...file,
    targets: Object.fromEntries(Object.entries(file.targets).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(sorted, null, 2)}\n`);
}

/** Rounded to 4 places so a baseline diff shows real changes only. */
export function roundMetric(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10_000) / 10_000;
}
