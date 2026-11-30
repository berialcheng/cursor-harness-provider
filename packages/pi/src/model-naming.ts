/**
 * Single source for pi's `-mm` model-id spelling.
 *
 * Cursor names Max Mode rows `-max` / `-max-mode`, which collides with the
 * effort level `max`, so pi renames those segments to `-mm` in its published
 * ids. The mapping used to live as four separate regex chains (catalog
 * renamer, route() fallback, routing-table alias builder ×2) that had already
 * begun to drift; every spelling now goes through these two functions.
 */

/** Collapse Cursor's Max Mode naming (`-max` / `-max-mode`) into `-mm`. */
export function maxModeSuffix(id: string): string {
  if (id.endsWith("-max-mode")) return id.slice(0, -9) + "-mm";
  if (/-max-mode-/.test(id)) return id.replace(/-max-mode-/g, "-mm-");
  if (id.endsWith("-max")) return id.slice(0, -4) + "-mm";
  if (/-max-/.test(id)) return id.replace(/-max-/g, "-mm-");
  return id;
}

/**
 * Reverse of {@link maxModeSuffix} for a given original spelling. `"max"` maps
 * `-mm` back to `-max`, `"max-mode"` to `-max-mode` — route lookups try the
 * short form first, then the long form.
 */
export function expandMaxModeSuffix(id: string, style: "max" | "max-mode"): string {
  const to = style === "max-mode" ? "-max-mode" : "-max";
  return id.replace(/-mm-/g, `${to}-`).replace(/-mm$/, to);
}
