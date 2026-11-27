/**
 * Disk-backed journal for conversation recovery state.
 *
 * In-memory maps alone die with the process and evaporate across long sessions
 * when the bridge is lost. The journal stores the minimum needed to resume a
 * parked tool turn or continue from the latest checkpoint after transport loss.
 *
 * Storage is best-effort: if the cache dir is unusable we stay memory-only.
 */
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  readdirSync,
} from "node:fs";
import { join as pathJoin } from "node:path";

import { getCacheDir } from "../utils/cache-dir.js";
import { debugLog } from "./debug-log.js";
import { MAX_ACTIVE_BLOB_ENTRIES, MAX_INDIVIDUAL_BLOB_BYTES } from "./tuning.js";
import type { StoredConversation } from "./types.js";

const JOURNAL_VERSION = 1 as const;
const JOURNAL_SUBDIR = "run-journal";
const JOURNAL_TTL_MS = 24 * 60 * 60 * 1000;
// Sized to hold the absolute worst case under the live bounds: 8192 entries at
// the 128 MiB blob byte cap (~171 MiB base64) plus a max checkpoint (~85 MiB
// base64). With the historical 192 MiB budget that combination forced
// `encodeBlobs` to omit entries and drop the checkpoint on restore; 256 MiB
// keeps omission to the simultaneous-both-caps edge.
const MAX_JOURNAL_FILE_BYTES = 256 * 1024 * 1024;
const MAX_CHECKPOINT_BYTES = 64 * 1024 * 1024;
const MAX_ENCODED_BLOB_CHARS = Math.ceil((MAX_INDIVIDUAL_BLOB_BYTES * 4) / 3) + 4;
/** Headroom inside MAX_JOURNAL_FILE_BYTES for the record's non-blob fields. */
const JOURNAL_METADATA_SLACK_CHARS = 64 * 1024;

interface JournalBlobEntry {
  id: string;
  /** base64 */
  data: string;
}

export interface DurableJournalRecord {
  version: typeof JOURNAL_VERSION;
  convKey: string;
  savedAt: number;
  conversationId: string;
  sessionScoped: boolean;
  sessionId?: string;
  /** base64 checkpoint bytes */
  checkpoint: string | null;
  checkpointSource?: "upstream" | "absent";
  checkpointTurnCount?: number;
  checkpointHistoryFingerprint?: string;
  midPausePendingToolCalls?: Array<{ toolCallId: string; toolName: string }>;
  midPauseTurnCount?: number;
  midPauseHistoryFingerprint?: string;
  midPauseRecordedAtMs?: number;
  /** Hash of the system prompt last published to Cursor for this conversation. */
  systemPromptHash?: string;
  /** Content-addressed blobs referenced by checkpoints / history. */
  blobs: JournalBlobEntry[];
  /**
   * Blobs the byte budget could not fit. Non-zero means the stored checkpoint
   * references content this record cannot supply, so the reader drops the
   * checkpoint rather than resuming a conversation with blank history.
   */
  blobsOmitted?: number;
  lastAccessMs: number;
}

function journalDir(): string | undefined {
  const base = getCacheDir();
  if (!base) return undefined;
  const dir = pathJoin(base, JOURNAL_SUBDIR);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  } catch {
    return undefined;
  }
}

function journalPath(convKey: string): string | undefined {
  const dir = journalDir();
  if (!dir) return undefined;
  // convKey is already a short hex hash; keep the filename boring.
  const safe = convKey.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
  return pathJoin(dir, `${safe}.json`);
}

/**
 * Enough to cover `{"version":1,"convKey":"<=64 chars>","savedAt":<ms>` with room to spare.
 * `convKey` is sanitized to `[a-zA-Z0-9._-]`, so it can never contain a quoted key itself —
 * the first `"savedAt":` in the prefix is always the real field.
 */
const SAVED_AT_PROBE_BYTES = 512;
const SAVED_AT_PATTERN = /"savedAt":\s*(\d+)/;

interface JournalStat {
  size: number;
  /** `savedAt` when it was readable from the file's head, else undefined. */
  savedAt?: number;
}

