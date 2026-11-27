// Regression tests for the blob-store eviction failure behind
// `Connect error internal: InvalidConversationTurnStructure: missing turn case`.
//
// A day-long Pi session filled the per-conversation blob store to its entry cap.
// Every request rebuild re-stored the conversation's blobs with plain Map.set
// (existing keys keep their old insertion position) plus fresh random
// user-message/turn-structure ids, so the oldest *still-referenced* blobs sat at
// the eviction front. The live setBlob trim removed them, the server's getBlob
// got the empty miss answer, and Cursor failed turn-structure validation.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { fromBinary } from "@bufbuild/protobuf";
import {
  AgentClientMessageSchema,
  ConversationTurnStructureSchema,
  UserMessageSchema,
} from "../../packages/native/src/cursor-protocol/proto/agent_pb.js";
import {
  buildCursorRequest,
  storeAsBlob,
} from "../../packages/native/src/cursor-protocol/stream/request-build.js";
import { trimBlobStore } from "../../packages/native/src/cursor-protocol/stream/session-state.js";
import { MAX_ACTIVE_BLOB_ENTRIES } from "../../packages/native/src/cursor-protocol/stream/tuning.js";
import type { ParsedTurn } from "../../packages/native/src/cursor-protocol/stream/types.js";

const SYSTEM_PROMPT = "fixture system prompt";
const CONVERSATION_ID = "11111111-2222-4333-8444-555555555555";

function turnsFixture(): ParsedTurn[] {
  return [
    {
      userText: "first question",
      steps: [
        { kind: "assistantText", text: "reading the file" },
        {
          kind: "toolCall",
          toolCallId: "call-1",
          toolName: "read",
          arguments: { path: "a.txt" },
          result: { content: "file contents", isError: false },
        },
        { kind: "assistantText", text: "the answer is 1" },
      ],
    },
    {
      userText: "second question",
      steps: [
        {
          kind: "toolCall",
          toolCallId: "call-2",
          toolName: "bash",
          arguments: { cmd: "ls" },
          result: { content: "one two three", isError: false },
        },
      ],
    },
  ];
}

const hex = (id: Uint8Array) => Buffer.from(id).toString("hex");

function buildOptions(turns: ParsedTurn[], userText: string, existingBlobStore?: Map<string, Uint8Array>) {
  return {
    modelId: "model",
    systemPrompt: SYSTEM_PROMPT,
    userText,
    turns,
    conversationId: CONVERSATION_ID,
    checkpoint: null,
    ...(existingBlobStore ? { existingBlobStore } : {}),
  };
}

/** Blob ids a request names directly: root prompt messages and turn structures. */
function referencedBlobIds(requestBytes: Uint8Array): Set<string> {
  const client = fromBinary(AgentClientMessageSchema, requestBytes);
  if (client.message.case !== "runRequest") throw new Error("expected runRequest");
  const state = client.message.value.conversationState;
  if (!state) throw new Error("missing conversation state");
  return new Set([...state.rootPromptMessagesJson.map(hex), ...state.turns.map(hex)]);
}

/** Blob ids the turn structures reference transitively: user messages and steps. */
function nestedReferencedIds(
  requestBytes: Uint8Array,
  blobStore: Map<string, Uint8Array>,
): Set<string> {
  const client = fromBinary(AgentClientMessageSchema, requestBytes);
  if (client.message.case !== "runRequest") throw new Error("expected runRequest");
  const state = client.message.value.conversationState;
  if (!state) throw new Error("missing conversation state");
  const ids = new Set<string>();
  for (const turnId of state.turns) {
    const blob = blobStore.get(hex(turnId));
    if (!blob) throw new Error(`turn blob ${hex(turnId)} missing from store`);
    const structure = fromBinary(ConversationTurnStructureSchema, blob);
    if (structure.turn.case !== "agentConversationTurn") throw new Error("missing turn case");
    ids.add(hex(structure.turn.value.userMessage));
    for (const step of structure.turn.value.steps) ids.add(hex(step));
  }
  return ids;
}

