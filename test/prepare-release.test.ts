import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error Build tooling is intentionally JavaScript.
import { isDistributablePath, nextVersion, parsePrepareArgs, planVersionFiles, prepareRelease, PrepareReleaseError, versionFiles } from "../scripts/prepare-release.mjs";

const temporary: string[] = [];
const repository = "berialcheng/cursor-harness-provider";
const initialSource = "fb6089e011b40f89c65bf66a4afcb43791040919";
const inputPaths = [...versionFiles] as string[];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });

function sourceFiles(version = "0.3.0") {
  const files = new Map<string, string>();
  const put = (path: string, value: unknown) => files.set(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
  const names = { native: "@cursor-harness-provider/native", pi: "@cursor-harness-provider/pi", opencode: "@cursor-harness-provider/opencode" };
  put("package.json", { name: "cursor-harness-provider", version, private: true, workspaces: ["packages/*"] });
  const packages: Record<string, unknown> = { "": { name: "cursor-harness-provider", version, workspaces: ["packages/*"] } };
  for (const [kind, name] of Object.entries(names)) {
    const dependencies = kind === "native" ? {} : { [names.native]: version };
    put("packages/" + kind + "/package.json", { name, version, dependencies, engines: { node: ">=22.19.0" } });
    packages["packages/" + kind] = { name, version, dependencies };
    packages["node_modules/" + name] = { resolved: "packages/" + kind, link: true };
  }
  packages["node_modules/third-party"] = { version: "1.2.3", integrity: "sha512-fixture", resolved: "https://example.invalid/never-fetched.tgz" };
  put("package-lock.json", { name: "cursor-harness-provider", version, lockfileVersion: 3, packages });
  put("release.config.json", { repository, platforms: [{ target: "aarch64-apple-darwin" }, { target: "x86_64-apple-darwin" }, { target: "x86_64-unknown-linux-gnu" }] });
  put("CHANGELOG.md", "# Changelog\n\n## " + version + "\n\n- Existing history.\n");
  return files;
}
function unconfigure(args: string[]) {
  let index = 0;
  while (args[index] === "--no-replace-objects" || args[index] === "-c") index += args[index] === "-c" ? 2 : 1;
  return args.slice(index);
}
type Run = { id: number; event: string; head_sha: string; head_branch: string };
type Tag = { object: string; commit: string };
function fixture({ version = "0.3.0", change = "packages/pi/src/extension.ts", message = "fix(pi): retain the host gate", tag = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cursor-prepare-test-"))); temporary.push(root);
  // No global/user Git configuration, hooks, credential stores or real identity.
  const gitEnv = { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LANG: "C" };
  const rawGit = (args: string[]) => execFileSync("git", ["-c", "user.name=release fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const put = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  rawGit(["init", "--initial-branch=main"]);
  const originals = sourceFiles(version);
  for (const [path, text] of originals) put(path, text);
  put("packages/pi/src/extension.ts", "export const fixture = 0;\n");
  rawGit(["add", "."]); rawGit(["commit", "--no-verify", "-m", "chore: initialize synthetic release fixture"]);
  const baseline = rawGit(["rev-parse", "HEAD"]).trim();
  const tags = new Map<string, Tag>();
  if (tag) { rawGit(["tag", "v" + version]); tags.set("v" + version, { object: baseline, commit: baseline }); }
  put(change, "accepted fixture change\n"); rawGit(["add", "--", change]); rawGit(["commit", "--no-verify", "-m", message]);
  const source = rawGit(["rev-parse", "HEAD"]).trim();
  const state = { main: source, tags, runs: [] as Run[], dispatches: 0, pushes: 0 };
  const env: Record<string, string> = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: repository, GITHUB_REF: "refs/heads/main", GITHUB_WORKFLOW_REF: repository + "/.github/workflows/auto-release.yml@refs/heads/main", GITHUB_EVENT_NAME: "push", GITHUB_SHA: source, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1", AUTOMATED_NPM_RELEASES: "true" };
  const git = vi.fn((args: string[], options: { env: typeof env }): string => {
    expect(options.env).toBe(env);
    const command = unconfigure(args);
    if (command[0] === "ls-remote") {
      expect(command[1]).toBe("https://github.com/" + repository + ".git");
      const refs: Record<string, string> = { "refs/heads/main": state.main };
      for (const [name, value] of state.tags) {
        refs["refs/tags/" + name] = value.object;
        if (value.object !== value.commit) refs["refs/tags/" + name + "^{}"] = value.commit;
      }
      return command.slice(2).filter(ref => refs[ref]).map(ref => refs[ref] + "\t" + ref + "\n").join("");
    }
    if (command[0] === "push") {
      expect(command.slice(1, 4)).toEqual(["--atomic", "--porcelain", "https://github.com/" + repository + ".git"]);
      expect(command.join(" ")).not.toMatch(/--force|--mirror|--delete|\+refs/);
      const commit = command[4].split(":")[0], ref = command[5].split(":")[0], name = ref.slice("refs/tags/".length);
      expect(rawGit(["rev-parse", commit + "^"]).trim()).toBe(state.main);
      expect(state.tags.has(name)).toBe(false);
      state.main = commit; state.tags.set(name, { object: rawGit(["rev-parse", ref]).trim(), commit }); state.pushes++;
      return "synthetic atomic push accepted\n";
    }
    if (command[0] === "fetch") {
      expect(command).toContain("--no-write-fetch-head");
      expect(command[3]).toBe("https://github.com/" + repository + ".git");
      // Objects are already in this isolated fixture. Never invoke real fetch.
      return "";
    }
    return rawGit(args);
  });
  const gh = vi.fn((args: string[], options: { env: typeof env }): string => {
    expect(options.env).toBe(env);
    if (args[0] === "api") {
      expect(args).toContain("repos/" + repository + "/actions/workflows/publish.yml/runs");
      expect(args).toContain("--hostname");
      return JSON.stringify({ total_count: state.runs.length, workflow_runs: state.runs });
    }
    expect(args.slice(0, 3)).toEqual(["workflow", "run", "publish.yml"]);
    const name = args[args.indexOf("--ref") + 1];
    expect(state.tags.has(name)).toBe(true);
    state.dispatches++;
    state.runs.push({ id: 300 + state.dispatches, event: "workflow_dispatch", head_sha: state.tags.get(name)!.commit, head_branch: name });
    return "";
  });
  const options = { projectRoot: root, env, force: false, preview: false };
  return { root, originals, source, baseline, state, env, options, git, gh, rawGit, put, run: () => prepareRelease(options, { git, gh }) };
}
function useLocalBareRemote(f: ReturnType<typeof fixture>, beforePush?: (remote: string) => void) {
  const remote = realpathSync(mkdtempSync(join(tmpdir(), "cursor-prepare-bare-"))); temporary.push(remote);
  f.rawGit(["init", "--bare", remote]);
  f.rawGit(["push", remote, f.source + ":refs/heads/main", "refs/tags/v0.3.0:refs/tags/v0.3.0"]);
  const implementation = f.git.getMockImplementation()!, hookDirectories: string[] = [];
  f.git.mockImplementation((args, options) => {
    const command = unconfigure(args);
    if (["ls-remote", "push", "fetch"].includes(command[0])) {
      if (command[0] === "push") {
        const hooks = args.filter(arg => arg.startsWith("core.hooksPath=")).at(-1)!.slice("core.hooksPath=".length);
        hookDirectories.push(hooks);
        expect(existsSync(join(hooks, "pre-push"))).toBe(true);
        beforePush?.(remote);
      }
      // Redirect the transport itself, not just the advertised ref result. Every
      // real push here goes exclusively to this fixture's local bare repository.
      const output = f.rawGit(args.map(arg => arg === "https://github.com/" + repository + ".git" ? remote : arg));
      if (command[0] === "push") {
        const commit = command[4].split(":")[0], ref = command[5].split(":")[0];
        f.state.main = commit; f.state.tags.set(ref.slice("refs/tags/".length), { object: f.rawGit(["rev-parse", ref]).trim(), commit }); f.state.pushes++;
      }
      return output;
    }
    return implementation(args, options);
  });
  return { remote, hookDirectories };
}
function errorFrom(run: () => unknown): InstanceType<typeof PrepareReleaseError> {
  try { run(); } catch (error) { expect(error).toBeInstanceOf(PrepareReleaseError); return error as InstanceType<typeof PrepareReleaseError>; }
  throw Error("Expected refusal");
}
const commands = (mock: ReturnType<typeof vi.fn>) => mock.mock.calls.map(([args]) => unconfigure(args));

describe("release version planning (builtins only)", () => {
  it("parses explicit boolean flags and rejects aliases, duplicates and prototype keys", () => {
    expect(parsePrepareArgs([])).toEqual({ force: false, preview: false });
    expect(parsePrepareArgs(["--force", "true", "--preview", "false"])).toEqual({ force: true, preview: false });
    for (const args of [["--force"], ["--force", "1"], ["--preview=true"], ["--preview", "TRUE"], ["--force", "true", "--force", "false"], ["--version", "0.3.1"], ["toString", "true"], ["__proto__", "true"]]) expect(() => parsePrepareArgs(args)).toThrow();
  });
  it("uses stable semver: patches by default, features minor, 0.x breaking minor and stable breaking major", () => {
    for (const [current, messages, version] of [
      ["0.3.0", [], "0.3.1"], ["1.2.3", ["fix: repair"], "1.2.4"], ["0.3.9", ["feat(pi): add routing"], "0.4.0"],
      ["0.3.0", ["feat!: change contract"], "0.4.0"], ["1.3.4", ["fix(core)!: remove API"], "2.0.0"],
      ["1.3.4", ["fix: revise\n\nBREAKING CHANGE: incompatible"], "2.0.0"], ["0.3.0", ["fix: revise\n\nBREAKING-CHANGE: incompatible"], "0.4.0"],
    ] as const) expect(nextVersion(current, messages)).toBe(version);
    for (const version of ["0.3.0-next.1", "v0.3.0", "01.3.0", "1.2", "9007199254740992.0.0"]) expect(() => nextVersion(version)).toThrow();
  });
  it("excludes documentation, tests and workflow-only changes but includes shipped sources and locks", () => {
    for (const path of ["README.md", "CHANGELOG.md", "docs/releases.md", "test/release.test.ts", ".github/workflows/publish.yml", "packages/pi/README.md", "crates/retired/src/lib.rs", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "packages/pi/src/foo.test.ts", "scripts/test-packages.mjs"]) expect(isDistributablePath(path), path).toBe(false);
    for (const path of ["packages/pi/src/extension.ts", "package-lock.json", "package.json", "licenses/rust-archive/a/LICENSE.txt", "vendor/pi-cursor/index.ts", "LICENSE", "packages/pi/THIRD_PARTY_NOTICES.md", "scripts/prepare-release.mjs", "scripts/publish-release.mjs", "release.config.json"]) expect(isDistributablePath(path), path).toBe(true);
  });
  it("coordinates all versions without changing third-party lock bytes or unlisted files", () => {
    const files = sourceFiles(), original = new Map(files);
    const plan = planVersionFiles(files, { current: "0.3.0", version: "0.3.1", commits: [{ sha: "a".repeat(40), message: "fix: keep host ownership" }] });
    expect([...plan.keys()].sort()).toEqual([...versionFiles].sort());
    expect(files).toEqual(original);
    for (const path of ["package.json", "packages/native/package.json", "packages/pi/package.json", "packages/opencode/package.json"]) expect(JSON.parse(plan.get(path)).version).toBe("0.3.1");
    for (const kind of ["pi", "opencode"]) expect(JSON.parse(plan.get("packages/" + kind + "/package.json")).dependencies["@cursor-harness-provider/native"]).toBe("0.3.1");
    const before = JSON.parse(files.get("package-lock.json")!), after = JSON.parse(plan.get("package-lock.json"));
    expect(after.version).toBe("0.3.1"); expect(after.packages[""].version).toBe("0.3.1");
    for (const kind of ["native", "pi", "opencode"]) expect(after.packages["packages/" + kind].version).toBe("0.3.1");
    expect(after.packages["node_modules/third-party"]).toEqual(before.packages["node_modules/third-party"]);
    expect(plan.get("CHANGELOG.md")).toContain("## 0.3.1\n\n- fix: keep host ownership (aaaaaaa)");
  });
  it("accepts the repository's actual formats without writes or toolchain/npm invocation", () => {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const files = new Map(inputPaths.map(path => [path, readFileSync(join(root, path), "utf8")]));
    const current = JSON.parse(files.get("package.json")!).version, version = nextVersion(current);
    const plan = planVersionFiles(files, { current, version });
    expect(plan.size).toBe(versionFiles.length);
  });
  it("fails closed on drift, ranges, duplicate keys and changelog collisions", () => {
    const mutations: Array<(files: Map<string, string>) => void> = [
      files => files.set("packages/pi/package.json", files.get("packages/pi/package.json")!.replace('"0.3.0"', '"0.4.0"')),
      files => files.set("packages/opencode/package.json", files.get("packages/opencode/package.json")!.replace('"@cursor-harness-provider/native": "0.3.0"', '"@cursor-harness-provider/native": "^0.3.0"')),
      files => files.set("package-lock.json", files.get("package-lock.json")!.replace('"lockfileVersion": 3', '"lockfileVersion": 2')),
      files => files.set("package.json", files.get("package.json")!.replace('"version": "0.3.0"', '"version": "0.3.0", "version": "0.3.0"')),
      files => files.set("CHANGELOG.md", files.get("CHANGELOG.md")! + "\n## 0.3.1\n\nAlready exists.\n"),
      files => files.set("CHANGELOG.md", files.get("CHANGELOG.md")!.replace("## 0.3.0", "## 0.4.0")),
    ];
    for (const mutate of mutations) {
      const files = sourceFiles(); mutate(files); const before = new Map(files);
      expect(() => planVersionFiles(files, { current: "0.3.0", version: "0.3.1" })).toThrow();
      expect(files).toEqual(before);
    }
    expect(() => planVersionFiles(sourceFiles(), { current: "0.3.0", version: "0.2.9" })).toThrow(/newer/);
  });
});

describe("accepted-main release coordinator (isolated local Git; all GitHub/network boundaries mocked)", () => {
  it("stages only the allowlist, commits/tags once, atomically fast-forwards and explicitly dispatches true", () => {
    const f = fixture();
    const result = f.run();
    expect(result).toMatchObject({ outcome: "publisher-dispatched", source: f.source, version: "0.3.1", tag: "v0.3.1", publishNpm: true });
    expect(f.state.pushes).toBe(1); expect(f.state.dispatches).toBe(1);
    expect(f.rawGit(["rev-parse", "HEAD^"]).trim()).toBe(f.source);
    expect(f.rawGit(["status", "--porcelain"])).toBe("");
    expect(f.rawGit(["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).trim().split("\n").sort()).toEqual([...versionFiles].sort());
    expect(commands(f.git).find(args => args[0] === "add")).toEqual(["add", "--", ...versionFiles]);
    expect(f.gh.mock.calls.find(([args]) => args[0] === "workflow")![0]).toEqual(["workflow", "run", "publish.yml", "--ref", "v0.3.1", "-f", "version=0.3.1", "-f", "publish_npm=true", "--repo", repository]);
    expect(f.rawGit(["cat-file", "-p", "refs/tags/v0.3.1"])).toContain("Release-Source: " + f.source);
    expect(commands(f.git).every(args => !["config", "credential", "checkout"].includes(args[0]))).toBe(true);
    const pushArgs = f.git.mock.calls.find(([args]) => unconfigure(args)[0] === "push")![0];
    expect(pushArgs).toContain("credential.https://github.com.helper=!gh auth git-credential");
    expect(pushArgs).toContain("credential.helper=");
    expect(f.rawGit(["config", "--local", "--list"])).not.toContain("user.name=");
  });
  it("executes a real atomic fast-forward main/tag push offline and removes its command-local CAS hook", () => {
    const f = fixture(), local = useLocalBareRemote(f);
    expect(f.run().outcome).toBe("publisher-dispatched");
    expect(f.rawGit(["--git-dir=" + local.remote, "rev-parse", "refs/heads/main"]).trim()).toBe(f.state.main);
    expect(f.rawGit(["--git-dir=" + local.remote, "rev-parse", "v0.3.1^{commit}"]).trim()).toBe(f.state.main);
    expect(f.state.pushes).toBe(1); expect(f.state.dispatches).toBe(1);
    expect(local.hookDirectories).toHaveLength(1);
    expect(existsSync(local.hookDirectories[0])).toBe(false);
  });
  it("fences a concurrent remote rewind that a plain fast-forward push would otherwise accept", () => {
    const f = fixture(), local = useLocalBareRemote(f, remote => {
      f.rawGit(["--git-dir=" + remote, "update-ref", "refs/heads/main", f.baseline, f.source]);
    });
    expect(f.run().outcome).toBe("superseded");
    expect(f.rawGit(["--git-dir=" + local.remote, "rev-parse", "refs/heads/main"]).trim()).toBe(f.baseline);
    expect(f.rawGit(["--git-dir=" + local.remote, "tag", "--list"])).not.toContain("v0.3.1");
    expect(f.state.dispatches).toBe(0); expect(f.state.pushes).toBe(0); expect(f.gh).not.toHaveBeenCalled();
    expect(existsSync(local.hookDirectories[0])).toBe(false);
  });
  it("allows a forced initial 0.3.1 preview only on explicit dispatch, with the automatic publication flag off", () => {
    const f = fixture({ change: ".github/workflows/auto-release.yml", message: "ci: prepare release automation" });
    Object.assign(f.options, { force: true, preview: true }); Object.assign(f.env, { GITHUB_EVENT_NAME: "workflow_dispatch", AUTOMATED_NPM_RELEASES: "false" });
    expect(f.run()).toMatchObject({ outcome: "publisher-dispatched", version: "0.3.1", publishNpm: false });
    expect(f.gh.mock.calls.find(([args]) => args[0] === "workflow")![0]).toContain("publish_npm=false");
  });
  it("uses the exact published source fallback only for untagged 0.3.0", () => {
    const f = fixture({ tag: false }), implementation = f.git.getMockImplementation()!;
    f.git.mockImplementation((args, options) => {
      const command = unconfigure(args);
      if (command[0] === "rev-parse" && command[2] === initialSource + "^{commit}") return f.baseline + "\n";
      return implementation(args, options);
    });
    expect(f.run().version).toBe("0.3.1");
    expect(commands(f.git)).toContainEqual(["rev-parse", "--verify", initialSource + "^{commit}"]);
    const missing = fixture({ version: "0.4.0", tag: false });
    expect(() => missing.run()).toThrow(/baseline tag/); expect(missing.state.pushes).toBe(0);
  });
  it("does not release docs/tests/workflows, reverted code, or let a docs feature cause a minor bump", () => {
    for (const change of ["README.md", "test/new.test.ts", ".github/workflows/publish.yml"]) {
      const f = fixture({ change, message: "feat(docs): explain a feature" });
      expect(f.run().outcome).toBe("no-distributable-changes"); expect(f.state.pushes).toBe(0); expect(f.gh).not.toHaveBeenCalled();
    }
    const f = fixture();
    f.put("README.md", "Feature documentation\n"); f.rawGit(["add", "."]); f.rawGit(["commit", "-m", "feat(docs): explain the protocol"]);
    f.env.GITHUB_SHA = f.rawGit(["rev-parse", "HEAD"]).trim(); f.state.main = f.env.GITHUB_SHA;
    expect(f.run().version).toBe("0.3.1");
    const reverted = fixture();
    reverted.rawGit(["revert", "--no-edit", reverted.source]);
    reverted.env.GITHUB_SHA = reverted.rawGit(["rev-parse", "HEAD"]).trim(); reverted.state.main = reverted.env.GITHUB_SHA;
    expect(reverted.run().outcome).toBe("no-distributable-changes");
  });
  it("applies feature/breaking policies to distributable commit bodies", () => {
    for (const [version, message, expected] of [["0.3.0", "feat(pi): route an implemented capability", "0.4.0"], ["1.3.0", "fix(core): revise\n\nBREAKING CHANGE: change the API", "2.0.0"]]) {
      const f = fixture({ version, message }); expect(f.run().version).toBe(expected);
    }
  });
  it("includes accepted merge metadata and merge-resolution-only distributable changes in version selection", () => {
    const f = fixture({ change: "README.md", message: "docs: explain the project" });
    f.rawGit(["checkout", "-b", "fixture-feature"]);
    f.put("docs/feature.md", "Feature branch docs\n"); f.rawGit(["add", "."]); f.rawGit(["commit", "-m", "docs: describe a feature"]);
    f.rawGit(["checkout", "main"]);
    f.put("docs/main.md", "Main branch docs\n"); f.rawGit(["add", "."]); f.rawGit(["commit", "-m", "docs: update main"]);
    f.rawGit(["merge", "--no-commit", "--no-ff", "fixture-feature"]);
    f.put("packages/pi/src/extension.ts", "export const mergedResolution = true;\n"); f.rawGit(["add", "."]);
    f.rawGit(["commit", "-m", "feat(pi): route the merge resolution"]);
    f.env.GITHUB_SHA = f.rawGit(["rev-parse", "HEAD"]).trim(); f.state.main = f.env.GITHUB_SHA;
    expect(f.run().version).toBe("0.4.0");
    const changelog = readFileSync(join(f.root, "CHANGELOG.md"), "utf8");
    expect(changelog).toContain("feat(pi): route the merge resolution"); expect(changelog).not.toContain("docs: describe a feature");
  });
  it("refuses invalid runtime contexts before any git/gh execution and never reads a GH_TOKEN value", () => {
    const f = fixture();
    for (const change of [{ GITHUB_ACTIONS: "false" }, { GITHUB_REPOSITORY: "other/repo" }, { GITHUB_REF: "refs/heads/other" }, { GITHUB_WORKFLOW_REF: repository + "/.github/workflows/other.yml@refs/heads/main" }, { GITHUB_EVENT_NAME: "pull_request_target" }, { GITHUB_SHA: "not-a-sha" }, { GITHUB_RUN_ATTEMPT: "0" }, { AUTOMATED_NPM_RELEASES: "false" }]) {
      const env = { ...f.env, ...change };
      expect(() => prepareRelease({ ...f.options, env }, { git: f.git, gh: f.gh })).toThrow();
      expect(f.git).not.toHaveBeenCalled(); expect(f.gh).not.toHaveBeenCalled();
    }
    for (const flags of [{ force: true }, { preview: true }]) expect(() => prepareRelease({ ...f.options, ...flags }, { git: f.git, gh: f.gh })).toThrow(/workflow_dispatch/);
    Object.defineProperty(f.env, "GH_TOKEN", { enumerable: true, get: () => { throw Error("must never inspect credential values"); } });
    expect(f.run().outcome).toBe("publisher-dispatched");
  });
  it("refuses dirty/untracked/staged input or a mismatching SHA without any remote writes", () => {
    for (const kind of ["dirty", "untracked", "staged", "sha"]) {
      const f = fixture();
      if (kind === "sha") f.env.GITHUB_SHA = f.baseline;
      else { f.put(kind === "untracked" ? "untracked.txt" : "package.json", "unexpected change\n"); if (kind === "staged") f.rawGit(["add", "."]); }
      expect(() => f.run()).toThrow(/HEAD|clean/); expect(f.state.pushes).toBe(0); expect(f.gh).not.toHaveBeenCalled();
    }
  });
  it("safely stops a superseded input before writing files or tags", () => {
    const f = fixture(); f.state.main = "f".repeat(40);
    expect(f.run().outcome).toBe("superseded");
    expect(f.rawGit(["rev-parse", "HEAD"]).trim()).toBe(f.source); expect(f.state.pushes).toBe(0);
    expect(f.rawGit(["tag", "--list"])).not.toContain("v0.3.1"); expect(f.gh).not.toHaveBeenCalled();
    for (const [path, text] of f.originals) expect(readFileSync(join(f.root, path), "utf8")).toBe(text);
  });
  it("rechecks the remote CAS immediately before mutation", () => {
    const f = fixture(), implementation = f.git.getMockImplementation()!;
    let reads = 0;
    f.git.mockImplementation((args, options) => {
      if (unconfigure(args)[0] === "ls-remote" && ++reads === 3) f.state.main = "f".repeat(40);
      return implementation(args, options);
    });
    expect(f.run().outcome).toBe("superseded");
    expect(commands(f.git).some(args => ["add", "commit", "tag", "push"].includes(args[0]))).toBe(false);
    expect(f.rawGit(["status", "--porcelain"])).toBe("");
  });
  it("refuses symlinked version source before any version mutation", () => {
    const f = fixture();
    const path = join(f.root, "packages/pi/package.json"); rmSync(path); symlinkSync("../native/package.json", path);
    f.rawGit(["add", "."]); f.rawGit(["commit", "-m", "fix: accept invalid version input for negative test"]);
    f.env.GITHUB_SHA = f.rawGit(["rev-parse", "HEAD"]).trim(); f.state.main = f.env.GITHUB_SHA;
    expect(() => f.run()).toThrow(/symlinks/);
    expect(commands(f.git).some(args => ["add", "commit", "push"].includes(args[0]))).toBe(false);
  });
  it("rolls back files and only the allowlisted index entries when staging fails before a commit", () => {
    const f = fixture(), implementation = f.git.getMockImplementation()!;
    f.git.mockImplementation((args, options) => {
      if (unconfigure(args)[0] === "add") throw Error("synthetic secret child output");
      return implementation(args, options);
    });
    const error = errorFrom(f.run);
    expect(error.message).not.toContain("synthetic secret"); expect(f.rawGit(["status", "--porcelain"])).toBe("");
    for (const [path, text] of f.originals) expect(readFileSync(join(f.root, path), "utf8")).toBe(text);
    expect(f.rawGit(["rev-parse", "HEAD"]).trim()).toBe(f.source); expect(f.state.pushes).toBe(0);
    expect(readdirSync(f.root).some(name => name.startsWith(".prepare-release-"))).toBe(false);
  });
  it("does not retry or reset a local commit after an uncertain commit response", () => {
    const f = fixture(), implementation = f.git.getMockImplementation()!;
    f.git.mockImplementation((args, options) => {
      const output = implementation(args, options);
      if (unconfigure(args)[0] === "commit") throw Error("synthetic sensitive commit response");
      return output;
    });
    expect(errorFrom(f.run).audit.outcome).toBe("needs-reconciliation");
    expect(commands(f.git).filter(args => args[0] === "commit")).toHaveLength(1);
    expect(commands(f.git).some(args => args[0] === "reset")).toBe(false);
    expect(f.state.pushes).toBe(0); expect(f.rawGit(["rev-parse", "HEAD^"]).trim()).toBe(f.source);
  });
  it("observes an already-created matching source-parent tag idempotently without another push or dispatch", () => {
    const f = fixture(), first = f.run(); f.rawGit(["checkout", "--detach", f.source]);
    expect(f.run()).toMatchObject({ outcome: "publisher-run-observed", commit: first.commit, publisherRunIds: [301] });
    expect(f.state.dispatches).toBe(1); expect(f.state.pushes).toBe(1);
    expect(f.rawGit(["rev-parse", "HEAD"]).trim()).toBe(f.source);
  });
  it("can inspect a remote matching tag absent locally without creating or moving a local tag", () => {
    const f = fixture(); f.run(); f.rawGit(["checkout", "--detach", f.source]); f.rawGit(["tag", "-d", "v0.3.1"]);
    expect(f.run().outcome).toBe("publisher-run-observed");
    expect(commands(f.git).filter(args => args[0] === "fetch")).toHaveLength(1);
    expect(f.rawGit(["tag", "--list"])).not.toContain("v0.3.1");
  });
  it("never blindly redispatches when an existing tag has no observable publisher run", () => {
    const f = fixture(); f.run(); f.rawGit(["checkout", "--detach", f.source]); f.state.runs = [];
    const error = errorFrom(f.run);
    expect(error.message).toMatch(/no publisher run|without redispatch/); expect(error.audit.outcome).toBe("needs-reconciliation");
    expect(f.state.dispatches).toBe(1); expect(f.state.pushes).toBe(1);
  });
  it("does not repurpose a preview tag as publication or move a conflicting immutable tag", () => {
    const f = fixture(); f.env.GITHUB_EVENT_NAME = "workflow_dispatch"; f.options.preview = true;
    f.run(); f.rawGit(["checkout", "--detach", f.source]); f.options.preview = false;
    expect(() => f.run()).toThrow(/publication mode/); expect(f.state.dispatches).toBe(1);
    const conflict = fixture(); conflict.rawGit(["tag", "v0.3.1"]);
    expect(() => conflict.run()).toThrow(/annotated|bind/); expect(conflict.state.pushes).toBe(0);
    expect(conflict.rawGit(["rev-parse", "v0.3.1"]).trim()).toBe(conflict.source);
  });
  it("sanitizes an uncertain atomic push response and never retries or dispatches blindly", () => {
    const f = fixture(), implementation = f.git.getMockImplementation()!;
    f.git.mockImplementation((args, options) => {
      const output = implementation(args, options);
      if (unconfigure(args)[0] === "push") throw Object.assign(Error("synthetic private response"), { stdout: "synthetic private response", stderr: "synthetic private response" });
      return output;
    });
    const error = errorFrom(f.run);
    expect(error.audit.outcome).toBe("needs-reconciliation"); expect(error.message).not.toContain("synthetic private");
    expect(f.state.pushes).toBe(1); expect(f.state.dispatches).toBe(0);
    expect(commands(f.git).filter(args => args[0] === "push")).toHaveLength(1);
  });
  it("observes an accepted dispatch after its response was lost, without retrying", () => {
    const dispatched = fixture(), ghImplementation = dispatched.gh.getMockImplementation()!;
    dispatched.gh.mockImplementation((args, options) => {
      const output = ghImplementation(args, options);
      if (args[0] === "workflow") throw Error("synthetic private dispatch response");
      return output;
    });
    expect(dispatched.run().outcome).toBe("publisher-run-observed"); expect(dispatched.state.dispatches).toBe(1);
  });
  it("fences future retries when an uncertain dispatch has not appeared in GitHub yet", () => {
    const invisible = fixture(), invisibleImplementation = invisible.gh.getMockImplementation()!;
    invisible.gh.mockImplementation((args, options) => {
      if (args[0] === "workflow") { invisible.state.dispatches++; throw Error("synthetic private response"); }
      return invisibleImplementation(args, options);
    });
    expect(errorFrom(invisible.run).message).toMatch(/without redispatch/);
    invisible.rawGit(["checkout", "--detach", invisible.source]);
    expect(errorFrom(invisible.run).message).toMatch(/without redispatch/); expect(invisible.state.dispatches).toBe(1);
  });
  it("can reuse a validated local-only version tag after proven absence of a remote write", () => {
    const f = fixture(), implementation = f.git.getMockImplementation()!;
    f.git.mockImplementation((args, options) => {
      if (unconfigure(args)[0] === "push") throw Error("synthetic pre-write refusal");
      return implementation(args, options);
    });
    expect(() => f.run()).toThrow(/push outcome/); expect(f.state.pushes).toBe(0);
    f.rawGit(["checkout", "--detach", f.source]); f.git.mockImplementation(implementation);
    expect(f.run().outcome).toBe("publisher-dispatched"); expect(f.state.pushes).toBe(1); expect(f.state.dispatches).toBe(1);
  });
  it.each(["incomplete", "error", "invalid"])("stops on %s run observations without dispatch or leaking output", kind => {
    const f = fixture();
    f.gh.mockImplementation(() => {
      if (kind === "error") throw Error("synthetic credential-like private output");
      if (kind === "invalid") return "not JSON; synthetic credential-like private output";
      return JSON.stringify({ total_count: 101, workflow_runs: [] });
    });
    const error = errorFrom(f.run);
    expect(error.message).not.toContain("synthetic credential-like"); expect(f.state.dispatches).toBe(0);
    expect(error.audit.outcome).toBe("needs-reconciliation");
  });
  it("refuses a baseline tag mismatch/nonancestor or unreachable bootstrap without mutation", () => {
    const mismatch = fixture(); mismatch.state.tags.set("v0.3.0", { object: mismatch.source, commit: mismatch.source });
    expect(() => mismatch.run()).toThrow(/differs/); expect(mismatch.state.pushes).toBe(0);
    const absent = fixture({ tag: false });
    const error = errorFrom(absent.run); expect(error.message).toMatch(/Git operation/); expect(absent.state.pushes).toBe(0);
    expect(existsSync(join(absent.root, ".git", "FETCH_HEAD"))).toBe(false);
  });
});
