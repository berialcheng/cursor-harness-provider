import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile, access } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { create, fromJson, toBinary } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { createNativeModel, SESSION_HEADER, WORKSPACE_HEADER, type AccessTokenProvider } from "../../packages/opencode/src/model.js";
import { createRustEngine, shutdownRustEngines, type RustEngine, type RustStream } from "@cursor-harness-provider/native";
import { FetchArgsSchema, McpArgsSchema, ReadArgsSchema, ShellArgsSchema, WriteArgsSchema } from "../reference/pi-cursor/src/proto/agent_pb.js";
import { frameConnectMessage } from "../reference/pi-cursor/src/client/bridge.js";
import {
  bounded, finishRustTurn, rustCursorServer, sendRustExec, sendRustText,
  type RustCursorRun,
} from "./fixtures/rust-cursor-server.js";

// No global auth/config, JS inference engine, or live Cursor endpoint is used here.
const TOKEN = "fixture-access-token-not-a-credential";
const owned: Array<() => Promise<unknown>> = [];
beforeEach(() => {
  vi.stubEnv("OPENCODE_CURSOR_AGENT_URL", "http://127.0.0.1:9");
  vi.stubEnv("OPENCODE_CURSOR_STREAM_IDLE_MAX_RETRIES", "0");
  vi.stubEnv("OPENCODE_CURSOR_H2_CONNECT_TIMEOUT_MS", "1000");
});
afterEach(async () => {
  shutdownRustEngines();
  const results = await Promise.allSettled(owned.splice(0).reverse().map(close => close()));
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const result of results) if (result.status === "rejected") throw result.reason;
});
async function fixture(options: Parameters<typeof rustCursorServer>[0] = {}) {
  const server = await rustCursorServer(options);
  owned.push(async () => { await server.close(); expect(server.errors).toEqual([]); });
  vi.stubEnv("OPENCODE_CURSOR_AGENT_URL", server.url);
  return server;
}
async function privateDirectory(prefix: string) {
  // setup.ts supplies a private, canonical cache root; never touch the user's cache.
  const root = process.env.OPENCODE_CURSOR_CACHE_DIR;
  if (!root) throw new Error("Tests require the isolated cache from setup.ts");
  const directory = await realpath(await mkdtemp(join(root, prefix)));
  owned.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const authHash = (token: string) => createHash("sha256").update("Bearer " + token).digest("hex");
const provider = (scope: string, token = TOKEN): AccessTokenProvider => Object.assign(async () => token, { scope });
function prompt(text: string, session: string = randomUUID(), workspace?: string): LanguageModelV3CallOptions {
  return { headers: { [SESSION_HEADER]: session, ...(workspace ? { [WORKSPACE_HEADER]: encodeURIComponent(workspace) } : {}) },
    prompt: [{ role: "user", content: [{ type: "text", text }] }] };
}
function model(engine = createRustEngine(), getAccessToken: AccessTokenProvider = provider("fixture-account")) {
  return createNativeModel({ engine, modelId: "auto", workspace: "/tmp/rust-runtime", getAccessToken });
}
function generate(native: LanguageModelV3, options: LanguageModelV3CallOptions) {
  return bounded(native.doGenerate(options), "Rust generation");
}
async function observe(native: LanguageModelV3, options: LanguageModelV3CallOptions) {
  const reader = (await bounded(native.doStream(options), "Rust stream start")).stream.getReader(), events: LanguageModelV3StreamPart[] = [];
  try {
    // A timeout is a test failure, NOT an acceptable native protocol error.
    const error = await bounded((async () => {
      try {
        for (let i = 0; i < 128; i++) {
          const result = await reader.read();
          if (result.done) return undefined;
          events.push(result.value);
        }
        throw new Error("Fixture exceeded bounded event count");
      } catch (error) { return error; }
    })(), "native event drain");
    return { events, error };
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
function userText(run: RustCursorRun) {
  const action = run.request.action?.action;
  return action?.case === "userMessageAction" ? action.value.userMessage?.text : undefined;
}
function replies(server: Awaited<ReturnType<typeof fixture>>) {
  return server.messages.flatMap(message => message.message.case === "execClientMessage" ? [message.message.value] : []);
}

describe("production runtime (JS engine + localhost HTTP/2)", () => {
  it("isolates account/model/workspace/session scopes on real requests, not just JS hashes", async () => {
    const server = await fixture({ onRun: ({ stream }) => { sendRustText(stream, "scope-ok"); finishRustTurn(stream); } });
    const engine = createRustEngine(), scopes: string[] = [];
    const a = { id: "account-a", token: "fixture-account-a-1" }, b = { id: "account-b", token: "fixture-account-b-1" };
    let selected = a;
    const getAccessToken = vi.fn(async () => { throw new Error("Must use the bound account, not the live account selector"); });
    const bindAccessToken = vi.fn(async () => {
      // Same semantics as plugin.ts: freeze account identity for this request.
      const account = selected;
      return Object.assign(async () => account.token, { scope: account.id });
    });
    const config = { engine, workspace: "/tmp/rust-runtime", getAccessToken, bindAccessToken, onSession: (scope: string) => scopes.push(scope) };
    const native = createNativeModel({ ...config, modelId: "auto" });
    const session = randomUUID(), base = prompt("scope probe", session);
    const run = async (m = native, options = base) => expect((await generate(m, options)).content).toEqual([{ type: "text", text: "scope-ok" }]);
    await run();
    a.token = "fixture-account-a-2"; // Refreshing a token must NOT switch account scope.
    // A real next turn includes the previous assistant. Resubmitting only the original
    // user message is a history rewind and must now rotate the upstream conversation.
    await run(native, { ...base, prompt: [...base.prompt,
      { role: "assistant", content: [{ type: "text", text: "scope-ok" }] },
      { role: "user", content: [{ type: "text", text: "scope probe after token refresh" }] },
    ] });
    selected = b;
    await run();
    await run(createNativeModel({ ...config, modelId: "fixture-other-model" }));
    const otherWorkspace = "/tmp/rust-runtime/other workspace";
    await run(native, prompt("workspace probe", session, otherWorkspace));
    await run(native, prompt("session probe", session + "-other"));
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(bindAccessToken).toHaveBeenCalledTimes(6);
    expect(server.runs).toHaveLength(6);
    const ids = server.runs.map(run => run.request.conversationId);
    expect(ids.every(id => typeof id === "string" && id.length > 0)).toBe(true);
    expect(ids[1]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(5);
    const expected = [
      [a.id, "auto", config.workspace, session], [a.id, "auto", config.workspace, session],
      [b.id, "auto", config.workspace, session], [b.id, "fixture-other-model", config.workspace, session],
      [b.id, "auto", otherWorkspace, session], [b.id, "auto", config.workspace, session + "-other"],
    ].map(([account, modelId, workspace, logicalSession]) => createHash("sha256").update(JSON.stringify(["opencode", account, modelId, workspace, "primary", logicalSession])).digest("hex"));
    expect(scopes).toEqual(expected);
    const piScope = createHash("sha256").update(JSON.stringify(["pi", a.id, "auto", config.workspace, session])).digest("hex");
    expect(scopes).not.toContain(piScope);
    expect(server.runs.map(run => run.authorizationHash)).toEqual([
      authHash("fixture-account-a-1"), authHash(a.token), ...Array(4).fill(authHash(b.token)),
    ]);
    expect(server.runs.map(run => run.request.requestedModel?.modelId)).toEqual(["default", "default", "default", "fixture-other-model", "default", "default"]);
    expect(server.runs.map(run => run.request.conversationState?.previousWorkspaceUris)).toEqual([
      ["file:///tmp/rust-runtime"], ["file:///tmp/rust-runtime"], ["file:///tmp/rust-runtime"],
      ["file:///tmp/rust-runtime"], ["file:///tmp/rust-runtime/other%20workspace"], ["file:///tmp/rust-runtime"],
    ]);
    expect(server.runs.every(run => run.path === "/agent.v1.AgentService/Run")).toBe(true);
    for (const secret of [a.token, b.token, a.id, b.id, session]) expect(JSON.stringify([scopes, ids]).includes(secret)).toBe(false);
  });

  it("keeps different scopes concurrently active in one real engine without cross-talk", async () => {
    const server = await fixture(), engine = createRustEngine(), cwd = process.cwd();
    const left = model(engine, provider("parallel-left", "fixture-left-token"));
    const right = model(engine, provider("parallel-right", "fixture-right-token"));
    const session = randomUUID();
    // Neither request can complete until BOTH Run RPCs are observed on the wire.
    const pending = Promise.all([
      generate(left, prompt("left", session, "/tmp/parallel-left")),
      generate(right, prompt("right", session, "/tmp/parallel-right")),
    ]);
    void pending.catch(() => {});
    await server.waitForRuns(2);
    expect(server.activeStreams).toBe(2);
    expect(new Set(server.runs.map(run => run.request.conversationId)).size).toBe(2);
    for (const run of server.runs) {
      const side = userText(run);
      expect(["left", "right"]).toContain(side);
      expect(run.authorizationHash).toBe(authHash("fixture-" + side + "-token"));
      expect(run.request.conversationState?.previousWorkspaceUris).toEqual(["file:///tmp/parallel-" + side]);
      sendRustText(run.stream, "reply-" + side); finishRustTurn(run.stream);
    }
    const results = await bounded(pending, "parallel generations");
    expect(results.map(result => result.content)).toEqual([[{ type: "text", text: "reply-left" }], [{ type: "text", text: "reply-right" }]]);
    expect(results.map(result => result.finishReason.unified)).toEqual(["stop", "stop"]);
    expect(process.cwd()).toBe(cwd);
  });

  it("aborts pending token acquisition without calling NativeEngine.start or opening a wire", async () => {
    const server = await fixture(), engine = createRustEngine(), start = vi.spyOn(engine, "start");
    const token = deferred<string>(), entered = deferred<AbortSignal | undefined>(), abort = new AbortController();
    const getAccessToken = vi.fn(({ signal }: { signal?: AbortSignal } = {}) => { entered.resolve(signal); return token.promise; });
    const native = model(engine, Object.assign(getAccessToken, { scope: "frozen-pending-account" }));
    const pending = native.doStream({ ...prompt("no wire"), abortSignal: abort.signal });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    try {
      const signal = await bounded(entered.promise, "token acquisition");
      expect(signal?.aborted).toBe(false);
      abort.abort();
      await bounded(rejected, "token abort rejection");
      expect(signal?.aborted).toBe(true);
      token.resolve(TOKEN); // Even a late credential resolution cannot start inference.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(getAccessToken).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();
      expect(server.runs).toHaveLength(0);
      expect(server.connections).toBe(0);
    } finally { abort.abort(); token.resolve(TOKEN); }
  });

});
