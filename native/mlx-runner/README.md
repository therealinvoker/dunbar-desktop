# mlx-runner — native MLX extractor for the 'mlx' model provider (WS-D)

`mlx-runner` is the bundled runtime for the **MLX** model provider (`lib/modelProviders/mlx.js`). It
loads a **downloaded** MLX model directory (`Llama-3.2-3B-Instruct-4bit`, fetched on demand by
`lib/modelDownload.js`) and performs the same family/birthday JSON extraction as the Apple FM helper,
speaking the **identical stdin/stdout JSONL protocol** so `lib/modelProviders/jsonlStream.js` drives
both without any provider-specific code.

```
mlx-runner --model <dir> --jsonl        # each stdin {"id","text"} line -> one {"id","ok","extraction","ms"} line
mlx-runner --model <dir> --text "..."   # single extraction JSON (smoke test)
```

Output shape (per candidate) is exactly what `lib/assistantGuards.js` expects:
`{ family: [{name, relationship, birthday?}], birthdays: [{person, date}] }`.

## Build

```bash
bash scripts/build-mlx-runner.sh
```

It builds on **mlx-swift-examples** (pinned to `2.21.2` in `Package.swift`, with `mlx-swift` pinned to
`0.21.2` and `swift-transformers` to `0.1.14` — the exact set 2.21.2 was tested against). The **first
build fetches packages and compiles MLX and its Metal kernels and can take several minutes**. Requires
macOS 14+ and **full Xcode** (the Metal toolchain — Command Line Tools alone is not enough). The
`.build/` and `dist/` outputs are git-ignored.

### Why `xcodebuild`, not `swift build`

mlx-swift's Metal kernels are **not** compiled by plain SwiftPM. `swift build` links a binary that
builds fine but **crashes at first GPU use** with `libc++abi: terminating` —
`mlx::core::metal::load_library` cannot find `default.metallib`. Only Xcode's build system compiles
the shaders into `mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib` (this is why
mlx-swift-examples ships its own `mlx-run` wrapper around `xcodebuild`). So `build-mlx-runner.sh`
builds the package's `MLXRunner` scheme with `xcodebuild` and **stages** the results into
`native/mlx-runner/dist/`:

- `mlx-runner` — the (statically linked) executable
- `mlx-swift_Cmlx.bundle` — holds `default.metallib` (**required** for any GPU op)
- `swift-transformers_Hub.bundle`

The binary locates those bundles **next to the executable** (not via cwd), so the whole `dist/` dir
must stay together. `Sources/mlx-runner/Runner.swift` (not `main.swift`, so `@main` is valid under
Xcode's stricter driver) is the entry point.

## Packaging

`electron-builder.cjs` copies the **entire staged `dist/`** into `Contents/Resources/mlx-runner/` via
`extraResources` **only when it exists** (the entry is added conditionally so `dist:mac` still works
before the runner is built), so `default.metallib` ships next to the binary and electron-builder signs
the nested Mach-O with the app's Developer ID. `mlx.js` resolves the binary via `process.resourcesPath`
when packaged and `native/mlx-runner/dist/mlx-runner` in dev, mirroring `lib/fmHelper.js`.

## Smoke test (verified)

Built via `xcodebuild` and run against the already-local `Llama-3.2-3B-Instruct-4bit` weights in
`~/.cache/huggingface`, both modes produce correct, guard-shaped output:

```
$ mlx-runner --model <snapshot-dir> --text "my wife Sarah's birthday is March 3rd, and our son Leo just turned 2"
{"ok":true,"id":"0","extraction":{"family":[{"name":"Sarah","relationship":"wife","birthday":"March 3"},
  {"name":"Leo","relationship":"son"}],"birthdays":[{"person":"Sarah","date":"March 3"}]}, ...}
# [mlx] loaded model in ~1.0s, ~47–150 tok/s (warm)
```

`--jsonl` mode streams one result line per input line with ids preserved.

## The tested seam (why the JS side works without this binary)

The whole provider path is wired and unit-tested **independently of this native build**:

- `mlx.isAvailable()` reports `runner-missing` (distinct from `weights-missing`) when the binary is
  absent, so the settings UI + Discover gate behave correctly.
- `mlx.extract()` throws a **clear, documented error** naming this file when the runner is missing —
  never a silent no-op.
- When the binary IS present, `extract()` streams through it via `jsonlStream` with **zero** JS
  changes.

So if the mlx-swift build is timeboxed out, everything except this binary ships and works; building
the runner later "lights up" extraction with no further wiring.
