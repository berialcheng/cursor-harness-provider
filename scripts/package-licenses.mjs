/** Assemble self-contained package notices. No registry access or license rewriting. */
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readNotice, sha256 } from "./license-inputs.mjs";
export { readNotice, sha256 } from "./license-inputs.mjs";

export const packageKinds = ["native", "pi", "opencode"];
const generator = "cursor-harness-provider/package-licenses-v1";

export function preparePackageLicenses(projectRoot) {
  const project = JSON.parse(readNotice(projectRoot, "package.json"));
  const ownLicense = readNotice(projectRoot, "LICENSE");
  if (project.license !== "MIT" || !ownLicense.toString().startsWith("MIT License")) throw new Error("Review changed project license");
  const upstreamLicense = readNotice(projectRoot, "vendor/pi-cursor/LICENSE");

  // Validate all inputs before modifying generated package outputs.
  for (const kind of packageKinds) {
    const base = join(projectRoot, "packages", kind);
    const pkg = JSON.parse(readNotice(base, "package.json"));
    if (pkg.version !== project.version || pkg.license !== "MIT") throw new Error("Package version/license mismatch: " + kind);
    readNotice(base, "THIRD_PARTY_NOTICES.md");
    const destination = join(base, "licenses");
    let previous;
    // lstat also detects dangling links; existsSync would miss them and permit
    // writeFileSync to follow a dangling LICENSE link outside the package.
    if (lstatSync(destination, { throwIfNoEntry: false })) {
      previous = JSON.parse(readNotice(destination, "distribution.json"));
      if (previous.generatedBy !== generator) throw new Error("Refusing to replace unmanaged license directory: " + kind);
    }
    const ownPath = join(base, "LICENSE");
    if (lstatSync(ownPath, { throwIfNoEntry: false })) {
      const bytes = readNotice(base, "LICENSE");
      if (previous ? sha256(bytes) !== previous.projectLicenseSha256 : !bytes.equals(ownLicense)) {
        throw new Error("Refusing to overwrite modified package LICENSE: " + kind);
      }
    }
  }

  const result = [];
  for (const kind of packageKinds) {
    const base = join(projectRoot, "packages", kind);
    // Every package is self-contained: the project license plus the upstream
    // pi-cursor attribution it adapts. The runtime is pure JS; there are no
    // native-binary dependency inventories to redistribute.
    const files = new Map([["pi-cursor/LICENSE", upstreamLicense]]);
    const distribution = {
      generatedBy: generator, version: project.version,
      projectLicenseSha256: sha256(ownLicense),
      upstreamLicenseSha256: sha256(upstreamLicense),
      files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([path, bytes]) => ({ path, sha256: sha256(bytes) })),
    };
    const temporary = mkdtempSync(join(base, ".package-licenses-"));
    try {
      for (const [path, bytes] of files) {
        const file = join(temporary, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, bytes);
      }
      writeFileSync(join(temporary, "distribution.json"), JSON.stringify(distribution, null, 2) + "\n");
      rmSync(join(base, "licenses"), { recursive: true, force: true });
      renameSync(temporary, join(base, "licenses"));
      writeFileSync(join(base, "LICENSE"), ownLicense);
    } finally { rmSync(temporary, { recursive: true, force: true }); }
    result.push({ package: kind, licenseFiles: files.size });
  }
  return result;
}
/** Verify a complete license tree, including metadata and exact file membership. */
function verifyLicenseTree(directory, distribution, version, own, upstream) {
  if (distribution.generatedBy !== generator || distribution.version !== version ||
      distribution.projectLicenseSha256 !== sha256(own) || distribution.upstreamLicenseSha256 !== sha256(upstream)) {
    throw new Error("Invalid distribution license manifest");
  }
  const expected = new Set(["distribution.json"]);
  for (const file of distribution.files) {
    if (expected.has(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error("Invalid license file record");
    expected.add(file.path);
    if (sha256(readNotice(directory, file.path)) !== file.sha256) throw new Error("License checksum mismatch: " + file.path);
  }
  if (!expected.has("pi-cursor/LICENSE")) throw new Error("Upstream license not inventoried");
  if (!readNotice(directory, "pi-cursor/LICENSE").equals(upstream)) throw new Error("Upstream license changed");
  function visit(path, prefix = "") {
    for (const file of readdirSync(path, { withFileTypes: true })) {
      const name = prefix + file.name;
      if (file.isSymbolicLink()) throw new Error("Unexpected license symlink");
      if (file.isDirectory()) visit(join(path, file.name), name + "/");
      else if (!file.isFile() || !expected.delete(name)) throw new Error("Unexpected license file: " + name);
    }
  }
  const recorded = new Set(expected);
  visit(directory);
  if (expected.size) throw new Error("Missing inventoried license files");
  return recorded;
}
/** Verify extracted tarball contents against the canonical source. */
export function verifyPackagedLicenses(base, kind, projectRoot) {
  if (!packageKinds.includes(kind)) throw new Error("Unknown package kind");
  const own = readNotice(base, "LICENSE"), upstream = readNotice(base, "licenses/pi-cursor/LICENSE");
  if (!own.equals(readNotice(projectRoot, "LICENSE")) ||
      !upstream.equals(readNotice(projectRoot, "vendor/pi-cursor/LICENSE"))) throw new Error("Project/upstream license changed");
  if (!readNotice(base, "THIRD_PARTY_NOTICES.md").toString().includes("licenses/pi-cursor/LICENSE")) throw new Error("Upstream notice reference missing");
  const directory = join(base, "licenses"), pkg = JSON.parse(readNotice(base, "package.json"));
  const distribution = JSON.parse(readNotice(directory, "distribution.json"));
  const recorded = verifyLicenseTree(directory, distribution, pkg.version, own, upstream);
  return { kind, licenseFiles: recorded.size - 1 };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(preparePackageLicenses(fileURLToPath(new URL("../", import.meta.url))), null, 2));
}
