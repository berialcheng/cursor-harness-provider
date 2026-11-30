/** Shared native boundary. No host SDK, credentials, protocol or CLI fallback. */
import { readFileSync } from "node:fs";
import { JsEngine } from "./js-engine/engine.js";

// Re-export cursor-protocol's createCursorNativeStream so hosts (Pi) can use it
// directly as a streamSimple, bypassing the RustEngine/RustStream bridge.
export { createCursorNativeStream } from "./cursor-protocol/stream/native-core.js";
export { destroyAllIdleBridges, activeBridges } from "./cursor-protocol/stream/bridge-session.js";
export type { CursorNativeStreamConfig } from "./cursor-protocol/stream/types.js";
// Re-export auth helpers so hosts (OpenCode) share the same cursor-protocol layer.
export { createCursorAuthClient, getTokenExpiry, type CursorCredentials } from "./cursor-protocol/auth/oauth.js";
export { redactSecrets } from "./cursor-protocol/utils/security.js";
// Re-export model processing helpers so hosts can dedup effort variants.
export { processModels, buildRawModelLookup, type ProcessedModel } from "./cursor-protocol/models/processing.js";
export type { CursorModel } from "./cursor-protocol/stream/model-discovery.js";
export type { CursorNativeModelRouting } from "./cursor-protocol/stream/model-routing.js";
// Re-export fallback models so hosts can show a full catalog before the first
// network discovery (which requires auth), and the shared unverified "auto" row.
export { FALLBACK_MODELS, FALLBACK_AUTO_MODEL } from "./cursor-protocol/models/parameterized.js";
// Shared endpoint constants and catalog defaults, so hosts never hardcode their own copies.
export {
  DEFAULT_CURSOR_AGENT_URL,
  DEFAULT_CURSOR_API_URL,
} from "./cursor-protocol/config/index.js";
export {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
} from "./cursor-protocol/models/limits.js";
export { CURSOR_CLI_MAX_IMAGE_BYTES } from "./cursor-protocol/stream/images.js";
export interface RustStream {
  nextEvent(): Promise<string | null | undefined>;
  cancel(): void;
  setAccessToken(token: string): Promise<void>;
}
export interface RustEngine {
  start(request: string, accessToken: string): Promise<RustStream>;
  listModels(accessToken: string, url?: string): Promise<string>;
  getUsage?(accessToken: string): Promise<string>;
  /** Atomic payload accounting, not a process RSS guarantee. */
  resourceStats?(): string;
  /** Explicit dry-run by default; only a previously registered scope/root. */
  maintainCache?(scope: string, apply?: boolean): Promise<string>;
  remove(scope: string): Promise<void>;
  shutdown(): void;
}
// The runtime is the pure-JS engine; the Rust native binding was removed. The
// public entry-point names (RustEngine/RustStream/createRustEngine) are kept
// unchanged for host-adapter compatibility.
const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const engines = new Set<WeakRef<RustEngine>>();
export function nativeVersion(): string {
  return version;
}
export function createRustEngine(): RustEngine {
  const engine = new JsEngine(version);
  for (const ref of engines) if (!ref.deref()) engines.delete(ref);
  engines.add(new WeakRef(engine));
  return engine;
}
/** Explicit test/process teardown; production adapters own their engine. */
export function shutdownRustEngines(): void { for (const ref of engines) ref.deref()?.shutdown(); engines.clear(); }
