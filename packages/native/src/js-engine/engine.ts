// JS Engine that wraps minjie's pi-cursor implementation.
// Implements the RustEngine interface so Pi and OpenCode adapters don't change.
//
// Strategy: minjie's createCursorNativeStream returns a Pi AssistantMessageEventStream.
// We wrap it: start() converts StartInput → Pi context, calls the stream, and
// converts Pi events → Rust JSON event format that our adapters expect.

import { randomUUID } from "node:crypto";
import type { RustEngine, RustStream } from "../index.js";

import { createCursorNativeStream } from "../minjie/stream/native-core.js";

// Event format that our Pi adapter (runtime.ts) expects from RustStream.nextEvent():
// {"type":"response-metadata","id":"...","modelId":"..."}
// {"type":"text-start","id":"t"}
// {"type":"text-delta","id":"t","delta":"..."}
// {"type":"text-end","id":"t"}
// {"type":"reasoning-start","id":"r"}
// {"type":"reasoning-delta","id":"r","delta":"..."}
// {"type":"reasoning-end","id":"r"}
// {"type":"tool-input-start","id":"...","toolName":"..."}
// {"type":"tool-input-delta","id":"...","delta":"..."}
// {"type":"tool-input-end","id":"..."}
// {"type":"tool-call","toolCallId":"...","toolName":"...","input":"...","providerExecuted":false}
// {"type":"finish","finishReason":{"unified":"stop|tool-calls","raw":"stop|toolUse"},"usage":{...}}
// {"type":"error","error":"..."}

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
}

