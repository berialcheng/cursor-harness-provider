// P3 probes: document every semantic difference between the two dedup pipelines
// and every piece of information the compat round-trip loses.
//
// P3-2B: native processModels vs pi CursorCatalog.dedupDefinitions
// P3-1:  compat path (toNativeTranscript → toPiContext) information losses
//
// These are the SPECIFICATION for the eventual P3-2A and P3-1C unifications.
// Every assertion below is a fact about the current system, not a desired state.
// When the unification happens, update these to assert the unified behavior.
import { describe, expect, it } from "vitest";
import { processModels } from "../../packages/native/src/cursor-protocol/models/processing.js";
import { CursorCatalog } from "../../packages/pi/src/models.js";
import { toPiContext } from "../../packages/native/src/js-engine/engine.js";
import type { CursorModel } from "@cursor-harness-provider/native";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

/** Chat-only view of the SDK's model-config union: every catalog fixture row is a chat model. */
type ChatModelRow = Extract<ProviderModelConfig, { type?: "chat" }>;

const fixtureRows: CursorModel[] = [
  { id: "family-low", name: "Family low", reasoning: true, contextWindow: 200_000, maxTokens: 64_000 },
  { id: "family-medium", name: "Family medium", reasoning: true, contextWindow: 200_000, maxTokens: 64_000 },
  { id: "family-high", name: "Family high", reasoning: true, contextWindow: 200_000, maxTokens: 64_000 },
  { id: "family-max", name: "Family max", reasoning: true, contextWindow: 200_000, maxTokens: 64_000, requestedMaxMode: true },
  { id: "other-none", name: "Other none", reasoning: true, contextWindow: 100_000, maxTokens: 32_000 },
  { id: "plain", name: "Plain", reasoning: false, contextWindow: 200_000, maxTokens: 64_000 },
];

describe("P3-2B: dedup differences between native processModels and pi CursorCatalog", () => {
  const native = processModels(fixtureRows);
  const pi = new CursorCatalog();
  const piDefs = pi.apply(JSON.stringify(fixtureRows), "probe");

  it("both agree on the non-max-mode group count", () => {
    const nativeGroups = new Set(native.filter(m => !m.id.includes("max")).map(m => m.id));
    const piGroups = new Set(piDefs.map(m => m.id).filter(id => id !== "auto" && !id.includes("mm")));

    // Both should have: family, other, plain (3 non-max groups)
    expect([...nativeGroups].sort()).toEqual(["family", "other", "plain"]);
    expect([...piGroups].sort()).toEqual(["family", "other", "plain"]);
  });

  it("DISAGREES on max-mode: native makes it a standalone group, pi merges it into family", () => {
    // Native's max-base restoration heuristic: family-max (with
    // requestedMaxMode: true) becomes its OWN ProcessedModel, not an effort
    // variant of family. Pi collapses it into the family group as thinking
    // level "max" (the -mm rename only fires for separate groups).
    const nativeFamilyMax = native.find(m => m.id === "family-max");
    expect(nativeFamilyMax).toBeDefined();
    expect(nativeFamilyMax?.supportsEffort).toBe(false);

    const piFamilyRow = piDefs.find(m => m.id === "family") as ChatModelRow | undefined;
    expect(piFamilyRow?.thinkingLevelMap).toMatchObject({ max: "max" });
    expect(piDefs.find(m => m.id === "family-max")).toBeUndefined();
    // No -mm row either: same base name means max is a thinking level, not a group.
    expect(piDefs.find(m => m.id === "family-mm")).toBeUndefined();
  });

  it("both agree on low/medium/high levels for the family group", () => {
    const nativeFamily = native.find(m => m.id === "family");
    const piFamily = piDefs.find(m => m.id === "family") as ChatModelRow | undefined;

    const nativeLevels = Object.entries(nativeFamily?.effortMap ?? {})
      .filter(([k, v]) => v !== null).map(([k]) => k).sort();
    const piLevels = Object.entries(piFamily?.thinkingLevelMap ?? {})
      .filter(([k, v]) => v !== null).map(([k]) => k).sort();

    // Both expose low/medium/high; native additionally has off=null, pi has off→none.
    // The common reachable set for this fixture is low/medium/high/max (pi) vs
    // low/medium/high (native, since max went to family-max as a separate group).
    expect(nativeLevels).toEqual(["high", "low", "medium"]); // no "max" — it went standalone
    expect(piLevels).toEqual(["high", "low", "max", "medium"]); // has "max" — merged into family
  });

  it("both agree on representative row's context window and max tokens", () => {
    for (const base of ["family", "other", "plain"]) {
      const n = native.find(m => m.id === base);
      const p = piDefs.find(m => m.id === base) as ChatModelRow | undefined;
      expect(p?.contextWindow).toBe(n?.contextWindow);
      expect(p?.maxTokens).toBe(n?.maxTokens);
    }
  });
});

