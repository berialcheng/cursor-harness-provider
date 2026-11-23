// JS implementation of the RustEngine interface.
// Replaces the native .node module with pure JavaScript.
// Uses node:http2 + hand-written protobuf codec to talk to Cursor's API.
// Protocol implementation adapted from caph42/pi-cursor-provider (MIT).

import { createHash, randomUUID } from "node:crypto";
import { tmpdir, platform } from "node:os";
import { fields, pb, pbStr, pbNum, pbValue, encodeValue, frame, frames, failure, EMPTY, type Field } from "./codec.ts";
import { openH2, send, close, type OpenResult } from "./transport.ts";
import type { RustEngine, RustStream } from "../index.js";

const AGENT = "https://agentn.us.api5.cursor.sh";
const API = "https://api2.cursor.sh";
const VERSION_FALLBACK = "2026.10.22-27dcf5f";
const GOOS = platform() === "win32" ? "windows" : platform();
const CALL = "CallDynamicTool";
const NAMESPACE = "pi";

interface StartInput {
  scope: string;
  modelId: string;
  modelParameters?: Array<{ id: string; value: string }>;
  maxMode?: boolean;
  workspace: string;
  prompt: unknown[];
  tools?: unknown[];
  toolChoice?: string;
  reasoning?: string;
  stateless?: boolean;
  agentUrl?: string;
  cacheDir?: string;
  idleTimeoutMs?: number;
  connectTimeoutMs?: number;
  maxRetries?: number;
}

interface RawModel {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  supportsImages: boolean;
  metadataOnly?: boolean;
  parameterized?: unknown;
}

// --- Blob store ---
type BlobStore = Map<string, Buffer>;