// Convert StartInput.prompt (our NativeTranscript format) to Pi Message[] format
// that minjie's contextToCursorChatCompletionRequest expects.
function toPiMessages(input: StartInput): { messages: unknown[]; systemPrompt: string; tools: unknown[] } {
  const messages: unknown[] = [];
  let systemPrompt = "";
  const tools = (input.tools ?? []) as Array<Record<string, unknown>>;

  for (const msg of input.prompt as Array<Record<string, unknown>>) {
    const role = msg.role;
    if (role === "system") {
      const content = typeof msg.content === "string" ? msg.content : "";
      if (content) systemPrompt = systemPrompt ? systemPrompt + "\n\n" + content : content;
      continue;
    }
    if (role === "user") {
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
    if (role === "assistant") {
      const parts = Array.isArray(msg.content) ? msg.content : [];
      const content = parts.map((p: Record<string, unknown>) => {
        if (p.type === "text") return { type: "text", text: p.text };
        if (p.type === "reasoning") return { type: "thinking", thinking: p.text };
        if (p.type === "tool-call" || p.type === "toolCall") {
          let args = p.input || p.arguments || {};
          if (typeof args === "string") { try { args = JSON.parse(args); } catch {} }
          return {
            type: "toolCall",
            id: String(p.toolCallId || p.id || ""),
            name: String(p.toolName || p.name || ""),
            arguments: args,
          };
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
    if (role === "tool") {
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

// Map modelId: "auto" → "default" (Cursor's actual ID)
function resolveModelId(id: string): string {
  if (id === "auto") return "default";
  return id;
}

class JsStream implements RustStream {
  private piStream: { result(): Promise<any>; [Symbol.asyncIterator](): AsyncIterator<any> } | null = null;
  private events: string[] = [];
  private done = false;
  private resolve: ((v: string | null | undefined) => void) | null = null;
  private iterator: AsyncIterator<any> | null = null;
  private cancelFn: (() => void) | null = null;

  constructor(piStream: any, cancelFn: () => void) {
    this.piStream = piStream;
    this.cancelFn = cancelFn;
    this.startReading();
  }

  private async startReading() {
    if (!this.piStream) return;
    this.events.push(JSON.stringify({ type: "response-metadata", id: randomUUID(), modelId: "auto" }));

    let textStarted = false, textEnded = false;
    let thinkingStarted = false, thinkingEnded = false;
    let sawToolCall = false;
    let lastTextDelta = "";
    let lastThinkingDelta = "";

    try {

      while (true) {
        const { value, done } = await this.iterator.next();
        if (done) break;
        if (!value) continue;

        const event = value as Record<string, unknown>;
        const type = event.type as string;

        // Pi uses underscores (text_start), our RustStream output uses hyphens (text-start)
        // Deduplicate start/end events: the bundled code may double-emit due to
        // two @earendil-works/pi-ai instances (esbuild bundle + jiti).
        if (type === "text_start") {
          if (textStarted) continue;
          textStarted = true;
          this.push(JSON.stringify({ type: "text-start", id: "t" }));
        } else if (type === "text_delta") {
          const d = event.delta as string || "";
          if (lastTextDelta === d && d.length < 50) continue; // skip short duplicate delta
          lastTextDelta = d;
          this.push(JSON.stringify({ type: "text-delta", id: "t", delta: d }));
        } else if (type === "text_end") {
          if (textEnded) continue;
          textEnded = true;
          this.push(JSON.stringify({ type: "text-end", id: "t" }));
        } else if (type === "thinking_start") {
          if (thinkingStarted) continue;
          thinkingStarted = true;
          this.push(JSON.stringify({ type: "reasoning-start", id: "r" }));
        } else if (type === "thinking_delta") {
          const d = event.delta as string || "";
          if (lastThinkingDelta === d && d.length < 50) continue;
          lastThinkingDelta = d;
          this.push(JSON.stringify({ type: "reasoning-delta", id: "r", delta: d }));
        } else if (type === "thinking_end") {
          if (thinkingEnded) continue;
          thinkingEnded = true;
          this.push(JSON.stringify({ type: "reasoning-end", id: "r" }));
        } else if (type === "toolcall_start") {
          sawToolCall = true;
          const partial = event.partial as Record<string, unknown> | undefined;
          if (partial) {
            const content = partial.content as Array<Record<string, unknown>> | undefined;
            const lastCall = content?.findLast?.((c) => c.type === "toolCall");
            if (lastCall) {
              this.push(JSON.stringify({ type: "tool-input-start", id: String(lastCall.id || ""), toolName: String(lastCall.name || "") }));
            }
          }
        } else if (type === "toolcall_delta") {
          this.push(JSON.stringify({ type: "tool-input-delta", id: "t", delta: event.delta || "" }));
        } else if (type === "toolcall_end") {
          const partial = event.partial as Record<string, unknown> | undefined;
          if (partial) {
            const content = partial.content as Array<Record<string, unknown>> | undefined;
            const lastCall = content?.findLast?.((c) => c.type === "toolCall");
            if (lastCall) {
              const tcId = String(lastCall.id || "");
              const tcName = String(lastCall.name || "");
              const args = lastCall.arguments || {};
              this.push(JSON.stringify({ type: "tool-input-end", id: tcId }));
              this.push(JSON.stringify({
                type: "tool-call", toolCallId: tcId, toolName: tcName,
                input: typeof args === "string" ? args : JSON.stringify(args),
                providerExecuted: false,
              }));
            }
          }
        } else if (type === "done") {
          const reason = event.reason as string;
          const isToolUse = reason === "toolUse" || sawToolCall;
          const message = event.message as Record<string, unknown> | undefined;
          const usage = message?.usage as Record<string, unknown> | undefined;
          this.push(JSON.stringify({
            type: "finish",
            finishReason: { unified: isToolUse ? "tool-calls" : "stop", raw: isToolUse ? "toolUse" : "stop" },
            usage: { inputTokens: {}, outputTokens: {} },
            providerMetadata: { cursorNative: { runtime: "js", nativeVersion: "js-0.3.0" } },
          }));
        } else if (type === "error") {
          const error = event.error as Record<string, unknown> | undefined;
          this.push(JSON.stringify({ type: "error", error: String(error?.errorMessage || error?.message || event.message || "unknown error") }));
        }
      }
    } catch (err) {
      this.push(JSON.stringify({ type: "error", error: String((err as Error).message) }));
    }

    this.finish();
  }

  private push(event: string) {
    if (this.done) return;
    this.events.push(event);
    if (this.resolve) { const r = this.resolve; this.resolve = null; r(event); }
  }

  private finish() {
    if (this.done) return;
    this.done = true;
    if (this.resolve) { const r = this.resolve; this.resolve = null; r(null); }
  }

  async nextEvent(): Promise<string | null | undefined> {
    if (this.events.length > 0) return this.events.shift();
    if (this.done) return null;
    return new Promise<string | null | undefined>(resolve => { this.resolve = resolve; });
  }

  cancel(): void {
    this.cancelFn?.();
    this.finish();
  }

  async setAccessToken(_token: string): Promise<void> {}
}

export class JsEngine implements RustEngine {
  private token: string | undefined;

  async start(request: string, accessToken: string): Promise<RustStream> {
    const input: StartInput = JSON.parse(request);
    this.token = accessToken;

    const createStream = createCursorNativeStream;
    const { messages, systemPrompt, tools } = toPiMessages(input);
    const modelId = resolveModelId(input.modelId);

    // Create a model object that minjie expects
    const model = {
      id: modelId,
      api: "cursor-native",
      provider: "cursor",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };

    // Create the stream
    const streamFn = createStream({
      getAccessToken: async () => accessToken,
    });

    // Call the stream function with model + context + options
    const piStream = streamFn(model, { messages, systemPrompt, tools }, {
      sessionId: input.scope,
      toolChoice: input.toolChoice === "none" ? "none" : "auto",
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
    });

    return new JsStream(piStream, () => {
      // Cancel: close the stream
      try { piStream.return?.(); } catch {}
    });
  }

  async listModels(accessToken: string, url?: string): Promise<string> {
    // Use minjie's model discovery
    try {
      const { getUsableModels } = await import("../minjie/stream/model-discovery.js");
      const models = await getUsableModels?.(accessToken, url);
      if (models) return JSON.stringify(models);
    } catch {}
    return JSON.stringify([]);
  }

  async remove(_scope: string): Promise<void> {}
  shutdown(): void {}
  resourceStats(): string { return JSON.stringify({ actors: 0, bytes: 0 }); }
  async maintainCache(_scope: string, _apply?: boolean): Promise<string> { return JSON.stringify({}); }
  async getUsage(_accessToken: string): Promise<string> { return JSON.stringify({}); }
}

export const jsNativeVersion = (): string => "js-0.3.0";
