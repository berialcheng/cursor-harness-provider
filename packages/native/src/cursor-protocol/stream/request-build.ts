/**
 * Builds the `AgentRunRequest` protobuf that starts (or resumes) a Cursor turn.
 *
 * Two shapes come out of here:
 *   - a fresh request carrying the full conversation history as turn structures
 *   - a resume request carrying an upstream checkpoint blob instead
 *
 * Large payloads (images, turn-step bytes) are content-addressed into a blob
 * store and referenced by hash, which is what keeps a long session's request
 * from re-uploading every attachment on every turn.
 */

import {
  availableToolNamesFor,
  localToolPolicyText,
  wireMcpToolDefinitions,
} from "./local-tool-policy.js";
import { create, fromBinary, fromJson, toBinary, toJson, type JsonValue } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

import {
  AgentClientMessageSchema,
  AgentConversationTurnStructureSchema,
  AgentRunRequestSchema,
  AssistantMessageSchema,
  ConversationActionSchema,
  ConversationStateStructureSchema,
  ConversationStepSchema,
  ConversationTurnStructureSchema,
  McpArgsSchema,
  McpImageContentSchema,
  McpSuccessSchema,
  McpTextContentSchema,
  McpToolCallSchema,
  McpToolErrorSchema,
  McpToolResultSchema,
  McpToolResultContentItemSchema,
  McpToolsSchema,
  RequestedModelSchema,
  RequestedModel_ModelParameterbytesSchema,
  SelectedContextSchema,
  SelectedImageSchema,
  ThinkingMessageSchema,
  ToolCallSchema,
  UserMessageActionSchema,
  UserMessageSchema,
  type McpToolDefinition,
  type UserMessage,
} from "../proto/agent_pb.js";
import { buildSelectedContextBlob, type CursorModelParameter } from "../client/cursor-wire.js";
import { debugLog, lifecycleLog, requestDebugByBody } from "./debug-log.js";
import {
  buildRootPromptMessages,
  encodeRootPromptMessage,
  isPromptHistoryEnabled,
  systemPromptRootMessage,
} from "./root-prompt.js";
import {
  MAX_ACTIVE_BLOB_ENTRIES,
  MAX_CONVERSATION_BLOB_BYTES,
  RESERVED_LIVE_BLOB_ENTRIES,
  RESERVED_LIVE_BLOB_BYTES,
} from "./tuning.js";
export {
  buildMcpToolDefinitions,
  isSlimToolsEnabled,
  slimOpenAIToolsForCursor,
} from "./tool-schema.js";
import type {
  CursorRequestPayload,
  OpenAIToolDef,
  ParsedImageContent,
  ParsedToolResult,
  ParsedTurn,
  ParsedTurnStep,
} from "./types.js";

export const MAX_MCP_TOOL_TEXT_BYTES = 512 * 1024;
export const MAX_MCP_TOOL_RESULT_BYTES = 16 * 1024 * 1024;

function truncateUtf8(text: string, maxBytes: number, originalBytes: number): string {
  const suffix = `\n\n[pi-cursor truncated this tool result from ${originalBytes} bytes to protect the agent context. Use a narrower command, path, or line range.]`;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const bytes = Buffer.from(text, "utf8");
  let end = Math.max(0, maxBytes - suffixBytes);
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8") + suffix;
}

/**
 * Bound a single tool response before it is journaled or encoded for Cursor.
 * An accidental recursive dump should not poison every later turn in a session.
 */
