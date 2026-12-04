// swift-tools-version: 6.0
import PackageDescription

// Vendored from finnvoor/PiDurableKit at 4e1120bb, carrying the pi-durable 1.8.0 JS bundle and the two Swift changes
// 1.8 forces (CustomStorage.commit(batches:) -> CommitResult, HarnessReport tagging by `kind`). The upstream test
// target is not vendored: it tests 1.4's semantics and would not compile against these types. See ../../SWIFT-PORT.md.
let package = Package(
    name: "PiDurableKit",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
        .visionOS(.v1),
        .tvOS(.v17),
    ],
    products: [
        .library(name: "PiDurableKit", targets: ["PiDurableKit"]),
    ],
    targets: [
        .target(
            name: "PiDurableKit",
            resources: [
                .copy("Resources/pi-durable.js"), .copy("Resources/Documentation"), .copy("Resources/ThirdPartyNotices.txt"),
                .copy("Resources/quickjs.wasm"), .copy("Resources/codemode-worker.js"),
            ],
            linkerSettings: [.linkedLibrary("sqlite3")]
        ),
    ]
)
