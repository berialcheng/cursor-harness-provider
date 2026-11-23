// HTTP/2 transport for Cursor's AgentService/Run.
// Uses node:http2 for the bidirectional stream.

import http2 from "node:http2";
import { randomUUID } from "node:crypto";
import { frame } from "./codec.ts";

export interface OpenResult {
  session: http2.ClientHttp2Session;
  stream: http2.ClientHttp2Stream;
  status: number;
  headers: Record<string, string>;
}

/** Open an HTTP/2 Connect stream to Cursor's AgentService/Run. */
export function openH2(
  base: string,
  token: string,
  clientVersion: string,
  body: Buffer,
  signal?: AbortSignal,
  headerWaitMs = 15_000,
): Promise<OpenResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("cancelled")); return; }
    const u = new URL(base);
    let session: http2.ClientHttp2Session;
    try { session = http2.connect(u.origin); }
    catch (e) { reject(e); return; }

    let done = false;
    const fail = (e: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer!);
      try { session.destroy(); } catch {}
      reject(e);
    };

    const timer = setTimeout(() => fail(new Error("HTTP/2 headers timed out")), headerWaitMs);
    signal?.addEventListener("abort", () => fail(new Error("cancelled")), { once: true });

    const headers: Record<string, string> = {
      "content-type": "application/connect+proto",
      "connect-protocol-version": "1",
      authorization: `Bearer ${token}`,
      "x-cursor-client-version": clientVersion,
      "x-cursor-client-type": "cli",
      "x-ghost-mode": "true",
      "x-request-id": randomUUID(),
      "x-cursor-agent-allowed-tools": "mcp_tool_call,get_mcp_tools_tool_call",
    };

    const req = session.request({
      ":method": "POST",
      ":path": u.pathname.replace(/\/+$/, "") + "/agent.v1.AgentService/Run",
      ...headers,
    });

    req.on("error", fail);
    req.once("close", () => { if (!done) fail(new Error("HTTP/2 stream closed early")); });
    req.once("response", (h) => {
      if (done) return;
      done = true;
      clearTimeout(timer!);
      const headersOut: Record<string, string> = {};
      for (const [k, v] of Object.entries(h ?? {})) headersOut[k] = Array.isArray(v) ? v.join(", ") : String(v ?? "");
      resolve({ session, stream: req, status: Number(h[":status"]), headers: headersOut });
    });

    // Write the initial request frame
    req.write(frame(body));
    req.end();
  });
}

/** Write a message to the HTTP/2 stream (as a Connect frame). */
export function send(stream: http2.ClientHttp2Stream, msg: Buffer): void {
  if (!stream.destroyed && stream.writable) stream.write(frame(msg));
}

/** Close the HTTP/2 session and stream. */
export function close(session: http2.ClientHttp2Session, stream: http2.ClientHttp2Stream): void {
  try { stream.close(http2.constants.NGHTTP2_CANCEL); } catch {}
  try { session.close(); } catch {}
  setTimeout(() => { try { session.destroy(); } catch {} }, 1000).unref?.();
}
