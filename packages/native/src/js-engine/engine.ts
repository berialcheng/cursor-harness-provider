// JS implementation of the RustEngine interface.
// Replaces the native .node module with pure JavaScript.
// Uses node:http2 + hand-written protobuf codec to talk to Cursor's API.

import { randomUUID } from "node:crypto";
import { tmpdir, platform } from "node:os";
import { fields, pb, pbStr, pbNum, pbBool, pbValue, encodeValue, frame, frames, failure, EMPTY, type Field } from "./codec.ts";
import { openH2, send, close, type OpenResult } from "./transport.ts";
import type { RustEngine, RustStream } from "../index.js";

const AGENT = "https://agentn.global.api5.cursor.sh";
const API = "https://api2.cursor.sh";
const VERSION_FALLBACK = "2026.09.23-86fc751";
const GOOS = platform();

// --- Types matching Rust's StartInput ---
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

// --- Model discovery types ---
interface RawModel {
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  supportsImages: boolean;
  metadataOnly?: boolean;
  parameterized?: { name: string; clientDisplayName?: string; serverModelName?: string; supportsImages?: boolean; supportsMaxMode?: boolean; supportsNonMaxMode?: boolean; contextTokenLimit?: number; variants: Array<{ parameters: Array<{ id: string; value: string }>; isMaxMode: boolean; isDefaultMaxConfig?: boolean; isDefaultNonMaxConfig?: boolean; displayName?: string }> };
}

// --- Blob store (in-memory, per request) ---
class BlobStore {
  private map = new Map<string, Buffer>();
  put(data: Buffer): Buffer { const id = Buffer.from(randomUUID().replace(/-/g, ""), "hex"); this.map.set(id.toString("hex"), data); return id; }
  get(key: string): Buffer | undefined { return this.map.get(key); }
}

// --- Build the AgentRunRequest protobuf ---
function buildRunRequest(input: StartInput): { first: Buffer; blobs: BlobStore } {
  const blobs = new BlobStore();
  const put = (b: Buffer): Buffer => blobs.put(b);
  const version = "js-0.3.0";

  // ConversationStateStructure: root_prompt_messages + turns
  const state = new pb();
  // root_prompt_messages_json (field 1)
  for (const msg of input.prompt) {
    const json = Buffer.from(JSON.stringify(msg), "utf8");
    state.bytes(1, put(json));
  }
  // turns (field 8) — a single turn with the last user message
  const lastUser = input.prompt.filter((m: any) => m.role === "user").pop();
  const userId = randomUUID();
  const userMsg = new pb().str(1, JSON.stringify(lastUser?.content ?? "")).str(2, userId).varint(4, 1).done();
  const turn = new pb().bytes(1, put(userMsg)).str(10, userId).done();
  state.bytes(8, put(turn));
  state.varint(10, 1); // mode: agent
  state.str(22, "cli"); // client_name

  // AgentRunRequest
  const req = new pb();
  req.bytes(1, state.done()); // conversation_state

  // action (field 2): UserMessageAction
  const action = new pb().str(1, JSON.stringify(lastUser?.content ?? "")).str(2, userId).varint(4, 1).done();
  req.bytes(2, action);

  // model_details (field 3)
  const modelDetails = new pb()
    .str(1, input.modelId)  // model_id
    .str(3, input.modelId)  // display_model_id
    .str(4, input.modelId)  // display_name
    .str(5, input.modelId)  // display_name_short
    .done();
  req.bytes(3, modelDetails);

  // requested_model (field 9)
  const params = new pb();
  for (const p of input.modelParameters ?? []) {
    params.bytes(3, new pb().str(1, p.id).str(2, p.value).done());
  }
  const requestedModel = new pb()
    .str(1, input.modelId)  // model_id
    .bool(2, !!input.maxMode)  // max_mode
    .done();
  // Add parameters to requested_model
  const rmWithParams = new pb()
    .str(1, input.modelId)
    .bool(2, !!input.maxMode);
  for (const p of input.modelParameters ?? []) {
    rmWithParams.bytes(3, new pb().str(1, p.id).str(2, p.value).done());
  }
  req.bytes(9, rmWithParams.done());

  // conversation_id (field 5)
  req.str(5, input.scope.slice(0, 36));

  return { first: req.done(), blobs };
}