export function normalizeToolResultForTransport(
  result: Omit<ParsedToolResult, "isError"> & { isError?: boolean },
): ParsedToolResult {
  const originalTextBytes = Buffer.byteLength(result.content, "utf8");
  let content =
    originalTextBytes > MAX_MCP_TOOL_TEXT_BYTES
      ? truncateUtf8(result.content, MAX_MCP_TOOL_TEXT_BYTES, originalTextBytes)
      : result.content;

  const images: ParsedImageContent[] = [];
  let usedBytes = Buffer.byteLength(content, "utf8");
  let droppedImages = 0;
  let droppedImageBytes = 0;
  for (const image of result.images ?? []) {
    const imageBytes = image.data.byteLength + Buffer.byteLength(image.mimeType, "utf8");
    if (usedBytes + imageBytes > MAX_MCP_TOOL_RESULT_BYTES) {
      droppedImages += 1;
      droppedImageBytes += image.data.byteLength;
      continue;
    }
    images.push(image);
    usedBytes += imageBytes;
  }

  if (droppedImages > 0) {
    const notice = `\n\n[pi-cursor omitted ${droppedImages} oversized tool image(s), totaling ${droppedImageBytes} bytes, to protect the transport.]`;
    const combined = content + notice;
    const combinedBytes = Buffer.byteLength(combined, "utf8");
    content =
      combinedBytes > MAX_MCP_TOOL_TEXT_BYTES
        ? truncateUtf8(combined, MAX_MCP_TOOL_TEXT_BYTES, combinedBytes)
        : combined;
  }

  return {
    content,
    isError: result.isError === true,
    ...(images.length > 0 && { images }),
  };
}

/**
 * Turns whose answer depends on nothing but politeness. Pi's agent prompt adds
 * nothing to "thanks", so it can be dropped along with the tools.
 */
const PLEASANTRY_CONVERSATIONAL_TURNS = new Set([
  "hi",
  "hello",
  "hey",
  "hi there",
  "hello there",
  "hey there",
  "yo",
  "how are you",
  "whats up",
  "good morning",
  "good afternoon",
  "good evening",
  "thanks",
  "thank you",
  "thanks a lot",
  "thank you very much",
  "thx",
  "ty",
  "ok",
  "okay",
  "got it",
  "sounds good",
  "cool",
  "great",
  "nice",
  "ping",
]);

/**
 * Identity and capability questions. Tool-free like a pleasantry, but the system
 * prompt *is* the answer here — drop it and the model introduces itself as
 * Cursor. Tools go; the prompt stays.
 */
const IDENTITY_CONVERSATIONAL_TURNS = new Set([
  "what can you do",
  "what can you do for me",
  "what can you help me with",
  "who are you",
  "tell me about yourself",
]);

const TRIVIAL_CONVERSATIONAL_TURNS = new Set([
  ...PLEASANTRY_CONVERSATIONAL_TURNS,
  ...IDENTITY_CONVERSATIONAL_TURNS,
]);

