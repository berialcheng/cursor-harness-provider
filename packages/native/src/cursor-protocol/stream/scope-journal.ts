/**
 * Scope-keyd engine records: the operations surface (/cursor.reset,
 * /cursor.cache, resourceStats) reads these. Distinct from the convKey JSON
 * recovery journal in run-journal.ts (which carries full conversation state
 * for stream recovery): this is the engine's per-scope record that a reset
 * deletes and root-wide cache maintenance scans, mirroring the Rust engine's
 * on-disk contract so the reset/cache commands keep their semantics.
 *
 * Binary layout (little-endian), version CURSRJ03:
 *   [0, 8)     magic "CURSRJ03"
 *   [8, 12)    scopeLen = 64
 *   [12, 76)   scope (64 ASCII hex chars)
 *   [76, 84)   savedAtMs (UInt64)
 *   [84, 92)   lastAccessMs (UInt64)
 *   [92, 96)   flags (UInt32): bit0 sessionScoped, bit1 hasCheckpoint, bit2 midPause
 *   [96, 100)  blobCount (UInt32)
 *   [100, 108) reserved (zero)
 *   [108, 112) payloadLen (UInt32)
 *   [112, 112+payloadLen) payload (UTF-8 JSON summary)
 *   [112+payloadLen, +8) updatedSec (UInt64) — the expiry target readers poke
 *   [end-32, end) SHA-256 over every preceding byte
 *
 * Expiry is 48h on updatedSec. An applied prune replaces the record with the
 * 8-byte "CURSREXP" tombstone, so reclaimableBytes counts size - 8 per record.
 *
 * Liveness limitation, stated honestly: a scope counts as locked while an
 * engine instance in THIS process owns it. The Rust engine additionally held
 * cross-process lock files; the JS engine deliberately does not, because a
 * hard-killed host would leave stale locks that make expired records
 * unprunable forever. A live other process's expired record can therefore be
 * pruned; that process rebuilds its next turn from the transcript, exactly
 * like a journal miss.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCacheDir } from "../utils/cache-dir.js";
import { debugLog } from "./debug-log.js";

const MAGIC = "CURSRJ03";
const HEADER_BYTES = 112;
const TAIL_BYTES = 32;
const UPDATED_BYTES = 8;
const TOMBSTONE = Buffer.from("CURSREXP", "utf8");
const SCOPE_PATTERN = /^[a-f0-9]{64}$/;

export const SCOPE_RECORD_EXPIRY_SEC = 48 * 3600;
export const SCOPE_CACHE_LIMIT_BYTES = 512 * 1024 * 1024;
export const SCOPE_CACHE_LIMIT_RECORDS = 4096;
export const SCOPE_CACHE_SCAN_LIMIT_ENTRIES = 10000;

const isScope = (scope: string) => SCOPE_PATTERN.test(scope);
const scopeFileName = (scope: string) => (isScope(scope) ? scope + ".bin" : undefined);

/** Scopes a live engine instance in this process currently owns. */
const liveScopes = new Map<string, Set<object>>();

export function holdScopeRecord(owner: object, scope: string): void {
  if (!isScope(scope)) return;
  let holders = liveScopes.get(scope);
  if (!holders) {
    holders = new Set();
    liveScopes.set(scope, holders);
  }
  holders.add(owner);
}

export function releaseScopeRecord(owner: object, scope: string): void {
  const holders = liveScopes.get(scope);
  if (!holders) return;
  holders.delete(owner);
  if (!holders.size) liveScopes.delete(scope);
}

export function scopeRecordIsLive(scope: string): boolean {
  return liveScopes.has(scope);
}

export interface ScopeRecordSummary {
  conversationId?: string;
  sessionScoped: boolean;
  hasCheckpoint: boolean;
  midPause: boolean;
  blobCount: number;
  blobBytes: number;
}

/** The record directory the Pi host convention uses; undefined without a usable cache root. */
export function defaultScopeCacheDir(): string | undefined {
  const root = getCacheDir();
  return root ? join(root, "pi", "rust-sessions-v1") : undefined;
}

