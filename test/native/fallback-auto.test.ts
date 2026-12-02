// The unverified "auto" (Cursor default) row must come from one shared
// definition. Hand-written copies in the Pi and OpenCode adapters had drifted
// (opencode: maxTokens 8192, image-capable; pi: maxTokens 64000, text-only), so
// the same user action behaved differently per host before discovery.
import { describe, expect, it } from "vitest";
import { FALLBACK_AUTO_MODEL } from "../../packages/native/src/cursor-protocol/models/parameterized.js";
import { fallbackAutoModel } from "../../packages/opencode/src/plugin.js";
import { CursorCatalog } from "../../packages/pi/src/models.js";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

/** Chat-only view of the SDK's model-config union: every catalog fixture row is a chat model. */
type ChatModelRow = Extract<ProviderModelConfig, { type?: "chat" }>;

describe("shared auto fallback row", () => {
  it("is fail-closed while unverified", () => {
    expect(FALLBACK_AUTO_MODEL).toMatchObject({
      id: "auto",
      reasoning: false,
      contextWindow: 200_000,
      maxTokens: 64_000,
      supportsImages: false,
    });
  });

  it("maps into OpenCode's pre-discovery inventory without drift", () => {
    const auto = fallbackAutoModel();
    expect(auto.id).toBe(FALLBACK_AUTO_MODEL.id);
    expect(auto.name).toBe(FALLBACK_AUTO_MODEL.name);
    expect(auto.maxTokens).toBe(FALLBACK_AUTO_MODEL.maxTokens);
    expect(auto.supportsImages).toBe(FALLBACK_AUTO_MODEL.supportsImages);
    expect(auto.supportsEffort).toBe(false);
  });

  it("registers the same row in Pi's bootstrap catalog", () => {
    const catalog = new CursorCatalog();
    const definitions = catalog.definitions();
    expect(definitions).toHaveLength(1);
    const auto = definitions[0] as ChatModelRow;
    expect(auto.id).toBe(FALLBACK_AUTO_MODEL.id);
    expect(auto.name).toBe(FALLBACK_AUTO_MODEL.name);
    // Fail-closed: text-only until discovery supplies the real capability.
    expect(auto.input).toEqual(["text"]);
    expect(auto.contextWindow).toBe(FALLBACK_AUTO_MODEL.contextWindow);
    expect(auto.maxTokens).toBe(FALLBACK_AUTO_MODEL.maxTokens);
  });
});
