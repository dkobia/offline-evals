// Model targets: which local runtime, at which endpoint, serving which model.
// Written on the command line as <engine>/<model>, for example
//   ollama/gemma4:26b
//   lmstudio/google/gemma-4-e4b
//   omlx/Qwen3.8-27B?endpoint=http://127.0.0.1:8000&apiKeyEnv=OMLX_API_KEY
// The model is everything after the first slash, so names with slashes and
// colons need no quoting rules. An API key is never written on the command
// line, only named as an environment variable to read it from.
//
// Endpoints must be local, as they are in the extensions themselves: an eval
// never sends a prompt off the machine.

export const ENGINES = ["ollama", "lmstudio", "llamacpp", "omlx", "custom"] as const;
export type Engine = (typeof ENGINES)[number];

/** The runtimes' own defaults, the same ones the extensions prefill. */
export const DEFAULT_ENDPOINTS: Readonly<Record<Engine, string>> = {
  ollama: "http://localhost:11434",
  lmstudio: "http://localhost:1234",
  llamacpp: "http://localhost:8080",
  omlx: "http://127.0.0.1:8000",
  custom: "http://localhost:8080",
};

/** How each engine is spoken to: Ollama's native API, or the OpenAI-compatible one. */
export function apiOf(engine: Engine): "ollama" | "openai" {
  return engine === "ollama" ? "ollama" : "openai";
}

export interface Target {
  readonly engine: Engine;
  readonly model: string;
  /** Base URL without a trailing slash or /v1. */
  readonly endpoint: string;
  /** Read from the environment variable the spec named; empty when none. */
  readonly apiKey: string;
  /** "<engine>/<model>": the label in reports and the key in baselines. */
  readonly id: string;
  /** The id made safe for a file name: recordings are stored under it. */
  readonly slug: string;
}

export class TargetError extends Error {
  override readonly name = "TargetError";
}

export function isEngine(value: string): value is Engine {
  return (ENGINES as readonly string[]).includes(value);
}

/** Whether an endpoint stays on this machine. */
export function isLocalEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

export function targetSlug(id: string): string {
  return id
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function parseTarget(spec: string, env: Readonly<Record<string, string | undefined>> = process.env): Target {
  const [path = "", query = ""] = splitOnce(spec.trim(), "?");
  const [engine = "", model = ""] = splitOnce(path, "/");
  if (engine === "builtin") {
    throw new TargetError(
      "builtin: the browser's built-in model only runs inside the browser; evals reach local servers (ollama, lmstudio, llamacpp, omlx, custom).",
    );
  }
  if (!isEngine(engine)) {
    throw new TargetError(`${spec}: unknown engine "${engine}"; expected one of ${ENGINES.join(", ")}.`);
  }
  if (model.length === 0) {
    throw new TargetError(`${spec}: no model; write <engine>/<model>, for example ollama/gemma4:26b.`);
  }
  const params = new URLSearchParams(query);
  for (const name of params.keys()) {
    if (name !== "endpoint" && name !== "apiKeyEnv") {
      throw new TargetError(`${spec}: unknown option "${name}"; expected endpoint or apiKeyEnv.`);
    }
  }
  const endpoint = (params.get("endpoint") ?? DEFAULT_ENDPOINTS[engine]).replace(/\/+$/, "").replace(/\/v1$/, "");
  if (!isLocalEndpoint(endpoint)) {
    throw new TargetError(`${spec}: ${endpoint} is not a local endpoint; evals only talk to localhost.`);
  }
  const keyVariable = params.get("apiKeyEnv");
  let apiKey = "";
  if (keyVariable !== null) {
    apiKey = env[keyVariable] ?? "";
    if (apiKey.length === 0) {
      throw new TargetError(`${spec}: the environment variable ${keyVariable} is empty or unset.`);
    }
  }
  const id = `${engine}/${model}`;
  return { engine, model, endpoint, apiKey, id, slug: targetSlug(id) };
}

function splitOnce(text: string, separator: string): [string, string] {
  const at = text.indexOf(separator);
  return at === -1 ? [text, ""] : [text.slice(0, at), text.slice(at + separator.length)];
}

export type ProbeResult =
  | { readonly state: "ok"; readonly models: readonly string[] }
  | { readonly state: "unreachable" | "unauthorized" | "error"; readonly detail: string };

/** Lists the models an endpoint serves, the way the extensions' probes do. */
export async function probeEndpoint(engine: Engine, endpoint: string, apiKey = "", fetchFn: typeof fetch = fetch): Promise<ProbeResult> {
  const url = apiOf(engine) === "ollama" ? `${endpoint}/api/tags` : `${endpoint}/v1/models`;
  const headers: Record<string, string> = apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {};
  let response: Response;
  try {
    response = await fetchFn(url, { headers, signal: AbortSignal.timeout(5000) });
  } catch (error) {
    return { state: "unreachable", detail: error instanceof Error ? error.message : String(error) };
  }
  if (response.status === 401) {
    return { state: "unauthorized", detail: "the server wants an API key (add ?apiKeyEnv=NAME to the target)" };
  }
  if (!response.ok) {
    return { state: "error", detail: `HTTP ${response.status} from ${url}` };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { state: "error", detail: `${url} did not answer with JSON` };
  }
  const list = apiOf(engine) === "ollama" ? (body as { models?: { name?: unknown }[] }).models : (body as { data?: { id?: unknown }[] }).data;
  const models = (list ?? [])
    .map((entry) => ("name" in entry ? entry.name : (entry as { id?: unknown }).id))
    .filter((name): name is string => typeof name === "string" && name.length > 0);
  return { state: "ok", models };
}

/** Whether a probe's model list has the target's model; Ollama treats "name" as "name:latest". */
export function servesModel(target: Target, models: readonly string[]): boolean {
  if (models.includes(target.model)) {
    return true;
  }
  return target.engine === "ollama" && !target.model.includes(":") && models.includes(`${target.model}:latest`);
}

/** Checks a target before a run, so a stopped server fails once with advice instead of once per case. */
export async function checkTarget(target: Target, fetchFn: typeof fetch = fetch): Promise<void> {
  const result = await probeEndpoint(target.engine, target.endpoint, target.apiKey, fetchFn);
  if (result.state !== "ok") {
    throw new TargetError(`${target.id}: ${target.endpoint} is ${result.state}: ${result.detail}. ${startAdvice(target.engine)}`);
  }
  if (!servesModel(target, result.models)) {
    const known = result.models.length > 0 ? `It serves: ${result.models.join(", ")}.` : "It lists no models.";
    throw new TargetError(`${target.id}: ${target.endpoint} does not serve "${target.model}". ${known}`);
  }
}

function startAdvice(engine: Engine): string {
  switch (engine) {
    case "ollama":
      return "Start it with `ollama serve`.";
    case "lmstudio":
      return "Start LM Studio's server with `lms server start`.";
    case "llamacpp":
      return "Start `llama-server` with the model loaded.";
    case "omlx":
      return "Start oMLX.";
    case "custom":
      return "Start the server.";
  }
}