describe("storeAsBlob insertion order", () => {
  it("moves a re-stored key to the newest end of the Map so trims evict stale entries first", () => {
    const store = new Map<string, Uint8Array>([
      ["oldest", new Uint8Array([1])],
      ["middle", new Uint8Array([2])],
    ]);
    const id = storeAsBlob(new Uint8Array([3]), store);
    const expectedKey = createHash("sha256").update(new Uint8Array([3])).digest("hex");
    expect(Buffer.from(id).toString("hex")).toBe(expectedKey);
    // Plain Map.set would leave an existing key at its old position; the LRU
    // touch must move it last so it can never be the trim's first casualty.
    expect([...store.keys()]).toEqual(["oldest", "middle", expectedKey]);
    storeAsBlob(new Uint8Array([3]), store);
    expect([...store.keys()]).toEqual(["oldest", "middle", expectedKey]);
    expect(store.size).toBe(3);
  });
});

describe("referenced blobs survive the live setBlob trim (missing-turn-case regression)", () => {
  it("keeps every blob the rebuilt request references when the store is over the entry cap", () => {
    const turns = turnsFixture();

    // First request: the conversation's blobs enter the store.
    const first = buildCursorRequest(buildOptions(turns, "hello"));
    const stableIds = new Set([...referencedBlobIds(first.requestBytes), ...nestedReferencedIds(first.requestBytes, first.blobStore)]);
    expect(stableIds.size).toBeGreaterThan(10);

    // Churn between requests: server-pushed blobs pile up behind the
    // conversation's own blobs, exactly like a long session at the entry cap.
    const carried = new Map(first.blobStore);
    for (let i = 0; i < 40; i += 1) carried.set(`churn-${i}`, new Uint8Array([i]));

    // Every later turn rebuilds the same transcript state from Pi.
    const rebuilt = buildCursorRequest(buildOptions(turns, "next question", carried));
    const referenced = new Set([
      ...referencedBlobIds(rebuilt.requestBytes),
      ...nestedReferencedIds(rebuilt.requestBytes, rebuilt.blobStore),
    ]);
    // Same transcript state ⇒ same blob ids; a rebuild may not orphan any of them.
    expect(referenced).toEqual(stableIds);

    // The live setBlob trim shape: one below the entry cap, oldest first...
    trimBlobStore(rebuilt.blobStore, Number.POSITIVE_INFINITY, MAX_ACTIVE_BLOB_ENTRIES - 1);
    // ...and a hard eviction under a much smaller cap: stale churn must go first,
    // never a blob this request still references.
    trimBlobStore(rebuilt.blobStore, Number.POSITIVE_INFINITY, 24);

    const missing = [...referenced].filter((id) => !rebuilt.blobStore.has(id));
    expect(missing).toEqual([]);
  });

  it("re-uses the same turn blob ids for the same transcript state instead of churning new entries", () => {
    const turns = turnsFixture();
    const first = buildCursorRequest(buildOptions(turns, "hello"));
    const carried = new Map(first.blobStore);
    const rebuilt = buildCursorRequest(buildOptions(turns, "next question", carried));

    expect(referencedBlobIds(rebuilt.requestBytes)).toEqual(referencedBlobIds(first.requestBytes));
    expect(nestedReferencedIds(rebuilt.requestBytes, rebuilt.blobStore)).toEqual(
      nestedReferencedIds(first.requestBytes, first.blobStore),
    );
    // The rebuild must not append turn blobs the transcript no longer names:
    // per-request churn is what rolled long sessions past the entry cap.
    expect(rebuilt.blobStore.size).toBe(first.blobStore.size);
  });

  it("keeps image-bearing history turns stable too (messageId and image uuids are content-derived)", () => {
    const turns: ParsedTurn[] = [
      {
        userText: "look at this screenshot",
        userImages: [
          { data: new Uint8Array([1, 2, 3, 4]), mimeType: "image/png" },
          { data: new Uint8Array([5, 6, 7, 8]), mimeType: "image/png" },
        ],
        steps: [{ kind: "assistantText", text: "I see the screenshot" }],
      },
    ];
    const first = buildCursorRequest(buildOptions(turns, "hello"));
    const rebuilt = buildCursorRequest(buildOptions(turns, "again", new Map(first.blobStore)));
    expect(nestedReferencedIds(rebuilt.requestBytes, rebuilt.blobStore)).toEqual(
      nestedReferencedIds(first.requestBytes, first.blobStore),
    );
    expect(rebuilt.blobStore.size).toBe(first.blobStore.size);
  });
});

