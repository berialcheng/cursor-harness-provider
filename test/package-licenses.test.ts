import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
// @ts-expect-error Build tooling is intentionally plain JavaScript, not a public package API.
import { preparePackageLicenses, verifyPackagedLicenses } from "../scripts/package-licenses.mjs";

const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cursor-license-fixture-")); temporary.push(root);
  const put = (path: string, data: string | object) => {
    const file = join(root, path); mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
  };
  put("package.json", { version: "0.3.0", license: "MIT" });
  put("LICENSE", "MIT License\nCopyright project fixture\n");
  put("vendor/pi-cursor/LICENSE", "MIT License\nCopyright upstream fixture\n");
  for (const kind of ["native", "pi", "opencode"]) {
    put("packages/" + kind + "/package.json", { version: "0.3.0", license: "MIT", private: true });
    put("packages/" + kind + "/THIRD_PARTY_NOTICES.md", "Original notice: licenses/pi-cursor/LICENSE\n");
  }
  return { root, put };
}
function generate() {
  const f = fixture(); preparePackageLicenses(f.root); return f;
}
describe("package license distribution", () => {
  it("copies project/upstream texts unchanged and makes every package self-contained", () => {
    const f = generate();
    for (const kind of ["native", "pi", "opencode"]) {
      const base = join(f.root, "packages", kind);
      expect(readFileSync(join(base, "LICENSE"))).toEqual(readFileSync(join(f.root, "LICENSE")));
      expect(readFileSync(join(base, "licenses/pi-cursor/LICENSE"))).toEqual(readFileSync(join(f.root, "vendor/pi-cursor/LICENSE")));
      expect(verifyPackagedLicenses(base, kind, f.root).kind).toBe(kind);
      const distribution = JSON.parse(readFileSync(join(base, "licenses/distribution.json"), "utf8"));
      expect(distribution.version).toBe("0.3.0");
      expect(distribution.files.map((file: { path: string }) => file.path)).toEqual(["pi-cursor/LICENSE"]);
    }
  });
  it("does not rewrite existing upstream attribution and produces deterministic manifests", () => {
    const f = generate(), path = join(f.root, "packages/pi/THIRD_PARTY_NOTICES.md");
    const notice = readFileSync(path), before = readFileSync(join(f.root, "packages/native/licenses/distribution.json"));
    preparePackageLicenses(f.root);
    expect(readFileSync(path)).toEqual(notice);
    expect(readFileSync(join(f.root, "packages/native/licenses/distribution.json"))).toEqual(before);
  });
  it("fails closed before output generation on version/license drift", () => {
    const f = fixture(); f.put("packages/pi/package.json", { version: "0.4.0", license: "MIT", private: true });
    expect(() => preparePackageLicenses(f.root)).toThrow(/Package version\/license mismatch/);
    expect(existsSync(join(f.root, "packages/native/LICENSE"))).toBe(false);
  });
  it("refuses to replace an unmanaged license directory", () => {
    const f = fixture(); f.put("packages/native/licenses/distribution.json", { generatedBy: "someone-else" });
    f.put("packages/native/licenses/keep.txt", "user-authored text");
    expect(() => preparePackageLicenses(f.root)).toThrow(/unmanaged license directory/);
    expect(readFileSync(join(f.root, "packages/native/licenses/keep.txt"), "utf8")).toBe("user-authored text");
  });
  it("does not follow a dangling package LICENSE link or create its external target", () => {
    const f = fixture(), outside = join(f.root, "outside-license");
    symlinkSync(outside, join(f.root, "packages/pi/LICENSE"));
    expect(() => preparePackageLicenses(f.root)).toThrow(/Non-regular notice path/);
    expect(existsSync(outside)).toBe(false);
  });
  it("preserves manually changed package copyrights instead of overwriting them", () => {
    const f = generate(); f.put("packages/pi/LICENSE", "Custom copyright");
    expect(() => preparePackageLicenses(f.root)).toThrow(/modified package LICENSE/);
    expect(readFileSync(join(f.root, "packages/pi/LICENSE"), "utf8")).toBe("Custom copyright");
  });
  it("detects tampered license contents in a packaged artifact", () => {
    const f = generate(); f.put("packages/native/licenses/pi-cursor/LICENSE", "changed");
    expect(() => verifyPackagedLicenses(join(f.root, "packages/native"), "native", f.root)).toThrow(/Project\/upstream license changed/);
  });
  it("rejects a substituted upstream license against the canonical source", () => {
    const f = generate(); f.put("vendor/pi-cursor/LICENSE", "MIT License\nDifferent upstream\n");
    expect(() => verifyPackagedLicenses(join(f.root, "packages/native"), "native", f.root)).toThrow(/Project\/upstream license changed/);
  });
  it("detects an omitted project LICENSE and unexpected files in generated license trees", () => {
    const f = generate(), base = join(f.root, "packages/pi"); rmSync(join(base, "LICENSE"));
    expect(() => verifyPackagedLicenses(base, "pi", f.root)).toThrow();
    f.put("packages/pi/LICENSE", readFileSync(join(f.root, "LICENSE"), "utf8"));
    f.put("packages/pi/licenses/unlisted.txt", "not inventoried");
    expect(() => verifyPackagedLicenses(base, "pi", f.root)).toThrow(/Unexpected license file/);
  });
  it("rejects symlinked license inputs instead of following them", () => {
    const f = fixture(), path = join(f.root, "vendor/pi-cursor/LICENSE");
    rmSync(path); symlinkSync(join(f.root, "LICENSE"), path);
    expect(() => preparePackageLicenses(f.root)).toThrow(/Non-regular notice path/);
  });
});
