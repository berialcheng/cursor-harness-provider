# Third-party notices

## pi-cursor
This project includes and adapts MIT-licensed source/schema from [Rahularya01/pi-cursor](https://github.com/Rahularya01/pi-cursor), version1.4.39, commit `ef3cafb5c38081ce6e06df8e594241aabd9621e3`.
The original copyright/license is preserved in `vendor/pi-cursor/LICENSE`.
The unchanged source snapshot is reference/provenance, not the runtime inference engine.
`test/reference/pi-cursor` contains the earlier ported JavaScript implementation solely for regression oracles, with its original license and patch manifest.
Pi's adapted infrastructure normalization includes a separate notice in `packages/pi/THIRD_PARTY_NOTICES.md`.
The upstream acknowledges community lineage from ephraimduncan/opencode-cursor and @pi-stef/cursor; see its README.

## Host SDKs
Pi libraries are external, host-provided peer dependencies, not bundled copies.
OpenCode's MIT SDK is a type-only development dependency.
Development/test dependencies are not included in the native runtime module.
The repository's npm overrides pin patched undici8.12.3 for the development Pi SDK; SDK transitive moderate/low audit findings remain recorded in the validation report.