/**
 * Stat a journal and recover its `savedAt` without reading the whole file.
 *
 * Blobs are base64 and sit at the tail of the record, so a journal is routinely megabytes
 * while the timestamp the TTL sweep needs lives in the first hundred bytes. Reading a fixed
 * prefix keeps `evictStaleJournals` proportional to the number of journals rather than to
 * their total size.
 */
function statJournalHead(path: string): JournalStat | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const head = Buffer.allocUnsafe(Math.min(SAVED_AT_PROBE_BYTES, size));
    const read = head.length > 0 ? readSync(fd, head, 0, head.length, 0) : 0;
    const savedAt = Number(SAVED_AT_PATTERN.exec(head.toString("utf8", 0, read))?.[1]);
    return { size, ...(Number.isFinite(savedAt) && savedAt > 0 ? { savedAt } : {}) };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Already closed / never opened.
      }
    }
  }
}

// A journal is rewritten on every checkpoint commit and every tool-call pause, but a
// conversation's blobs are overwhelmingly carried over unchanged from the previous write.
// Blob bytes are immutable once stored, so cache each buffer's encoding by identity rather
// than re-encoding megabytes of base64 per pause.
const blobBase64Cache = new WeakMap<Uint8Array, string>();

function encodeBlob(data: Uint8Array): string {
  let encoded = blobBase64Cache.get(data);
  if (encoded === undefined) {
    encoded = Buffer.from(data).toString("base64");
    blobBase64Cache.set(data, encoded);
  }
  return encoded;
}

/**
 * Encode the whole blob store, newest-first eviction only when the byte budget
 * genuinely cannot hold it.
 *
 * A checkpoint's `turns` are blob *references*, so any blob left out here is a
 * turn that comes back blank on the next launch. The live store is already
 * bounded (MAX_ACTIVE_BLOB_ENTRIES / MAX_CONVERSATION_BLOB_BYTES), so the
 * common case fits and `omitted` stays zero.
 */
function encodeBlobs(
  blobStore: Map<string, Uint8Array>,
  budgetChars: number,
): { entries: JournalBlobEntry[]; omitted: number } {
  // Map iteration is insertion order; keep the newest tail when something must go.
  const all = [...blobStore.entries()];
  const kept: JournalBlobEntry[] = [];
  let usedChars = 0;
  let omitted = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    const [id, data] = all[i]!;
    const encoded = encodeBlob(data);
    // `id.length + encoded.length` under-counts the JSON punctuation around each
    // entry; the slack constant covers that and the rest of the record.
    if (kept.length >= MAX_ACTIVE_BLOB_ENTRIES || usedChars + encoded.length > budgetChars) {
      omitted = i + 1;
      break;
    }
    usedChars += encoded.length + id.length;
    kept.push({ id, data: encoded });
  }
  kept.reverse();
  return { entries: kept, omitted };
}

function decodeBlobs(entries: JournalBlobEntry[] | undefined): {
  map: Map<string, Uint8Array>;
  skipped: number;
} {
  const map = new Map<string, Uint8Array>();
  if (!Array.isArray(entries)) return { map, skipped: 0 };
  let skipped = 0;
  for (const entry of entries.slice(0, MAX_ACTIVE_BLOB_ENTRIES)) {
    try {
      if (
        !entry ||
        typeof entry.id !== "string" ||
        !entry.id ||
        typeof entry.data !== "string" ||
        entry.data.length > MAX_ENCODED_BLOB_CHARS
      ) {
        skipped += 1;
        continue;
      }
      const data = Buffer.from(entry.data, "base64");
      if (data.length > MAX_INDIVIDUAL_BLOB_BYTES) {
        skipped += 1;
        continue;
      }
      map.set(entry.id, new Uint8Array(data));
    } catch {
      // A corrupt entry is still a blob the checkpoint may reference.
      skipped += 1;
    }
  }
  return { map, skipped: skipped + Math.max(0, entries.length - MAX_ACTIVE_BLOB_ENTRIES) };
}

