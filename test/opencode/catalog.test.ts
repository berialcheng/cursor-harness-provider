import { describe, expect, it } from "vitest";
import { catalogModel, directCatalogModels } from "../../packages/opencode/src/plugin.js";

const basic = { id: "chat", name: "Chat", reasoning: true, contextWindow: 200000, maxTokens: 64000 };
describe("OpenCode basic catalog boundary", () => {
  it("keeps runnable entries with image metadata, filtering only metadata-only rows", () => {
    const direct = { ...basic, supportsImages: true, parameterized: { name: "chat", variants: [] } };
    const models = directCatalogModels([
      direct,
      { ...basic, id: "metadata", metadataOnly: true },
      { ...basic, id: "parameterized", parameters: [{ id: "effort", value: "high" }] },
      { ...basic, id: "max-route", requiresMaxMode: true },
    ]);
    // Metadata-only rows are catalog bookkeeping and stay filtered; runnable
    // entries, max-mode routes and parameterized routes all remain selectable.
    expect(models).toEqual([
      { ...direct, supportsEffort: false },
      { ...basic, id: "max-route", requiresMaxMode: true, supportsEffort: false },
      { ...basic, id: "parameterized", parameters: [{ id: "effort", value: "high" }], supportsEffort: false },
    ]);
    expect(catalogModel(models[0]!).capabilities.input).toEqual(["text", "image"]);
  });
});
