// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "HotelCore",
    platforms: [.iOS(.v16), .macOS(.v13)],
    products: [.library(name: "HotelCore", targets: ["HotelCore"])],
    targets: [
        .target(name: "HotelCore"),
        .testTarget(name: "HotelCoreTests", dependencies: ["HotelCore"])
    ]
)