export function serializeConversationJournal(
  convKey: string,
  stored: StoredConversation,
  now = Date.now(),
): DurableJournalRecord {
  const checkpoint = stored.checkpoint ? Buffer.from(stored.checkpoint).toString("base64") : null;
  const budgetChars = Math.max(
    0,
    MAX_JOURNAL_FILE_BYTES - (checkpoint?.length ?? 0) - JOURNAL_METADATA_SLACK_CHARS,
  );
  const { entries, omitted } = encodeBlobs(stored.blobStore, budgetChars);
  if (omitted > 0) {
    debugLog("journal.blobs_omitted", { convKey, omitted, kept: entries.length });
  }
  return {
    version: JOURNAL_VERSION,
    convKey,
    savedAt: now,
    conversationId: stored.conversationId,
    sessionScoped: stored.sessionScoped,
    ...(stored.sessionId ? { sessionId: stored.sessionId } : {}),
    checkpoint,
    ...(stored.checkpointSource ? { checkpointSource: stored.checkpointSource } : {}),
    ...(stored.checkpointTurnCount !== undefined
      ? { checkpointTurnCount: stored.checkpointTurnCount }
      : {}),
    ...(stored.checkpointHistoryFingerprint
      ? { checkpointHistoryFingerprint: stored.checkpointHistoryFingerprint }
      : {}),
    ...(stored.systemPromptHash ? { systemPromptHash: stored.systemPromptHash } : {}),
    ...(stored.midPausePendingToolCalls
      ? { midPausePendingToolCalls: stored.midPausePendingToolCalls }
      : {}),
    ...(stored.midPauseTurnCount !== undefined
      ? { midPauseTurnCount: stored.midPauseTurnCount }
      : {}),
    ...(stored.midPauseHistoryFingerprint
      ? { midPauseHistoryFingerprint: stored.midPauseHistoryFingerprint }
      : {}),
    ...(stored.midPauseRecordedAtMs !== undefined
      ? { midPauseRecordedAtMs: stored.midPauseRecordedAtMs }
      : {}),
    blobs: entries,
    ...(omitted > 0 ? { blobsOmitted: omitted } : {}),
    lastAccessMs: stored.lastAccessMs || now,
  };
}

export function deserializeConversationJournal(
  record: DurableJournalRecord,
): StoredConversation | undefined {
  if (!record || typeof record !== "object") return undefined;
  if (record.version !== JOURNAL_VERSION) return undefined;
  if (typeof record.conversationId !== "string" || typeof record.convKey !== "string") {
    return undefined;
  }

  let checkpoint: Uint8Array | null = null;
  if (record.checkpoint) {
    try {
      if (typeof record.checkpoint !== "string") return undefined;
      const decoded = Buffer.from(record.checkpoint, "base64");
      if (decoded.length > MAX_CHECKPOINT_BYTES) return undefined;
      checkpoint = new Uint8Array(decoded);
    } catch {
      checkpoint = null;
    }
  }

  const { map: blobStore, skipped } = decodeBlobs(record.blobs);

  // A checkpoint addresses its history by blob id. Replaying one whose blobs are
  // missing does not fail — Cursor asks for them, gets an empty result, and the
  // conversation comes back structurally intact with its older turns blank.
  // Dropping the checkpoint instead costs one full-history rebuild from pi's
  // transcript, which is always correct.
  const blobsIncomplete = (record.blobsOmitted ?? 0) > 0 || skipped > 0;
  if (checkpoint && blobsIncomplete) {
    debugLog("journal.checkpoint_dropped_incomplete_blobs", {
      convKey: record.convKey,
      omitted: record.blobsOmitted ?? 0,
      skipped,
      kept: blobStore.size,
    });
    checkpoint = null;
  }
  const keepCheckpointMetadata = !!checkpoint;

  return {
    conversationId: record.conversationId,
    checkpoint,
    ...(keepCheckpointMetadata && record.checkpointSource
      ? { checkpointSource: record.checkpointSource }
      : {}),
    ...(keepCheckpointMetadata && record.checkpointTurnCount !== undefined
      ? { checkpointTurnCount: record.checkpointTurnCount }
      : {}),
    ...(keepCheckpointMetadata && record.checkpointHistoryFingerprint
      ? { checkpointHistoryFingerprint: record.checkpointHistoryFingerprint }
      : {}),
    ...(keepCheckpointMetadata && record.systemPromptHash
      ? { systemPromptHash: record.systemPromptHash }
      : {}),
    ...(record.midPausePendingToolCalls
      ? { midPausePendingToolCalls: record.midPausePendingToolCalls }
      : {}),
    ...(record.midPauseTurnCount !== undefined
      ? { midPauseTurnCount: record.midPauseTurnCount }
      : {}),
    ...(record.midPauseHistoryFingerprint
      ? { midPauseHistoryFingerprint: record.midPauseHistoryFingerprint }
      : {}),
    ...(record.midPauseRecordedAtMs !== undefined
      ? { midPauseRecordedAtMs: record.midPauseRecordedAtMs }
      : {}),
    sessionScoped: !!record.sessionScoped,
    ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    blobStore,
    lastAccessMs: record.lastAccessMs || record.savedAt || Date.now(),
  };
}