// --- Decode server messages into events ---
function decodeServerMessage(data: Buffer): Event[] {
  const events: Event[] = [];
  for (const m of fields(data)) {
    switch (m.num) {
      case 1: { // interaction_update
        for (const u of fields(m.data)) {
          const uf = fields(u.data);
          switch (u.num) {
            case 1: { // text_delta
              const t = pbStr(uf, 1);
              if (t) events.push({ type: "text-delta", id: "t", delta: t });
              break;
            }
            case 4: { // thinking_delta
              const t = pbStr(uf, 1);
              if (t) events.push({ type: "reasoning-delta", id: "r", delta: t });
              break;
            }
            case 14: { // turn_ended
              events.push({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: {}, outputTokens: {} } });
              break;
            }
          }
        }
        break;
      }
      case 2: { // exec_server_message (tool calls)
        const execFields = fields(m.data);
        const mcpField = execFields.find(f => f.num === 11);
        if (mcpField) {
          // MCP tool call
          const mcpArgs = fields(mcpField.data);
          const name = pbStr(mcpArgs, 5) || pbStr(mcpArgs, 1);
          const toolCallId = pbStr(mcpArgs, 3) || randomUUID();
          // Parse args
          const argsMap: Record<string, unknown> = {};
          for (const f of mcpArgs.filter(f => f.num === 2)) {
            const entry = fields(f.data);
            const key = pbStr(entry, 1);
            const valueField = field(entry, 2);
            if (key && valueField) argsMap[key] = pbValue(fields(valueField.data));
          }
          events.push({ type: "tool-input-start", id: toolCallId, toolName: name });
          events.push({ type: "tool-input-delta", id: toolCallId, delta: JSON.stringify(argsMap) });
          events.push({ type: "tool-input-end", id: toolCallId });
          events.push({ type: "tool-call", toolCallId, toolName: name, input: JSON.stringify(argsMap), providerExecuted: false });
        }
        break;
      }
      case 3: { // conversation_checkpoint_update — ignore (stateless)
        break;
      }
      case 4: { // kv_server_message (blob get/set)
        const kv = fields(m.data);
        const id = pbNum(kv, 1);
        for (const k of kv) {
          if (k.num === 2) { // get_blob
            // We don't have blobs in stateless; reply empty
            // (the blob store is per-request, not persisted)
          }
        }
        break;
      }
      // Unknown cases (5, 7, etc.) — silently skip (matches caph42)
    }
  }
  return events;
}

function field(fs: Field[], num: number): Field | undefined { return fs.find(f => f.num === num); }

// --- Event type ---
interface Event {
  type: string;
  [key: string]: unknown;
}

// --- JS implementation of RustStream ---
class JsStream implements RustStream {
  private events: Event[] = [];
  private done = false;
  private resolve: ((v: string | null | undefined) => void) | null = null;
  private openResult: OpenResult | null = null;
  private blobs: BlobStore;
  private signal: AbortSignal | undefined;

  constructor(openResult: OpenResult, blobs: BlobStore, signal?: AbortSignal) {
    this.openResult = openResult;
    this.blobs = blobs;
    this.signal = signal;
    this.startReading();
  }

  private startReading() {
    const { stream } = this.openResult!;
    const eventQueue: Event[] = [];
    let finished = false;
    let sawToolCall = false;

    // Emit response-metadata first
    this.events.push({ type: "response-metadata", id: randomUUID(), modelId: "auto" });

    (async () => {
      try {
        for await (const f of frames(stream)) {
          if (f.end) {
            const fail = failure(200, f.data.toString("utf8"));
            if (fail.status < 200 || fail.status > 299) {
              this.push({ type: "error", error: fail.message });
            } else if (!finished) {
              const finishReason = sawToolCall ? "tool-calls" : "stop";
              const rawReason = sawToolCall ? "toolUse" : "stop";
              this.push({
                type: "finish",
                finishReason: { unified: finishReason, raw: rawReason },
                usage: { inputTokens: {}, outputTokens: {} },
                providerMetadata: { cursorNative: { runtime: "js", nativeVersion: "js-0.3.0" } },
              });
            }
            this.finish();
            return;
          }
          const decoded = decodeServerMessage(f.data);
          for (const e of decoded) {
            if (e.type === "tool-call") sawToolCall = true;
            if (e.type === "finish") finished = true;
            this.push(e);
          }
          if (finished) { this.finish(); return; }
        }
        // Stream ended without end-stream frame
        if (!finished) {
          const finishReason2 = sawToolCall ? "tool-calls" : "stop";
          const rawReason2 = sawToolCall ? "toolUse" : "stop";
          this.push({
            type: "finish",
            finishReason: { unified: finishReason2, raw: rawReason2 },
            usage: { inputTokens: {}, outputTokens: {} },
            providerMetadata: { cursorNative: { runtime: "js", nativeVersion: "js-0.3.0" } },
          });
        }
        this.finish();
      } catch (err) {
        const aborted = this.signal?.aborted || /cancelled/i.test(String((err as Error).message));
        this.push({ type: "error", error: aborted ? "Cursor request aborted" : String((err as Error).message) });
        this.finish();
      }
    })();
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
    if (this.openResult) close(this.openResult.session, this.openResult.stream);
    this.finish();
  }

  async setAccessToken(_token: string): Promise<void> { /* no-op for stateless */ }
}