function normalizeConversationalTurn(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Narrow allowlist for turns that cannot reasonably require a tool. Exact
 * matching is intentional: "hi, inspect src" must retain the full tool set.
 */
export function isTrivialConversationalTurn(text: string): boolean {
  const normalized = normalizeConversationalTurn(text);
  return normalized.length <= 40 && TRIVIAL_CONVERSATIONAL_TURNS.has(normalized);
}

/**
 * Subset of trivial turns the system prompt itself answers. These keep the full
 * prompt even though they still drop tools.
 */
export function isIdentityConversationalTurn(text: string): boolean {
  const normalized = normalizeConversationalTurn(text);
  return normalized.length <= 40 && IDENTITY_CONVERSATIONAL_TURNS.has(normalized);
}

export function summarizeRequestSize(input: {
  systemPrompt: string;
  userText: string;
  tools: OpenAIToolDef[];
  mcpTools: McpToolDefinition[];
  requestBytes: Uint8Array;
  blobStore: Map<string, Uint8Array>;
  turnCount?: number;
}): {
  systemChars: number;
  userChars: number;
  toolCount: number;
  toolJsonChars: number;
  mcpSchemaBytes: number;
  requestBytes: number;
  blobBytes: number;
  wireBytes: number;
  turnCount: number;
  approxInputTokens: number;
} {
  let blobBytes = 0;
  for (const bytes of input.blobStore.values()) blobBytes += bytes.byteLength;
  let mcpSchemaBytes = 0;
  for (const tool of input.mcpTools) {
    mcpSchemaBytes += tool.inputSchema ? toBinary(ValueSchema, tool.inputSchema).byteLength : 0;
    mcpSchemaBytes += Buffer.byteLength(tool.inputSchemaJson ?? "", "utf8");
    mcpSchemaBytes += (tool.description?.length ?? 0) + (tool.name?.length ?? 0);
  }
  // `toolJsonChars` reports the raw Pi surface for comparison only. Do not add
  // it (or mcpSchemaBytes) to the estimate: the encoded schemas already live in
  // requestBytes, and the system/conversation content already lives in blobs.
  const toolJsonChars = JSON.stringify(input.tools).length;
  const systemChars = input.systemPrompt.length;
  const userChars = input.userText.length;
  const wireBytes = input.requestBytes.byteLength + blobBytes;
  // Rough UTF-8/Latin heuristic used only for diagnostics, not billing.
  const approxInputTokens = Math.round(wireBytes / 4);
  return {
    systemChars,
    userChars,
    toolCount: input.tools.length,
    toolJsonChars,
    mcpSchemaBytes,
    requestBytes: input.requestBytes.byteLength,
    blobBytes,
    wireBytes,
    turnCount: input.turnCount ?? 0,
    approxInputTokens,
  };
}

export function decodeMcpArgValue(value: Uint8Array): unknown {
  try {
    const parsed = fromBinary(ValueSchema, value);
    return toJson(ValueSchema, parsed);
  } catch {
    // Not a protobuf Value; treat bytes as UTF-8 text for MCP tool args.
    return new TextDecoder().decode(value);
  }
}

export function decodeMcpArgsMap(args: Record<string, Uint8Array>): Record<string, unknown> {
  const decoded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) decoded[key] = decodeMcpArgValue(value);
  return decoded;
}

export function encodeMcpArgValue(value: unknown): Uint8Array {
  try {
    return toBinary(ValueSchema, fromJson(ValueSchema, value as JsonValue));
  } catch {
    return new TextEncoder().encode(String(value));
  }
}

export function encodeMcpArgsMap(args: Record<string, unknown>): Record<string, Uint8Array> {
  const encoded: Record<string, Uint8Array> = {};
  for (const [key, value] of Object.entries(args)) encoded[key] = encodeMcpArgValue(value);
  return encoded;
}

export function storeAsBlob(data: Uint8Array, blobStore: Map<string, Uint8Array>): Uint8Array {
  const id = new Uint8Array(createHash("sha256").update(data).digest());
  const key = Buffer.from(id).toString("hex");
  // Delete-then-set, exactly like mergeBlobStore's retained store: plain `set`
  // leaves an existing key at its old insertion position, so blobs every request
  // re-references (the system prompt, early turns' user/step bytes) sat
  // permanently at the "oldest" end of the Map and were the first casualties of
  // the live setBlob trim. The server then getBlob'd one of them, got the empty
  // miss answer, and failed turn-structure validation. Touching each re-stored
  // blob to the newest end makes the insertion order an LRU over *referenced*
  // blobs, so a trim evicts stale entries first — never a blob this request
  // still references.
  blobStore.delete(key);
  blobStore.set(key, data);
  return id;
}