// --- Build AgentRunRequest protobuf (adapted from caph42 buildRun) ---
function buildRunRequest(input: StartInput): { first: Buffer; blobs: BlobStore } {
  const blobs: BlobStore = new Map();
  const put = (b: Buffer): Buffer => {
    const id = createHash("sha256").update(b).digest();
    blobs.set(id.toString("hex"), b);
    return id;
  };

  // Convert Pi transcript (input.prompt) to OpenAI-style JSON messages
  const msgs: Buffer[] = [];
  const systemParts: string[] = [];
  let lastUser = ".";

  for (const m of input.prompt as Array<Record<string, unknown>>) {
    if (m.role === "system" || m.role === "developer") {
      const content = typeof m.content === "string" ? m.content : "";
      if (content) systemParts.push(content);
      continue;
    }
    if (m.role === "user") {
      const parts = Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }];
      const content: Array<Record<string, unknown>> = [];
      let first = "";
      for (const p of parts as Array<Record<string, unknown>>) {
        if (p.type === "text" && p.text) {
          content.push({ type: "text", text: p.text });
          if (!first) first = String(p.text);
        } else if (p.type === "image" || p.type === "file") {
          const mt = p.mediaType || p.mimeType || "image/png";
          const data = typeof p.data === "string" ? p.data : "";
          if (data) content.push({ type: "image", mimeType: mt, image: { __type: "Uint8Array", hex: Buffer.from(data, "base64").toString("hex") } });
        }
      }
      if (first) lastUser = first;
      if (content.length) msgs.push(Buffer.from(JSON.stringify({ role: "user", content })));
      continue;
    }
    if (m.role === "assistant") {
      const content: Array<Record<string, unknown>> = [];
      const parts = Array.isArray(m.content) ? m.content : [];
      for (const p of parts as Array<Record<string, unknown>>) {
        if (p.type === "text" && p.text) content.push({ type: "text", text: p.text });
        else if (p.type === "reasoning" && p.text) content.push({ type: "reasoning", text: p.text });
        else if (p.type === "tool-call" || p.type === "toolCall") {
          const tcId = String(p.toolCallId || p.id || "");
          const tcName = String(p.toolName || p.name || "");
          const args = p.input || p.arguments || {};
          content.push({
            type: "tool-call",
            toolCallId: tcId,
            toolName: CALL,
            args: { namespace: NAMESPACE, toolName: tcName, arguments: typeof args === "string" ? JSON.parse(args) : args },
          });
        }
      }
      if (content.length) msgs.push(Buffer.from(JSON.stringify({ role: "assistant", content })));
      continue;
    }
    if (m.role === "tool") {
      const parts = Array.isArray(m.content) ? m.content : [];
      const results: Array<Record<string, unknown>> = [];
      for (const p of parts as Array<Record<string, unknown>>) {
        if (p.type === "tool-result" || p.type === "toolResult") {
          const tcId = String(p.toolCallId || "");
          const output = p.output;
          let text = "";
          if (typeof output === "string") text = output;
          else if (output && typeof output === "object" && "value" in output) text = String((output as Record<string, unknown>).value);
          else if (output && typeof output === "object" && "type" in output && (output as Record<string, unknown>).type === "text") text = String((output as Record<string, unknown>).value);
          results.push(result_entry(tcId, text, p.isError === true));
        }
      }
      if (results.length) msgs.push(Buffer.from(JSON.stringify({ role: "tool", content: results })));
      continue;
    }
  }

  // System prompt
  const sys = systemParts.filter(Boolean).join("\n\n");
  if (sys) msgs.unshift(Buffer.from(JSON.stringify({ role: "system", content: sys })));

  // Tool catalog (appended to system prompt)
  const tools = (input.tools ?? []) as Array<Record<string, unknown>>;
  if (tools.length) {
    let cat = "\n\n<dynamic_tool_catalog>\nThe MCP namespace \"pi\" has the tools below. They are reached only through `CallDynamicTool`, never as tools of their own.\n";
    for (const t of tools) {
      cat += `<call>CallDynamicTool({"namespace":"${NAMESPACE}","toolName":${JSON.stringify(String(t.name ?? ""))},"arguments":{...}})\n${String(t.description ?? "")}\n</call>\n`;
    }
    cat += "</dynamic_tool_catalog>";
    if (msgs.length > 0 && msgs[0].toString("utf8").includes('"role":"system"')) {
      const sys0 = JSON.parse(msgs[0].toString("utf8"));
      sys0.content += cat;
      msgs[0] = Buffer.from(JSON.stringify(sys0));
    } else {
      msgs.unshift(Buffer.from(JSON.stringify({ role: "system", content: cat.trim() })));
    }
  }

  // ConversationStateStructure
  const state = new pb();
  for (const m of msgs) state.bytes(1, put(m));
  const mid = randomUUID();
  const user = new pb().str(1, lastUser).str(2, mid).varint(4, 1).done();
  const turn = new pb().bytes(1, put(user)).str(10, mid).done();
  state.bytes(8, put(turn)).varint(10, 1).str(22, "cli");

  // Tool definitions (MCP)
  const mcp = new pb();
  const rc = new pb().bytes(4, new pb().str(1, GOOS).str(2, tmpdir()).str(10, "UTC").done());
  for (const t of tools) {
    const def = new pb()
      .str(1, String(t.name ?? ""))
      .str(2, String(t.description ?? ""))
      .bytes(3, encodeValue(t.parameters ?? { type: "object" }))
      .str(4, NAMESPACE)
      .str(5, String(t.name ?? ""))
      .str(6, JSON.stringify(t.parameters ?? { type: "object" }));
    rc.bytes(7, def.done());
    mcp.bytes(1, def.done());
  }

  // Action: resume_action with RequestContext
  const action = new pb().bytes(2, rc.done());

  // ModelDetails
  const details = new pb().str(1, input.modelId).str(3, input.modelId).str(4, input.modelId);
  if (input.maxMode) details.varint(7, 1);

  // RequestedModel
  const requested = new pb().str(1, input.modelId);
  if (input.maxMode) requested.varint(2, 1);
  for (const p of input.modelParameters ?? []) {
    requested.bytes(3, new pb().str(1, p.id).str(2, p.value).done());
  }

  // AgentRunRequest
  const rr = new pb()
    .bytes(1, state.done())
    .bytes(2, action.done())
    .bytes(3, details.done())
    .bytes(4, mcp.done())
    .str(5, input.scope.slice(0, 36) || randomUUID())
    .bytes(9, requested.done())
    .varint(19, 1); // inline images

  return { first: new pb().bytes(1, rr.done()).done(), blobs };
}

function result_entry(id: string, text: string, isError: boolean): Record<string, unknown> {
  return { toolCallId: id, output: { type: "text", value: text }, isError };
}

