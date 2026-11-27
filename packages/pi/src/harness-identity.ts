/**
 * Fixed harness identity prepended to the model-facing system prompt.
 *
 * In cursor-harness-provider mode the model sees only Cursor-shaped protocol
 * artifacts: Cursor's system-prompt styling, the GetDynamicTools/CallDynamicTool
 * registry and the "Native Cursor local tools are disabled" notice. Nothing in
 * that stream says which side actually executes local actions, so a model can
 * misattribute the session to a Cursor IDE client. The fixed block below states
 * the execution boundary instead of leaving it to be guessed from artifacts.
 */
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { isRecord } from "./security.js";

export const HARNESS_IDENTITY = [
  "[harness]",
  "You are running inside pi, a local coding-agent harness. This is NOT a Cursor IDE session; Cursor is only the remote model backend.",
  '- "pi" namespace tools (mcp_pi_*) run on the user\'s local machine through pi\'s permission gates.',
  '- Anything outside the "pi" namespace runs remotely on Cursor\'s servers and never touches this machine.',
  "- pi's MCP servers are reachable via the codemode tool.",
].join("\n");

/** Prepend the identity to the first system message, or add one when absent. Never mutates input. */
function prependIdentity(messages: unknown[]): unknown[] {
  const head = messages[0];
  if (isRecord(head) && head.role === "system" && typeof head.content === "string") {
    return [{ ...head, role: "system", content: `${HARNESS_IDENTITY}\n\n${head.content}` }, ...messages.slice(1)];
  }
  return [{ role: "system", content: HARNESS_IDENTITY }, ...messages];
}

/**
 * Engine-bridge path: the validated native start request carries the transcript
 * under `prompt`. Applied after the host payload hook so a replacement cannot
 * drop the identity. System content never enters action fingerprints
 * (actionHistory keeps assistant/tool roles only), so route pins are unaffected.
 */
export function withHarnessIdentity(request: unknown): unknown {
  if (!isRecord(request) || !Array.isArray(request.prompt)) return request;
  return { ...request, prompt: prependIdentity(request.prompt) };
}

/**
 * Direct stateless path: the built chat-completion body carries the system
 * prompt as its leading `messages` entry, which Cursor's parser folds into the
 * model-facing root prompt.
 */
export function injectHarnessIdentityPayload(body: unknown): unknown {
  if (!isRecord(body) || !Array.isArray(body.messages)) return body;
  return { ...body, messages: prependIdentity(body.messages) };
}

/**
 * Direct-path onPayload composition: the host hook observes the pristine body
 * (returning undefined/null keeps it); the identity is then prepended to the
 * result so it survives host replacements.
 */
export function chainHarnessIdentityPayload(upstream: SimpleStreamOptions["onPayload"]): NonNullable<SimpleStreamOptions["onPayload"]> {
  return async (payload, model) => {
    const hooked = upstream ? (await upstream(payload, model)) ?? payload : payload;
    return injectHarnessIdentityPayload(hooked);
  };
}
