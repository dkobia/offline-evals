// Recorded model replies. In record mode a fetch wrapper stores every reply a
// suite's engine client receives; in replay mode it serves them back, so the
// graders run against real model output without a model: on CI, on a
// contributor's laptop, or while a grader is being written.
//
// Replies are kept per case, then per request (method, path, body hash), in
// the order the case received them, so repeats and repeated polls replay in
// order. Keying by case means a request every case makes (a model list, a
// context-length query) replays the same way whatever cases run, in any
// order, and a recording of some cases replaces those cases only. The prompt
// is part of the body, so a prompt change makes the old recording miss: a
// recorded answer to a different prompt is not evidence about the new one,
// and replay says so instead of grading it. A miss fails its case even when
// the extension's own code catches the error, so a fallback path never passes
// for the path that was recorded.
//
// Streamed replies (Ollama NDJSON, OpenAI-style SSE) are stored compacted
// into one content chunk plus the stream's final message, which the engine
// clients parse the same way and which keeps the files small enough to commit.
//
// Model-list replies (Ollama's /api/tags and /api/ps, OpenAI-style
// /v1/models, LM Studio's /api/v0/models) name every model on the machine;
// recordings are committed to public repos, so those replies are stored
// with the target model's own entry only. Request headers are never stored.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface RecordedReply {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

/** Request key -> replies in the order a case received them, across repeats. */
export type CaseReplies = Readonly<Record<string, readonly RecordedReply[]>>;

export const RECORDING_FORMAT = 2;

export interface RecordingFile {
  readonly format: typeof RECORDING_FORMAT;
  readonly suite: string;
  readonly target: string;
  /** Case id -> that case's replies. */
  readonly cases: Readonly<Record<string, CaseReplies>>;
}

/** One case's view of a replay: its fetch, and every request it made that the recording could not answer. */
export interface CaseReplay {
  readonly fetch: typeof fetch;
  readonly misses: readonly string[];
}

export class ReplayMiss extends Error {
  override readonly name = "ReplayMiss";
}