// --- JS implementation of RustEngine ---
export class JsEngine implements RustEngine {
  async start(request: string, accessToken: string): Promise<RustStream> {
    const input: StartInput = JSON.parse(request);
    const { first, blobs } = buildRunRequest(input);
    const base = input.agentUrl || AGENT;
    const version = VERSION_FALLBACK;
    const signal = undefined; // The JS adapter manages cancellation via cancel()

    const result = await openH2(base, accessToken, version, first, signal, 15_000);
    if (result.status < 200 || result.status > 299) {
      close(result.session, result.stream);
      throw new Error(`Cursor HTTP ${result.status}`);
    }

    return new JsStream(result, blobs, signal);
  }

  async listModels(accessToken: string, url?: string): Promise<string> {
    // GetUsableModels (base list)
    const base = url || AGENT;
    const version = VERSION_FALLBACK;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "connect-protocol-version": "1",
      authorization: `Bearer ${accessToken}`,
      "x-cursor-client-version": version,
      "x-cursor-client-type": "cli",
      "x-ghost-mode": "true",
    };

    // Base list: GetUsableModels
    const baseRes = await fetch(base + "/agent.v1.AgentService/GetUsableModels", {
      method: "POST",
      headers,
      body: "{}",
      signal: AbortSignal.timeout(15_000),
    });
    if (!baseRes.ok) throw new Error(`GetUsableModels HTTP ${baseRes.status}`);
    const baseData = await baseRes.json();
    const baseModels: RawModel[] = (baseData.models ?? []).map((m: any) => ({
      id: m.id, name: m.name || m.id, reasoning: !!m.reasoning,
      contextWindow: m.contextWindow || 200000, maxTokens: m.maxTokens || 64000,
      supportsImages: false,
    }));

    // AvailableModels metadata (for image support + variants)
    let models = baseModels;
    try {
      const metaRes = await fetch(API + "/aiserver.v1.AiService/AvailableModels", {
        method: "POST",
        headers,
        body: JSON.stringify({ use_model_parameters: true, do_not_use_markdown: true }),
        signal: AbortSignal.timeout(15_000),
      });
      if (metaRes.ok) {
        const metaData = await metaRes.json();
        const metaModels: any[] = metaData.models ?? [];
        // Enrich base models with metadata
        for (const meta of metaModels) {
          const name = meta.name || meta.serverModelName;
          const match = models.find(m => m.id === name || m.id === meta.serverModelName || m.name === name);
          if (match) {
            match.supportsImages = meta.supportsImages === true;
            if (meta.supportsMaxMode !== undefined) match.parameterized = {
              name: meta.name,
              clientDisplayName: meta.clientDisplayName,
              serverModelName: meta.serverModelName,
              supportsImages: meta.supportsImages,
              supportsMaxMode: meta.supportsMaxMode,
              supportsNonMaxMode: meta.supportsNonMaxMode,
              contextTokenLimit: meta.contextTokenLimit,
              variants: (meta.variants ?? []).map((v: any) => ({
                parameters: v.parameters ?? [],
                isMaxMode: v.isMaxMode ?? false,
                isDefaultMaxConfig: v.isDefaultMaxConfig,
                isDefaultNonMaxConfig: v.isDefaultNonMaxConfig,
                displayName: v.displayName,
              })),
            };
          } else {
            // metadataOnly model (not in base list, but in metadata)
            models.push({
              id: name, name: meta.clientDisplayName || name, reasoning: false,
              contextWindow: meta.contextTokenLimit || 200000, maxTokens: 64000,
              supportsImages: meta.supportsImages === true,
              metadataOnly: true,
              parameterized: {
                name: meta.name,
                clientDisplayName: meta.clientDisplayName,
                serverModelName: meta.serverModelName,
                supportsImages: meta.supportsImages,
                supportsMaxMode: meta.supportsMaxMode,
                supportsNonMaxMode: meta.supportsNonMaxMode,
                contextTokenLimit: meta.contextTokenLimit,
                variants: (meta.variants ?? []).map((v: any) => ({
                  parameters: v.parameters ?? [],
                  isMaxMode: v.isMaxMode ?? false,
                  isDefaultMaxConfig: v.isDefaultMaxConfig,
                  isDefaultNonMaxConfig: v.isDefaultNonMaxConfig,
                  displayName: v.displayName,
                })),
              },
            });
          }
        }
      }
    } catch { /* metadata is best-effort */ }

    return JSON.stringify(models);
  }

  async getUsage(_accessToken: string): Promise<string> {
    return JSON.stringify({}); // TODO: implement if needed
  }

  resourceStats(): string {
    return JSON.stringify({ actors: 0, bytes: 0, limitBytes: 0, trackedBytes: 0, peakBytes: 0, exhaustions: 0 });
  }

  async maintainCache(_scope: string, _apply?: boolean): Promise<string> {
    return JSON.stringify({ scanned: 0, skipped: 0, expired: 0, applied: false, reclaimableBytes: 0, committedBytes: 0, limitBytes: 0, records: 0, limitRecords: 0, directoryEntries: 0, scanLimitEntries: 0 });
  }

  async remove(_scope: string): Promise<void> { /* no-op for stateless */ }
  shutdown(): void { /* no-op */ }
}

export const jsNativeVersion = (): string => "js-0.3.0";
