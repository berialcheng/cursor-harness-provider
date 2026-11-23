// Minimal protobuf codec for Cursor's Connect/protobuf protocol.
// Adapted from caph42's codec.ts (MIT). Only what our JS engine needs.

import { createHash } from "node:crypto";

export const EMPTY = Buffer.alloc(0);

/** Build a protobuf message field by field. */
export class pb {
  private buf: Buffer[] = [];
  /** Length-delimited field (wire type 2). */
  bytes(num: number, data: Buffer): this { this.buf.push(this.tag(num, 2), this.len(data.length), data); return this; }
  /** String field (wire type 2). */
  str(num: number, s: string): this { return this.bytes(num, Buffer.from(s, "utf8")); }
  /** Varint field (wire type 0). */
  varint(num: number, n: number): this { this.buf.push(this.tag(num, 0), this.varintBytes(n)); return this; }
  /** Boolean field (wire type 0). */
  bool(num: number, b: boolean): this { return this.varint(num, b ? 1 : 0); }
  /** Finalize and return the encoded message. */
  done(): Buffer { return Buffer.concat(this.buf); }
  private tag(num: number, wire: number): Buffer { return this.varintBytes((num << 3) | wire); }
  private len(n: number): Buffer { return this.varintBytes(n); }
  private varintBytes(n: number): Buffer {
    const out: number[] = [];
    let v = n;
    while (v >= 128) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
    out.push(v);
    return Buffer.from(out);
  }
}

/** Parse protobuf fields from a buffer. Malformed tails are dropped. */
export interface Field { num: number; wire: number; n: number; data: Buffer; }
export function fields(b: Buffer | Uint8Array): Field[] {
  b = Buffer.isBuffer(b) ? b : Buffer.from(b ?? EMPTY);
  const out: Field[] = [];
  let i = 0;
  const uv = (): number => {
    let v = 0, m = 1;
    while (i < b.length) { const c = b[i++]; v += (c & 0x7f) * m; if (c < 0x80) return v; m *= 128; }
    return -1;
  };
  while (i < b.length) {
    const key = uv();
    if (key < 0) break;
    const num = Math.floor(key / 8), wire = key % 8;
    const f: Field = { num, wire, n: 0, data: EMPTY };
    if (wire === 0) { const v = uv(); if (v < 0) break; f.n = v; }
    else if (wire === 2) { const l = uv(); if (l < 0 || i + l > b.length) break; f.data = b.subarray(i, i + l); i += l; }
    else if (wire === 1) { if (i + 8 > b.length) break; f.data = b.subarray(i, i + 8); f.n = Number(b.readBigUInt64LE(i)); i += 8; }
    else if (wire === 5) { if (i + 4 > b.length) break; f.data = b.subarray(i, i + 4); f.n = b.readUInt32LE(i); i += 4; }
    else break;
    out.push(f);
  }
  return out;
}

export const field = (fs: Field[], num: number): Field | undefined => fs.find(f => f.num === num);
export const pbStr = (fs: Field[], num: number): string => field(fs, num)?.data.toString("utf8") ?? "";
export const pbNum = (fs: Field[], num: number): number => field(fs, num)?.n ?? 0;
export const pbBool = (fs: Field[], num: number): boolean => field(fs, num)?.n === 1;

/** Connect stream frame: a 5-byte header (flags + length) + message. */
export function frame(msg: Buffer): Buffer {
  const len = msg.length;
  const header = Buffer.alloc(5);
  header[0] = 0; // flags: normal data frame
  header.writeUInt32BE(len, 1);
  return Buffer.concat([header, msg]);
}

/** Parse Connect stream frames from a Node.js HTTP/2 stream. */
export async function* frames(stream: { on: (event: string, listener: (...args: any[]) => void) => void; once: (event: string, listener: (...args: any[]) => void) => void; } & AsyncIterable<any>): AsyncGenerator<{ end: boolean; data: Buffer }> {
  let buf = Buffer.alloc(0);
  let ended = false;
  let error: Error | null = null;
  const queue: Buffer[] = [];
  let resolve: (() => void) | null = null;

  stream.on("data", (chunk: Buffer) => { queue.push(chunk); resolve?.(); });
  stream.on("end", () => { ended = true; resolve?.(); });
  stream.on("error", (e: Error) => { error = e; resolve?.(); });

  const waitForData = (): Promise<void> => {
    if (queue.length > 0 || ended || error) return Promise.resolve();
    return new Promise<void>(r => { resolve = r; });
  };

  while (!ended && !error) {
    while (queue.length === 0 && !ended && !error) await waitForData();
    while (queue.length > 0) {
      buf = Buffer.concat([buf, queue.shift()!]);
      while (buf.length >= 5) {
        const flags = buf[0];
        const len = buf.readUInt32BE(1);
        if (buf.length < 5 + len) break;
        const data = buf.subarray(5, 5 + len);
        buf = buf.subarray(5 + len);
        if (flags & 2) { // end stream
          yield { end: true, data };
          return;
        }
        yield { end: false, data };
      }
    }
  }
  if (error) throw error;
}

/** Connect failure (end-stream JSON). */
export function failure(status: number, text: string): { status: number; message: string } {
  try { const e = JSON.parse(text); return { status: e.code ? Number(e.code) : status, message: e.message ?? text }; }
  catch { return { status, message: text.trim() || `HTTP ${status}` }; }
}

/** SHA-256 for blob deduplication. */
export const blobKey = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

/** google.protobuf.Value decoder. */
export function pbValue(fs: Field[]): unknown {
  for (const f of fs) {
    switch (f.num) {
      case 1: return null;
      case 2: return f.data.length === 8 ? f.data.readDoubleLE(0) : 0;
      case 3: return f.data.toString("utf8");
      case 4: return f.n !== 0;
      case 5: {
        const m: Record<string, unknown> = {};
        for (const e of fields(f.data)) {
          if (e.num !== 1) continue;
          const kv = fields(e.data);
          const v = field(kv, 2);
          m[pbStr(kv, 1)] = v ? pbValue(fields(v.data)) : null;
        }
        return m;
      }
      case 6: return fields(f.data).filter(e => e.num === 1).map(e => pbValue(fields(e.data)));
    }
  }
  return null;
}

/** google.protobuf.Value encoder. */
export function encodeValue(v: unknown): Buffer {
  const b = new pb();
  if (v === null || v === undefined) return b.varint(1, 0).done();
  if (typeof v === "number") { const d = Buffer.alloc(8); d.writeDoubleLE(v, 0); return b.bytes(2, d).done(); }
  if (typeof v === "string") return b.str(3, v).done();
  if (typeof v === "boolean") return b.bool(4, v).done();
  if (Array.isArray(v)) { const l = new pb(); for (const e of v) l.bytes(1, encodeValue(e)); return b.bytes(6, l.done()).done(); }
  if (typeof v === "object") { const st = new pb(); for (const k of Object.keys(v as object).sort()) st.bytes(1, new pb().str(1, k).bytes(2, encodeValue((v as Record<string, unknown>)[k])).done()); return b.bytes(5, st.done()).done(); }
  return b.varint(1, 0).done();
}
