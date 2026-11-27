// JS Engine: wraps cursor-protocol's createCursorNativeStream.
// Implements RustEngine interface by bridging AssistantMessageEventStream → nextEvent().

import type { RustEngine, RustStream } from "../index.js";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { createCursorNativeStream } from "../cursor-protocol/stream/native-core.js";
import { destroyAllIdleBridges, activeBridges } from "../cursor-protocol/stream/bridge-session.js";
import { flushConversationJournals } from "../cursor-protocol/stream/run-journal.js";
import { discoverCursorCatalog } from "../cursor-protocol/stream/model-discovery.js";
import { augmentCursorModels } from "../cursor-protocol/models/parameterized.js";

// Agent endpoint is HTTP/2 only; model discovery uses cursor-protocol's
// callUnaryOverH2 (via discoverCursorCatalog), not fetch.

interface StartInput {
  scope: string; modelId: string; modelParameters?: Array<{ id: string; value: string }>;
  maxMode?: boolean; workspace: string; prompt: unknown[];
  tools?: unknown[]; toolChoice?: string; reasoning?: string;
  stateless?: boolean; agentUrl?: string;
}

// Convert StartInput.prompt (NativeTranscript) to Pi Context (messages + systemPrompt + tools)
function toPiContext(input: StartInput): { messages: any[]; systemPrompt: string; tools: any[] } {
  const messages: any[] = [];
  let systemPrompt = "";
  // Hosts pass tool declarations in their own shape: OpenCode/LanguageModelV3 uses
  // `inputSchema`, Pi uses `parameters`. Normalize to Pi's `parameters` so the
  // protocol layer's tool registry (and exec result routing) can find each tool.
  const tools = (input.tools ?? []).map((tool: unknown) => {
    const record = tool as Record<string, unknown> | undefined;
    return record?.type === "function" && record.inputSchema !== undefined && record.parameters === undefined
      ? { ...record, parameters: record.inputSchema }
      : tool;
  }) as Array<Record<string, unknown>>;

  const mapUserContent = (content: unknown) =>
    Array.isArray(content)
      ? (content as Array<Record<string, unknown>>).map(p =>
          p.type === "text" ? { type: "text", text: p.text }
          : p.type === "file" ? { type: "image", data: p.data, mimeType: p.mediaType || p.mimeType }
          : { type: "text", text: JSON.stringify(p) })
      : [{ type: "text", text: String(content ?? "") }];

  for (const msg of input.prompt as Array<Record<string, unknown>>) {
    if (msg.role === "system") {
      const content = typeof msg.content === "string" ? msg.content : "";
      if (content) systemPrompt = systemPrompt ? systemPrompt + "\n\n" + content : content;
      continue;
    }
    if (msg.role === "user") {
      messages.push({ role: "user", content: mapUserContent(msg.content), timestamp: Date.now() });
      continue;
    }
    if (msg.role === "assistant") {
      const parts = Array.isArray(msg.content) ? msg.content : [];
      const content = parts.map((p: Record<string, unknown>) => {
        if (p.type === "text") return { type: "text", text: p.text };
        if (p.type === "reasoning") return { type: "thinking", thinking: p.text };
        if (p.type === "tool-call" || p.type === "toolCall") {
          let args = p.input || p.arguments || {};
          if (typeof args === "string") { try { args = JSON.parse(args); } catch {} }
          return { type: "toolCall", id: String(p.toolCallId || p.id || ""), name: String(p.toolName || p.name || ""), arguments: args };
        }
        return null;
      }).filter(Boolean);
      messages.push({ role: "assistant", content, api: "cursor-native", provider: "cursor", model: input.modelId, timestamp: Date.now() });
      continue;
    }
    if (msg.role === "tool") {
      const parts = Array.isArray(msg.content) ? msg.content : [];
      for (const p of parts as Array<Record<string, unknown>>) {
        if (p.type !== "tool-result" && p.type !== "toolResult") continue;
        const output = p.output;
        const text = typeof output === "string" ? output
          : output && typeof output === "object" && "value" in output ? String(output.value)
          : "";
        messages.push({ role: "toolResult", toolCallId: String(p.toolCallId || ""), toolName: String(p.toolName || ""),
          content: [{ type: "text", text }], isError: p.isError === true, timestamp: Date.now() });
      }
    }
  }
  return { messages, systemPrompt, tools };
}

function resolveModelId(id: string): string { return id === "auto" ? "default" : id; }

