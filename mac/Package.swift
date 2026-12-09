// swift-tools-version: 5.9
// eve's Mac app and the charm set-up client it uses (docs/decisions/0006-charm-setup-app.md).
import PackageDescription

let package = Package(
    name: "EveMac",
    platforms: [.macOS(.v13)],
    products: [
        .library(name: "EveSetupKit", targets: ["EveSetupKit"]),
        .executable(name: "eve-setup", targets: ["eve-setup"]),
    ],
    dependencies: [
        // Big integers for SRP6a's 3072-bit group: a reviewed library, not one of our own.
        .package(url: "https://github.com/attaswift/BigInt.git", exact: "5.7.0"),
    ],
    targets: [
        .target(name: "EveSetupKit", dependencies: [.product(name: "BigInt", package: "BigInt")]),
        .executableTarget(name: "eve-setup", dependencies: ["EveSetupKit"]),
        .testTarget(name: "EveSetupKitTests", dependencies: ["EveSetupKit", .product(name: "BigInt", package: "BigInt")]),
    ]
)