/** Decode a request's kept turn state back into user texts, oldest kept first. */
function keptTurnTexts(requestBytes: Uint8Array, blobStore: Map<string, Uint8Array>): string[] {
  const client = fromBinary(AgentClientMessageSchema, requestBytes);
  if (client.message.case !== "runRequest") throw new Error("expected runRequest");
  const state = client.message.value.conversationState;
  if (!state) throw new Error("missing conversation state");
  const texts: string[] = [];
  for (const turnId of state.turns) {
    const structure = fromBinary(
      ConversationTurnStructureSchema,
      blobStore.get(hex(turnId)) ?? new Uint8Array(),
    );
    if (structure.turn.case !== "agentConversationTurn") throw new Error("missing turn case");
    const message = fromBinary(
      UserMessageSchema,
      blobStore.get(hex(structure.turn.value.userMessage)) ?? new Uint8Array(),
    );
    texts.push(message.text);
  }
  return texts;
}

describe("turn-state shedding when the live blob budget overflows", () => {
  const TURNS: ParsedTurn[] = [1, 2, 3].map((n) => ({
    userText: `question ${n}`,
    steps: [{ kind: "assistantText", text: `answer ${n}` }],
  }));

  it("keeps the newest turn state and sheds the oldest when over the entry budget", () => {
    const payload = buildCursorRequest({
      ...buildOptions(TURNS, "next"),
      blobEntryBudget: 15,
      blobByteBudget: Number.POSITIVE_INFINITY,
    });
    const texts = keptTurnTexts(payload.requestBytes, payload.blobStore);
    // Shed keeps a strict newest suffix; with this fixture the budget fits the
    // fixed prompt overhead plus the two newest turns.
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.length).toBeLessThan(TURNS.length);
    expect(TURNS.map((t) => t.userText).join("\n").endsWith(texts.join("\n"))).toBe(true);
    // The shed blobs stay in the map: the server's checkpoint may still reference them.
    const full = buildCursorRequest(buildOptions(TURNS, "next"));
    for (const id of nestedReferencedIds(full.requestBytes, full.blobStore)) {
      expect(payload.blobStore.has(id)).toBe(true);
    }
  });

  it("sheds the same suffix for the same transcript state (stable across rebuilds)", () => {
    const options = { ...buildOptions(TURNS, "hello"), blobEntryBudget: 15, blobByteBudget: Number.POSITIVE_INFINITY };
    const first = buildCursorRequest(options);
    const rebuilt = buildCursorRequest({ ...options, existingBlobStore: new Map(first.blobStore) });
    expect(keptTurnTexts(rebuilt.requestBytes, rebuilt.blobStore)).toEqual(
      keptTurnTexts(first.requestBytes, first.blobStore),
    );
  });

  it("keeps every turn when the budget is not binding", () => {
    const payload = buildCursorRequest({
      ...buildOptions(TURNS, "next"),
      blobEntryBudget: MAX_ACTIVE_BLOB_ENTRIES,
      blobByteBudget: Number.POSITIVE_INFINITY,
    });
    expect(keptTurnTexts(payload.requestBytes, payload.blobStore)).toEqual(
      TURNS.map((t) => t.userText),
    );
  });

  it("fails with a compact instruction when the prompt alone exceeds the budget", () => {
    expect(() =>
      buildCursorRequest({
        ...buildOptions(TURNS, "next"),
        blobEntryBudget: 1,
        blobByteBudget: Number.POSITIVE_INFINITY,
      }),
    ).toThrow(/compact/);
    expect(() =>
      buildCursorRequest({
        ...buildOptions(TURNS, "next"),
        blobEntryBudget: Number.MAX_SAFE_INTEGER,
        blobByteBudget: 8,
      }),
    ).toThrow(/compact/);
  });
});
