// JS Engine: pure JS implementation of RustEngine interface.
// Uses cursor-protocol h2-session + request-build + server-messages directly,
// bypassing native-core.ts (which depends on createAssistantMessageEventStream,
// unavailable through Pi's jiti alias).

import { randomUUID } from "node:crypto";
import type { RustEngine, RustStream } from "../index.js";
import { createInProcessBridge, type BridgeHandle } from "../cursor-protocol/client/h2-session.js";
import { createConnectFrameParser, frameConnectMessage, type SpawnBridgeOptions } from "../cursor-protocol/client/bridge.js";
import { makeHeartbeatBytes } from "../cursor-protocol/stream/bridge-session.js";
import { buildCursorRequest, buildMcpToolDefinitions, type CursorRequestPayload } from "../cursor-protocol/stream/request-build.js";
import { processServerMessage } from "../cursor-protocol/stream/server-messages.js";
import { parseMessages } from "../cursor-protocol/stream/message-parsing.js";
import { fromBinary } from "@bufbuild/protobuf";
import { AgentServerMessageSchema } from "../cursor-protocol/proto/agent_pb.js";

const AGENT = "https://agentn.us.api5.cursor.sh";

interface StartInput {
  scope: string; modelId: string; modelParameters?: Array<{ id: string; value: string }>;
  maxMode?: boolean; workspace: string; prompt: unknown[]; tools?: unknown[];
  toolChoice?: string; reasoning?: string; stateless?: boolean; agentUrl?: string;
}

interface Event { type: string; [key: string]: unknown; }

class JsStream implements RustStream {
  private events: string[] = [];
  private done = false;
  private resolve: ((v: string | null | undefined) => void) | null = null;
  private bridge: BridgeHandle;
  private blobStore: Map<string, Uint8Array>;
  private mcpTools: any[];

  constructor(bridge: BridgeHandle, payload: CursorRequestPayload) {
    this.bridge = bridge;
    this.blobStore = payload.blobStore as Map<string, Uint8Array>;
    this.mcpTools = payload.mcpTools ?? [];
    this.startReading(payload);
  }

  private startReading(payload: CursorRequestPayload) {
    this.push({ type: "response-metadata", id: randomUUID(), modelId: "auto" });
    let textStarted = false, textEnded = false;
    let thinkingStarted = false, thinkingEnded = false;
    let sawToolCall = false; let lastTextDelta = ""; let lastThinkingDelta = "";
    let finished = false;

    const onText = (text: string, isThinking: boolean) => {
      if (isThinking) {
        if (!thinkingStarted) { thinkingStarted = true; this.push({ type: "reasoning-start", id: "r" }); }
        else if (text === lastThinkingDelta && text.length < 50) return; // dedup
        lastThinkingDelta = text;
        this.push({ type: "reasoning-delta", id: "r", delta: text });
      } else {
        if (!textStarted) { textStarted = true; this.push({ type: "text-start", id: "t" }); }
        else if (text === lastTextDelta && text.length < 50) return; // dedup
        lastTextDelta = text;
        this.push({ type: "text-delta", id: "t", delta: text });
      }
    };
    const onMcpExec = (exec: any) => {
      sawToolCall = true;
      const id = exec.toolCallId || randomUUID();
      const name = exec.toolName || "";
      const args = exec.decodedArgs || "{}";
      this.push({ type: "tool-input-start", id, toolName: name });
      this.push({ type: "tool-input-delta", id, delta: args });
      this.push({ type: "tool-input-end", id });
      this.push({ type: "tool-call", toolCallId: id, toolName: name, input: args, providerExecuted: false });
      // Don't push finish here: Cursor sends turnEnded after toolUse.
      // The onMessage callback will detect turnEnded and push finish + bridge.end().
      // This keeps the bridge alive for Cursor to send turnEnded.
    };
    const state: any = { turnEndedUsage: null, runUsage: null };

    const parser = createConnectFrameParser(
      (bytes: Uint8Array) => {
        try {
          const msg = fromBinary(AgentServerMessageSchema, bytes as Buffer);
          processServerMessage(msg, this.blobStore, this.mcpTools,
            (data: Uint8Array) => this.bridge.write(data), state, onText, onMcpExec,
            undefined, undefined, undefined, undefined);
          if (state.turnEnded && !finished) {
            finished = true;
            if (textStarted && !textEnded) { textEnded = true; this.push({ type: "text-end", id: "t" }); }
            if (thinkingStarted && !thinkingEnded) { thinkingEnded = true; this.push({ type: "reasoning-end", id: "r" }); }
            this.push({ type: "finish", finishReason: { unified: sawToolCall ? "tool-calls" : "stop", raw: sawToolCall ? "toolUse" : "stop" },
              usage: { inputTokens: {}, outputTokens: {} }, providerMetadata: { cursorNative: { runtime: "js", nativeVersion: "js-0.3.0" } } });
            this.finish();
          }
        } catch {}
      },
      (bytes: Uint8Array) => {
        if (!finished) {
          finished = true;
          if (textStarted && !textEnded) { textEnded = true; this.push({ type: "text-end", id: "t" }); }
          if (thinkingStarted && !thinkingEnded) { thinkingEnded = true; this.push({ type: "reasoning-end", id: "r" }); }
          const isToolUse = sawToolCall;
          this.push({ type: "finish", finishReason: { unified: isToolUse ? "tool-calls" : "stop", raw: isToolUse ? "toolUse" : "stop" },
            usage: { inputTokens: {}, outputTokens: {} }, providerMetadata: { cursorNative: { runtime: "js", nativeVersion: "js-0.3.0" } } });
        }
        this.finish();
      },
    );

    this.bridge.onData((chunk: Buffer) => { parser(chunk); });
    this.bridge.onClose((code: number) => {
      if (!finished) {
        finished = true;
        if (textStarted && !textEnded) { textEnded = true; this.push({ type: "text-end", id: "t" }); }
        if (thinkingStarted && !thinkingEnded) { thinkingEnded = true; this.push({ type: "reasoning-end", id: "r" }); }
        if (code === 0) {
          this.push({ type: "finish", finishReason: { unified: sawToolCall ? "tool-calls" : "stop", raw: sawToolCall ? "toolUse" : "stop" },
            usage: { inputTokens: {}, outputTokens: {} }, providerMetadata: { cursorNative: { runtime: "js", nativeVersion: "js-0.3.0" } } });
        } else {
          this.push({ type: "error", error: `Cursor bridge closed (code ${code})` });
        }
      }
      this.finish();
    });
  }

