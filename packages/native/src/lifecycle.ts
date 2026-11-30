/** Host-independent bounds for asynchronous lifecycle work; no I/O or credentials. */
export interface DeadlineOptions {
  signal?: AbortSignal;
  timeoutMs: number;
  code: string;
  message: string;
}

/**
 * Reject with the signal's reason when it aborts. Shared by both hosts — the
 * copies had already drifted in error text. The DOMException matches pi's
 * AbortError expectations (stopReason "aborted").
 */
export function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { signal.removeEventListener("abort", onAbort); reject(new DOMException("Cursor request aborted", "AbortError")); };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) { onAbort(); return; }
    pending.then(v => { signal.removeEventListener("abort", onAbort); resolve(v); },
      e => { signal.removeEventListener("abort", onAbort); reject(e); });
  });
}

/**
 * Clamp a host-supplied auth timeout from its raw env string. Shared by both
 * hosts (pi and opencode each had an inline copy of the same Math.max/min
 * chain, with the same defaults and ceiling).
 */
export function clampAuthTimeoutMs(
  configured: string | undefined,
  defaultMs = 25_000,
  maxMs = 30_000,
): number {
  const parsed = Number(configured?.trim() || defaultMs);
  return Number.isFinite(parsed) ? Math.max(1, Math.min(maxMs, parsed)) : defaultMs;
}

export class DeadlineError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DeadlineError";
    this.code = code;
  }
}

/** Bound even dependencies that ignore cancellation, while observing their late settlement. */
export function withDeadline<T>(run: (boundedSignal: AbortSignal) => Promise<T>, options: DeadlineOptions): Promise<T> {
  const { signal, timeoutMs } = options;
  // A caller's cancellation is authoritative, including over invalid options.
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(new RangeError("timeoutMs must be positive and finite"));
  return new Promise<T>((resolve, reject) => {
    const bounded = new AbortController();
    const started = performance.now();
    let settled = false, timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const cancel = (reason: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      bounded.abort(reason);
      reject(reason);
    };
    const onAbort = () => cancel(signal!.reason);
    const fail = (error: unknown) => {
      if (signal?.aborted) { onAbort(); return; }
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const succeed = (value: T) => {
      if (signal?.aborted) { onAbort(); return; }
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const expire = () => {
      if (signal?.aborted) { onAbort(); return; }
      if (settled) return;
      const remaining = timeoutMs - (performance.now() - started);
      if (remaining > 0) { schedule(remaining); return; }
      cancel(new DeadlineError(options.code, options.message));
    };
    const schedule = (remaining: number) => {
      // Keep awaited headless work alive. Chunk long waits rather than letting
      // Node overflow a positive finite timeout into an immediate 1ms timer.
      timer = setTimeout(expire, Math.min(remaining, 2147483647));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    schedule(timeoutMs);
    try { Promise.resolve(run(bounded.signal)).then(succeed, fail); }
    catch (error) { fail(error); }
  });
}
