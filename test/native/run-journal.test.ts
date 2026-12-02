// Journal persistence behavior: debounced writes (write amplification fix),
// synchronous escape hatch, delete-cancels-pending, and the flush API the
// shutdown path relies on.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetCacheDirForTests } from "../../packages/native/src/cursor-protocol/utils/cache-dir.js";
import {
  deleteConversationJournal,
  flushConversationJournals,
  readConversationJournal,
  writeConversationJournal,
} from "../../packages/native/src/cursor-protocol/stream/run-journal.js";
import type { StoredConversation } from "../../packages/native/src/cursor-protocol/stream/types.js";

const CONV_KEY = "abc123def456abc789";

function storedConversation(overrides: Partial<StoredConversation> = {}): StoredConversation {
  return {
    conversationId: "11111111-2222-4333-8444-555555555555",
    checkpoint: null,
    sessionScoped: true,
    blobStore: new Map([
      ["aa", new Uint8Array([1, 2, 3])],
      ["bb", new Uint8Array([4, 5, 6])],
    ]),
    lastAccessMs: Date.now(),
    ...overrides,
  };
}

let cacheDir: string;

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "pi-journal-test-"));
  process.env.PI_CURSOR_CACHE_DIR = cacheDir;
  resetCacheDirForTests();
});

afterEach(() => {
  // Never leak pending writes into the next test.
  flushConversationJournals();
  delete process.env.PI_CURSOR_JOURNAL_WRITE_DEBOUNCE_MS;
  delete process.env.PI_CURSOR_CACHE_DIR;
  resetCacheDirForTests();
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("writeConversationJournal debounce", () => {
  it("writes synchronously when the debounce is zero", () => {
    process.env.PI_CURSOR_JOURNAL_WRITE_DEBOUNCE_MS = "0";
    expect(writeConversationJournal(CONV_KEY, storedConversation())).toBe(true);
    expect(readConversationJournal(CONV_KEY)?.conversationId).toBe("11111111-2222-4333-8444-555555555555");
  });

  it("defers the write until the debounce window closes", () => {
    writeConversationJournal(CONV_KEY, storedConversation());
    expect(readConversationJournal(CONV_KEY)).toBeUndefined();
    flushConversationJournals();
    expect(readConversationJournal(CONV_KEY)?.conversationId).toBe("11111111-2222-4333-8444-555555555555");
  });

  it("coalesces repeated commits and persists the latest state", () => {
    writeConversationJournal(CONV_KEY, storedConversation({ checkpoint: new Uint8Array([9]) }));
    writeConversationJournal(
      CONV_KEY,
      storedConversation({ checkpoint: new Uint8Array([9, 9]), blobStore: new Map() }),
    );
    flushConversationJournals();
    const restored = readConversationJournal(CONV_KEY);
    expect(restored?.checkpoint).toEqual(new Uint8Array([9, 9]));
    expect(restored?.blobStore.size).toBe(0);
  });

  it("fires on the debounce timer without an explicit flush", () => {
    vi.useFakeTimers();
    try {
      writeConversationJournal(CONV_KEY, storedConversation());
      expect(readConversationJournal(CONV_KEY)).toBeUndefined();
      vi.advanceTimersByTime(1500);
      expect(readConversationJournal(CONV_KEY)?.conversationId).toBe(
        "11111111-2222-4333-8444-555555555555",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("a delete cancels a pending debounced write instead of resurrecting the journal", () => {
    writeConversationJournal(CONV_KEY, storedConversation());
    deleteConversationJournal(CONV_KEY);
    flushConversationJournals();
    expect(readConversationJournal(CONV_KEY)).toBeUndefined();
  });
});
