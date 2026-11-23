import AppKit
import FluidAudio

// Earpiece app: system audio ("them") + microphone ("me") -> Apple SpeechAnalyzer
// (+ live diarization and the vocabulary check) -> JSONL over TCP or stdout.
// See README.md.

signal(SIGPIPE, SIG_IGN)

let options: Options
switch Options.parse(CommandLine.arguments) {
case .ok(let o):
    options = o
case .help:
    print(Options.usage)
    exit(0)
case .error(let msg):
    logErr(msg)
    try? FileHandle.standardError.write(contentsOf: Data((Options.usage + "\n").utf8))
    exit(2)
}

// FluidAudio: warnings and errors to stderr, nothing chattier (its debug lines can
// carry transcript text). Never stdout: that is the JSONL channel.
AppLogger.minimumLevel = .warning

if let post = options.postDiar {
    Task { exit(await PostDiar.run(path: post)) }
    dispatchMain()
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let opts: Options
    private var controller: Controller?

    init(opts: Options) { self.opts = opts }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if opts.selftest {
            SelfTest.run()
            return
        }
        let c = Controller(opts: opts)
        controller = c
        c.start()
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // Route every quit path through the graceful shutdown (finals + bye).
        if let c = controller {
            c.shutdown(0, reason: "terminate request")
            return .terminateCancel
        }
        return .terminateNow
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate(opts: options)
app.delegate = delegate
app.run()
