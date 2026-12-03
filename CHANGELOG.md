# Changelog

## 0.4.7

- fix(release): extend post-upload reconciliation to the registry's propagation envelope (a214332)

## 0.4.6

- fix(pi): serialize overlapping session\_start handlers' compat registration (46edd4d)

## 0.4.5

- fix(pi): restore the persisted catalog before the session accepts prompts (47001a4)

## 0.4.4

- fix(ci): dispatch a fresh publisher instead of the re-run endpoint (3737399)

## 0.4.3

- fix(pi): pin the bootstrap auto route to the discovered wire identity (607b1aa)
- ci(release): re-run the tagged publisher automatically on infra-only failures (c1c45f4)

## 0.4.2

- Prepare a coordinated release (explicit force).

## 0.4.1

- fix(release): restore public npm registry sources in the lockfile (5ef4833)
- fix(native): keep parked tool bridges alive and restore engine operations (4f8fdb1)
- fix(pi): make every advertised catalog id routable in chat mode (2184373)

## 0.4.0

- feat(release): coordinate versions and publish directly via OIDC (5f4ee3b)
- ci(release): run unattended releases from immutable version tags (20d1c94)
- fix(release): block NODE\_PATH injection and widen read-only reconciliation (fe13c80)
- fix(release): surface attestation audit shape and pin the standalone verifier (8b1c6af)
- fix(release): audit text counts before attestation JSON diagnostics (561aa7a)
- fix(release): keep the audit flag set that verified the real release (c6f20ec)
- fix(release): keep exact saved deps for the lock entry check (2bc0747)
- fix(pi): downgrade grammar/require constrained sampling for codemode (8bc9c6d)
- fix(core): expose GLM 5.3 and other metadata-only Cursor models (c7ba66f)
- fix(pi): correct metadataOnly id-collision check in catalog apply (28b6ea2)
- fix(pi): clear route pin on abort to allow re-routing after interruption (c12e2c7)
- feat(pi): add PI\_CURSOR\_STATELESS env var to force stateless mode (fe905de)
- feat(pi): default to stateless mode, opt into chat via PI\_CURSOR\_CHAT=1 (da98fe1)
- fix(pi): revert to chat mode default; stateless cannot support tool turns (318e6f0)
- fix(core): allow stateless tool-turns; default to stateless mode (97dd839)
- wip: add pure-JS engine to replace Rust native module (9f1bc66)
- wip: fix HTTP/2 stream reading + correct endpoint + version (207fb52)
- wip: wrap minjie's pi-cursor as JsEngine for shared core (12c0a55)
- wip: fix event dedup + identify pi-ai alias issue (27af963)
- wip: JS engine works via node direct, Pi output correct but process doesn't exit (b395239)
- wip: pure JS engine - text works, tools need finish timing fix (7be4773)
- wip: text works, tools need inFlightTurn fix (23aab8c)
- feat: use minjie's pi-cursor for Pi, Rust engine for OpenCode (2fb1e96)
- wip: JS engine text works, tools need turnEnded or inFlightTurn fix (80243c4)
- refactor: rename minjie/ to cursor-protocol/ (066045c)
- wip: plan B - createCursorNativeStream via dist (6964102)
- feat(pi): direct cursor-protocol streamSimple for stateless mode (340e9e9)
- fix(js-engine): make JsEngine work for OpenCode + clean up bridges (aa4979b)
- fix(js-engine): use cursor-protocol HTTP/2 model discovery (0d9138a)
- chore(opencode): rename provider to 'Cursor Native (JS)' (d7d96e8)
- refactor: simplify JsEngine and Pi directStream (ca75824)
- docs: clarify thinking\_\* id selection comment (88de884)
- fix(pi): override 'auto' routing to 'default' for model switch (9033646)
- refactor: remove minjie references, use cursor-protocol for auth (6f667c1)
- fix(pi): on-demand routing rebuild for parameterized models (521218f)
- fix(opencode): show full model catalog before auth + image support (d339aa9)
- chore(opencode): rename provider display to 'Cursor Native' (drop (JS)) (5408216)
- feat(opencode): dedup effort variants with processModels (a9e9187)
- feat(pi): dedup effort variants in model list (0961ddb)
- feat(opencode): support effort variants via #high #low #medium (d1d6ced)
- fix(opencode): show all models including deepseek/glm/grok (a45e455)
- wip: -mm suffix for max-mode models (c44f9c0)
- fix: -mm suffix for max-mode, base route merging, all models work (a48f169)
- fix: add max to parseEffort regex, merge effort=max into base (af743f7)
- fix: thinkingLevelMap shows all levels in Pi TUI (4ccb8a4)
- fix(processModels): correctly handle -max as max-mode base vs effort=max (39dac52)
- fix: return empty blob instead of throwing on blob miss (e29dc19)
- fix: persist blob store on processServerMessage errors (4102cde)
- fix: supportsImages now accepts augmentCursorModels output (ad17318)
- fix: suppress node:sqlite ExperimentalWarning leaking into host TUI (54fabec)
- fix: align provider registration and tool-call argument types with pi-ai (519d97e)
- refactor!: remove the Rust core; the JS engine is the only runtime (9950e60)
- fix: restore the stateless host-token bind and realign adapter tests (cf692e1)
- fix(pi): give the model an explicit harness identity preamble (6f3d770)
- fix(native): keep referenced turn blobs alive in the bounded store (eda8c03)
- fix(native): shed overflowed turn state and debounce journal writes (02f47d5)
- fix(native): honor host routing and endpoints, prune the legacy wiring (2a14651)
- build: target pi SDK 1.7.0 (254b0bb)
- fix(native): keep AvailableModels on api2, off the agent endpoint (cff048a)
- fix(pi): never persist a degraded catalog over a fuller known one (b1f7dae)
- refactor: consolidate hardcoded endpoints and the -mm spelling (be33e7a)
- refactor: share abortable, auth-timeout clamp and image byte cap (cc08e6a)
- test: P3 consistency probes for dedup differences and compat round-trip losses (2c28b24)
- feat(native): log stream cancellation causes on always-on lifecycle log (ef61dcc)

## 0.3.0

- Introduce one pure Rust core and a separate Node-API binding shared by Pi and OpenCode.
- Retain the OpenCode provider and add a Pi host adapter, native usage RPC and safe host-owned OAuth refresh.
- Preserve permission gates, account/session isolation, conservative recovery and explicit capability limits.
- Source-only local repository; no remote or npm release created.
