// swift-tools-version: 6.1
import PackageDescription

let package = Package(
    name: "Earpiece",
    platforms: [.macOS("26.0")],
    dependencies: [
        // Live diarization (Nemotron 3), voice embeddings (WeSpeaker), the vocabulary
        // check on the audio (CTC 110M) and the post-call pass (community-1).
        // Pinned to the commit the thresholds in this app were tuned against.
        // Only the Diarizer trait: no TTS, no NeMo text-normalization binary.
        .package(url: "https://github.com/FluidInference/FluidAudio.git",
                 revision: "16780f04d2ece24f67d0fc00efccd0296491c1a8",
                 traits: ["Diarizer"])
    ],
    targets: [
        .executableTarget(
            name: "Earpiece",
            dependencies: [.product(name: "FluidAudio", package: "FluidAudio")],
            path: "Sources/Earpiece",
            swiftSettings: [.swiftLanguageMode(.v6)]
        )
    ]
)
