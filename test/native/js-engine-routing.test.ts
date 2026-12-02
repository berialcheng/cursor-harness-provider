// Regression tests for the JS engine's model routing, which the Rust-core
// removal (9950e60) reduced to a one-line "model routes to itself" map. That
// made applyNativeCursorRouting resolve every effort to the base id, so
// OpenCode's #high/#low variants, parameterized models and Max Mode silently
// ran at the server default; Pi compat's modelParameters/maxMode were dropped.
import { describe, expect, it } from "vitest";
import { engineRoutingForModel, resolveEngineAgentUrl } from "../../packages/native/src/js-engine/engine.js";

describe("engineRoutingForModel", () => {
  it("keeps the minimal self-route for auto (auto → default normalization)", () => {
    const map = engineRoutingForModel({ modelId: "auto" });
    expect(map.get("auto")).toEqual({ "": { modelId: "default" } });
  });

  it("carries Pi compat's host-resolved route: parameters and max mode reach the wire", () => {
    const map = engineRoutingForModel({
      modelId: "glm-5p3",
      modelParameters: [{ id: "reasoning", value: "high" }],
      maxMode: true,
    });
    expect(map.get("glm-5p3")).toEqual({
      "": {
        modelId: "glm-5p3",
        parameters: [{ id: "reasoning", value: "high" }],
        requiresMaxMode: true,
        requestedMaxMode: true,
      },
    });
  });

  it("carries the host catalog's per-effort routes so #high is no longer swallowed", () => {
    const map = engineRoutingForModel({
      modelId: "cursor-grok-4.6",
      modelRoutes: {
        "": { modelId: "cursor-grok-4.6-medium" },
        low: { modelId: "cursor-grok-4.6-low" },
        medium: { modelId: "cursor-grok-4.6-medium" },
        high: { modelId: "cursor-grok-4.6-high" },
      },
    });
    expect(map.get("cursor-grok-4.6")!.high).toEqual({ modelId: "cursor-grok-4.6-high" });
    expect(map.get("cursor-grok-4.6")![""]).toEqual({ modelId: "cursor-grok-4.6-medium" });
  });

  it("merges parameterized effort routes with max-mode flags", () => {
    const map = engineRoutingForModel({
      modelId: "glm-5p3-max",
      modelRoutes: {
        high: {
          modelId: "glm-5p3",
          parameters: [{ id: "reasoning", value: "high" }],
          requiresMaxMode: true,
          requestedMaxMode: true,
        },
      },
    });
    expect(map.get("glm-5p3-max")!.high).toEqual({
      modelId: "glm-5p3",
      parameters: [{ id: "reasoning", value: "high" }],
      requiresMaxMode: true,
      requestedMaxMode: true,
    });
  });

  it("lets a host-resolved route override the catalog default", () => {
    const map = engineRoutingForModel({
      modelId: "family",
      modelRoutes: { "": { modelId: "family", parameters: [{ id: "reasoning", value: "low" }] } },
      modelParameters: [{ id: "reasoning", value: "high" }],
    });
    expect(map.get("family")![""]).toEqual({
      modelId: "family",
      parameters: [{ id: "reasoning", value: "high" }],
    });
  });

  it("rejects malformed routing instead of silently degrading", () => {
    // The malformed shapes below are deliberately ill-typed: these calls
    // exercise the runtime validation, not the static contract.
    expect(() => engineRoutingForModel({ modelId: "m", modelRoutes: { high: {} } } as never)).toThrow(/modelId/);
    expect(() =>
      engineRoutingForModel({ modelId: "m", modelRoutes: { high: { modelId: "x", parameters: "no" } } } as never),
    ).toThrow(/parameters/);
    expect(() =>
      engineRoutingForModel({ modelId: "m", modelParameters: [{ id: "reasoning" }] } as never),
    ).toThrow(/parameters/);
    expect(() =>
      engineRoutingForModel({ modelId: "m", modelRoutes: { high: { modelId: "x", requiresMaxMode: "yes" } } } as never),
    ).toThrow(/requiresMaxMode/);
  });

  it("drops falsey max-mode flags instead of forwarding them", () => {
    const map = engineRoutingForModel({
      modelId: "m",
      modelRoutes: { "": { modelId: "x", requestedMaxMode: false, requiresMaxMode: false } },
    });
    expect(map.get("m")![""]).toEqual({ modelId: "x" });
  });
});

describe("resolveEngineAgentUrl", () => {
  it("returns undefined when absent so the shared env/CLI-config chain resolves", () => {
    expect(resolveEngineAgentUrl(undefined)).toBeUndefined();
    expect(resolveEngineAgentUrl("")).toBeUndefined();
  });

  it("normalizes a valid endpoint", () => {
    expect(resolveEngineAgentUrl("https://agentn.us.api5.cursor.sh/")).toBe(
      "https://agentn.us.api5.cursor.sh",
    );
    expect(resolveEngineAgentUrl("http://127.0.0.1:9103")).toBe("http://127.0.0.1:9103");
  });

  it("rejects malformed endpoints instead of silently falling back", () => {
    expect(() => resolveEngineAgentUrl("not a url")).toThrow(/Invalid Cursor agent URL/);
    expect(() => resolveEngineAgentUrl("http://example.com")).toThrow(/HTTPS/);
    expect(() => resolveEngineAgentUrl("https://user:pass@cursor.sh")).toThrow(/credentials/);
    expect(() => resolveEngineAgentUrl("https://cursor.sh/?x=1")).toThrow(/query/);
    expect(() => resolveEngineAgentUrl(42)).toThrow(/string/);
  });
});
