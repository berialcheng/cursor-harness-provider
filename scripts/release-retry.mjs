/**
 * Bounded infra-only retry for the tagged publisher.
 *
 * GitHub's hosted pool intermittently fails to acquire the macOS arm64 runner
 * for publish.yml's jobs (v0.4.1's build, v0.4.2's build, v0.4.3's
 * verify-packed). Each time, the release stalled until a person re-ran it —
 * the last human touch in the unattended pipeline. release-retry.yml polls
 * every ten minutes and runs this under the same AUTOMATED_NPM_RELEASES
 * switch.
 *
 * The decision is deliberately narrow and fails closed:
 *   - only publish.yml's NEWEST run is considered: an older failed run is
 *     always shadowed by any newer attempt, and retrying it could publish a
 *     version after a newer one — a rollback;
 *   - only a completed workflow_dispatch from a canonical vX.Y.Z tag, within
 *     six hours, and only while its run_attempt is still 1 — a re-run attempt
 *     means a person is already driving that run;
 *   - at most two watcher dispatches per tag (three total, counting the
 *     coordinator's original), bounded by the tag's run count;
 *   - only when NO job failed for a code reason: every non-success job must
 *     have been cancelled or hit a startup failure before any step ran, or
 *     the run failed with every job green (a GitHub-side error). Any job with
 *     a failed step — v0.4.1's host-version pin, v0.4.2's scope race — keeps
 *     the run untouched for people.
 *
 * The retry action is a FRESH workflow_dispatch at the same immutable tag,
 * not the re-run REST endpoint: that endpoint answers 404 for the
 * repository's own GITHUB_TOKEN (observed on run 46974889380), while the
 * coordinator's dispatch shape with the same token provably starts publish
 * runs (every automated release so far was dispatched by github-actions[bot]).
 * The source gate re-verifies the tag's Release-Publish-Npm binding — a
 * preview tag redispatched as publish_npm=true fails closed at that gate —
 * every gate re-executes in the new run, and the publisher reconciles against
 * the registry before any write instead of moving latest backward.
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repository = "berialcheng/cursor-harness-provider";
const defaultMaxAgeMs = 6 * 60 * 60 * 1000;
const maxTagDispatches = 3;
const tagPattern = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Pure decision over the workflow-runs and jobs APIs. `runs` may arrive in any
 * order (the API sort is not trusted); `jobsOf(runId)` and
 * `tagRunCountOf(tag)` are only invoked after every cheaper gate passes.
 * Total by design: malformed API data maps to a no-retry decision instead of
 * throwing — a wedged poll is worse than a skipped one, and the next cycle
 * retries the check.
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
  const tag = String(newest.head_branch ?? "");
  if (!tagPattern.test(tag)) return { decision: "not-a-release-tag", head_branch: newest.head_branch ?? null };
  const attempt = Number(newest.run_attempt);
  if (!Number.isSafeInteger(attempt) || attempt < 1) return { decision: "invalid-attempt" };
  if (attempt > 1) return { decision: "already-retried", attempt };
  const createdMs = Date.parse(String(newest.created_at ?? ""));
  if (!Number.isFinite(createdMs)) return { decision: "invalid-created-at" };
  const ageMs = now - createdMs;
  if (ageMs < 0 || ageMs > maxAgeMs) return { decision: "stale", ageMs: Math.max(ageMs, 0) };
  const runId = Number(newest.id);
  if (!Number.isSafeInteger(runId) || runId < 1) return { decision: "invalid-run-id" };
  // The watcher dispatches fresh runs, so its own loop needs its own bound:
  // how many publish dispatches this tag already has (the coordinator's run
  // counts as the first). Beyond the cap the run stays for people.
  if (typeof options.tagRunCountOf !== "function") return { decision: "invalid-tag-count" };
  const tagRunCount = options.tagRunCountOf(tag);
  if (!Number.isSafeInteger(tagRunCount) || tagRunCount < 1) return { decision: "invalid-tag-count" };
  if (tagRunCount >= maxTagDispatches) return { decision: "already-retried", tagRunCount };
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
  if (!infra.length) return { decision: "retry", runId, version: tag.slice(1), cause: "workflow-level", jobs: [], tagRunCount };
  return { decision: "retry", runId, version: tag.slice(1), cause: "runner-acquisition", jobs: infra, tagRunCount };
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
        tagRunCountOf: tag => Number(JSON.parse(gh(["GET", `repos/${repository}/actions/workflows/publish.yml/runs`, "-f", `branch=${tag}`, "-f", "per_page=1"])).total_count),
        jobsOf: id => JSON.parse(gh(["GET", `repos/${repository}/actions/runs/${id}/jobs`, "-f", "per_page=100"])).jobs,
      });
      if (decision.decision === "retry") {
        execFileSync("gh", ["--hostname", "github.com", "workflow", "run", "publish.yml",
          "--ref", "v" + decision.version, "-f", "version=" + decision.version,
          "-f", "publish_npm=true", "--repo", repository],
          { encoding: "utf8", env, timeout: 120000, maxBuffer: 1 * 1024 * 1024 });
      }
      console.log(JSON.stringify(decision));
    }
  } catch (error) {
    console.error("Release infra retry failed: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