/**
 * Persist a conversation snapshot. Best-effort; never throws to callers.
 *
 * Writes are debounced (PI_CURSOR_JOURNAL_WRITE_DEBOUNCE_MS, default 1500ms,
 * 0 restores the historical synchronous write): the whole blob store is
 * serialized per write, which was bounded by the old 512-entry cap but now
 * scales with the store up to ~170 MiB — writing that synchronously on every
 * checkpoint commit would stall each turn's tail. A crash inside the debounce
 * window loses at most the last commit, which degrades exactly like a journal
 * read with omitted blobs: the next turn rebuilds from the transcript.
 */
export function writeConversationJournal(convKey: string, stored: StoredConversation): boolean {
  const path = journalPath(convKey);
  if (!path) return false;
  const debounceMs = resolveJournalDebounceMs(process.env.PI_CURSOR_JOURNAL_WRITE_DEBOUNCE_MS);
  if (debounceMs === 0) return flushConversationJournalWrite(convKey, stored);
  pendingJournalWrites.set(convKey, stored);
  if (journalFlushTimer === undefined) {
    journalFlushTimer = setTimeout(() => {
      journalFlushTimer = undefined;
      flushConversationJournals();
    }, debounceMs);
    // A pending write must never hold the host process open by itself.
    (journalFlushTimer as { unref?: () => void }).unref?.();
  }
  return true;
}

const JOURNAL_WRITE_DEBOUNCE_MS_DEFAULT = 1500;

function resolveJournalDebounceMs(envValue: string | undefined): number {
  const raw = envValue?.trim();
  if (!raw) return JOURNAL_WRITE_DEBOUNCE_MS_DEFAULT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return JOURNAL_WRITE_DEBOUNCE_MS_DEFAULT;
  return Math.min(60_000, Math.floor(parsed));
}

/** convKey -> latest StoredConversation awaiting a flush. Last write wins. */
const pendingJournalWrites = new Map<string, StoredConversation>();
let journalFlushTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Write every pending journal synchronously. Called by the debounce timer, on
 * session teardown (cleanupAllSessionState) and from tests; serializes each
 * conversation's *current* state, so a commit that landed after scheduling is
 * still persisted, never delayed past the window.
 */
export function flushConversationJournals(): void {
  if (journalFlushTimer !== undefined) {
    clearTimeout(journalFlushTimer);
    journalFlushTimer = undefined;
  }
  if (pendingJournalWrites.size === 0) return;
  const pending = [...pendingJournalWrites];
  pendingJournalWrites.clear();
  for (const [convKey, stored] of pending) flushConversationJournalWrite(convKey, stored);
}

