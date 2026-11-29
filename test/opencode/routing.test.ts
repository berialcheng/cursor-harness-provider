// OpenCode model routing: the catalog entry's id must be the SDK model id,
// and the engine.start payload must carry the effort-keyed wire routes so
// #high/#low selections, parameterized models and Max Mode survive the JS
// engine bridge (regression coverage for the Rust-core removal).
import { describe, expect, it } from "vitest";
import { buildRawModelLookup } from "../../packages/native/src/cursor-protocol/models/processing.js";
import { catalogModel, directCatalogModels } from "../../packages/opencode/src/plugin.js";
import { createNativeModel } from "../../packages/opencode/src/model.js";
import type { RustEngine, RustStream } from "@cursor-harness-provider/native";
import type { CursorModel } from "@cursor-harness-provider/native";
import type { LanguageModelV3, LanguageModelV3CallOptions } from "@ai-sdk/provider";

function rawFixture(): CursorModel[] {
  return [
    { id: "cursor-grok-4.6-low", name: "Grok 4.6 low", reasoning: true, contextWindow: 256000, maxTokens: 64000 },
    { id: "cursor-grok-4.6-medium", name: "Grok 4.6 medium", reasoning: true, contextWindow: 256000, maxTokens: 64000 },
    { id: "cursor-grok-4.6-high", name: "Grok 4.6 high", reasoning: true, contextWindow: 256000, maxTokens: 64000 },
    {
      id: "glm-5p3-max-low", name: "GLM 5.3 Max low", reasoning: true, contextWindow: 200000, maxTokens: 64000,
      requestedModelId: "glm-5p3", requestedMaxMode: true,
      parameters: [{ id: "reasoning", value: "low" }],
    },
    {
      id: "glm-5p3-max-high", name: "GLM 5.3 Max high", reasoning: true, contextWindow: 200000, maxTokens: 64000,
      requestedModelId: "glm-5p3", requestedMaxMode: true,
      parameters: [{ id: "reasoning", value: "high" }],
    },
  ];
}

describe("OpenCode catalog routing", () => {
  it("dedups effort variants and keys wire routes by the selectable id", () => {
    const inventory = directCatalogModels(rawFixture());
    const grok = inventory.find((model) => model.id === "cursor-grok-4.6");
    expect(grok?.supportsEffort).toBe(true);
    const routes = buildRawModelLookup(inventory);
    expect(routes.get("cursor-grok-4.6")).toMatchObject({
      "": { modelId: "cursor-grok-4.6-medium" },
      low: { modelId: "cursor-grok-4.6-low" },
      high: { modelId: "cursor-grok-4.6-high" },
    });
  });

  it("keeps parameterized Max-Mode routes with their parameters and flags", () => {
    const inventory = directCatalogModels(rawFixture());
    const routes = buildRawModelLookup(inventory);
    expect(routes.get("glm-5p3-max")).toMatchObject({
      low: { modelId: "glm-5p3", parameters: [{ id: "reasoning", value: "low" }], requestedMaxMode: true },
      high: { modelId: "glm-5p3", parameters: [{ id: "reasoning", value: "high" }], requestedMaxMode: true },
    });
  });

  it("exposes the selectable id as the SDK modelID, not the bare server id", () => {
    const inventory = directCatalogModels(rawFixture());
    const maxRow = inventory.find((model) => model.id === "glm-5p3-max");
    expect(maxRow).toBeDefined();
    // modelID must match the routing key so the engine bridge can resolve the
    // parameters; the old requestedModelId value silently dropped them.
    expect(catalogModel(maxRow!).modelID).toBe("glm-5p3-max");
  });

  it("sends the model's routes in the engine.start payload", async () => {
    const inventory = directCatalogModels(rawFixture());
    const routes = buildRawModelLookup(inventory);
    const started: string[] = [];
    const engine: RustEngine = {
      async start(request: string): Promise<RustStream> {
        started.push(request);
        return {
          nextEvent: async () => ({ type: "error", error: "stop-test" }),
          cancel: () => {},
          setAccessToken: async () => {},
        } as unknown as RustStream;
      },
      async listModels(): Promise<string> { return "[]"; },
      async remove(): Promise<void> {},
      shutdown(): void {},
    };
    const model: LanguageModelV3 = createNativeModel({
      modelId: "cursor-grok-4.6",
      workspace: "/tmp",
      engine,
      getAccessToken: Object.assign(async () => "token", { scope: "test" }),
      getRoutingFor: (modelId) => routes.get(modelId),
    });
    const options = {
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-cursor-reasoning": "high" },
    } as unknown as LanguageModelV3CallOptions;
    const { stream } = await model.doStream(options);
    const reader = stream.getReader();
    // Pull once to reach the error, then release; the start payload is what matters.
    await reader.read().catch(() => {});
    await reader.cancel().catch(() => {});
    expect(started).toHaveLength(1);
    const payload = JSON.parse(started[0]!);
    expect(payload.modelId).toBe("cursor-grok-4.6");
    expect(payload.reasoning).toBe("high");
    expect(payload.modelRoutes).toMatchObject({
      high: { modelId: "cursor-grok-4.6-high" },
    });
  });

  it("omits modelRoutes when no routing exists for the model (auto stays minimal)", async () => {
    const started: string[] = [];
    const engine: RustEngine = {
      async start(request: string): Promise<RustStream> {
        started.push(request);
        return {
          nextEvent: async () => ({ type: "error", error: "stop-test" }),
          cancel: () => {},
          setAccessToken: async () => {},
        } as unknown as RustStream;
      },
      async listModels(): Promise<string> { return "[]"; },
      async remove(): Promise<void> {},
      shutdown(): void {},
    };
    const model: LanguageModelV3 = createNativeModel({
      modelId: "auto",
      workspace: "/tmp",
      engine,
      getAccessToken: Object.assign(async () => "token", { scope: "test" }),
      getRoutingFor: () => undefined,
    });
    const options = {
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    } as unknown as LanguageModelV3CallOptions;
    const { stream } = await model.doStream(options);
    const reader = stream.getReader();
    await reader.read().catch(() => {});
    await reader.cancel().catch(() => {});
    const payload = JSON.parse(started[0]!);
    expect(payload.modelId).toBe("auto");
    expect(payload.modelRoutes).toBeUndefined();
  });
});
