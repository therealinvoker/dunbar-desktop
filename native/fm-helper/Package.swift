// swift-tools-version: 6.1
import PackageDescription

// Minimal native helper using Apple's on-device FoundationModels framework.
// macOS 26+ only (that is where FoundationModels + guided generation ships).
let package = Package(
    name: "FMExtractor",
    platforms: [.macOS("26.0")],
    targets: [
        .executableTarget(
            name: "fm-extractor"
        )
    ]
)
