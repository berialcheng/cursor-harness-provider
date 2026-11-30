// Model census: print what the pi and OpenCode adapters each make of the
// account's live Cursor discovery, and where the two views differ.
//
// Data source is pi's models-store snapshot (the provider embeds the raw
// discovery rows in the "auto" model's cursorNativeCatalog), so run pi once —
// or `pi --list-models` — to refresh it. No credentials are read or printed.
//
// Usage: npx tsx scripts/model-census.mts
// Override the store path with PI_MODELS_STORE=<path>.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const storePath = process.env.PI_MODELS_STORE?.trim() || join(homedir(), ".pi/agent/models-store.json");

const store = JSON.parse(readFileSync(storePath, "utf8")) as {
  cursor?: { models: Array<{ id: string; cursorNativeCatalog?: { rows: unknown[] } }> };
};
const cursorEntry = store.cursor?.models.find(model => model.id === "auto");
const rows = cursorEntry?.cursorNativeCatalog?.rows;
if (!rows?.length) {
  console.error(`No embedded Cursor discovery snapshot in ${storePath}.`);
  console.error("Start pi (or run `pi --list-models`) so the provider refreshes the catalog, then retry.");
  process.exit(1);
}

console.log(`store: ${storePath}`);
console.log(`live discovery rows (augment output): ${rows.length}`);

const { directCatalogModels, catalogModel } = await import("../packages/opencode/src/plugin.js");
const { CursorCatalog } = await import("../packages/pi/src/models.js");

// Pi view: apply() reproduces exactly what the provider publishes to the TUI.
const piCatalog = new CursorCatalog();
const piDefs = piCatalog.apply(JSON.stringify(rows), "census");
console.log(`\n=== Pi (dedupDefinitions): ${piDefs.length} rows ===`);
for (const id of piDefs.map(model => model.id).sort()) console.log(`  ${id}`);

// OpenCode view: processModels() reproduces the plugin's selectable inventory.
const opencode = directCatalogModels(rows as never).map(model => catalogModel(model));
console.log(`\n=== OpenCode (processModels): ${opencode.length} rows ===`);
for (const id of opencode.map(model => model.id as string).sort()) console.log(`  ${id}`);

const openIds = new Set(opencode.map(model => model.id as string));
const piIds = new Set(piDefs.map(model => model.id));
const onlyOpen = [...openIds].filter(id => !piIds.has(id)).sort();
const onlyPi = [...piIds].filter(id => !openIds.has(id)).sort();
console.log(`\nshared ids: ${[...openIds].filter(id => piIds.has(id)).length}`);
console.log(`only OpenCode (${onlyOpen.length}): ${onlyOpen.join(", ") || "-"}`);
console.log(`only Pi (${onlyPi.length}): ${onlyPi.join(", ") || "-"}`);