  private push(event: Event) {
    if (this.done) return;
    const json = JSON.stringify(event);
    if (this.resolve) { const r = this.resolve; this.resolve = null; r(json); return; } this.events.push(json);
  }
  private finish(keepBridge = false) {
    if (this.done) return;
    this.done = true;
    if (!keepBridge) { try { this.bridge.end(); } catch {} }
    if (this.resolve) { const r = this.resolve; this.resolve = null; r(null); }
  }
  async nextEvent(): Promise<string | null | undefined> {
    if (this.events.length > 0) return this.events.shift()!;
    if (this.done) return null;
    return new Promise<string | null | undefined>(resolve => { this.resolve = resolve; });
  }
  cancel(): void { try { this.bridge.end(); } catch {} this.finish(); }
  async setAccessToken(_token: string): Promise<void> {}
}

function toOpenAIMessages(input: StartInput): any[] {
  const messages: any[] = [];
  for (const msg of input.prompt as Array<Record<string, unknown>>) {
    if (msg.role === "system") {
      const content = typeof msg.content === "string" ? msg.content : "";
      if (content) messages.push({ role: "system", content });
    } else if (msg.role === "user") {
      const content = Array.isArray(msg.content)
        ? (msg.content as Array<Record<string, unknown>>).map(p => {
            if (p.type === "text") return { type: "text", text: p.text };
            if (p.type === "file" || p.type === "image") return { type: "image_url", image_url: { url: `data:${p.mediaType || p.mimeType};base64,${p.data}` } };
            return { type: "text", text: JSON.stringify(p) };
          })
        : [{ type: "text", text: String(msg.content ?? "") }];
      messages.push({ role: "user", content });
    } else if (msg.role === "assistant") {
      const parts = Array.isArray(msg.content) ? msg.content : [];
      const content: any[] = [];
      const tool_calls: any[] = [];
      for (const p of parts as Array<Record<string, unknown>>) {
        if (p.type === "text" && p.text) content.push({ type: "text", text: p.text });
        else if (p.type === "reasoning" && p.text) content.push({ type: "text", text: p.text });
        else if (p.type === "tool-call" || p.type === "toolCall") {
          let args = p.input || p.arguments || {};
          if (typeof args === "string") { try { args = JSON.parse(args); } catch {} }
          tool_calls.push({ id: String(p.toolCallId || p.id || ""), type: "function", function: { name: String(p.toolName || p.name || ""), arguments: JSON.stringify(args) } });
        }
      }
      messages.push({ role: "assistant", content: content.length ? content : "", tool_calls: tool_calls.length ? tool_calls : undefined });
    } else if (msg.role === "tool") {
      const parts = Array.isArray(msg.content) ? msg.content : [];
      for (const p of parts as Array<Record<string, unknown>>) {
        if (p.type === "tool-result" || p.type === "toolResult") {
          const output = p.output;
          let text = "";
          if (typeof output === "string") text = output;
          else if (output && typeof output === "object" && "value" in output) text = String(output.value);
          else if (output && typeof output === "object" && "type" in output && output.type === "text") text = String(output.value);
          messages.push({ role: "tool", tool_call_id: String(p.toolCallId || ""), content: text, is_error: p.isError === true });
        }
      }
    }
  }
  return messages;
}