/** Destroy all HTTP/2 bridges (active + idle) so the host process can exit. */
function destroyAllBridges(): void {
  try {
    for (const [, active] of activeBridges) { try { active.bridge.end(); } catch {} }
    activeBridges.clear();
    destroyAllIdleBridges();
  } catch { /* best effort during teardown */ }
}

// Pi event types (underscore) → RustStream event types (hyphen).
// cursor-protocol may emit multiple text/thinking blocks per response; each block
// gets a unique id derived from contentIndex so Pi's PiEventWriter.open() doesn't
// throw "Duplicate native content block ID".
const EVENT_MAP: Record<string, (ev: Record<string, unknown>, id: string) => Record<string, unknown> | null> = {
  text_start: (_ev, id) => ({ type: "text-start", id }),
  text_delta: (ev, id) => ({ type: "text-delta", id, delta: ev.delta || "" }),
  text_end: (_ev, id) => ({ type: "text-end", id }),
  thinking_start: (_ev, id) => ({ type: "reasoning-start", id }),
  thinking_delta: (ev, id) => ({ type: "reasoning-delta", id, delta: ev.delta || "" }),
  thinking_end: (_ev, id) => ({ type: "reasoning-end", id }),
};

// JsStream: wraps Pi's AssistantMessageEventStream as RustStream
class JsStream implements RustStream {
  private piStream: any;
  private iterator: AsyncIterator<any> | null = null;
  private events: string[] = [];
  private done = false;
  private resolve: ((v: string | null | undefined) => void) | null = null;
  private cancelFn: (() => void) | null = null;

  constructor(piStream: any, cancelFn: () => void, private readonly nativeVersion: string) {
    this.piStream = piStream;
    this.cancelFn = cancelFn;
    this.startReading();
  }

  private async startReading() {
    try {
      const iterator: AsyncIterator<any> = this.piStream[Symbol.asyncIterator]();
      this.iterator = iterator;
      while (true) {
        const { value, done } = await iterator.next();
        if (done) break;
        if (!value) continue;

        const ev = value as Record<string, unknown>;
        const type = ev.type as string;
        const idx = ev.contentIndex as number | undefined;
        const id = idx === undefined ? "t" : "t" + idx;
        const rid = idx === undefined ? "r" : "r" + idx;

        // Simple text/thinking events use the lookup table.
        // thinking_* events use the reasoning id (rN), text_* events use the text id (tN).
        const mapper = EVENT_MAP[type];
        if (mapper) { this.push(JSON.stringify(mapper(ev, type.startsWith("thinking") ? rid : id))); continue; }

        // Tool calls: emit input-start/delta/end + tool-call as a group.
        if (type === "toolcall_end") {
          const tc = (ev as any).toolCall || (ev as any).partial?.content?.findLast?.((c: any) => c.type === "toolCall");
          if (tc) {
            const tcId = String(tc.id || "");
            const name = String(tc.name || "");
            const args = JSON.stringify(tc.arguments || {});
            this.push(JSON.stringify({ type: "tool-input-start", id: tcId, toolName: name }));
            this.push(JSON.stringify({ type: "tool-input-delta", id: tcId, delta: args }));
            this.push(JSON.stringify({ type: "tool-input-end", id: tcId }));
            this.push(JSON.stringify({ type: "tool-call", toolCallId: tcId, toolName: name, input: args, providerExecuted: false }));
          }
          continue;
        }

        // Terminal events.
        if (type === "done") {
          const isTool = (ev as any).reason === "toolUse";
          this.push(JSON.stringify({
            type: "finish",
            finishReason: { unified: isTool ? "tool-calls" : "stop", raw: isTool ? "toolUse" : "stop" },
            usage: { inputTokens: {}, outputTokens: {} },
            providerMetadata: { cursorNative: { runtime: "js", nativeVersion: this.nativeVersion, cacheUsage: "unreported", billingUsage: "not-verified" } },
          }));
          continue;
        }
        if (type === "error") {
          const err = (ev as any).error;
          this.push(JSON.stringify({ type: "error", error: String(err?.errorMessage || err?.message || "unknown error") }));
          continue;
        }
        // toolcall_start / toolcall_delta / start: no RustStream equivalent, skip.
      }
    } catch (e) {
      this.push(JSON.stringify({ type: "error", error: String((e as Error).message) }));
    }
    this.finish();
  }

