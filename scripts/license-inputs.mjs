/** Trusted notice-path and checksum inputs for package/license verification. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
export function safeParts(path) {
  if (typeof path !== "string" || !path || isAbsolute(path) || path.includes("\\") ||
      path.includes("\0") || path.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("Unsafe notice path: " + path);
  }
  return path.split("/");
}
export function readNotice(base, path) {
  const parts = safeParts(path);
  let current = base;
  if (!lstatSync(current).isDirectory() || lstatSync(current).isSymbolicLink()) throw new Error("Unsafe notice directory");
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) {
      throw new Error("Non-regular notice path: " + path);
    }
    if (i === parts.length - 1 && stat.size > 128 * 1024 * 1024) throw new Error("Oversized package/notice file");
  }
  const bytes = readFileSync(current);
  if (!bytes.length) throw new Error("Empty notice: " + path);
  return bytes;
}