/** UUID-shaped digest, same shaping as session-state's deterministicConversationId. */
function uuidFromHash(hash: ReturnType<typeof createHash>): string {
  const hex = hash.digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${(0x8 | (parseInt(hex[16]!, 16) & 0x3)).toString(16)}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

/** Referenced live-store footprint of one completed turn's state blobs. */
export interface TurnStateSize {
  /** user message + turn structure + one per step (dedupe across turns is rare: ids embed toolCallId/turn index). */
  entries: number;
  bytes: number;
}

export interface TurnStateShedInput {
  turnIds: Uint8Array[];
  turnStateSizes: TurnStateSize[];
  /** Never-shed overhead: system prompt, selected context, root prompt blobs. */
  fixedEntries: number;
  fixedBytes: number;
  maxEntries: number;
  maxBytes: number;
}

/**
 * Keep the newest turn state that fits the live blob budget, shedding the oldest
 * turns first. `turns` is state, not prompt — the model still sees every turn's
 * text through root_prompt_messages_json, so a shed turn only thins what
 * Cursor's server re-derives, never the conversation the model reads.
 *
 * This closes the last leg of the missing-turn-case failure: once a
 * conversation's *working set* itself outgrew the store caps, every trim evicted
 * a blob the request still referenced, the server got the empty miss answer and
 * failed turn-structure validation, and markBlobMiss rotation could not recover
 * because the rebuild was just as over budget. Shedding keeps every request
 * servable; the fixed overhead (the prompt) is never shed, so when it alone
 * exceeds the budget no request can be built and the caller must compact.
 */
export function shedTurnStateToFit(input: TurnStateShedInput): {
  turnIds: Uint8Array[];
  shedCount: number;
} {
  const { turnIds, turnStateSizes, fixedEntries, fixedBytes, maxEntries, maxBytes } = input;
  if (turnIds.length !== turnStateSizes.length) {
    throw new Error("turn ids and turn state sizes must align");
  }
  if (fixedEntries > maxEntries || fixedBytes > maxBytes) {
    throw new Error(
      "Cursor conversation history no longer fits the per-conversation blob budget " +
        "(system prompt + replayed prompt alone exceed it). Run /compact or start a new session, then retry.",
    );
  }
  let usedEntries = fixedEntries;
  let usedBytes = fixedBytes;
  let keepFrom = turnIds.length;
  while (keepFrom > 0) {
    const size = turnStateSizes[keepFrom - 1]!;
    if (usedEntries + size.entries > maxEntries || usedBytes + size.bytes > maxBytes) break;
    usedEntries += size.entries;
    usedBytes += size.bytes;
    keepFrom -= 1;
  }
  return { turnIds: turnIds.slice(keepFrom), shedCount: keepFrom };
}

/**
 * Stable identity for a completed turn's user message, so every rebuild of the
 * same transcript state re-uses the same message blob instead of minting a fresh
 * random one. Random per-build ids made each request append turnCount new
 * user-message + turn-structure blobs while their stale predecessors kept
 * occupying the bounded store; long sessions rolled the window past blobs the
 * server still referenced.
 */
function turnUserMessageId(turnIndex: number, turn: ParsedTurn): string {
  const hash = createHash("sha256").update(`pi-cursor-turn-user:${turnIndex}\0`);
  hash.update(turn.userText);
  for (const image of turn.userImages ?? []) {
    hash.update(image.mimeType).update(image.data);
  }
  return uuidFromHash(hash);
}

/** Stable request id for a completed turn's structure: derived from what it references. */
function turnStructureRequestId(userMessage: Uint8Array, steps: Uint8Array[]): string {
  const hash = createHash("sha256").update("pi-cursor-turn-structure\0").update(userMessage);
  for (const step of steps) hash.update(step);
  return uuidFromHash(hash);
}

export function createSelectedImages(
  images: ParsedImageContent[],
  // History turns pass a deterministic uuid so a rebuilt message re-uses its
  // blob; the live user message keeps the random default.
  uuidFor: (image: ParsedImageContent, index: number) => string = () => crypto.randomUUID(),
) {
  // Matches Cursor CLI's ACP image path for inline image data:
  // new SelectedImage({ dataOrBlobId: { case: "data", value }, uuid, mimeType })
  return images.map((image, index) =>
    create(SelectedImageSchema, {
      uuid: uuidFor(image, index),
      mimeType: image.mimeType,
      dataOrBlobId: { case: "data", value: image.data },
    }),
  );
}

export function createUserMessage(
  text: string,
  selectedContextBlob: Uint8Array,
  images: ParsedImageContent[] = [],
  messageId: string = crypto.randomUUID(),
): UserMessage {
  return create(UserMessageSchema, {
    text,
    messageId,
    selectedContext: create(SelectedContextSchema, {
      // Image uuids derive from the message id: deterministic for rebuilt
      // history turns (stable blob ids), as random as before for the live one.
      selectedImages: createSelectedImages(
        images,
        (image, index) =>
          uuidFromHash(
            createHash("sha256").update(messageId).update(`image:${index}\0`).update(image.mimeType).update(image.data),
          ),
      ),
    }),
    mode: 1,
    selectedContextBlob,
    correlationId: messageId,
  });
}

export function buildMcpSuccessContent(result: ParsedToolResult) {
  result = normalizeToolResultForTransport(result);
  const content = [];
  if (result.content.length > 0) {
    content.push(
      create(McpToolResultContentItemSchema, {
        content: {
          case: "text",
          value: create(McpTextContentSchema, { text: result.content }),
        },
      }),
    );
  }
  for (const image of result.images ?? []) {
    content.push(
      create(McpToolResultContentItemSchema, {
        content: {
          case: "image",
          value: create(McpImageContentSchema, { data: image.data, mimeType: image.mimeType }),
        },
      }),
    );
  }
  if (content.length === 0) {
    content.push(
      create(McpToolResultContentItemSchema, {
        content: { case: "text", value: create(McpTextContentSchema, { text: "" }) },
      }),
    );
  }
  return content;
}

export function buildTurnStepBytes(step: ParsedTurnStep): Uint8Array {
  if (step.kind === "assistantText") {
    return toBinary(
      ConversationStepSchema,
      create(ConversationStepSchema, {
        message: {
          case: "assistantMessage",
          value: create(AssistantMessageSchema, { text: step.text }),
        },
      }),
    );
  }

  if (step.kind === "thinking") {
    return toBinary(
      ConversationStepSchema,
      create(ConversationStepSchema, {
        message: {
          case: "thinkingMessage",
          value: create(ThinkingMessageSchema, { text: step.text }),
        },
      }),
    );
  }

  const toolName = step.toolName || "tool";
  const mcpToolCall = create(McpToolCallSchema, {
    args: create(McpArgsSchema, {
      name: toolName,
      args: encodeMcpArgsMap(step.arguments),
      toolCallId: step.toolCallId,
      providerIdentifier: "pi",
      toolName,
    }),
    ...(step.result && {
      result: create(McpToolResultSchema, {
        result: step.result.isError
          ? {
              case: "error",
              value: create(McpToolErrorSchema, { error: step.result.content }),
            }
          : {
              case: "success",
              value: create(McpSuccessSchema, {
                content: buildMcpSuccessContent(step.result),
                isError: false,
              }),
            },
      }),
    }),
  });

  return toBinary(
    ConversationStepSchema,
    create(ConversationStepSchema, {
      message: {
        case: "toolCall",
        value: create(ToolCallSchema, {
          tool: {
            case: "mcpToolCall",
            value: mcpToolCall,
          },
        }),
      },
    }),
  );
}

export type BuildCursorRequestImageInput =
  | ParsedImageContent
  | {
      data: string;
      mimeType: string;
    };

export interface BuildCursorRequestTurnInput extends Omit<ParsedTurn, "userImages"> {
  images?: BuildCursorRequestImageInput[];
  userImages?: BuildCursorRequestImageInput[];
}

export interface BuildCursorRequestOptions {
  checkpoint: Uint8Array | null;
  conversationId: string;
  cursorModelParameters?: CursorModelParameter[];
  existingBlobStore?: Map<string, Uint8Array>;
  mcpTools?: McpToolDefinition[];
  modelId: string;
  systemPrompt: string;
  turns?: BuildCursorRequestTurnInput[];
  userImages?: BuildCursorRequestImageInput[];
  userText?: string;
  maxMode?: boolean;
  /** Re-publish the system prompt onto a checkpoint whose recorded prompt is stale. */
  refreshSystemPrompt?: boolean;
  /** Absolute workspace directory; defaults to process.cwd(). */
  workspacePath?: string;
  /**
   * Live blob-store entry budget for referenced blobs before the oldest turn
   * state is shed. Defaults to MAX_ACTIVE_BLOB_ENTRIES minus the trim headroom;
   * tests shrink it to force shedding.
   */
  blobEntryBudget?: number;
  /** Byte counterpart of blobEntryBudget. Defaults to the store cap minus headroom. */
  blobByteBudget?: number;
}

export function normalizeImageInput(image: BuildCursorRequestImageInput): ParsedImageContent {
  if (image.data instanceof Uint8Array) {
    return {
      data: image.data,
      mimeType: image.mimeType,
    };
  }
  return {
    data: new Uint8Array(Buffer.from(image.data.replace(/\s/g, ""), "base64")),
    mimeType: image.mimeType,
  };
}

export function normalizeTurnInput(turn: BuildCursorRequestTurnInput): ParsedTurn {
  const images = turn.userImages ?? turn.images;
  return {
    userText: turn.userText,
    steps: turn.steps,
    ...(images && images.length > 0 ? { userImages: images.map(normalizeImageInput) } : {}),
  };
}

export function buildCursorRequest(
  modelOrOptions: string | BuildCursorRequestOptions,
  systemPrompt?: string,
  userText?: string,
  turns?: ParsedTurn[],
  conversationId?: string,
  checkpoint?: Uint8Array | null,
  existingBlobStore?: Map<string, Uint8Array>,
  maxMode = false,
  cursorModelParameters: CursorModelParameter[] = [],
  mcpTools: McpToolDefinition[] = [],
  userImages: ParsedImageContent[] = [],
  refreshSystemPrompt = false,
  workspacePath = "",
): CursorRequestPayload {
  if (typeof modelOrOptions !== "string") {
    const normalizedTurns = (modelOrOptions.turns ?? []).map(normalizeTurnInput);
    const currentTurn =
      modelOrOptions.userText === undefined && normalizedTurns.length > 0
        ? normalizedTurns[normalizedTurns.length - 1]
        : undefined;
    const completedTurns = currentTurn ? normalizedTurns.slice(0, -1) : normalizedTurns;
    const currentImages = modelOrOptions.userImages
      ? modelOrOptions.userImages.map(normalizeImageInput)
      : (currentTurn?.userImages ?? []);

    return buildCursorRequestFromParts(
      modelOrOptions.modelId,
      modelOrOptions.systemPrompt,
      modelOrOptions.userText ?? currentTurn?.userText ?? "",
      completedTurns,
      modelOrOptions.conversationId,
      modelOrOptions.checkpoint,
      modelOrOptions.existingBlobStore,
      modelOrOptions.maxMode ?? false,
      modelOrOptions.cursorModelParameters ?? [],
      modelOrOptions.mcpTools ?? [],
      currentImages,
      modelOrOptions.refreshSystemPrompt ?? false,
      modelOrOptions.workspacePath ?? "",
      modelOrOptions.blobEntryBudget,
      modelOrOptions.blobByteBudget,
    );
  }

  return buildCursorRequestFromParts(
    modelOrOptions,
    systemPrompt ?? "",
    userText ?? "",
    turns ?? [],
    conversationId ?? crypto.randomUUID(),
    checkpoint ?? null,
    existingBlobStore,
    maxMode,
    cursorModelParameters,
    mcpTools,
    userImages,
    refreshSystemPrompt,
    workspacePath,
  );
}

/** Builds the wire request and prompt blobs, retaining the local-tool policy even without history. */
export function buildCursorRequestFromParts(
  modelId: string,
  systemPrompt: string,
  userText: string,
  turns: ParsedTurn[],
  conversationId: string,
  checkpoint: Uint8Array | null,
  existingBlobStore?: Map<string, Uint8Array>,
  maxMode = false,
  cursorModelParameters: CursorModelParameter[] = [],
  mcpTools: McpToolDefinition[] = [],
  userImages: ParsedImageContent[] = [],
  refreshSystemPrompt = false,
  workspacePath = "",
  blobEntryBudget: number = MAX_ACTIVE_BLOB_ENTRIES - RESERVED_LIVE_BLOB_ENTRIES,
  blobByteBudget: number = MAX_CONVERSATION_BLOB_BYTES - RESERVED_LIVE_BLOB_BYTES,
): CursorRequestPayload {
  debugLog("cursor_request.build.start", {
    modelId,
    systemPrompt,
    userText,
    turns,
    conversationId,
    checkpoint,
    existingBlobStore,
    maxMode,
    cursorModelParameters,
    mcpToolCount: mcpTools.length,
    userImageCount: userImages.length,
  });
  const blobStore = new Map<string, Uint8Array>(existingBlobStore ?? []);

  const systemBytes = new TextEncoder().encode(
    JSON.stringify({ role: "system", content: systemPrompt }),
  );
  const systemBlobId = storeAsBlob(systemBytes, blobStore);
  const selectedCtxBytes = buildSelectedContextBlob([systemBlobId], "pi");
  const selectedCtxBlob = storeAsBlob(selectedCtxBytes, blobStore);

  const turnBlobIds: Uint8Array[] = [];
  const turnStateSizes: TurnStateSize[] = [];
  for (const [turnIndex, turn] of turns.entries()) {
    const userMsg = createUserMessage(
      turn.userText,
      selectedCtxBlob,
      turn.userImages ?? [],
      turnUserMessageId(turnIndex, turn),
    );
    const userMsgBytes = toBinary(UserMessageSchema, userMsg);
    const userMsgBlobId = storeAsBlob(userMsgBytes, blobStore);
    const stepBlobs = turn.steps.map((s) => {
      const bytes = buildTurnStepBytes(s);
      return { id: storeAsBlob(bytes, blobStore), bytes: bytes.byteLength };
    });
    const stepBlobIds = stepBlobs.map((step) => step.id);

    const agentTurn = create(AgentConversationTurnStructureSchema, {
      userMessage: userMsgBlobId,
      steps: stepBlobIds,
      // Content-derived, so a rebuilt turn structure re-uses its blob id.
      requestId: turnStructureRequestId(userMsgBlobId, stepBlobIds),
    });
    const turnStructure = create(ConversationTurnStructureSchema, {
      turn: { case: "agentConversationTurn", value: agentTurn },
    });
    const structureBytes = toBinary(ConversationTurnStructureSchema, turnStructure);
    turnBlobIds.push(storeAsBlob(structureBytes, blobStore));
    turnStateSizes.push({
      entries: 2 + stepBlobs.length,
      bytes:
        userMsgBytes.byteLength +
        stepBlobs.reduce((total, step) => total + step.bytes, 0) +
        structureBytes.byteLength,
    });
  }

  // `turns` is state, not prompt: Cursor's server never renders it back into
  // model messages. The prompt it actually reads is this list. Always overlay
  // a fresh prompt from Pi's transcript — a checkpoint's historical user
  // entries are often empty placeholders.
  // With history enabled, merge the capability policy into the existing rules
  // message. Without history, retain only the policy as a separate user message.
  const promptMessages = isPromptHistoryEnabled()
    ? buildRootPromptMessages(
        `${systemPrompt}\n\n${localToolPolicyText(mcpTools)}`,
        turns,
        availableToolNamesFor(mcpTools),
      )
    : [systemPromptRootMessage(localToolPolicyText(mcpTools))];
  let promptBlobBytes = 0;
  const promptBlobIds = promptMessages.map((message) => {
    const bytes = encodeRootPromptMessage(message);
    promptBlobBytes += bytes.byteLength;
    return storeAsBlob(bytes, blobStore);
  });
  const rootPromptMessagesJson = [systemBlobId, ...promptBlobIds];

  // Shed the oldest turn *state* when the referenced set outgrows the live
  // store's budget. `turns` is state, not prompt: the model still sees every
  // turn's text through root_prompt_messages_json, so this thins only what the
  // server re-derives, and the shed blobs stay in the map for the checkpoint's
  // own references until the LRU trim retires them.
  const shed = shedTurnStateToFit({
    turnIds: turnBlobIds,
    turnStateSizes,
    fixedEntries: 2 + promptMessages.length,
    fixedBytes: systemBytes.byteLength + selectedCtxBytes.byteLength + promptBlobBytes,
    maxEntries: blobEntryBudget,
    maxBytes: blobByteBudget,
  });
  if (shed.shedCount > 0) {
    lifecycleLog("turn_state_shed", {
      turnCount: turnBlobIds.length,
      shedTurns: shed.shedCount,
      keptTurns: shed.turnIds.length,
      entryBudget: blobEntryBudget,
      byteBudget: blobByteBudget,
    });
    debugLog("native.turn_state_shed", {
      turnCount: turnBlobIds.length,
      shedTurns: shed.shedCount,
      keptTurns: shed.turnIds.length,
    });
  }

  let conversationState;
  if (checkpoint) {
    conversationState = fromBinary(ConversationStateStructureSchema, checkpoint);
    conversationState.rootPromptMessagesJson = rootPromptMessagesJson;
    conversationState.turns = shed.turnIds;
  } else {
    conversationState = create(ConversationStateStructureSchema, {
      rootPromptMessagesJson,
      turns: shed.turnIds,
      todos: [],
      pendingToolCalls: [],
      previousWorkspaceUris: [pathToFileURL(workspacePath || process.cwd()).href],
      mode: 1,
      fileStates: {},
      fileStatesV2: {},
      summaryArchives: [],
      turnTimings: [],
      subagentStates: {},
      selfSummaryCount: 0,
      readPaths: [],
      clientName: "pi",
    });
  }

  const userMessage = createUserMessage(userText, selectedCtxBlob, userImages);
  const action = create(ConversationActionSchema, {
    action: { case: "userMessageAction", value: create(UserMessageActionSchema, { userMessage }) },
  });
  // Cursor's current Run path reads requestedModel. Some models use its
  // parameters for context, reasoning, and fast variants instead of encoding
  // every option in the model ID. Sending the legacy modelDetails field as
  // well makes current Cursor reject valid models such as Fable with not_found.
  // Max Mode is routed from model metadata for parameterized variants.
  debugLog("cursor_request.requested_model", {
    modelId,
    maxMode,
    parameters: cursorModelParameters,
    refreshSystemPrompt,
  });
  const parameters = cursorModelParameters.map((parameter) =>
    create(RequestedModel_ModelParameterbytesSchema, parameter),
  );
  const requestedModel = create(RequestedModelSchema, { modelId, maxMode, parameters });
  // Do not set customSystemPrompt. Cursor's agent maps that field onto a
  // `--system-prompt` CLI option; this client path rejects it as unknown.
  // Pi's prompt already rides root_prompt_messages_json as a <rules> user
  // message (see root-prompt.ts). Overlay already publishes the current prompt,
  // so refreshSystemPrompt does not append a second copy.
  const runRequest = create(AgentRunRequestSchema, {
    conversationState,
    action,
    requestedModel,
    conversationId,
    mcpTools: create(McpToolsSchema, { mcpTools: wireMcpToolDefinitions(mcpTools) }),
  });
  const clientMessage = create(AgentClientMessageSchema, {
    message: { case: "runRequest", value: runRequest },
  });

  const requestBytes = toBinary(AgentClientMessageSchema, clientMessage);
  const payload = {
    requestBytes,
    requestBody: requestBytes,
    blobStore,
    mcpTools,
  };
  requestDebugByBody.set(requestBytes, {
    systemPrompt,
    selectedImages: userImages.map((image) => ({
      byteLength: image.data.byteLength,
      mimeType: image.mimeType,
    })),
  });
  debugLog("cursor_request.build.end", payload);
  return payload;
}
