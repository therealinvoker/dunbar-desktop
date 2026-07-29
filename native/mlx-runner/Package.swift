// swift-tools-version: 5.9
import PackageDescription

// Native MLX extractor runner — the bundled runtime for the 'mlx' model provider (lib/modelProviders
// /mlx.js). It loads a DOWNLOADED MLX model directory (Llama-3.2-3B-Instruct-4bit) from app-support
// and does the same family/birthday JSON extraction as the Apple FM helper, speaking the identical
// stdin/stdout JSONL protocol so lib/modelProviders/jsonlStream.js can drive it unchanged.
//
// It builds on mlx-swift-examples (pinned) for local-directory model loading + generation. This is a
// HEAVY dependency (mlx-swift compiles Metal kernels) — see native/mlx-runner/README.md for the
// timebox notes + how the JS side degrades to a clear, tested seam when the binary is absent.
let package = Package(
    name: "MLXRunner",
    platforms: [.macOS("14.0")],
    dependencies: [
        .package(url: "https://github.com/ml-explore/mlx-swift-examples", exact: "2.21.2"),
        // Pin the TRANSITIVE deps to the exact versions 2.21.2's own Package.resolved was built +
        // tested against. Its loose `from:` ranges otherwise resolve newer mlx-swift / swift-transformers
        // whose APIs broke 2.21.2's source on current toolchains ("ambiguous use of 'dictionary'";
        // "SwitchLinear does not conform to Quantizable"). Pinning reproduces the tested lockfile.
        .package(url: "https://github.com/ml-explore/mlx-swift", exact: "0.21.2"),
        .package(url: "https://github.com/huggingface/swift-transformers", exact: "0.1.14"),
    ],
    targets: [
        .executableTarget(
            name: "mlx-runner",
            dependencies: [
                .product(name: "MLXLLM", package: "mlx-swift-examples"),
                .product(name: "MLXLMCommon", package: "mlx-swift-examples"),
            ]
        )
    ]
)
