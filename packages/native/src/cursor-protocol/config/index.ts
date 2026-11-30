/**
 * Cursor agent URL and client version resolution (env → CLI config → default).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join as pathJoin } from "node:path";
import { assertSafeCursorBaseUrl } from "../utils/security.js";

export const DEFAULT_CURSOR_AGENT_URL = "https://agentn.us.api5.cursor.sh";
/**
 * Home of the aiserver.v1 RPCs (AvailableModels). The agent endpoint never
 * substitutes for it: routing AvailableModels at agentn returns an empty list
 * and silently drops every parameterized model family from the catalogs.
 */
export const DEFAULT_CURSOR_API_URL = "https://api2.cursor.sh";
/**
 * The Cursor CLI build this client announces. Cursor gates protocol features on it, so it follows
 * the build `proto/agent.proto` was last synced from; raise both together, after a live check.
 */
export const DEFAULT_CURSOR_CLIENT_VERSION = "cli-2026.10.22-27dcf5f";

let cachedCursorAgentUrl: string | undefined;

export function normalizeCursorUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    url.pathname = url.pathname.replace(/\/+$/, "");
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

export function readCursorCliAgentUrl(): string | undefined {
  const configDir = process.env.CURSOR_CONFIG_DIR?.trim() || pathJoin(homedir(), ".cursor");
  try {
    const config = JSON.parse(readFileSync(pathJoin(configDir, "cli-config.json"), "utf8")) as {
      serverConfigCache?: {
        agentUrlConfig?: { agentnUrl?: unknown; agentUrl?: unknown };
      };
    };
    return (
      normalizeCursorUrl(config.serverConfigCache?.agentUrlConfig?.agentnUrl) ??
      normalizeCursorUrl(config.serverConfigCache?.agentUrlConfig?.agentUrl)
    );
  } catch {
    return undefined;
  }
}

export function getCursorClientVersion(): string {
  return process.env.PI_CURSOR_CLIENT_VERSION?.trim() || DEFAULT_CURSOR_CLIENT_VERSION;
}

/** Resolve the agent base URL, validating host against the allowlist. */
export function getCursorAgentUrl(): string {
  // The OpenCode host key comes first: when both host keys are present (for
  // example in isolated test environments that stub all of them), the
  // OpenCode-specific URL must win for OpenCode requests, and vice versa.
  const envUrl =
    normalizeCursorUrl(process.env.OPENCODE_CURSOR_AGENT_URL) ??
    normalizeCursorUrl(process.env.PI_CURSOR_AGENT_URL) ??
    normalizeCursorUrl(process.env.CURSOR_AGENT_URL);
  if (envUrl) {
    cachedCursorAgentUrl = assertSafeCursorBaseUrl(envUrl);
    return cachedCursorAgentUrl;
  }
  if (cachedCursorAgentUrl) return cachedCursorAgentUrl;
  const resolved = readCursorCliAgentUrl() ?? DEFAULT_CURSOR_AGENT_URL;
  cachedCursorAgentUrl = assertSafeCursorBaseUrl(resolved);
  return cachedCursorAgentUrl;
}

/**
 * Resolve the aiserver.v1 (api2) base URL. The agent endpoint chain does not
 * apply here: AvailableModels lives on api2 regardless of where agent.v1 Run
 * requests go. `PI_CURSOR_API_URL` exists for fixture servers that host both
 * RPC families on one origin; production leaves it unset.
 */
export function getCursorApiUrl(): string {
  const envUrl = normalizeCursorUrl(process.env.PI_CURSOR_API_URL);
  return envUrl ?? DEFAULT_CURSOR_API_URL;
}
