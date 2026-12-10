import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Player, Recorder, ReplayMiss, compactStream, readRecording, requestKey, trimModelList } from "./recording.js";

function post(body: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

describe("requestKey", () => {
  it("keys on method, path, and body, not on host or headers", async () => {
    const a = await requestKey("http://localhost:11434/api/chat", post({ prompt: "x" }));
    const b = await requestKey("http://127.0.0.1:9999/api/chat", { ...post({ prompt: "x" }), headers: { authorization: "Bearer k" } });
    const c = await requestKey("http://localhost:11434/api/chat", post({ prompt: "y" }));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(await requestKey("http://localhost:11434/api/tags")).toBe("GET /api/tags");
  });
});

describe("record and replay", () => {
  it("replays each request's replies in the order its case received them", async () => {
    let n = 0;
    const live: typeof fetch = async () => new Response(`reply ${++n}`, { status: 200, headers: { "content-type": "text/plain" } });
    const recorder = new Recorder(live);
    const a = recorder.forCase("a");
    expect(await (await a("http://localhost/api/chat", post({ q: 1 }))).text()).toBe("reply 1");
    expect(await (await a("http://localhost/api/chat", post({ q: 1 }))).text()).toBe("reply 2");
    expect(await (await a("http://localhost/api/tags")).text()).toBe("reply 3");
    const file = recorder.toFile("suite", "ollama/m");

    const replay = new Player(file).forCase("a");
    expect(await (await replay.fetch("http://localhost/api/chat", post({ q: 1 }))).text()).toBe("reply 1");
    expect(await (await replay.fetch("http://localhost/api/tags")).text()).toBe("reply 3");
    expect(await (await replay.fetch("http://localhost/api/chat", post({ q: 1 }))).text()).toBe("reply 2");
    expect(replay.misses).toEqual([]);
    await expect(replay.fetch("http://localhost/api/chat", post({ q: 1 }))).rejects.toThrow(/only 2 recorded replies/);
    expect(replay.misses).toHaveLength(1);
  });

  it("keeps a request every case makes apart per case, so cases replay in any order", async () => {
    let n = 0;
    const recorder = new Recorder(async () => new Response(`models ${++n}`));
    for (const id of ["a", "b", "c"]) {
      await recorder.forCase(id)("http://localhost/api/tags");
    }
    const player = new Player(recorder.toFile("s", "t"));
    expect(await (await player.forCase("c").fetch("http://localhost/api/tags")).text()).toBe("models 3");
    expect(await (await player.forCase("a").fetch("http://localhost/api/tags")).text()).toBe("models 1");
  });

  it("continues a case's occurrences across repeats", async () => {
    let n = 0;
    const recorder = new Recorder(async () => new Response(`reply ${++n}`));
    await recorder.forCase("a")("http://localhost/api/chat", post({}));
    await recorder.forCase("a")("http://localhost/api/chat", post({}));
    const player = new Player(recorder.toFile("s", "t"));
    expect(await (await player.forCase("a").fetch("http://localhost/api/chat", post({}))).text()).toBe("reply 1");
    expect(await (await player.forCase("a").fetch("http://localhost/api/chat", post({}))).text()).toBe("reply 2");
  });

  it("misses when the request changed, or the case was never recorded, and says to record", async () => {
    const recorder = new Recorder(async () => new Response("ok"));
    await recorder.forCase("a")("http://localhost/api/chat", post({ prompt: "old" }));
    const player = new Player(recorder.toFile("suite", "ollama/m"));
    const replay = player.forCase("a");
    await expect(replay.fetch("http://localhost/api/chat", post({ prompt: "new" }))).rejects.toThrow(ReplayMiss);
    expect(replay.misses[0]).toMatch(/request changed since the recording.*re-record with --record/);
    await expect(player.forCase("z").fetch("http://localhost/api/chat", post({ prompt: "old" }))).rejects.toThrow(/case "z" has no recorded replies; record it/);
  });

  it("replays the status and content type", async () => {
    const recorder = new Recorder(async () => new Response('{"error":"x"}', { status: 404, headers: { "content-type": "application/json" } }));
    await recorder.forCase("a")("http://localhost/api/chat", post({}));
    const reply = await new Player(recorder.toFile("s", "t")).forCase("a").fetch("http://localhost/api/chat", post({}));
    expect(reply.status).toBe(404);
    expect(reply.headers.get("content-type")).toBe("application/json");
  });

  it("merges a recording of some cases over an earlier one, replacing those cases whole", async () => {
    const first = new Recorder(async () => new Response("a"));
    for (const id of ["one", "two", "three"]) {
      await first.forCase(id)("http://localhost/api/tags");
      await first.forCase(id)(`http://localhost/${id}`);
    }
    const second = new Recorder(async () => new Response("b"));
    await second.forCase("two")("http://localhost/api/tags");
    const merged = second.toFile("s", "t", first.toFile("s", "t"));
    expect(Object.keys(merged.cases)).toEqual(["one", "three", "two"]);
    expect(merged.cases["one"]?.["GET /api/tags"]?.[0]?.body).toBe("a");
    expect(merged.cases["three"]?.["GET /three"]?.[0]?.body).toBe("a");
    expect(merged.cases["two"]).toEqual({ "GET /api/tags": [{ status: 200, contentType: "text/plain;charset=UTF-8", body: "b" }] });
  });

  it("says to re-record a recording in an older format, and rejects a file that is none", async () => {
    const dir = await mkdtemp(join(tmpdir(), "offline-evals-recording-"));
    try {
      await writeFile(join(dir, "old.json"), JSON.stringify({ format: 1, suite: "s", target: "t", replies: {} }));
      await writeFile(join(dir, "other.json"), JSON.stringify({ hello: "world" }));
      await expect(readRecording(join(dir, "old.json"))).rejects.toThrow(/recording format 1, this version reads 2; re-record with --record/);
      await expect(readRecording(join(dir, "other.json"))).rejects.toThrow(/not a recording file/);
      expect(await readRecording(join(dir, "missing.json"))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("hands the live caller the full uncompacted body", async () => {
    const stream = ['{"message":{"content":"a"},"done":false}', '{"message":{"content":"b"},"done":false}', '{"message":{"content":"c"},"done":false}', '{"done":true}'].join("\n");
    const recorder = new Recorder(async () => new Response(stream, { headers: { "content-type": "application/x-ndjson" } }));
    expect(await (await recorder.forCase("a")("http://localhost/api/chat", post({}))).text()).toBe(stream);
  });
});

describe("model lists", () => {
  it("keeps only the target model's entry in model-list replies", async () => {
    const lists: Record<string, unknown> = {
      "/api/tags": { models: [{ name: "gemma4:26b" }, { name: "private-finetune:7b" }] },
      "/api/ps": { models: [{ name: "gemma4:26b", model: "gemma4:26b", context_length: 8192 }, { name: "other:1b" }] },
      "/v1/models": { object: "list", data: [{ id: "gemma4:26b" }, { id: "secret-model" }] },
      "/api/v0/models": { data: [{ id: "gemma4:26b", state: "loaded", loaded_context_length: 8192 }, { id: "secret-model", state: "not-loaded" }] },
    };
    const recorder = new Recorder(async (input) => Response.json(lists[new URL(String(input)).pathname]), "gemma4:26b");
    for (const path of Object.keys(lists)) {
      await recorder.forCase("a")(`http://localhost:1234${path}`);
    }
    const file = recorder.toFile("s", "t");
    const text = JSON.stringify(file);
    expect(text).not.toMatch(/private-finetune|other:1b|secret-model/);
    const player = new Player(file).forCase("a");
    expect(await (await player.fetch("http://localhost:1234/api/v0/models")).json()).toEqual({ data: [{ id: "gemma4:26b", state: "loaded", loaded_context_length: 8192 }] });
    expect(await (await player.fetch("http://localhost:1234/v1/models")).json()).toEqual({ object: "list", data: [{ id: "gemma4:26b" }] });
  });

  it("matches an untagged Ollama name, and leaves other replies alone", () => {
    expect(trimModelList("GET /api/tags", JSON.stringify({ models: [{ name: "llama3.2:latest" }, { name: "x" }] }), "llama3.2")).toBe('{"models":[{"name":"llama3.2:latest"}]}');
    expect(trimModelList("POST /api/chat abc", '{"models":[1,2]}', "m")).toBe('{"models":[1,2]}');
    expect(trimModelList("GET /api/tags", "not json", "m")).toBe("not json");
  });

  it("hands the live caller the untrimmed list", async () => {
    const recorder = new Recorder(async () => Response.json({ data: [{ id: "a" }, { id: "b" }] }), "a");
    expect(await (await recorder.forCase("a")("http://localhost/v1/models")).json()).toEqual({ data: [{ id: "a" }, { id: "b" }] });
  });
});

describe("compactStream", () => {
  it("merges Ollama NDJSON content into one line and keeps the final message", () => {
    const lines = [
      { model: "m", message: { role: "assistant", content: "Hel" }, done: false },
      { model: "m", message: { role: "assistant", content: "lo " }, done: false },
      { model: "m", message: { role: "assistant", content: "world" }, done: false },
      { model: "m", message: { role: "assistant", content: "" }, done: true, done_reason: "stop" },
    ];
    const compact = compactStream("application/x-ndjson", lines.map((line) => JSON.stringify(line)).join("\n"));
    const out = compact
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(out).toEqual([{ model: "m", message: { role: "assistant", content: "Hello world" }, done: false }, lines[3]]);
  });

  it("merges SSE deltas into one event and keeps the finish chunk and [DONE]", () => {
    const chunk = (content: string, finish: string | null = null) => `data: ${JSON.stringify({ id: "1", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}`;
    const body = [chunk("Hel"), chunk("lo "), chunk("world"), chunk("", "stop"), "data: [DONE]"].join("\n\n") + "\n\n";
    const events = compactStream("text/event-stream; charset=utf-8", body).trim().split("\n\n");
    expect(events).toHaveLength(3);
    expect(JSON.parse(events[0]!.slice(6)).choices[0].delta.content).toBe("Hello world");
    expect(JSON.parse(events[1]!.slice(6)).choices[0].finish_reason).toBe("stop");
    expect(events[2]).toBe("data: [DONE]");
  });

  it("keeps reasoning separate from content", () => {
    const chunk = (delta: Record<string, string>) => `data: ${JSON.stringify({ choices: [{ delta }] })}`;
    const body = [chunk({ reasoning_content: "think " }), chunk({ reasoning_content: "more" }), chunk({ content: "answer" }), chunk({ content: "" }), "data: [DONE]"].join("\n\n");
    const first = JSON.parse(compactStream("text/event-stream", body).split("\n\n")[0]!.slice(6));
    expect(first.choices[0].delta).toEqual({ reasoning_content: "think more", content: "answer" });
  });

  it("keeps anything it does not recognize verbatim", () => {
    expect(compactStream("application/x-ndjson", "not json\nat all\nreally")).toBe("not json\nat all\nreally");
    expect(compactStream("application/json", '{"a":1}')).toBe('{"a":1}');
    expect(compactStream("text/event-stream", "event: ping\ndata: x\n\ndata: y\n\ndata: z\n\ndata: w")).toBe("event: ping\ndata: x\n\ndata: y\n\ndata: z\n\ndata: w");
  });
});
