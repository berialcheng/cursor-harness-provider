// JS Engine: wraps cursor-protocol's createCursorNativeStream.
// Implements RustEngine interface by bridging AssistantMessageEventStream → nextEvent().

import type { RustEngine, RustStream } from "../index.js";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { createCursorNativeStream } from "../cursor-protocol/stream/native-core.js";
import { randomUUID } from "node:crypto";
import { destroyAllIdleBridges, activeBridges } from "../cursor-protocol/stream/bridge-session.js";
import { deleteConversationJournal, flushConversationJournals } from "../cursor-protocol/stream/run-journal.js";
import { cleanupSessionState, conversationStates, deriveConversationKeyFromSessionId } from "../cursor-protocol/stream/session-state.js";
import {
  SCOPE_CACHE_LIMIT_BYTES,
  defaultScopeCacheDir,
  deleteScopeRecord,
  emptyScopeCacheReport,
  holdScopeRecord,
  releaseScopeRecord,
  scanScopeCache,
  writeScopeRecord,
  type ScopeRecordSummary,
} from "../cursor-protocol/stream/scope-journal.js";
import type { StoredConversation } from "../cursor-protocol/stream/types.js";
import { discoverCursorCatalog } from "../cursor-protocol/stream/model-discovery.js";
import { augmentCursorModels } from "../cursor-protocol/models/parameterized.js";

// Agent endpoint is HTTP/2 only; model discovery uses cursor-protocol's
// callUnaryOverH2 (via discoverCursorCatalog), not fetch.

interface StartInput {
  scope: string; modelId: string; modelParameters?: Array<{ id: string; value: string }>;
  maxMode?: boolean; workspace: string; prompt: unknown[];
  tools?: unknown[]; toolChoice?: string; reasoning?: string;
  stateless?: boolean; agentUrl?: string;
  /** Directory holding this scope's engine records; the Pi host passes <cache>/pi/rust-sessions-v1. */
  cacheDir?: string;
  /**
   * Per-effort routes for this model, keyed by the reasoning-effort value the
   * host sends (`""` default, `low`/`medium`/`high`/... as Cursor names them).
   * Hosts that own a catalog (OpenCode) pass the matching entry of
   * buildRawModelLookup's map here, so effort selection, parameterized models
   * and Max Mode reach the wire instead of degrading to the base model id.
   */
  modelRoutes?: Record<string, EngineModelRoute>;
}

/** One wire route, as cursor-protocol's applyNativeCursorRouting consumes it. */
export interface EngineModelRoute {
  modelId: string;
  parameters?: Array<{ id: string; value: string }>;
  requiresMaxMode?: boolean;
  requestedMaxMode?: boolean;
}

function isEngineRoute(value: unknown): value is EngineModelRoute {
  return !!value && typeof value === "object" && typeof (value as { modelId?: unknown }).modelId === "string" &&
    (value as { modelId: string }).modelId.length > 0;
}

function engineRouteParameters(value: unknown): Array<{ id: string; value: string }> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("engine model route parameters must be an array");
  const parameters: Array<{ id: string; value: string }> = [];
  for (const parameter of value) {
    if (!parameter || typeof parameter !== "object" ||
        typeof (parameter as { id?: unknown }).id !== "string" ||
        typeof (parameter as { value?: unknown }).value !== "string") {
      throw new Error("engine model route parameters must be {id, value} strings");
    }
    parameters.push({ id: (parameter as { id: string }).id, value: (parameter as { value: string }).value });
  }
  return parameters.length ? parameters : undefined;
}

/**
 * The rawRoutingByModelId entry for a start request: effort-keyed routes under
 * the request's model id.
 *
 * The historical one-line map ("this model routes to itself") was written for
 * `auto` → `default`, but it gave every model a `""` route, so
 * applyNativeCursorRouting resolved every effort to the base id and
 * resolveRequestedModelId never reassembled the effort suffix — OpenCode's
 * #high/#low variants and every parameterized or Max-Mode selection silently
 * ran at the server default. Host-resolved routes (Pi compat sends
 * modelId + modelParameters + maxMode) and host-catalog routes (OpenCode sends
 * modelRoutes) both take precedence; the self-route stays only as the
 * minimal fallback, and an explicit host route always wins over a catalog one.
 */
