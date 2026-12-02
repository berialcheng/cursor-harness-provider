// The infra-retry classifier is the trust boundary of release-retry.yml: it
// must decline every failure a code change could have caused (v0.4.1's
// host-version pin, v0.4.2's scope race) and accept only hosted acquisition
// flakes, at most once per run, newest run only.
import { describe, expect, it } from "vitest";
// @ts-expect-error Build tooling is intentionally JavaScript.
import { classifyInfraRetry } from "../scripts/release-retry.mjs";

const recent = "2026-12-02T20:00:00.000Z";
const now = Date.parse(recent) + 5 * 60 * 1000;
const run = (overrides: Record<string, unknown> = {}) => ({
  id: 46957569492, status: "completed", conclusion: "failure", run_attempt: 1,
  event: "workflow_dispatch", head_branch: "v0.4.3", created_at: recent, ...overrides,
});
const job = (name: string, conclusion: string, failedStep = false) => ({
  name, conclusion,
  ...(conclusion === "cancelled" || conclusion === "startup_failure" ? { steps: [] } : {}),
  ...(failedStep ? { steps: [{ name: "s", conclusion: "failure" }] } : {}),
});
const classify = (runs: unknown[], jobs: unknown[], options: Record<string, unknown> = {}) =>
  classifyInfraRetry({ runs, jobsOf: () => jobs, now, ...options });

describe("release infra retry classification", () => {
  it("retries the newest failed tag run when only hosted-runner acquisition failed", () => {
    const decision = classify([run()], [
      job("build (macos-15, darwin-arm64, aarch64-apple-darwin)", "cancelled"),
      job("build (macos-15-intel, darwin-x64, x86_64-apple-darwin)", "success"),
      job("build (ubuntu-22.04, linux-x64-gnu, x86_64-unknown-linux-gnu)", "success"),
      job("aggregate", "skipped"), job("verify-packed", "skipped"),
      job("publish-npm", "skipped"), job("verify-published", "skipped"),
    ]);
    expect(decision).toEqual({
      decision: "retry", runId: 46957569492, cause: "runner-acquisition",
      jobs: ["build (macos-15, darwin-arm64, aarch64-apple-darwin)"],
    });
  });
  it("retries a GitHub-side run failure when every completed job is green", () => {
    const decision = classify([run()], [job("source", "success"), job("build (a)", "success"), job("build (b)", "success")]);
    expect(decision).toEqual({ decision: "retry", runId: 46957569492, cause: "workflow-level", jobs: [] });
  });
  it("treats a startup failure before any step ran as infra", () => {
    expect(classify([run()], [job("build (macos-15)", "startup_failure")]).decision).toBe("retry");
  });
  it("never retries a failure a code change could have caused", () => {
    // v0.4.1 (compat-host pin) and v0.4.2 (scope race) both failed a step: the
    // classifier must leave those runs for people, whatever else is green.
    expect(classify([run()], [job("build (macos-15)", "cancelled"), job("build (macos-15-intel)", "failure")]).decision).toBe("real-failure");
    expect(classify([run()], [job("build (macos-15-intel)", "cancelled", true)]).decision).toBe("real-failure");
    expect(classify([run()], [job("publish-npm", "failure")]).decision).toBe("real-failure");
  });
  it("never touches an in-flight, healthy, cancelled or shadowed pipeline", () => {
    expect(classify([run({ status: "queued", conclusion: null })], []).decision).toBe("newest-in-progress");
    expect(classify([run({ conclusion: "success" })], []).decision).toBe("healthy");
    expect(classify([run({ conclusion: "cancelled" })], []).decision).toBe("not-failed");
    // The newest run shadows older failed ones: retrying an old tag could
    // publish it after a newer version — a rollback.
    expect(classify(
      [run({ id: 1, created_at: "2026-12-02T19:00:00.000Z" }),
       run({ id: 2, created_at: "2026-12-02T20:05:00.000Z", status: "queued", conclusion: null })], []).decision,
    ).toBe("newest-in-progress");
  });
  it("retries at most once and only fresh canonical tag dispatches", () => {
    expect(classify([run({ run_attempt: 2 })], []).decision).toBe("already-retried");
    expect(classify([run({ event: "push" })], []).decision).toBe("not-a-dispatch");
    expect(classify([run({ head_branch: "main" })], []).decision).toBe("not-a-release-tag");
    expect(classify([run({ head_branch: "v0.4.3-beta.1" })], []).decision).toBe("not-a-release-tag");
    expect(classify([run({ created_at: "2026-12-01T20:00:00.000Z" })], []).decision).toBe("stale");
  });
  it("maps malformed API data to no-retry decisions instead of throwing", () => {
    expect(classify([], []).decision).toBe("no-runs");
    expect(classify(["garbage", run()], [job("build (macos-15)", "cancelled")]).decision).toBe("retry");
    expect(classify([run({ run_attempt: "x" })], []).decision).toBe("invalid-attempt");
    expect(classify([run({ created_at: "not-a-date" })], []).decision).toBe("invalid-created-at");
    expect(classify([run({ id: "x" })], []).decision).toBe("invalid-run-id");
    expect(classify([run()], ["garbage"]).decision).toBe("invalid-jobs");
    expect(classify([run()], []).decision).toBe("invalid-jobs");
  });
  it("sorts unordered run lists newest-first before deciding", () => {
    const older = run({ id: 1, created_at: "2026-12-02T19:00:00.000Z" });
    const decision = classify([older, run()], [job("build (macos-15)", "cancelled")]);
    expect(decision).toEqual({
      decision: "retry", runId: 46957569492, cause: "runner-acquisition", jobs: ["build (macos-15)"],
    });
  });
});
