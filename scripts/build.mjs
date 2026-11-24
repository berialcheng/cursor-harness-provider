import { build } from "esbuild";
import { copyFile } from "node:fs/promises";
const targets = [
  { host: "native", entryPoints: ["packages/native/src/index.ts", "packages/native/src/lifecycle.ts"], outdir: "packages/native/dist" },
  { host: "opencode", entryPoints: ["packages/opencode/src/plugin.ts", "packages/opencode/src/model.ts"], outdir: "packages/opencode/dist" },
  { host: "pi", entryPoints: ["packages/pi/src/index.ts"], outdir: "packages/pi/dist" },
];
for (const target of targets) {
  const nativeExternal = [
      "node:crypto", "node:http2", "node:fs", "node:os", "node:path",
      "node:net", "node:tls", "node:http", "node:https",
      "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent",
    ];
    const external = target.host === "native" ? nativeExternal : undefined;
  const result = await build({ entryPoints: target.entryPoints, outdir: target.outdir, bundle: true, platform: "node", target: "node22", format: "esm", ...(external ? { external } : { packages: "external" }), sourcemap: true, metafile: true });
  // Keep the host-facing TS imports under Pi's public extension module mapping.
  if (target.host === "pi") await copyFile("packages/pi/src/extension.ts", "packages/pi/dist/extension.ts");
  for (const source of Object.keys(result.metafile.inputs)) {
    if (/test\/reference|reference-model\.ts|vendor\/pi-cursor\/src\/(stream|client)\//.test(source)) throw new Error("Production imported a JS inference engine: " + source);
    if (target.host !== "opencode" && source.includes("packages/opencode/")) throw new Error("Cross-host dependency: " + source);
    if (target.host !== "pi" && source.includes("packages/pi/")) throw new Error("Cross-host dependency: " + source);
  }
  for (const output of Object.values(result.metafile.outputs)) for (const dep of output.imports) {
    if (!dep.external) continue;
    // node:http2 is now used by the JS engine (replaces Rust transport).
    // @bufbuild/protobuf is now used by the JS engine (minjie's protocol layer).
    // @earendil-works/pi-ai is now used by the native JS engine (minjie's protocol layer).
    // if (target.host !== "pi" && dep.path.startsWith("@earendil-works/")) throw new Error("Pi dependency outside Pi adapter: " + dep.path);
    if (dep.path.startsWith("@opencode/")) throw new Error("OpenCode SDK must be type-only: " + dep.path);
  }
}
