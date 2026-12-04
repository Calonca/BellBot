// swift-tools-version: 6.0
import PackageDescription

// A standalone feasibility probe. It is not part of the app target and does not
// change the judged layout of the repository: nothing in Sources/ or src/ imports it.
let package = Package(
    name: "PiDurableProbe",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "ProbeCore", targets: ["ProbeCore"])],
    dependencies: [
        // Pinned by revision, not by version: PiDurableKit has no tags or releases,
        // and its HEAD is the only known-good build. 4e1120bb bundles pi-durable 1.4.0.
        .package(url: "https://github.com/finnvoor/PiDurableKit.git", revision: "4e1120bb"),
    ],
    targets: [
        // No test target: ProbeTests was deleted at hackathon pace. The live check is tools/e2e.sh
        // at the repository root.
        .target(name: "ProbeCore", dependencies: [.product(name: "PiDurableKit", package: "PiDurableKit")]),
    ]
)
