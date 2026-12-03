// swift-tools-version:5.3

import PackageDescription

let package = Package(
    name: "tauri-plugin-in-app-browser",
    platforms: [
        .iOS(.v14),
    ],
    products: [
        .library(
            name: "tauri-plugin-in-app-browser",
            type: .static,
            targets: ["tauri-plugin-in-app-browser"]),
    ],
    dependencies: [
        .package(name: "Tauri", path: "../.tauri/tauri-api")
    ],
    targets: [
        .target(
            name: "tauri-plugin-in-app-browser",
            dependencies: [
                .byName(name: "Tauri")
            ],
            path: "Sources")
    ]
)
