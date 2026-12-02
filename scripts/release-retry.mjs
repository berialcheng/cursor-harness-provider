/**
 * Bounded infra-only retry for the tagged publisher.
 *
 * GitHub's hosted pool intermittently fails to acquire a macOS arm64 runner
 * for publish.yml's build matrix (two of the first automated attempts). Each
 * time, the release stalled until a person re-ran it — the last human touch
 * in the unattended pipeline. release-retry.yml polls every ten minutes and
 * runs this under the same AUTOMATED_NPM_RELEASES switch.
 *
 * The decision is deliberately narrow and fails closed:
 *   - only publish.yml's NEWEST run is considered: an older failed run is
 *     always shadowed by any newer attempt, and retrying it could publish a
 *     version after a newer one — a rollback;
 *   - only its FIRST attempt (run_attempt === 1) is ever retried;
 *   - only a completed workflow_dispatch from a canonical vX.Y.Z tag;
 *   - only within six hours of the run;
 *   - only when NO job failed for a code reason: every non-success job must
 *     have been cancelled or hit a startup failure before any step ran, or
 *     the run failed with every job green (a GitHub-side error). Any job with
 *     a failed step — v0.4.1's host-version pin, v0.4.2's scope race — keeps
 *     the run untouched for people.
 *
 * A retry is a FULL re-run of the same run: every gate re-executes and the
 * same-run source/run/attempt identity stays inside one fresh attempt. A run
 * whose publish job already succeeded is never blindly double-published: the
 * re-run publisher reconciles against the registry and fails closed on any
 * provenance mismatch instead of moving latest backward.
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repository = "berialcheng/cursor-harness-provider";
const defaultMaxAgeMs = 6 * 60 * 60 * 1000;
const tagPattern = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Pure decision over the workflow-runs and jobs APIs. `runs` may arrive in any
 * order (the API sort is not trusted); `jobsOf(runId)` is only invoked after
 * every cheap gate passes. Total by design: malformed API data maps to a
 * no-retry decision instead of throwing — a wedged poll is worse than a
 * skipped one, and the next cycle retries the check.
 */
export function classifyInfraRetry(options) {
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? defaultMaxAgeMs;
  if (!Array.isArray(options.runs) || options.runs.length === 0) return { decision: "no-runs" };
  const candidates = options.runs.filter(isRecord);
  if (candidates.length === 0) return { decision: "no-runs" };
  const newest = [...candidates].sort((a, b) =>
    String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")) ||
    (Number(b.id || 0) - Number(a.id || 0)))[0];
  if (newest.status !== "completed") return { decision: "newest-in-progress" };
  if (newest.conclusion === "success") return { decision: "healthy" };
  if (newest.conclusion !== "failure") return { decision: "not-failed", conclusion: newest.conclusion ?? null };
  if (newest.event !== "workflow_dispatch") return { decision: "not-a-dispatch", event: newest.event ?? null };
  if (!tagPattern.test(String(newest.head_branch ?? ""))) {
    return { decision: "not-a-release-tag", head_branch: newest.head_branch ?? null };
  }
  const attempt = Number(newest.run_attempt);
  if (!Number.isSafeInteger(attempt) || attempt < 1) return { decision: "invalid-attempt" };
  if (attempt > 1) return { decision: "already-retried", attempt };
  const createdMs = Date.parse(String(newest.created_at ?? ""));
  if (!Number.isFinite(createdMs)) return { decision: "invalid-created-at" };
  const ageMs = now - createdMs;
  if (ageMs < 0 || ageMs > maxAgeMs) return { decision: "stale", ageMs: Math.max(ageMs, 0) };
  const runId = Number(newest.id);
  if (!Number.isSafeInteger(runId) || runId < 1) return { decision: "invalid-run-id" };
  const jobs = options.jobsOf(runId);
  if (!Array.isArray(jobs) || jobs.length === 0) return { decision: "invalid-jobs" };
  const infra = [], real = [];
  for (const job of jobs) {
    if (!isRecord(job)) return { decision: "invalid-jobs" };
    const name = String(job.name ?? "job");
    const conclusion = job.conclusion;
    if (conclusion === "success" || conclusion === "skipped") continue;
    const failedStep = Array.isArray(job.steps) &&
      job.steps.some(step => isRecord(step) && step.conclusion === "failure");
    if ((conclusion === "cancelled" || conclusion === "startup_failure") && !failedStep) {
      infra.push(name);
      continue;
    }
    real.push(name);
  }
  if (real.length) return { decision: "real-failure", jobs: real };
  if (!infra.length) return { decision: "retry", runId, cause: "workflow-level", jobs: [] };
  return { decision: "retry", runId, cause: "runner-acquisition", jobs: infra };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  try {
    if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_REPOSITORY !== repository) {
      throw new Error("Release infra retry runs only inside this repository's GitHub Actions");
    }
    if (env.AUTOMATED_NPM_RELEASES !== "true") {
      console.log(JSON.stringify({ decision: "disabled" }));
    } else {
      // gh reads GH_TOKEN from the environment; its value is never inspected here.
      const gh = args => execFileSync("gh", ["--hostname", "github.com", "api", "--method", ...args],
        { encoding: "utf8", env, timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
      const runs = JSON.parse(gh(["GET", `repos/${repository}/actions/workflows/publish.yml/runs`, "-f", "per_page=5"])).workflow_runs;
      const decision = classifyInfraRetry({
        runs: Array.isArray(runs) ? runs : [],
        jobsOf: id => JSON.parse(gh(["GET", `repos/${repository}/actions/runs/${id}/jobs`, "-f", "per_page=100"])).jobs,
      });
      if (decision.decision === "retry") {
        // Full re-run: the endpoint answers empty on success; a non-zero exit throws.
        gh(["POST", `repos/${repository}/actions/runs/${decision.runId}/rereun`]);
      }
      console.log(JSON.stringify(decision));
    }
  } catch (error) {
    console.error("Release infra retry failed: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