export function writeScopeRecord(scope: string, cacheDir: string, summary: ScopeRecordSummary): boolean {
  const name = scopeFileName(scope);
  if (!name) return false;
  const payload = Buffer.from(JSON.stringify(summary), "utf8");
  const record = Buffer.alloc(HEADER_BYTES + payload.length + UPDATED_BYTES + TAIL_BYTES);
  record.write(MAGIC, 0, "utf8");
  record.writeUInt32LE(64, 8);
  record.write(scope, 12, "utf8");
  const nowMs = Date.now();
  record.writeBigUInt64LE(BigInt(nowMs), 76);
  record.writeBigUInt64LE(BigInt(nowMs), 84);
  record.writeUInt32LE(
    (summary.sessionScoped ? 1 : 0) | (summary.hasCheckpoint ? 2 : 0) | (summary.midPause ? 4 : 0),
    92,
  );
  record.writeUInt32LE(summary.blobCount, 96);
  record.writeUInt32LE(payload.length, 108);
  payload.copy(record, HEADER_BYTES);
  record.writeBigUInt64LE(BigInt(Math.floor(nowMs / 1000)), HEADER_BYTES + payload.length);
  createHash("sha256").update(record.subarray(0, -TAIL_BYTES)).digest().copy(record, record.length - TAIL_BYTES);
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const path = join(cacheDir, name);
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, record, { mode: 0o600 });
    renameSync(tmp, path);
    return true;
  } catch (error) {
    debugLog("scope_record.write_failed", {
      scope: scope.slice(0, 8),
      message: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export function deleteScopeRecord(scope: string, cacheDir: string | undefined): void {
  const name = scopeFileName(scope);
  if (!name || !cacheDir) return;
  try {
    unlinkSync(join(cacheDir, name));
  } catch {
    // absent is fine
  }
}

interface ScopeRecordHead {
  kind: "fresh" | "expired" | "corrupt";
  updatedSec: number;
  size: number;
}

function readScopeRecordHead(path: string, nowSec: number): ScopeRecordHead {
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch {
    return { kind: "corrupt", updatedSec: 0, size: 0 };
  }
  try {
    if (
      data.length < HEADER_BYTES + UPDATED_BYTES + TAIL_BYTES ||
      data.subarray(0, 8).toString("utf8") !== MAGIC ||
      data.readUInt32LE(8) !== 64
    ) {
      return { kind: "corrupt", updatedSec: 0, size: data.length };
    }
    const payloadLength = data.readUInt32LE(108);
    const updatedOffset = HEADER_BYTES + payloadLength;
    if (updatedOffset + UPDATED_BYTES > data.length - TAIL_BYTES) {
      return { kind: "corrupt", updatedSec: 0, size: data.length };
    }
    if (
      !createHash("sha256")
        .update(data.subarray(0, -TAIL_BYTES))
        .digest()
        .equals(data.subarray(-TAIL_BYTES))
    ) {
      return { kind: "corrupt", updatedSec: 0, size: data.length };
    }
    const updatedSec = Number(data.readBigUInt64LE(updatedOffset));
    return {
      kind: nowSec - updatedSec >= SCOPE_RECORD_EXPIRY_SEC ? "expired" : "fresh",
      updatedSec,
      size: data.length,
    };
  } catch {
    return { kind: "corrupt", updatedSec: 0, size: data.length };
  }
}

export interface ScopeCacheReport {
  scanned: number;
  skipped: number;
  expired: number;
  applied: number;
  reclaimableBytes: number;
  committedBytes: number;
  limitBytes: number;
  records: number;
  limitRecords: number;
  directoryEntries: number;
  scanLimitEntries: number;
}

export function emptyScopeCacheReport(): ScopeCacheReport {
  return {
    scanned: 0,
    skipped: 0,
    expired: 0,
    applied: 0,
    reclaimableBytes: 0,
    committedBytes: 0,
    limitBytes: SCOPE_CACHE_LIMIT_BYTES,
    records: 0,
    limitRecords: SCOPE_CACHE_LIMIT_RECORDS,
    directoryEntries: 0,
    scanLimitEntries: SCOPE_CACHE_SCAN_LIMIT_ENTRIES,
  };
}

/**
 * Scan a record directory root-wide: the scope only anchors the root. Dry runs
 * are byte/mode/mtime inert; apply tombstones expired, unlocked records.
 * Locked (live engine in this process), corrupt and fresh records are skipped,
 * and tombstones are retained rather than deleted.
 */
export function scanScopeCache(
  cacheDir: string,
  options: { apply: boolean; now?: number },
): ScopeCacheReport {
  const report = emptyScopeCacheReport();
  const nowSec = Math.floor((options.now ?? Date.now()) / 1000);
  let entries: string[];
  try {
    entries = readdirSync(cacheDir);
  } catch {
    return report;
  }
  report.directoryEntries = entries.length;
  let committedBytes = 0;
  for (const entry of entries) {
    if (!/^[a-f0-9]{64}\.bin$/.test(entry)) continue;
    report.records += 1;
    if (report.scanned >= SCOPE_CACHE_SCAN_LIMIT_ENTRIES) continue;
    report.scanned += 1;
    const path = join(cacheDir, entry);
    const scope = entry.slice(0, 64);
    const head = readScopeRecordHead(path, nowSec);
    if (head.kind === "corrupt") {
      report.skipped += 1;
      continue;
    }
    if (scopeRecordIsLive(scope)) {
      report.skipped += 1;
      committedBytes += head.size;
      continue;
    }
    if (head.kind === "expired") {
      report.expired += 1;
      report.reclaimableBytes += head.size - TOMBSTONE.length;
      if (options.apply) {
        try {
          const tmp = `${path}.${process.pid}.tmp`;
          writeFileSync(tmp, TOMBSTONE, { mode: 0o600 });
          renameSync(tmp, path);
          report.applied += 1;
        } catch (error) {
          debugLog("scope_record.tombstone_failed", {
            scope: scope.slice(0, 8),
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      continue;
    }
    report.skipped += 1;
    committedBytes += head.size;
  }
  report.committedBytes = committedBytes;
  return report;
}
