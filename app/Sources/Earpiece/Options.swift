import Foundation

struct Options: Sendable {
    var connectHost = "127.0.0.1"
    var connectPort: UInt16 = 4517
    var useStdout = false
    var locale = "en-US"
    var fileThem: String?
    var fileMe: String?
    var speed = 1.0
    var panel = true
    var sharePanel = false
    var island = true
    var panelURL = "http://127.0.0.1:4518"
    var selftest = false
    var echoDedupe = true
    var debugWall = false
    var vocab: String?
    var silentWindow = 30.0
    var debugWatchdog = false
    var diar = true
    var vocabFix = true
    var echoGate = true
    var record: String?
    var postDiar: String?
    var commandsStdin = false
    var waitModels = false

    var fileMode: Bool { fileThem != nil || fileMe != nil }

    /// Streams in this run, in protocol order ("me" first).
    var streams: [Speaker] {
        if !fileMode { return [.me, .them] }
        var s: [Speaker] = []
        if fileMe != nil { s.append(.me) }
        if fileThem != nil { s.append(.them) }
        return s
    }

    static let usage = """
    usage: Earpiece [options]
      --connect HOST:PORT   send JSONL over TCP (default 127.0.0.1:4517)
      --stdout              print JSONL to stdout instead of TCP
      --locale ID           en-US (default) | pt-BR | any SpeechTranscriber locale
      --file-them PATH      transcribe this file as "them" (file mode, no live capture)
      --file-me PATH        transcribe this file as "me" (file mode)
      --speed X             file pacing: 1.0 = real time (default), 0 = as fast as possible
      --no-panel            do not open the floating panel (nor the island)
      --no-island           no live island around the notch at the top of the screen
      --share-panel         show the panel, the island and the menu bar icon in screen
                            sharing, recordings and screenshots (default: excluded)
      --panel-url URL       panel page (default http://127.0.0.1:4518)
      --selftest            live capture for 10 s, print levels and a verdict, exit
      --vocab PATH          recognizer vocabulary: one term or name per line (both streams;
                            re-read on set_locale). Optional 2nd column after a TAB: heard
                            forms "a|b". English "them" finals get a vocabulary check on the
                            audio (CTC 110M); vocab_reload re-reads the file for it
      --no-vocab-fix        keep Apple's text as is (no CTC check)
      --no-diar             no live diarization ("spk") and no voice embeddings ("voice")
      --no-echo-gate        feed the microphone to the recognizer even when it is only
                            the loudspeaker leaking back
      --record BASE         record BASE.them.m4a and BASE.me.m4a (AAC mono 16 kHz) from
                            the start; BASE is an absolute path without extension
      --post-diar AUDIO     post-call mode: offline diarization (community-1) of AUDIO,
                            prints "spk" (src "post") and "voice" lines, then "bye"
      --commands-stdin      read server commands (JSONL) from stdin (tests, with --stdout)
      --wait-models         file mode: start the files once the models are loaded (tests)
      --no-echo-dedupe      keep "me" finals that repeat a recent "them" final
      --silent-window S     seconds of digital silence on "them" (from start or a tap
                            rebuild, mic active) before them_silent (default 30)
      --debug-watchdog      run the them_silent watchdog in file mode too (tests)
      --debug-wall          add "wall" (s since capture start) to partial/final lines
      --help
    exit codes: 0 ok, 1 runtime error, 2 bad arguments, 3 server unreachable for 30 s
    """

    enum Parsed {
        case ok(Options)
        case help
        case error(String)
    }

    static func parse(_ argv: [String]) -> Parsed {
        var o = Options()
        var i = 1
        func value(_ name: String) -> String? {
            guard i + 1 < argv.count else { return nil }
            i += 1
            return argv[i]
        }
        while i < argv.count {
            let a = argv[i]
            switch a {
            case "--connect":
                guard let v = value(a) else { return .error("--connect needs HOST:PORT") }
                let parts = v.split(separator: ":", omittingEmptySubsequences: false)
                guard parts.count == 2, let p = UInt16(parts[1]), !parts[0].isEmpty else {
                    return .error("--connect expects HOST:PORT, got \(v)")
                }
                o.connectHost = String(parts[0]); o.connectPort = p
            case "--stdout": o.useStdout = true
            case "--locale":
                guard let v = value(a), !v.isEmpty else { return .error("--locale needs a value") }
                o.locale = v
            case "--file-them":
                guard let v = value(a) else { return .error("--file-them needs a path") }
                o.fileThem = v
            case "--file-me":
                guard let v = value(a) else { return .error("--file-me needs a path") }
                o.fileMe = v
            case "--speed":
                guard let v = value(a), let d = Double(v), d >= 0, d.isFinite else {
                    return .error("--speed expects a number >= 0")
                }
                o.speed = d
            case "--no-panel": o.panel = false
            case "--share-panel": o.sharePanel = true
            case "--no-island": o.island = false
            case "--panel-url":
                guard let v = value(a), URL(string: v)?.scheme != nil else { return .error("--panel-url needs a URL") }
                o.panelURL = v
            case "--selftest": o.selftest = true
            case "--no-echo-dedupe": o.echoDedupe = false
            case "--vocab":
                guard let v = value(a), !v.isEmpty else { return .error("--vocab needs a path") }
                o.vocab = v
            case "--silent-window":
                guard let v = value(a), let d = Double(v), d > 0, d.isFinite else {
                    return .error("--silent-window expects seconds > 0")
                }
                o.silentWindow = d
            case "--debug-watchdog": o.debugWatchdog = true
            case "--debug-wall": o.debugWall = true
            case "--no-diar": o.diar = false
            case "--no-vocab-fix": o.vocabFix = false
            case "--no-echo-gate": o.echoGate = false
            case "--commands-stdin": o.commandsStdin = true
            case "--wait-models": o.waitModels = true
            case "--record":
                guard let v = value(a), v.hasPrefix("/") else { return .error("--record needs an absolute path (without extension)") }
                o.record = v
            case "--post-diar":
                guard let v = value(a), !v.isEmpty else { return .error("--post-diar needs an audio file") }
                o.postDiar = v
            case "--help", "-h": return .help
            default:
                // Launch Services / Xcode inject things like -psn_0_123 or -NSFoo YES.
                if a.hasPrefix("-psn_") { break }
                if a.hasPrefix("-NS") || a.hasPrefix("-Apple") { i += 1; break }
                return .error("unknown argument: \(a)")
            }
            i += 1
        }
        for p in [o.fileThem, o.fileMe, o.postDiar].compactMap({ $0 }) where !FileManager.default.isReadableFile(atPath: p) {
            return .error("cannot read audio file: \(p)")
        }
        if o.selftest && o.fileMode { return .error("--selftest cannot be combined with --file-*") }
        if o.waitModels && !o.fileMode { return .error("--wait-models is for file mode") }
        if o.postDiar != nil && (o.fileMode || o.selftest) { return .error("--post-diar runs alone (no --file-*, no --selftest)") }
        return .ok(o)
    }
}