// --- Decode server messages ---
function decodeServerMessage(data: Buffer, blobs: BlobStore, openResult: OpenResult): Event[] {
  const events: Event[] = [];
  for (const m of fields(data)) {
    switch (m.num) {
      case 1: { // interaction_update
        for (const u of fields(m.data)) {
          const uf = fields(u.data);
          switch (u.num) {
            case 1: { const t = pbStr(uf, 1); if (t) events.push({ type: "text-delta", id: "t", delta: t }); break; }
            case 4: { const t = pbStr(uf, 1); if (t) events.push({ type: "reasoning-delta", id: "r", delta: t }); break; }
            case 14: { // turn_ended
              events.push({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: {}, outputTokens: {} }, providerMetadata: { cursorNative: { runtime: "js", nativeVersion: "js-0.3.0" } } });
              break;
            }
          }
        }
        break;
      }
      case 2: { // exec_server_message (tool calls)
        const execFields = fields(m.data);
        // Find McpArgs (field 11)
        const mcpField = execFields.find(f => f.num === 11);
        if (mcpField) {
          const mcpArgs = fields(mcpField.data);
          const name = pbStr(mcpArgs, 5) || pbStr(mcpArgs, 1);
          const toolCallId = pbStr(mcpArgs, 3) || randomUUID();
          // Parse args map (field 2: map<string, bytes>)
          const argsMap: Record<string, unknown> = {};
          for (const f of mcpArgs.filter(f => f.num === 2)) {
            const entry = fields(f.data);
            const key = pbStr(entry, 1);
            const valueField = entry.find(e => e.num === 2);
            if (key && valueField) {
              try { argsMap[key] = pbValue(fields(valueField.data)); }
              catch { argsMap[key] = valueField.data.toString("utf8"); }
            }
          }
          events.push({ type: "tool-input-start", id: toolCallId, toolName: name });
          events.push({ type: "tool-input-delta", id: toolCallId, delta: JSON.stringify(argsMap) });
          events.push({ type: "tool-input-end", id: toolCallId });
          events.push({ type: "tool-call", toolCallId, toolName: name, input: JSON.stringify(argsMap), providerExecuted: false });
        }
        break;
      }
      case 3: break; // conversation_checkpoint_update — ignore (stateless)
      case 4: { // kv_server_message (blob get/set)
        const kv = fields(m.data);
        const id = pbNum(kv, 1);
        for (const k of kv) {
          if (k.num === 2) { // get_blob
            const wantHex = fields(k.data).find(f => f.num === 1)?.data.toString("hex") ?? "";
            const blob = blobs.get(wantHex);
            const res = blob
              ? new pb().bytes(1, blob).done()
              : new pb().bytes(2, new pb().str(1, "blob not found").done()).done();
            send(openResult.stream, new pb().bytes(3, new pb().varint(1, id).bytes(2, res).done()).done());
          } else if (k.num === 3) { // set_blob
            send(openResult.stream, new pb().bytes(3, new pb().varint(1, id).bytes(3, EMPTY).done()).done());
          }
        }
        break;
      }
      // Unknown cases (5, 7, etc.) — silently skip
    }
  }
  return events;
}

interface Event { type: string; [key: string]: unknown; }

// --- JsStream ---
class JsStream implements RustStream {
  private events: Event[] = [];
  private done = false;
  private resolve: ((v: string | null | undefined) => void) | null = null;
  private openResult: OpenResult;
  private blobs: BlobStore;
  private sawToolCall = false;

  constructor(openResult: OpenResult, blobs: BlobStore) {
    this.openResult = openResult;
    this.blobs = blobs;
    this.startReading();
  }

  private startReading() {
    const { stream } = this.openResult;
    let finished = false;

    this.events.push({ type: "response-metadata", id: randomUUID(), modelId: "auto" });

    (async () => {
      try {
        for await (const f of frames(stream)) {
          if (f.end) {
            const fail = failure(200, f.data.toString("utf8"));
            if (fail.status < 200 || fail.status > 299) {
              this.push({ type: "error", error: fail.message });
            } else if (!finished) {
              this.emitFinish();
            }
            this.finish();
            return;
          }
          const decoded = decodeServerMessage(f.data, this.blobs, this.openResult);
          for (const e of decoded) {
            if (e.type === "tool-call") this.sawToolCall = true;
            if (e.type === "finish") finished = true;
            this.push(e);
          }
          if (finished) { this.finish(); return; }
        }
        if (!finished) this.emitFinish();
        this.finish();
      } catch (err) {
        this.push({ type: "error", error: String((err as Error).message) });
        this.finish();
      }
    })();
  }