function resolveModelId(id: string): string { return id === "auto" ? "default" : id; }

export class JsEngine implements RustEngine {
  async start(request: string, accessToken: string): Promise<RustStream> {
    const input: StartInput = JSON.parse(request);
    const openaiMessages = toOpenAIMessages(input);
    const parsed = parseMessages(openaiMessages);
    const modelId = resolveModelId(input.modelId);
    const openaiTools = ((input.tools ?? []) as Array<Record<string, unknown>>).map(t => ({
      type: "function", function: { name: String(t.name || ""), description: String(t.description || ""), parameters: t.parameters || t.inputSchema || { type: "object" } },
    }));
    const mcpTools = openaiTools.length ? buildMcpToolDefinitions(openaiTools as any) : [];
    // Build requestTurns: if there's an inFlightTurn, add tool results back to it
    // (stripInFlightResults removes them, but stateless mode needs them in the prompt).
    let requestTurns = parsed.turns;
    if (parsed.inFlightTurn) {
      const turnWithResults = {
        ...parsed.inFlightTurn,
        steps: parsed.inFlightTurn.steps.map(step => {
          if (step.kind === "toolCall") {
            const result = parsed.toolResults.find(r => r.toolCallId === step.toolCallId);
            if (result) return { ...step, result: { content: result.content, images: result.images ?? [], isError: result.isError ?? false } };
          }
          return step;
        }),
      };
      requestTurns = [...parsed.turns, turnWithResults];
    }
    const payload = buildCursorRequest({
      modelId, systemPrompt: parsed.systemPrompt, userText: parsed.userText, turns: requestTurns,
      conversationId: input.scope.slice(0, 36) || randomUUID(), maxMode: !!input.maxMode,
      cursorModelParameters: (input.modelParameters ?? []).map(p => ({ id: p.id, value: p.value })),
      mcpTools, userImages: (parsed.userImages || []) as any,
    });

    const bridge = createInProcessBridge({
      url: input.agentUrl || AGENT, rpcPath: "/agent.v1.AgentService/Run", accessToken, persistent: false,
    } as SpawnBridgeOptions, () => {});

    const stream = new JsStream(bridge, payload);
    await new Promise<void>(resolve => setImmediate(resolve));
    bridge.write(frameConnectMessage(payload.requestBody));
    const hb = setInterval(() => { try { bridge.write(makeHeartbeatBytes()); } catch {} }, 5000);
    hb.unref?.();
    return stream;
  }

  async listModels(accessToken: string, url?: string): Promise<string> {
    const base = url || AGENT;
    const headers = { "content-type": "application/json", "connect-protocol-version": "1", authorization: `Bearer ${accessToken}`, "x-cursor-client-version": "2026.10.22-27dcf5f", "x-cursor-client-type": "cli", "x-ghost-mode": "true" };
    const res = await fetch(base + "/agent.v1.AgentService/GetUsableModels", { method: "POST", headers, body: "{}", signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const models = (data.models ?? []).map((m: any) => ({ id: String(m.id), name: String(m.name || m.id), reasoning: !!m.reasoning, contextWindow: Number(m.contextWindow) || 200000, maxTokens: Number(m.maxTokens) || 64000, supportsImages: false }));
    try {
      const meta = await fetch("https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels", { method: "POST", headers, body: JSON.stringify({ use_model_parameters: true, do_not_use_markdown: true }), signal: AbortSignal.timeout(15000) });
      if (meta.ok) { const md = await meta.json(); for (const m of (md.models ?? [])) { const name = String(m.name || m.serverModelName || ""); const match = models.find((x: any) => x.id === name || x.id === m.serverModelName || x.name === name); if (match) match.supportsImages = m.supportsImages === true; else models.push({ id: name, name: String(m.clientDisplayName || name), reasoning: false, contextWindow: Number(m.contextTokenLimit) || 200000, maxTokens: 64000, supportsImages: m.supportsImages === true, metadataOnly: true }); } }
    } catch {}
    return JSON.stringify(models);
  }
  async remove(_scope: string): Promise<void> {}
  shutdown(): void {}
  resourceStats(): string { return JSON.stringify({ actors: 0, bytes: 0 }); }
  async maintainCache(_scope: string, _apply?: boolean): Promise<string> { return JSON.stringify({}); }
  async getUsage(_accessToken: string): Promise<string> { return JSON.stringify({}); }
}
export const jsNativeVersion = (): string => "js-0.3.0";
