/** Offline tarball/real-host acceptance. No registry writes or host auth stores. */
import { execFileSync } from "node:child_process";
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packageKinds, readNotice } from "./package-licenses.mjs";
import { extractPackage, isolatedNpm } from "./pack-utils.mjs";
import { packPackageArtifact, verifyPackageArtifact } from "./package-artifacts.mjs";

const defaultRoot = fileURLToPath(new URL("../", import.meta.url));
function executable(name) {
  if (isAbsolute(name) || name.includes("/")) {
    const path = resolve(name); accessSync(path, constants.X_OK); return path;
  }
  for (const folder of (process.env.PATH || "").split(delimiter)) {
    const path = join(folder, name);
    try { accessSync(path, constants.X_OK); return path; } catch {}
  }
  throw new Error("Required packed-host executable unavailable: " + name);
}
function packageDirectory(entry, name) {
  let directory = dirname(realpathSync(entry));
  while (directory.includes("/node_modules/")) {
    const file = join(directory, "package.json");
    if (existsSync(file)) {
      const pkg = JSON.parse(readNotice(directory, "package.json"));
      if (pkg.name === name) {
        // Same 1.4-1.9 host range as the real-host suites: 1.4/1.5-era pins skipped
        // the freshly released 1.7 host (cff048a relaxed those suites; this peer
        // check missed the same relaxation).
        if (!/^1[.][4-9][.]/.test(pkg.version)) throw new Error("Unverified Pi peer SDK: " + name);
        return directory;
      }
    }
    directory = dirname(directory);
  }
  throw new Error("Cannot resolve provisioned host peer: " + name);
}
function hostPeer(piBinary, name) {
  const host = packageDirectory(piBinary, "@earendil-works/pi-coding-agent");
  if (name === "@earendil-works/pi-coding-agent") return host;
  // These SDKs expose ESM-only exports, so CJS require.resolve is not valid.
  // Follow the selected host installation\'s node_modules ancestry instead.
  let directory = host;
  while (true) {
    const manifest = join(directory, "node_modules", name, "package.json");
    if (existsSync(manifest)) return packageDirectory(manifest, name);
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error("Host peer dependency is not installed: " + name);
}

export function runPackagePreflight({ projectRoot = defaultRoot, archivesDirectory, outputDirectory } = {}) {
  const temporary = mkdtempSync(join(tmpdir(), "cursor-package-preflight-"));
  try {
    const npm = isolatedNpm(temporary);
    const packed = archivesDirectory ? null : packageKinds.map(kind => packPackageArtifact({
      source: join(projectRoot, "packages", kind), stagingDirectory: join(temporary, "stage-" + kind),
      outputDirectory: temporary, kind, projectRoot, npm,
    }));
    const summaries = [], archives = [];
    for (const kind of packageKinds) {
      const expected = JSON.parse(readNotice(join(projectRoot, "packages", kind), "package.json"));
      const pack = packed?.find(item => item.name === expected.name);
      if (packed && (!pack || pack.version !== expected.version || !/^[a-zA-Z0-9._-]+[.]tgz$/.test(pack.filename))) throw new Error("Unexpected package artifact");
      const archive = archivesDirectory ? join(archivesDirectory, kind + ".tgz") : join(temporary, pack.filename);
      readNotice(dirname(archive), archive.split("/").pop());
      archives.push(archive);
      const base = extractPackage(archive, join(temporary, "unpacked-" + kind));
      summaries.push(verifyPackageArtifact(base, kind, projectRoot));
    }

    const consumer = join(temporary, "consumer"); mkdirSync(consumer);
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "packed-consumer-fixture", private: true, type: "module" }));
    npm.run(["install", "--legacy-peer-deps", "--no-package-lock", ...archives], consumer);
    const installed = kind => join(consumer, "node_modules",
      JSON.parse(readNotice(join(projectRoot, "packages", kind), "package.json")).name);
    for (const kind of packageKinds) if (lstatSync(installed(kind)).isSymbolicLink()) throw new Error("Our package was linked instead of installed from its tarball");
    // Only host-provided SDK peers are linked, before any packed import: the
    // direct stateless path gave native's bundle a runtime
    // @earendil-works/pi-ai import, so the standalone load check needs its peer
    // present first. All three project packages above remain actual extracted
    // npm tarball installations, never workspace links.
    const piBinary = executable(process.env.CURSOR_NATIVE_PI_BINARY || "pi");
    for (const name of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"]) {
      const destination = join(consumer, "node_modules", name); mkdirSync(dirname(destination), { recursive: true });
      if (existsSync(destination)) throw new Error("Unexpected installed peer");
      symlinkSync(hostPeer(piBinary, name), destination, "dir");
    }
    const nativeName = JSON.parse(readNotice(join(projectRoot, "packages/native"), "package.json")).name;
    const output = execFileSync(process.execPath, ["--input-type=module", "--eval",
      "const n=await import(" + JSON.stringify(nativeName) + ");const e=n.createRustEngine();e.shutdown();console.log(n.nativeVersion());"], {
      cwd: consumer, env: { ...npm.env, PATH: "" },
      encoding: "utf8", timeout: 15000,
    }).trim();
    const version = JSON.parse(readNotice(projectRoot, "package.json")).version;
    if (output !== version) throw new Error("Packed native module did not load the expected version");
    writeFileSync(join(consumer, "check.ts"), "import { nativeVersion, type RustEngine } from " + JSON.stringify(nativeName) + ";\nconst version: string = nativeVersion();\nconst engine: RustEngine | undefined = undefined;\nvoid version; void engine;\n");
    const emptyTypes = join(temporary, "types"); mkdirSync(emptyTypes);
    // skipLibCheck: the shipped per-file d.ts surface references bundled
    // dependencies (@bufbuild/protobuf) and the pi-ai peer's own d.ts chain
    // (e.g. @google/genai expects DOM lib types); those library internals are
    // not this check's subject. check.ts and the public surface stay strict.
    execFileSync(process.execPath, [join(projectRoot, "node_modules/typescript/bin/tsc"), "--noEmit", "--skipLibCheck", "--strict", "--target", "ES2023", "--lib", "ES2023",
      "--module", "NodeNext", "--moduleResolution", "NodeNext", "--typeRoots", emptyTypes, join(consumer, "check.ts")],
      { cwd: consumer, env: npm.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

    const hostEnv = { ...npm.env,
      PATH: join(projectRoot, "node_modules/.bin") + delimiter + (process.env.PATH || ""),
      OPENCODE_BIN: executable(process.env.OPENCODE_BIN || "opencode"),
      CURSOR_NATIVE_PI_BINARY: piBinary,
      OPENCODE_CURSOR_REQUIRE_HOST: "1", CURSOR_NATIVE_REQUIRE_PI: "1",
      CURSOR_PACKED_OPENCODE_DIRECTORY: installed("opencode"),
      CURSOR_PACKED_PI_EXTENSION: join(installed("pi"), "dist/extension.ts"),
    };
    const hostOutput = execFileSync(process.execPath, [join(projectRoot, "node_modules/vitest/vitest.mjs"), "run",
      "test/opencode/opencode.test.ts", "test/pi/host.test.ts"],
      // Three sequential 75s cases per host file, plus transform/startup margin.
      { cwd: projectRoot, env: hostEnv, encoding: "utf8", timeout: 300000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    if (!/6 passed/.test(hostOutput) || /\bskipped\b/.test(hostOutput)) throw new Error("Packed-host flows did not all pass");
    // Keep the six release-required host cases unchanged, and additionally exercise
    // persisted model discovery, restart and an explicit image/Max route from the tarball.
    const capabilityOutput = execFileSync(process.execPath, [join(projectRoot, "node_modules/vitest/vitest.mjs"), "run", "test/pi/advanced-host.test.ts"],
      { cwd: projectRoot, env: hostEnv, encoding: "utf8", timeout: 300000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    if (!/1 passed/.test(capabilityOutput) || /\bskipped\b/.test(capabilityOutput)) throw new Error("Packed Pi catalog/restart/image/Max flow did not pass");
    const report = { packages: summaries, offlineInstall: true, lifecycleScriptsDisabled: true,
      packedEngineLoad: output, isolatedTypeConsumer: true,
      packedHostCases: 6, packedPiCapabilityCases: 1, peerSDKs: "external provisioned host peers; not bundled" };
    if (outputDirectory) {
      if (lstatSync(outputDirectory, { throwIfNoEntry: false })) throw new Error("Refusing to overwrite package output directory");
      mkdirSync(outputDirectory, { recursive: true });
      for (let i = 0; i < packageKinds.length; i++) copyFileSync(archives[i], join(outputDirectory, packageKinds[i] + ".tgz"));
      writeFileSync(join(outputDirectory, "preflight.json"), JSON.stringify(report, null, 2) + "\n");
    }
    return report;
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!["--archives", "--output"].includes(args[i]) || !args[i + 1]) throw new Error("Expected --archives/--output path");
    options[args[i] === "--archives" ? "archivesDirectory" : "outputDirectory"] = resolve(args[i + 1]);
  }
  console.log(JSON.stringify(runPackagePreflight(options), null, 2));
}