export function engineRoutingForModel(
  input: Pick<StartInput, "modelId" | "modelParameters" | "maxMode" | "modelRoutes">,
): Map<string, Record<string, EngineModelRoute>> {
  const resolvedId = resolveModelId(input.modelId);
  const routes: Record<string, EngineModelRoute> = {};
  if (input.modelRoutes !== undefined) {
    if (!input.modelRoutes || typeof input.modelRoutes !== "object" || Array.isArray(input.modelRoutes)) {
      throw new Error("engine modelRoutes must be an effort-keyed object");
    }
    for (const [effort, route] of Object.entries(input.modelRoutes)) {
      if (!isEngineRoute(route)) throw new Error("engine modelRoutes entries need a non-empty modelId string");
      const parameters = engineRouteParameters(route.parameters);
      if (route.requiresMaxMode !== undefined && typeof route.requiresMaxMode !== "boolean") {
        throw new Error("engine model route requiresMaxMode must be boolean");
      }
      if (route.requestedMaxMode !== undefined && typeof route.requestedMaxMode !== "boolean") {
        throw new Error("engine model route requestedMaxMode must be boolean");
      }
      routes[effort] = {
        modelId: route.modelId,
        ...(parameters ? { parameters } : {}),
        ...(route.requiresMaxMode === true ? { requiresMaxMode: true } : {}),
        ...(route.requestedMaxMode === true ? { requestedMaxMode: true } : {}),
      };
    }
  }
  // The host already resolved routing (Pi compat: catalog.route() upstream):
  // modelParameters and maxMode on the payload are authoritative for the
  // default effort and override any catalog "" entry.
  const parameters = engineRouteParameters(input.modelParameters);
  if (parameters || input.maxMode === true) {
    routes[""] = {
      modelId: resolvedId,
      ...(parameters ? { parameters } : {}),
      ...(input.maxMode === true ? { requiresMaxMode: true, requestedMaxMode: true } : {}),
    };
  }
  if (!routes[""]) routes[""] = { modelId: resolvedId };
  return new Map([[input.modelId, routes]]);
}

// Convert StartInput.prompt (NativeTranscript) to Pi Context (messages + systemPrompt + tools)
// Exported for P3 consistency probes that document the compat round-trip's information losses.
export function toPiContext(input: StartInput): { messages: any[]; systemPrompt: string; tools: any[] } {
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
        // Preserve content-part arrays: text stays text and image-data parts become
        // Pi image blocks instead of collapsing to "[object Object]". The remaining
        // compat losses (error-text → isError, original timestamps) stay documented by
        // the P3 probes until P3-1C removes this round-trip entirely.
        const contentParts = output && typeof output === "object" && !Array.isArray(output) &&
          (output as { type?: unknown }).type === "content" && Array.isArray((output as { value?: unknown }).value)
          ? (output as { value: unknown[] }).value : undefined;
        const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = contentParts
          ? contentParts.map(part => {
              const record = part as Record<string, unknown>;
              if (record && typeof record === "object" && record.type === "image-data" && typeof record.data === "string") {
                return { type: "image" as const, data: record.data,
                  mimeType: typeof record.mediaType === "string" ? record.mediaType : "image/png" };
              }
              return { type: "text" as const,
                text: record && typeof record === "object" && "text" in record ? String(record.text) : String(record ?? "") };
            })
          : [{ type: "text" as const, text: typeof output === "string" ? output
              : output && typeof output === "object" && "value" in output ? String((output as { value: unknown }).value)
              : "" }];
        messages.push({ role: "toolResult", toolCallId: String(p.toolCallId || ""), toolName: String(p.toolName || ""),
          content, isError: p.isError === true, timestamp: Date.now() });
      }
    }
  }
  return { messages, systemPrompt, tools };
}

function resolveModelId(id: string): string { return id === "auto" ? "default" : id; }

/**
 * Validate a host-supplied agent endpoint. Mirrors the hosts' own rules
 * (Pi's endpoint(), the same shape as assertSafeCursorBaseUrl): HTTPS, or
 * loopback HTTP for development fixtures; no credentials, query or fragment.
 * Returns undefined when absent so the shared env → Cursor CLI config →
 * default chain keeps resolving; throws on malformed values — a wrong endpoint
 * is a first-party contract violation, not a silent fallback case.
 */
