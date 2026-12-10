import { describe, expect, it } from "vitest";
import { TargetError, checkTarget, isLocalEndpoint, parseTarget, probeEndpoint, servesModel } from "./targets.js";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("parseTarget", () => {
  it("takes the model as everything after the first slash", () => {
    expect(parseTarget("ollama/gemma4:26b")).toMatchObject({ engine: "ollama", model: "gemma4:26b", endpoint: "http://localhost:11434", id: "ollama/gemma4:26b" });
    expect(parseTarget("lmstudio/google/gemma-4-e4b")).toMatchObject({ engine: "lmstudio", model: "google/gemma-4-e4b", endpoint: "http://localhost:1234" });
  });

  it("makes a file-safe slug", () => {
    expect(parseTarget("lmstudio/google/gemma-4-e4b").slug).toBe("lmstudio-google-gemma-4-e4b");
    expect(parseTarget("ollama/gemma4:26b").slug).toBe("ollama-gemma4-26b");
  });

  it("takes an endpoint and strips a trailing /v1", () => {
    expect(parseTarget("omlx/Qwen?endpoint=http://127.0.0.1:9000/v1/").endpoint).toBe("http://127.0.0.1:9000");
  });

  it("reads the API key from the named variable only", () => {
    expect(parseTarget("omlx/Qwen?apiKeyEnv=KEY", { KEY: "secret" }).apiKey).toBe("secret");
    expect(() => parseTarget("omlx/Qwen?apiKeyEnv=KEY", {})).toThrow(/KEY is empty or unset/);
    expect(() => parseTarget("omlx/Qwen?apiKey=secret")).toThrow(/unknown option "apiKey"/);
  });

  it("refuses unknown engines, missing models, the built-in model, and remote endpoints", () => {
    expect(() => parseTarget("vllm/x")).toThrow(TargetError);
    expect(() => parseTarget("ollama")).toThrow(/no model/);
    expect(() => parseTarget("builtin/nano")).toThrow(/inside the browser/);
    expect(() => parseTarget("custom/x?endpoint=https://api.example.com")).toThrow(/not a local endpoint/);
  });
});

describe("isLocalEndpoint", () => {
  it("accepts loopback only", () => {
    expect(isLocalEndpoint("http://localhost:11434")).toBe(true);
    expect(isLocalEndpoint("http://127.0.0.1:8000")).toBe(true);
    expect(isLocalEndpoint("http://[::1]:8080")).toBe(true);
    expect(isLocalEndpoint("http://192.168.1.5:11434")).toBe(false);
    expect(isLocalEndpoint("http://localhost.example.com")).toBe(false);
    expect(isLocalEndpoint("file:///etc/passwd")).toBe(false);
  });
});

describe("probing", () => {
  it("lists Ollama and OpenAI-style models", async () => {
    const ollama = await probeEndpoint("ollama", "http://localhost:11434", "", async () => json({ models: [{ name: "gemma4:26b" }] }));
    expect(ollama).toEqual({ state: "ok", models: ["gemma4:26b"] });
    const openai = await probeEndpoint("lmstudio", "http://localhost:1234", "", async () => json({ data: [{ id: "google/gemma-4-e4b" }] }));
    expect(openai).toEqual({ state: "ok", models: ["google/gemma-4-e4b"] });
  });

  it("sends the API key as a bearer token", async () => {
    let auth: string | null = null;
    await probeEndpoint("omlx", "http://127.0.0.1:8000", "k", async (_url, init) => {
      auth = new Headers(init?.headers).get("authorization");
      return json({ data: [] });
    });
    expect(auth).toBe("Bearer k");
  });

  it("treats an untagged Ollama model as :latest", () => {
    expect(servesModel(parseTarget("ollama/llama3.2"), ["llama3.2:latest"])).toBe(true);
    expect(servesModel(parseTarget("lmstudio/llama3.2"), ["llama3.2:latest"])).toBe(false);
  });

  it("fails a target with advice when the server is down or lacks the model", async () => {
    const down: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(checkTarget(parseTarget("ollama/gemma4:26b"), down)).rejects.toThrow(/unreachable.*ollama serve/);
    const other: typeof fetch = async () => json({ models: [{ name: "other:1b" }] });
    await expect(checkTarget(parseTarget("ollama/gemma4:26b"), other)).rejects.toThrow(/does not serve "gemma4:26b". It serves: other:1b/);
  });
});