  private emitFinish() {
    const unified = this.sawToolCall ? "tool-calls" : "stop";
    const raw = this.sawToolCall ? "toolUse" : "stop";
    this.push({
      type: "finish",
      finishReason: { unified, raw },
      usage: { inputTokens: {}, outputTokens: {} },
      providerMetadata: { cursorNative: { runtime: "js", nativeVersion: "js-0.3.0" } },
    });
  }

  private push(event: Event) {
    if (this.done) return;
    this.events.push(event);
    if (this.resolve) { const r = this.resolve; this.resolve = null; r(JSON.stringify(event)); }
  }

  private finish() {
    if (this.done) return;
    this.done = true;
    if (this.resolve) { const r = this.resolve; this.resolve = null; r(null); }
  }

  async nextEvent(): Promise<string | null | undefined> {
    if (this.events.length > 0) return JSON.stringify(this.events.shift());
    if (this.done) return null;
    return new Promise<string | null | undefined>(resolve => { this.resolve = resolve; });
  }

  cancel(): void {
    close(this.openResult.session, this.openResult.stream);
    this.finish();
  }

  async setAccessToken(_token: string): Promise<void> {}
}

// --- JsEngine ---
export class JsEngine implements RustEngine {
  async start(request: string, accessToken: string): Promise<RustStream> {
    const input: StartInput = JSON.parse(request);
    const { first, blobs } = buildRunRequest(input);
    const base = input.agentUrl || AGENT;
    const version = VERSION_FALLBACK;

    const result = await openH2(base, accessToken, version, first, undefined, 15_000);
    if (result.status < 200 || result.status > 299) {
      close(result.session, result.stream);
      throw new Error(`Cursor HTTP ${result.status}`);
    }
    return new JsStream(result, blobs);
  }

  async listModels(accessToken: string, url?: string): Promise<string> {
    const base = url || AGENT;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "connect-protocol-version": "1",
      authorization: `Bearer ${accessToken}`,
      "x-cursor-client-version": VERSION_FALLBACK,
      "x-cursor-client-type": "cli",
      "x-ghost-mode": "true",
    };

    const baseRes = await fetch(base + "/agent.v1.AgentService/GetUsableModels", {
      method: "POST", headers, body: "{}", signal: AbortSignal.timeout(15_000),
    });
    if (!baseRes.ok) throw new Error(`GetUsableModels HTTP ${baseRes.status}`);
    const baseData = await baseRes.json();
    const baseModels: RawModel[] = (baseData.models ?? []).map((m: Record<string, unknown>) => ({
      id: String(m.id), name: String(m.name || m.id), reasoning: !!m.reasoning,
      contextWindow: Number(m.contextWindow) || 200000, maxTokens: Number(m.maxTokens) || 64000,
      supportsImages: false,
    }));

    // AvailableModels metadata (best-effort)
    try {
      const metaRes = await fetch(API + "/aiserver.v1.AiService/AvailableModels", {
        method: "POST", headers,
        body: JSON.stringify({ use_model_parameters: true, do_not_use_markdown: true }),
        signal: AbortSignal.timeout(15_000),
      });
      if (metaRes.ok) {
        const metaData = await metaRes.json();
        for (const meta of (metaData.models ?? []) as Array<Record<string, unknown>>) {
          const name = String(meta.name || meta.serverModelName || "");
          const match = baseModels.find(m => m.id === name || m.id === meta.serverModelName || m.name === name);
          if (match) match.supportsImages = meta.supportsImages === true;
          else baseModels.push({
            id: name, name: String(meta.clientDisplayName || name), reasoning: false,
            contextWindow: Number(meta.contextTokenLimit) || 200000, maxTokens: 64000,
            supportsImages: meta.supportsImages === true, metadataOnly: true,
          });
        }
      }
    } catch { /* best-effort */ }

    return JSON.stringify(baseModels);
  }

  async getUsage(_accessToken: string): Promise<string> { return JSON.stringify({}); }
  resourceStats(): string { return JSON.stringify({ actors: 0, bytes: 0, limitBytes: 0, trackedBytes: 0, peakBytes: 0, exhaustions: 0 }); }
  async maintainCache(_scope: string, _apply?: boolean): Promise<string> {
    return JSON.stringify({ scanned: 0, skipped: 0, expired: 0, applied: false, reclaimableBytes: 0, committedBytes: 0, limitBytes: 0, records: 0, limitRecords: 0, directoryEntries: 0, scanLimitEntries: 0 });
  }
  async remove(_scope: string): Promise<void> {}
  shutdown(): void {}
}

export const jsNativeVersion = (): string => "js-0.3.0";
