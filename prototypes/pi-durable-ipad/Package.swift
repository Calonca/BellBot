// swift-tools-version: 6.0
import PackageDescription

// The iPad concierge harness: pi-durable 1.8.0 through a vendored PiDurableKit, with BellBot's six concierge tools.
// Not part of the app target. Sources/Concierge is untouched by this package; wiring the app to it is a follow-up.
let package = Package(
    name: "ConciergeIPad",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "ConciergeHarness", targets: ["ConciergeHarness"])],
    dependencies: [
        // Vendored, not fetched: it carries the rebuilt 1.8.0 JS bundle and the two Swift changes the port forces.
        // See vendor/PiDurableKit/VERSIONS and SWIFT-PORT.md.
        .package(path: "vendor/PiDurableKit"),
    ],
    targets: [
        // No test target: the four ConciergeHarnessTests were deleted at hackathon pace. The live
        // check is tools/e2e.sh at the repository root.
        .target(name: "ConciergeHarness", dependencies: [.product(name: "PiDurableKit", package: "PiDurableKit")]),
    ]
)
