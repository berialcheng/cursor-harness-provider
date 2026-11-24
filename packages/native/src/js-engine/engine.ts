// JS Engine: wraps cursor-protocol's createCursorNativeStream.
// Implements RustEngine interface by bridging AssistantMessageEventStream → nextEvent().

import { randomUUID } from "node:crypto";
import type { RustEngine, RustStream } from "../index.js";
import { createCursorNativeStream } from "../cursor-protocol/stream/native-core.js";

const AGENT = "https://agentn.us.api5.cursor.sh";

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
  const tools = (input.tools ?? []) as Array<Record<string, unknown>>;

  for (const msg of input.prompt as Array<Record<string, unknown>>) {
    if (msg.role === "system") {
      const content = typeof msg.content === "string" ? msg.content : "";
      if (content) systemPrompt = systemPrompt ? systemPrompt + "\n\n" + content : content;
      continue;
    }
    if (msg.role === "user") {
      const content = Array.isArray(msg.content)
        ? (msg.content as Array<Record<string, unknown>>).map(p => {
            if (p.type === "text") return { type: "text", text: p.text };
            if (p.type === "file") return { type: "image", data: p.data, mimeType: p.mediaType || p.mimeType };
            return { type: "text", text: JSON.stringify(p) };
          })
        : [{ type: "text", text: String(msg.content ?? "") }];
      messages.push({ role: "user", content, timestamp: Date.now() });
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
      messages.push({
        role: "assistant", content,
        api: "cursor-native", provider: "cursor", model: input.modelId,
        timestamp: Date.now(),
      });
      continue;
    }
    if (msg.role === "tool") {
      const parts = Array.isArray(msg.content) ? msg.content : [];
      for (const p of parts as Array<Record<string, unknown>>) {
        if (p.type === "tool-result" || p.type === "toolResult") {
          const output = p.output;
          let text = "";
          if (typeof output === "string") text = output;
          else if (output && typeof output === "object" && "value" in output) text = String(output.value);
          else if (output && typeof output === "object" && "type" in output && output.type === "text") text = String(output.value);
          messages.push({
            role: "toolResult",
            toolCallId: String(p.toolCallId || ""),
            toolName: String(p.toolName || ""),
            content: [{ type: "text", text }],
            isError: p.isError === true,
            timestamp: Date.now(),
          });
        }
      }
      continue;
    }
  }
  return { messages, systemPrompt, tools };
}

function resolveModelId(id: string): string { return id === "auto" ? "default" : id; }

// JsStream: wraps Pi's AssistantMessageEventStream as RustStream
class JsStream implements RustStream {
  private piStream: any;
  private iterator: AsyncIterator<any> | null = null;
  private events: string[] = [];
  private done = false;
  private resolve: ((v: string | null | undefined) => void) | null = null;
  private cancelFn: (() => void) | null = null;

  constructor(piStream: any, cancelFn: () => void) {
    this.piStream = piStream;
    this.cancelFn = cancelFn;
    this.startReading();
  }

  private async startReading() {
    try {
      this.iterator = this.piStream[Symbol.asyncIterator]();
      while (true) {
        const { value, done } = await this.iterator.next();
        if (done) break;
        if (!value) continue;

        // Pi events use underscores: text_start, text_delta, etc.
        // RustStream expects hyphens: text-start, text-delta, etc.
        const ev = value as Record<string, unknown>;
        const type = ev.type as string;

        let rustEvent: Record<string, unknown> | null = null;

        // Pi events use underscores: text_start, text_delta, etc.
        // RustStream expects hyphens: text-start, text-delta, etc.
        // cursor-protocol may emit multiple text/thinking blocks (e.g. text → thinking → text).
        // Pi's PiEventWriter.open() dedupes by kind+id, so each block needs a unique id.
        const idx = ev.contentIndex as number | undefined;
        const tId = idx === undefined ? "t" : "t" + idx;
        const rId = idx === undefined ? "r" : "r" + idx;

        if (type === "text_start") {
        } else if (type === "text_delta") {
          rustEvent = { type: "text-delta", id: tId, delta: ev.delta || "" };
        } else if (type === "text_end") {
          rustEvent = { type: "text-end", id: tId };
        } else if (type === "thinking_start") {
          rustEvent = { type: "reasoning-start", id: rId };
        } else if (type === "thinking_delta") {
          rustEvent = { type: "reasoning-delta", id: rId, delta: ev.delta || "" };
        } else if (type === "thinking_end") {
          rustEvent = { type: "reasoning-end", id: rId };
        } else if (type === "toolcall_start") {
          // Tool call started: don't emit yet, wait for toolcall_end
        } else if (type === "toolcall_delta") {
          // Accumulate tool input
        } else if (type === "toolcall_end") {
          const tc = (ev as any).toolCall || (ev as any).partial?.content?.findLast?.((c: any) => c.type === "toolCall");
          if (tc) {
            const id = String(tc.id || "");
            const name = String(tc.name || "");
            const args = JSON.stringify(tc.arguments || {});
            rustEvent = { type: "tool-input-start", id, toolName: name };
            this.push(JSON.stringify(rustEvent));
            rustEvent = { type: "tool-input-delta", id, delta: args };
            this.push(JSON.stringify(rustEvent));
            rustEvent = { type: "tool-input-end", id };
            this.push(JSON.stringify(rustEvent));
            rustEvent = { type: "tool-call", toolCallId: id, toolName: name, input: args, providerExecuted: false };
          }
        } else if (type === "done") {
          const reason = (ev as any).reason;
          const isTool = reason === "toolUse";
          rustEvent = {
            type: "finish",
            finishReason: { unified: isTool ? "tool-calls" : "stop", raw: isTool ? "toolUse" : "stop" },
            usage: { inputTokens: {}, outputTokens: {} },
            providerMetadata: { cursorNative: { runtime: "js", nativeVersion: "js-0.3.0" } },
          };
        } else if (type === "error") {
          const err = (ev as any).error;
          rustEvent = { type: "error", error: String(err?.errorMessage || err?.message || "unknown error") };
        }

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
  async start(request: string, accessToken: string): Promise<RustStream> {
    const input: StartInput = JSON.parse(request);
    const { messages, systemPrompt, tools } = toPiContext(input);
    const modelId = resolveModelId(input.modelId);

    const model = {
      id: modelId,
      api: "cursor-native",
      provider: "cursor",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };

    const streamFn = createCursorNativeStream({
      getAccessToken: async () => accessToken,
    });

    const piStream = streamFn(model, { messages, systemPrompt, tools }, {
      sessionId: input.scope,
      toolChoice: input.toolChoice === "none" ? "none" : "auto",
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
    });

    return new JsStream(piStream, () => {
      try { piStream.return?.(); } catch {}
    });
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