function flushConversationJournalWrite(convKey: string, stored: StoredConversation): boolean {
  const path = journalPath(convKey);
  if (!path) return false;
  try {
    const record = serializeConversationJournal(convKey, stored);
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(record), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, path);
    debugLog("journal.write", {
      convKey,
      hasCheckpoint: !!stored.checkpoint,
      midPause: !!stored.midPausePendingToolCalls?.length,
      blobCount: stored.blobStore.size,
    });
    return true;
  } catch (error) {
    debugLog("journal.write_failed", {
      convKey,
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Load a conversation snapshot from disk, or undefined when missing/stale/corrupt. */
export function readConversationJournal(
  convKey: string,
  options?: { maxAgeMs?: number; now?: number },
): StoredConversation | undefined {
  const path = journalPath(convKey);
  if (!path) return undefined;
  try {
    const head = statJournalHead(path);
    if (!head) return undefined;
    if (head.size > MAX_JOURNAL_FILE_BYTES) {
      debugLog("journal.oversized", { convKey });
      return undefined;
    }
    const now = options?.now ?? Date.now();
    const maxAge = options?.maxAgeMs ?? JOURNAL_TTL_MS;
    // Reject a stale journal from its head rather than decoding megabytes of blobs first.
    if (head.savedAt !== undefined) {
      const headAge = now - head.savedAt;
      if (headAge < 0 || headAge > maxAge) {
        debugLog("journal.stale", { convKey, age: headAge });
        return undefined;
      }
    }
    const raw = readFileSync(path, "utf8");
    const record = JSON.parse(raw) as DurableJournalRecord;
    const age = now - (record.savedAt || record.lastAccessMs || 0);
    if (!Number.isFinite(age) || age < 0 || age > maxAge) {
      debugLog("journal.stale", { convKey, age });
      return undefined;
    }
    const stored = deserializeConversationJournal(record);
    if (!stored) return undefined;
    debugLog("journal.read", {
      convKey,
      hasCheckpoint: !!stored.checkpoint,
      midPause: !!stored.midPausePendingToolCalls?.length,
    });
    return stored;
  } catch {
    return undefined;
  }
}

export function deleteConversationJournal(convKey: string): void {
  // A pending debounced write must not resurrect a deleted journal.
  pendingJournalWrites.delete(convKey);
  const path = journalPath(convKey);
  if (!path) return;
  try {
    unlinkSync(path);
  } catch {
    // absent is fine
  }
}

/**
 * Soft cap on the total size of the journal directory. Journals are bounded per
 * file (MAX_JOURNAL_FILE_BYTES) but several concurrent long sessions can each
 * park a large file for a day; TTL alone does not bound the directory.
 */
const MAX_JOURNAL_DIR_BYTES = 512 * 1024 * 1024;

/** Drop journals older than TTL, then oldest-first until the directory fits its budget. */
export function evictStaleJournals(now = Date.now(), maxAgeMs = JOURNAL_TTL_MS): number {
  const dir = journalDir();
  if (!dir) return 0;
  let removed = 0;
  const survivors: Array<{ path: string; size: number; savedAt: number }> = [];
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const full = pathJoin(dir, name);
      try {
        const head = statJournalHead(full);
        if (!head) throw new Error("unreadable journal");
        if (head.size > MAX_JOURNAL_FILE_BYTES) {
          unlinkSync(full);
          removed += 1;
          continue;
        }
        // The head carries `savedAt` for every journal this build writes, so the common
        // sweep never reads a blob payload. Anything older, hand-edited, or truncated
        // falls through to the full parse below.
        let age: number;
        if (head.savedAt !== undefined) {
          age = now - head.savedAt;
        } else {
          const record = JSON.parse(readFileSync(full, "utf8")) as DurableJournalRecord;
          age = now - (record.savedAt || record.lastAccessMs || 0);
        }
        if (!Number.isFinite(age) || age > maxAgeMs) {
          unlinkSync(full);
          removed += 1;
        } else {
          survivors.push({ path: full, size: head.size, savedAt: head.savedAt ?? 0 });
        }
      } catch {
        try {
          unlinkSync(full);
          removed += 1;
        } catch {
          // ignore
        }
      }
    }
  } catch {
    return removed;
  }
  let dirBytes = 0;
  for (const survivor of survivors) dirBytes += survivor.size;
  if (dirBytes > MAX_JOURNAL_DIR_BYTES) {
    survivors.sort((a, b) => a.savedAt - b.savedAt);
    for (const survivor of survivors) {
      if (dirBytes <= MAX_JOURNAL_DIR_BYTES) break;
      try {
        unlinkSync(survivor.path);
        dirBytes -= survivor.size;
        removed += 1;
      } catch {
        // ignore
      }
    }
  }
  if (removed > 0) debugLog("journal.evict", { removed });
  return removed;
}

export const __testInternals = {
  JOURNAL_VERSION,
  JOURNAL_TTL_MS,
  MAX_JOURNAL_FILE_BYTES,
  serializeConversationJournal,
  deserializeConversationJournal,
  journalPath,
};
