# P3 Unification Design

Specification for the two architectural changes selected (P3-1 Option C,
P3-2 Option A). The consistency probes in `test/pi/catalog-consistency.test.ts`
are the source of truth for the current differences; update them alongside
the implementation.

## P3-1C: Unify the compat path with the direct path

### Current state

```
Direct (stateless, default):
  Pi Context ──→ contextToCursorChatCompletionRequest ──→ native-core

Compat (chat mode, PI_CURSOR_CHAT=1):
  Pi Context
    → toNativeTranscript (pi/transcript.ts)
    → NativeTranscript JSON
    → engine.start() (crosses the RustEngine boundary)
    → toPiContext (js-engine/engine.ts)     ← converts BACK to Pi Context
    → contextToCursorChatCompletionRequest
    → native-core
```

### Documented losses (from the probes)

| Loss | Cause | Direct path behavior |
|------|-------|---------------------|
| `isError` flag on error tool results | `toPiContext` reads `p.isError`, but native format puts the error in `output.type` | Preserved (reads Pi's `isError` directly) |
| Images in tool results | `toPiContext` flattens `output.value` to `String()` | Preserved (reads Pi's content parts) |
| Original timestamps | `toPiContext` generates `Date.now()` for every message | Preserved (carries Pi's timestamp through) |

### Target state

Compat path skips the NativeTranscript round-trip entirely:

```
Compat (unified):
  Pi Context
    → [serialize to JSON, pass through engine bridge as-is]
    → [deserialize from JSON, no conversion needed]
    → contextToCursorChatCompletionRequest
    → native-core
```

### Implementation plan

1. **Change `StartInput.prompt` from `NativeTranscript` to Pi Context**.
   The js-engine's `toPiContext()` is deleted; the prompt field carries
   the Pi Context directly (messages + systemPrompt + tools).

2. **Update `pi/runtime.ts` compat path**.
   Instead of `toNativeTranscript(context)`, serialize the Pi Context's
   `{messages, systemPrompt, tools}` directly into the engine.start
   payload. The `requestAfterHook` validation needs to validate the new
   shape (it currently validates `prompt` as a NativeTranscript).

3. **Update `js-engine/engine.ts`**.
   Delete `toPiContext()`. The StartInput's prompt field IS the Pi Context
   (after JSON round-trip). Pass it directly to
   `createCursorNativeStream()`.

4. **Update compat tests**.
   The `payloads(h)` assertions in `test/pi/compat.test.ts` reference
   the NativeTranscript shape; they need to reference Pi Context instead.

5. **Delete `pi/transcript.ts`'s `toNativeTranscript`** (and the
   `NativeTranscript` type) once no consumer remains.

### What NOT to change

- The RustEngine/RustStream interface itself stays (it's the public API).
- The scope/fence/route-pin machinery in the compat path is untouched —
  only the data payload shape changes.
- The direct path is unchanged (it already has the target behavior).

---

## P3-2A: Pi consumes ProcessedModel directly

### Current state

Two parallel dedup pipelines with documented semantic differences:

| Aspect | `native/processing.ts processModels` | `pi/models.ts dedupDefinitions` |
|--------|-------------------------------------|--------------------------------|
| Parsing | `parseModelId` (effort + fast + thinking) | `parseEffort` (effort only, now shared) |
| Grouping | `(base, fast, thinking)` three-tuple | `parseEffort(id).base` |
| Max-mode | Restoration heuristic → standalone group | Collapsed into family group as level "max" |
| Representative | medium ?? "" ?? first | medium ?? no-effort ?? first |
| Merging | `effortMap` from effort names | `thinkingLevelMap` from entry routes |
| Output | `ProcessedModel` (flat) | `Model<Api>` (with routes) |

### Documented differences (from the probes)

- `family-max` with `requestedMaxMode: true`: native creates a standalone
  ProcessedModel; pi collapses it into the family thinkingLevelMap.
- Both agree on non-max group count, reachable levels, and representative
  metadata (context window, max tokens).

### Target state

Pi's `CursorCatalog.apply()` consumes `ProcessedModel[]` (the output of
`processModels()`) instead of raw `CursorModel` rows. Pi still builds its
own routes/thinkingLevelMap (that's pi-specific presentation), but the
dedup/grouping/representative-selection logic comes from native.

### Implementation plan

1. **Change `CursorCatalog.apply(raw: string)` to accept ProcessedModel[]**.
   The `raw` parameter currently holds JSON of CursorModel rows. Change it
   (or add an overload) to accept the already-deduped list.

2. **Replace pi's inline dedup with native's output**.
   Delete pi's `parseEffort`-based grouping loop, the `dedupDefinitions`
   function, and the sibling-linking logic that reconstructs what
   processModels already computed.

3. **Build routes on top of ProcessedModel**.
   The ProcessedModel's `effortMap` and `rawRoutingByEffort` provide
   exactly the data pi needs to build its routes. The mapping is:
   - `effortMap[piLevel]` → `routes[piLevel]`
   - `rawRoutingByEffort[effort]` → the actual CursorRoute

4. **Handle max-mode**.
   ProcessedModel's standalone `family-max` entry (from the restoration
   heuristic) needs to be re-collapsed into the family group's
   thinkingLevelMap with the `-mm` naming, preserving pi's current UX.
   This is the one place where pi's post-processing ADDS semantic value
   on top of native's output.

5. **Update the parameterized variant handling**.
   The parameterized block in pi's apply() operates on a different axis
   (metadata blocks, not effort groups) and is NOT replaced. It stays.

6. **Update probes and tests**.
   The consistency probes now assert equality instead of documenting
   differences. The models.test.ts fixtures may need adjustment.

### What NOT to change

- The parameterized variant system (opaque efforts, -variant- digest ids,
  exactOnly) — this is pi-specific and stays.
- The routes/thinkingLevelMap presentation layer — pi-specific, stays.
- The OpenCode adapter — already uses ProcessedModel directly.

---

## Execution order

1. P3-2A first (smaller scope, more contained).
2. P3-1C second (bigger blast radius, but simpler conceptually).
3. Both in a single branch, with the probes updated alongside.

## Estimated effort

- P3-2A: 2–3 hours (mostly in `pi/models.ts` apply() rewrite + tests)
- P3-1C: 3–4 hours (engine.ts + runtime.ts + compat tests + transcript.ts deletion)
- Total: one focused morning session
