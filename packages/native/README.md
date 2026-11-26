# @cursor-harness-provider/native

Shared pure-JavaScript Cursor protocol/session runtime for coding harnesses. Normally installed as a dependency of the Pi or OpenCode adapter.

Requires Node >=22.19 (or the validated OpenCode Bun host). The runtime is pure JavaScript over `node:http2`; there is no native binary, install script, toolchain download or CLI/JS inference fallback. The public `RustEngine`/`RustStream` entry-point names are retained from the former Rust binding for host-adapter compatibility.

Release gates still cover macOS 15+ (arm64/x64) and Linux x64 GNU (Ubuntu 22.04/glibc 2.35+) hosts; the shipped packages themselves are platform-independent. Windows, Linux arm64 and musl are not part of the release gates.

See LICENSE, THIRD_PARTY_NOTICES.md and licenses/ for attribution. This is experimental and unofficial, not endorsed by Cursor/Anysphere. Public package availability is determined by the release, not by the existence of this source README.