describe("P3-1 probe: compat round-trip information losses", () => {
  it("loses the error type distinction and the isError flag for error tool results", () => {
    // toNativeTranscript (pi side) carefully builds output.type: "error-text"
    // and preserves the error semantics. toPiContext (js-engine side) reads
    // the NativeTranscript's tool-result part and extracts String(output.value)
    // — the "error-text" type is lost, and isError is read from p.isError
    // which the NativeTranscript format doesn't set for error-type outputs.
    const engineInput = {
      scope: "probe", modelId: "family", workspace: "/tmp",
      prompt: [
        { role: "system", content: "system prompt" },
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [
          { type: "text", text: "reading" },
          { type: "tool-call", toolCallId: "c1", toolName: "read", input: { path: "/tmp" } },
        ] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "read",
          output: { type: "error-text", value: "File not found" } }] },
      ],
      tools: [],
    };
    const piContext = toPiContext(engineInput as never);
    const toolResult = piContext.messages.find((m: { role: string }) => m.role === "toolResult");

    // The error-text type is flattened to a plain string:
    expect(toolResult.content).toEqual([{ type: "text", text: "File not found" }]);
    // The isError flag is LOST — toPiContext reads p.isError, not output.type:
    expect(toolResult.isError).toBe(false); // should have been true!
    // The direct path preserves this: it reads the Pi message's isError directly.
  });

  it("preserves images in tool results (content type with image-data parts)", () => {
    const engineInput = {
      scope: "probe", modelId: "family", workspace: "/tmp",
      prompt: [
        { role: "user", content: [{ type: "text", text: "screenshot" }] },
        { role: "assistant", content: [
          { type: "tool-call", toolCallId: "c2", toolName: "shot", input: {} },
        ] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "c2", toolName: "shot",
          output: { type: "content", value: [
            { type: "text", text: "Here's the screenshot:" },
            { type: "image-data", data: "aGk=", mediaType: "image/png" },
          ] } }] },
      ],
      tools: [],
    };
    const piContext = toPiContext(engineInput as never);
    const toolResult = piContext.messages.find((m: { role: string }) => m.role === "toolResult");

    // toPiContext maps image-data parts to Pi image blocks (text survives alongside).
    // Previously this flattened content to "[object Object]"; fixed so the engine chat
    // path can return host tool images to Cursor. The isError and timestamp losses
    // remain documented below until the P3-1C unification removes the round-trip.
    expect(toolResult.content).toEqual([
      { type: "text", text: "Here's the screenshot:" },
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ]);
  });

  it("synthesizes meaningless timestamps for every round-tripped message", () => {
    const engineInput = {
      scope: "probe", modelId: "family", workspace: "/tmp",
      prompt: [
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ],
      tools: [],
    };
    const before = Date.now();
    const piContext = toPiContext(engineInput as never);
    const after = Date.now();

    // Every message gets a Date.now() timestamp that has nothing to do with
    // the original message's actual timestamp. The direct path preserves
    // the Pi message's original timestamp.
    const user = piContext.messages[0]!;
    expect(user.timestamp).toBeGreaterThanOrEqual(before);
    expect(user.timestamp).toBeLessThanOrEqual(after);
  });
});