  private push(json: string) {
    if (this.done) return;
    if (this.resolve) { const r = this.resolve; this.resolve = null; r(json); return; }
    this.events.push(json);
  }

  private finish() {
    if (this.done) return;
    this.done = true;
    if (this.resolve) { const r = this.resolve; this.resolve = null; r(null); }
    // Clean up HTTP/2 bridges so the host process can exit. cursor-protocol parks
    // the bridge in an idle pool after stream done; parkIdleBridge may run after
    // the done event (on bridge stream close), so use setImmediate to let it
    // register first, then destroy both active and idle bridges.
    setImmediate(destroyAllBridges);
  }

  async nextEvent(): Promise<string | null | undefined> {
    if (this.events.length > 0) return this.events.shift()!;
    if (this.done) return null;
    return new Promise<string | null | undefined>(resolve => { this.resolve = resolve; });
  }

  cancel(): void {
    try { this.iterator?.return?.(); } catch {}
    this.cancelFn?.();
    this.finish();
  }

  async setAccessToken(_token: string): Promise<void> {}
}

export class JsEngine implements RustEngine {
  constructor(private readonly nativeVersion: string) {}
  async start(request: string, accessToken: string): Promise<RustStream> {
    const input: StartInput = JSON.parse(request);
    const { messages, systemPrompt, tools } = toPiContext(input);

    // Keep model.id as the original id (e.g. "auto") so cursor-protocol's
    // applyNativeCursorRouting can match it against rawRoutingByModelId. The
    // routing map sets body.cursor_model_id to the actual Cursor server id
    // (e.g. "default" for "auto"), so resolveRequestedModelId does not fall
    // back to concatenating model+effort into invalid ids like "default-none".
    const model = {
      id: input.modelId,
      api: "cursor-native",
      provider: "cursor",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } as unknown as Model<Api>;

    // Build a minimal rawRoutingByModelId for this model: route the empty-effort
    // (default) and any effort level to the resolved Cursor server id. This
    // covers the common case: model.id "auto" → cursor_model_id "default".
    const resolvedId = resolveModelId(input.modelId);
    const rawRoutingByModelId = new Map<string, Record<string, { modelId: string }>>([
      [input.modelId, { "": { modelId: resolvedId } }],
    ]);

    const streamFn = createCursorNativeStream({
      getAccessToken: async () => accessToken,
      getRawModelRoutingByModelId: () => rawRoutingByModelId,
    });

    // native-core treats the options bag as CursorNativeStreamOptions, which carries
    // cursor-protocol fields (sessionId/toolChoice/reasoning) beyond pi-ai's declared
    // SimpleStreamOptions surface.
    const options = {
      sessionId: input.scope,
      toolChoice: input.toolChoice === "none" ? "none" : "auto",
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
      ...(input.workspace ? { workspacePath: input.workspace } : {}),
    } as SimpleStreamOptions;
    const piStream = streamFn(model, { messages, systemPrompt, tools }, options) as unknown as {
      [Symbol.asyncIterator](): AsyncIterator<unknown>;
      return?: () => void;
    };

    return new JsStream(piStream, () => {
      try { piStream.return?.(); } catch {}
    }, this.nativeVersion);
  }

  async listModels(accessToken: string, _url?: string): Promise<string> {
    // Use cursor-protocol's HTTP/2 model discovery (the agent endpoint is HTTP/2 only,
    // so fetch/HTTP/1.1 fails). discoverCursorCatalog runs both GetUsableModels and
    // AvailableModels over HTTP/2 via callUnaryOverH2, then augmentCursorModels merges
    // the parameterized metadata and normalizes "default" → "auto" with requestedModelId.
    const catalog = await discoverCursorCatalog(accessToken);
    const models = augmentCursorModels(catalog.rawModels, catalog.parameterizedModels);
    return JSON.stringify(models);
  }

  async remove(_scope: string): Promise<void> { destroyAllBridges(); }
  shutdown(): void {
    destroyAllBridges();
    // Journal writes are debounced; a graceful engine shutdown must persist the
    // last commit or the next launch falls back to a full-history rebuild.
    flushConversationJournals();
  }
  resourceStats(): string { return JSON.stringify({ actors: 0, bytes: 0 }); }
  async maintainCache(_scope: string, _apply?: boolean): Promise<string> { return JSON.stringify({}); }
  async getUsage(_accessToken: string): Promise<string> { return JSON.stringify({}); }
}