export function resolveEngineAgentUrl(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") throw new Error("engine agentUrl must be a string");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid Cursor agent URL: ${value}`);
  }
  if (url.username || url.password) {
    throw new Error("Cursor agent URL must not include credentials");
  }
  const host = url.hostname.toLowerCase();
  const loopback =
    host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) {
    throw new Error(
      `Cursor agent URL must use HTTPS; HTTP is allowed only for loopback development endpoints (got ${url.protocol})`,
    );
  }
  if (url.search || url.hash) {
    throw new Error("Cursor agent URL must not include a query or fragment");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path === "/" ? "" : path}`;
}

/** Destroy all HTTP/2 bridges (active + idle) so the host process can exit. */
function destroyAllBridges(): void {
  try {
    for (const [, active] of activeBridges) { try { active.bridge.end(); } catch {} }
    activeBridges.clear();
    destroyAllIdleBridges();
  } catch { /* best effort during teardown */ }
}

/**
 * Destroy only bridges no tool continuation is waiting on. A bridge parked
 * mid-tool holds the upstream RPC open precisely so the host's tool result can
 * resume that exact wire; ending it here forced every chat-mode tool turn into
 * a full-history rebuild (bridge.died_mid_pause) and broke the parked-RPC
 * resume contract. Idle-pool entries have no pending work and still die so a
 * finished one-shot stream cannot hold the host process open.
 */
function destroySettledBridges(): void {
  try {
    for (const [key, active] of [...activeBridges]) {
      if (active.pendingExecs.length > 0) continue;
      try { active.bridge.end(); } catch {}
      activeBridges.delete(key);
    }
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

  constructor(
    piStream: any,
    cancelFn: () => void,
    private readonly nativeVersion: string,
    private readonly onSettled?: () => void,
  ) {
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
    // Persist the scope's engine record while the conversation state it sums is
    // still live; the reset/cache operations surface reads these records.
    try { this.onSettled?.(); } catch { /* best-effort record flush */ }
    // Clean up HTTP/2 bridges so the host process can exit. cursor-protocol parks
    // the bridge in an idle pool after stream done; parkIdleBridge may run after
    // the done event (on bridge stream close), so use setImmediate to let it
    // register first, then destroy settled bridges. A bridge parked mid-tool
    // holds the upstream RPC open for the host's tool result; ending it here
    // forced every chat-mode tool turn into a full-history rebuild.
    setImmediate(destroySettledBridges);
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
  /** In-flight engine streams per scope; a reset cancels these so late work cannot resurrect a discarded conversation. */
  private readonly streamsByScope = new Map<string, Set<JsStream>>();
  /** The record directory each started scope uses (input.cacheDir or the env-derived default). */
  private readonly scopeCacheDirs = new Map<string, string | undefined>();
  /** Latest known in-memory state footprint per scope, for resourceStats. */
  private readonly trackedBytesByScope = new Map<string, number>();
  private peakTrackedBytes = 0;

  constructor(private readonly nativeVersion: string) {}
  async start(request: string, accessToken: string): Promise<RustStream> {
    const input: StartInput = JSON.parse(request);
    const { messages, systemPrompt, tools } = toPiContext(input);

    // Keep model.id as the original id (e.g. "auto") so cursor-protocol's
    // applyNativeCursorRouting can match it against rawRoutingByModelId. Host
    // routes (modelParameters/maxMode/modelRoutes) decide the wire identity —
    // see engineRoutingForModel.
    const model = {
      id: input.modelId,
      api: "cursor-native",
      provider: "cursor",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } as unknown as Model<Api>;

    const rawRoutingByModelId = engineRoutingForModel(input);

    const streamFn = createCursorNativeStream({
      getAccessToken: async () => accessToken,
      getRawModelRoutingByModelId: () => rawRoutingByModelId,
      // Honor the endpoint the host bound auth/catalog to instead of dropping
      // it and falling back to env → CLI config → default.
      ...(input.agentUrl !== undefined ? { agentUrl: resolveEngineAgentUrl(input.agentUrl) } : {}),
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

    const cacheDir =
      typeof input.cacheDir === "string" && input.cacheDir.trim()
        ? input.cacheDir
        : defaultScopeCacheDir();
    this.scopeCacheDirs.set(input.scope, cacheDir);
    holdScopeRecord(this, input.scope);

    let engineStream: JsStream;
    engineStream = new JsStream(
      piStream,
      () => {
        try { piStream.return?.(); } catch {}
      },
      this.nativeVersion,
      () => {
        const live = this.streamsByScope.get(input.scope);
        if (live) {
          live.delete(engineStream);
          if (!live.size) this.streamsByScope.delete(input.scope);
        }
        this.persistScopeRecord(input.scope);
      },
    );
    let live = this.streamsByScope.get(input.scope);
    if (!live) {
      live = new Set();
      this.streamsByScope.set(input.scope, live);
    }
    live.add(engineStream);
    return engineStream;
  }

  /** A stream settled (finished or cancelled): persist the scope's engine record from live conversation state. */
  private persistScopeRecord(scope: string): void {
    const cacheDir = this.scopeCacheDirs.get(scope);
    if (!cacheDir) return;
    const stored = conversationStates.get(deriveConversationKeyFromSessionId(scope));
    let blobBytes = 0;
    if (stored) for (const blob of stored.blobStore.values()) blobBytes += blob.byteLength;
    this.trackedBytesByScope.set(scope, blobBytes);
    this.peakTrackedBytes = Math.max(this.peakTrackedBytes, this.currentTrackedBytes());
    const summary: ScopeRecordSummary = {
      ...(stored?.conversationId !== undefined ? { conversationId: stored.conversationId } : {}),
      sessionScoped: stored?.sessionScoped ?? true,
      hasCheckpoint: !!stored?.checkpoint,
      midPause: !!stored?.midPausePendingToolCalls?.length,
      blobCount: stored?.blobStore.size ?? 0,
      blobBytes,
    };
    writeScopeRecord(scope, cacheDir, summary);
  }

  private currentTrackedBytes(): number {
    let total = 0;
    for (const bytes of this.trackedBytesByScope.values()) total += bytes;
    return total;
  }

  async listModels(accessToken: string, url?: string): Promise<string> {
    // Use cursor-protocol's HTTP/2 model discovery (the agent endpoint is HTTP/2 only,
    // so fetch/HTTP/1.1 fails). discoverCursorCatalog runs both GetUsableModels and
    // AvailableModels over HTTP/2 via callUnaryOverH2, then augmentCursorModels merges
    // the parameterized metadata and normalizes "default" → "auto" with requestedModelId.
    // A host-supplied endpoint (Pi passes its bound one) steers GetUsableModels only;
    // AvailableModels is an aiserver.v1 RPC that stays on api2.
    const agentUrl = resolveEngineAgentUrl(url);
    const catalog = await discoverCursorCatalog(accessToken, agentUrl ? { url: agentUrl } : undefined);
    const models = augmentCursorModels(catalog.rawModels, catalog.parameterizedModels);
    return JSON.stringify(models);
  }

  async remove(scope: string): Promise<void> {
    // Cancel engine-side streams still in flight for this scope: the host
    // fenced the scope, and late work must not resurrect the discarded
    // conversation or re-commit its state after the discard below.
    for (const stream of [...(this.streamsByScope.get(scope) ?? [])]) {
      try { stream.cancel(); } catch { /* best effort during teardown */ }
    }
    this.streamsByScope.delete(scope);
    const cacheDir = this.scopeCacheDirs.get(scope);
    releaseScopeRecord(this, scope);
    this.scopeCacheDirs.delete(scope);
    this.trackedBytesByScope.delete(scope);
    const convKey = deriveConversationKeyFromSessionId(scope);
    // End the scope's bridges and drop its in-memory state plus both journals.
    cleanupSessionState(scope);
    deleteConversationJournal(convKey);
    deleteScopeRecord(scope, cacheDir);
    // Seed a rotated conversation for this scope. A fresh conversation's id is
    // deterministic per conversation key (cross-process restarts rely on that
    // to continue a conversation without a persisted journal), so deleting the
    // state alone would resume the discarded upstream conversation. A reset
    // must break that line: the next request under this scope names a new
    // upstream conversation and rebuilds history from the host transcript.
    const rotated: StoredConversation = {
      conversationId: randomUUID(),
      checkpoint: null,
      sessionScoped: true,
      sessionId: scope,
      blobStore: new Map(),
      lastAccessMs: Date.now(),
    };
    conversationStates.set(convKey, rotated);
  }
  shutdown(): void {
    // Cancel remaining streams first: each cancel flushes the scope's engine
    // record before the bridge pool and journals go down.
    for (const streams of [...this.streamsByScope.values()]) {
      for (const stream of [...streams]) {
        try { stream.cancel(); } catch { /* best effort during teardown */ }
      }
    }
    this.streamsByScope.clear();
    for (const scope of [...this.scopeCacheDirs.keys()]) releaseScopeRecord(this, scope);
    this.scopeCacheDirs.clear();
    this.trackedBytesByScope.clear();
    destroyAllBridges();
    // Journal writes are debounced; a graceful engine shutdown must persist the
    // last commit or the next launch falls back to a full-history rebuild.
    flushConversationJournals();
  }
  resourceStats(): string {
    const trackedBytes = this.currentTrackedBytes();
    this.peakTrackedBytes = Math.max(this.peakTrackedBytes, trackedBytes);
    return JSON.stringify({ trackedBytes, peakBytes: this.peakTrackedBytes, limitBytes: SCOPE_CACHE_LIMIT_BYTES });
  }
  async maintainCache(scope: string, apply?: boolean): Promise<string> {
    const cacheDir = this.scopeCacheDirs.get(scope) ?? defaultScopeCacheDir();
    if (!cacheDir) return JSON.stringify(emptyScopeCacheReport());
    return JSON.stringify(scanScopeCache(cacheDir, { apply: apply === true }));
  }
  async getUsage(_accessToken: string): Promise<string> { return JSON.stringify({}); }
}