/** The request key without its occurrence index. */
export async function requestKey(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<string> {
  const request = input instanceof Request ? input : undefined;
  const url = new URL(request ? request.url : String(input));
  const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
  let body = "";
  if (init?.body !== undefined && init.body !== null) {
    if (typeof init.body !== "string") {
      throw new Error("recording supports string request bodies only (engine clients send JSON.stringify output)");
    }
    body = init.body;
  } else if (request && request.body !== null) {
    body = await request.clone().text();
  }
  const hash = body.length > 0 ? ` ${createHash("sha256").update(body).digest("hex").slice(0, 16)}` : "";
  return `${method} ${url.pathname}${url.search}${hash}`;
}

/** Counts how often each request key has been seen in a run. */
class Occurrences {
  private readonly seen = new Map<string, number>();
  next(key: string): number {
    const n = this.seen.get(key) ?? 0;
    this.seen.set(key, n + 1);
    return n;
  }
}

export class Recorder {
  /** Per case, the replies per request key, in the order they arrived: the occurrence index is the position. */
  private readonly cases = new Map<string, Map<string, RecordedReply[]>>();

  /** `model` is the target's model: model-list replies keep its entry and drop the rest. */
  constructor(
    private readonly base: typeof fetch = fetch,
    private readonly model?: string,
  ) {}

  /** The fetch one case runs with; every reply it receives is stored under that case. */
  forCase(caseId: string): typeof fetch {
    const replies = this.cases.get(caseId) ?? new Map<string, RecordedReply[]>();
    this.cases.set(caseId, replies);
    return async (input, init) => {
      const key = await requestKey(input, init);
      const response = await this.base(input, init);
      const text = await response.text();
      const contentType = response.headers.get("content-type") ?? "";
      const stored = this.model !== undefined ? trimModelList(key, text, this.model) : text;
      const list = replies.get(key) ?? [];
      list.push({ status: response.status, contentType, body: compactStream(contentType, stored) });
      replies.set(key, list);
      return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
    };
  }

  /** What was recorded, merged over an earlier file: cases recorded now replace theirs, other cases are kept. */
  toFile(suite: string, target: string, earlier?: RecordingFile): RecordingFile {
    const merged: Record<string, CaseReplies> = { ...(earlier?.cases ?? {}) };
    for (const [caseId, replies] of this.cases) {
      merged[caseId] = sortedRecord(Object.fromEntries(replies));
    }
    return { format: RECORDING_FORMAT, suite, target, cases: sortedRecord(merged) };
  }
}

function sortedRecord<T>(record: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export class Player {
  /** Per case, how often each request key has been seen, across repeats. */
  private readonly seen = new Map<string, Occurrences>();

  constructor(private readonly file: RecordingFile) {}

  forCase(caseId: string): CaseReplay {
    const occurrences = this.seen.get(caseId) ?? new Occurrences();
    this.seen.set(caseId, occurrences);
    const recorded = this.file.cases[caseId];
    const misses: string[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const key = await requestKey(input, init);
      const n = occurrences.next(key);
      const reply = recorded?.[key]?.[n];
      if (!reply) {
        const count = recorded?.[key]?.length ?? 0;
        const message =
          recorded === undefined
            ? `case "${caseId}" has no recorded replies; record it with --record`
            : count === 0
              ? `no recorded reply for ${key}: the request changed since the recording (a prompt or request change); re-record with --record`
              : `only ${count} recorded replies for ${key}, and this is request ${n + 1}; record with at least as many --repeat`;
        misses.push(message);
        throw new ReplayMiss(message);
      }
      return new Response(reply.body, { status: reply.status, headers: reply.contentType ? { "content-type": reply.contentType } : {} });
    };
    return { fetch: fetchFn, misses };
  }
}

export async function readRecording(path: string): Promise<RecordingFile | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  const parsed = JSON.parse(text) as RecordingFile;
  if (typeof parsed !== "object" || parsed === null || typeof parsed.format !== "number") {
    throw new Error(`${path}: not a recording file`);
  }
  // The format first: an older file has another shape, and needs the way forward, not a shrug.
  if (parsed.format !== RECORDING_FORMAT) {
    throw new Error(`${path}: recording format ${String(parsed.format)}, this version reads ${RECORDING_FORMAT}; re-record with --record`);
  }
  if (typeof parsed.cases !== "object" || parsed.cases === null) {
    throw new Error(`${path}: not a recording file`);
  }
  return parsed;
}

export async function writeRecording(path: string, file: RecordingFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(file, null, 2)}\n`);
}

const MODEL_LISTS = new Set(["/api/tags", "/api/ps", "/v1/models", "/api/v0/models"]);

/** Whether a model-list entry describes the model, by any of the fields runtimes name it with. */
function describesModel(entry: unknown, model: string): boolean {
  if (typeof entry !== "object" || entry === null) {
    return false;
  }
  const names = ["id", "name", "model"].map((field) => (entry as Record<string, unknown>)[field]).filter((name): name is string => typeof name === "string");
  return names.some((name) => name === model || name === `${model}:latest`);
}

/**
 * A model-list reply with every entry but the target model's removed, so a
 * recording does not publish what else is installed. Other replies, and
 * bodies that are not the expected JSON, are returned unchanged.
 */
export function trimModelList(key: string, body: string, model: string): string {
  const [method, path] = key.split(" ");
  if (method !== "GET" || path === undefined || !MODEL_LISTS.has(path.split("?")[0]!)) {
    return body;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return body;
  }
  const out: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  for (const field of ["models", "data"]) {
    const list = out[field];
    if (Array.isArray(list)) {
      out[field] = list.filter((entry) => describesModel(entry, model));
    }
  }
  return JSON.stringify(out);
}

/**
 * Collapses a streamed reply to one content chunk and the stream's final
 * message. Anything that does not parse as the expected stream is kept as is.
 */
export function compactStream(contentType: string, body: string): string {
  try {
    if (contentType.includes("ndjson")) {
      return compactNdjson(body);
    }
    if (contentType.includes("event-stream")) {
      return compactSse(body);
    }
  } catch {
    // Not the stream shape we know: store it verbatim.
  }
  return body;
}

interface NdjsonChunk {
  message?: { content?: string; thinking?: string; [key: string]: unknown };
  done?: boolean;
  [key: string]: unknown;
}

function compactNdjson(body: string): string {
  const lines = body.split("\n").filter((line) => line.trim().length > 0);
  if (lines.length <= 2) {
    return body;
  }
  const chunks = lines.map((line) => JSON.parse(line) as NdjsonChunk);
  const last = chunks[chunks.length - 1]!;
  const rest = chunks.slice(0, -1);
  if (rest.some((chunk) => chunk.done === true || typeof chunk.message !== "object")) {
    return body;
  }
  const content = rest.map((chunk) => chunk.message?.content ?? "").join("");
  const thinking = rest.map((chunk) => chunk.message?.thinking ?? "").join("");
  const first = rest[0]!;
  const message: NdjsonChunk["message"] = { ...first.message, content };
  if (thinking.length > 0) {
    message.thinking = thinking;
  }
  return `${JSON.stringify({ ...first, message })}\n${JSON.stringify(last)}\n`;
}

interface SseChunk {
  choices?: { delta?: { content?: string | null; reasoning_content?: string | null; [key: string]: unknown }; finish_reason?: unknown; [key: string]: unknown }[];
  [key: string]: unknown;
}

function compactSse(body: string): string {
  const events = body
    .split(/\r?\n\r?\n/)
    .map((event) => event.trim())
    .filter((event) => event.length > 0);
  if (events.length <= 3 || events.some((event) => !event.startsWith("data:") || event.includes("\n"))) {
    return body;
  }
  const payloads = events.map((event) => event.slice("data:".length).trim());
  const done = payloads[payloads.length - 1] === "[DONE]";
  const jsonPayloads = done ? payloads.slice(0, -1) : payloads;
  const chunks = jsonPayloads.map((payload) => JSON.parse(payload) as SseChunk);
  if (chunks.some((chunk) => !Array.isArray(chunk.choices) || chunk.choices.length > 1)) {
    return body;
  }
  // The final chunk carries finish_reason (and usage on some servers): keep it whole.
  const last = chunks[chunks.length - 1]!;
  const rest = chunks.slice(0, -1);
  if (rest.length < 2) {
    return body;
  }
  const content = rest.map((chunk) => chunk.choices?.[0]?.delta?.content ?? "").join("");
  const reasoning = rest.map((chunk) => chunk.choices?.[0]?.delta?.reasoning_content ?? "").join("");
  const first = rest[0]!;
  const firstChoice = first.choices?.[0] ?? {};
  const delta: Record<string, unknown> = { ...firstChoice.delta, content };
  if (reasoning.length > 0) {
    delta.reasoning_content = reasoning;
  } else {
    delete delta.reasoning_content;
  }
  const merged: SseChunk = { ...first, choices: [{ ...firstChoice, delta }] };
  const out = [merged, last].map((chunk) => `data: ${JSON.stringify(chunk)}`);
  if (done) {
    out.push("data: [DONE]");
  }
  return `${out.join("\n\n")}\n\n`;
}
