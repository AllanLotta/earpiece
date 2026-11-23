import AppKit
import AVFoundation

/// Wires sources, transcribers, the coordinator and the output; owns the
/// lifecycle (start, set_locale, stop/quit/signals, end of file).
@MainActor
final class Controller {
    private let opts: Options
    private let sink: LineSink
    private let coord: Coordinator
    private let locale: Locked<String>

    private var streams: [Speaker: StreamTranscriber] = [:]
    private var tap: SystemTap?
    private var mic: MicCapture?
    private var fileTasks: [Task<Void, Never>] = []
    private var fileFailed = false
    private var shuttingDown = false
    private var localeBusy = false
    private var menu: StatusMenu?
    private var panel: PanelController?
    private var island: IslandController?
    private var observers: [NSObjectProtocol] = []
    private var signalSources: [DispatchSourceSignal] = []
    private var lastError: String?

    private let features: Locked<[String]>
    private var sinkStarted = false
    private var diarizer: LiveDiarizer?
    private var fix: VocabFix?
    private var gate: EchoGate?
    private var themRing: AudioRing?
    private let recorder = Locked<Recorder?>(nil)
    private var pendingLoads = 0
    private var loadTasks: [Task<Void, Never>] = []
    private var statsTimer: DispatchSourceTimer?

    init(opts: Options) {
        self.opts = opts
        let locale = Locked(opts.locale)
        self.locale = locale
        let mode = opts.fileMode ? "file" : "live"
        let streamNames = opts.streams.map(\.rawValue)
        let features = Locked<[String]>([])
        self.features = features
        let hello: @Sendable () -> String = {
            var j = JSONLine("hello")
            j.add("v", 2)
            j.add("mode", mode)
            j.add("locale", locale.value)
            j.add("streams", streamNames)
            j.add("features", features.value)
            return j.text
        }
        let sink: LineSink
        if opts.useStdout {
            sink = StdoutSink(hello: hello)
        } else {
            let tcp = TCPSink(host: opts.connectHost, port: opts.connectPort, hello: hello)
            tcp.onGiveUp = { exit(3) }
            sink = tcp
        }
        self.sink = sink
        // `self` is not available yet; statuses reach the menu through this hop.
        let statusRelay = StatusRelay()
        self.coord = Coordinator(sink: sink, echoDedupe: opts.echoDedupe, debugWall: opts.debugWall) { level, code, message in
            Task { @MainActor in statusRelay.target?.onStatus(level, code, message) }
        }
        statusRelay.target = self
        if let tcp = sink as? TCPSink {
            tcp.onCommand = { cmd in Task { @MainActor in statusRelay.target?.handle(cmd) } }
            tcp.onConnection = { up in Task { @MainActor in statusRelay.target?.connectionChanged(up) } }
        }
        if opts.commandsStdin {
            StdinCommands.start { cmd in Task { @MainActor in statusRelay.target?.handle(cmd) } }
        }
        setUpAnalysis()
    }

    // MARK: analysis wiring

    /// Creates the diarizer, the vocabulary check, the echo gate and the 16 kHz side
    /// paths. Models load later, in the background (`loadModels`).
    private func setUpAnalysis() {
        let has = Set(opts.streams)
        var feats = ["words", "rec"]
        let coord = self.coord
        if has.contains(.them) {
            // File mode at --speed 0 pushes far ahead of the finals: keep more.
            themRing = AudioRing(seconds: !opts.fileMode ? 30 : opts.speed == 0 ? 900 : 60)
        }
        if opts.echoGate, has.contains(.me), has.contains(.them), let ring = themRing {
            gate = EchoGate(ref: ring) { secs, total in
                coord.status(.info, "echo_gate", String(format: "Suppressed %.1f s of microphone audio as loudspeaker echo (%.1f s in total).", secs, total))
            }
            feats.append("echo")
        }
        if opts.diar, has.contains(.them) {
            diarizer = LiveDiarizer(
                live: !opts.fileMode,
                onSpk: { spk, t0, t1, conf in coord.spk(spk, t0: t0, t1: t1, conf: conf, src: "diar") },
                onVoice: { spk, dur, emb in coord.voice(spk, dur: dur, emb: emb) },
                onStatus: { l, c, m in coord.status(l, c, m) })
        }
        if opts.vocabFix, has.contains(.them) {
            if let v = opts.vocab {
                if let common = VocabFix.loadCommonWords() {
                    fix = VocabFix(vocabPath: v, common: common)
                } else {
                    coord.status(.warn, "vocabfix_unavailable", "Vocabulary check off: common-en.txt not found next to the app.")
                }
            } else {
                coord.status(.info, "vocabfix_unavailable", "Vocabulary check off: no --vocab file.")
            }
        }
        features.set(feats)
    }

    private func addFeatures(_ f: [String]) {
        features.update { cur in for x in f where !cur.contains(x) { cur.append(x) } }
    }

    /// Both loads run next to the recognizer setup; neither holds `ready`.
    private func loadModels() {
        if let d = diarizer {
            pendingLoads += 1
            loadTasks.append(Task {
                let (diar, voice) = await d.load()
                if diar { addFeatures(voice ? ["spk", "voice"] : ["spk"]) }
                modelSettled()
            })
        }
        if let f = fix {
            pendingLoads += 1
            let coord = self.coord
            loadTasks.append(Task {
                let t0 = hostNow()
                do {
                    try await f.load()
                    let n = await f.termCount
                    addFeatures(["vocabfix"])
                    coord.status(.info, "vocabfix_ready", String(format: "Vocabulary check ready (CTC 110M, %d terms) in %.1f s.", n, hostNow() - t0))
                } catch {
                    coord.status(.warn, "vocabfix_unavailable", "Vocabulary check off: \(describe(error))")
                }
                modelSettled()
            })
        }
    }

    /// Waits for the model loads, at most `seconds`.
    private func awaitModels(_ seconds: Double) async {
        let tasks = loadTasks
        _ = await withDeadline(seconds) { for t in tasks { await t.value }; return true }
    }

    private func modelSettled() {
        pendingLoads -= 1
        if pendingLoads == 0 { openSink() }
    }

    /// `hello` goes out once the models are settled or the recognizer is ready,
    /// whichever comes first, so its `features` are right in the usual case without
    /// ever holding `ready`. Later changes arrive as `diar_ready` / `vocabfix_ready`
    /// and in the `hello` of the next reconnection.
    private func openSink() {
        guard !sinkStarted else { return }
        sinkStarted = true
        sink.start()
    }

    /// `record`: the same base again only repeats `rec_started`; a new base opens new
    /// files first and only then closes the old ones (a bad base never stops a good
    /// recording).
    private func startRecording(_ base: String) {
        let old = recorder.value
        if let old, old.base == base {
            let off = old.offset.map { String(format: "offset=%.3f", $0) } ?? "offset pending"
            coord.status(.info, "rec_started", "\(off) (already recording \(base))")
            return
        }
        let r = Recorder(base: base, streams: opts.streams) { [coord] l, c, m in coord.status(l, c, m) }
        do {
            try r.open()
        } catch {
            coord.status(.warn, "rec_error", "Cannot record to \(base): \(error)" + (old != nil ? " (still recording \(old!.base))" : ""))
            return
        }
        recorder.set(r)
        if let old {
            Task {
                let files = await old.close()
                if !files.isEmpty { logErr("recorded " + files.joined(separator: ", ")) }
            }
        }
    }

    private func startStats() {
        guard ProcessInfo.processInfo.environment["EARPIECE_DEBUG_STATS"] != nil else { return }
        let t = DispatchSource.makeTimerSource(queue: .main)
        let t0 = hostNow()
        let d = diarizer
        t.schedule(deadline: .now() + 10, repeating: 10)
        t.setEventHandler {
            var r = rusage()
            getrusage(RUSAGE_SELF, &r)
            let cpu = Double(r.ru_utime.tv_sec) + Double(r.ru_utime.tv_usec) / 1e6 + Double(r.ru_stime.tv_sec) + Double(r.ru_stime.tv_usec) / 1e6
            logErr(String(format: "stats t=%.0f rss=%.0fMB cpu=%.1fs diar_backlog=%.1fs", hostNow() - t0, currentRssMB(), cpu, d?.backlogSeconds ?? 0))
        }
        t.resume()
        statsTimer = t
    }

    func start() {
        installSignalHandlers()
        if opts.panel, let url = URL(string: opts.panelURL) {
            let p = PanelController(url: url, hideFromSharing: !opts.sharePanel)
            p.show()
            panel = p
            if opts.island && !opts.useStdout {
                island = IslandController(base: url, hideFromSharing: !opts.sharePanel,
                                          onOpenPanel: { [weak self] in self?.panel?.show() })
            }
        }
        if !opts.useStdout {
            menu = StatusMenu(hasPanel: panel != nil, hideFromSharing: !opts.sharePanel,
                              onShowPanel: { [weak self] in self?.panel?.show() },
                              onQuit: { [weak self] in self?.shutdown(0, reason: "quit from menu") })
        }
        loadModels()
        if pendingLoads == 0 { openSink() }
        startStats()
        Task { await boot() }
    }

    // MARK: boot

    private func boot() async {
        do {
            try await AnalyzerSession.ensureAssets(opts.locale, coord: coord)
            let diar = diarizer
            let rec = recorder
            for sp in opts.streams {
                let side: @Sendable ([Float], Double) -> Void
                if sp == .them {
                    side = { s, t in diar?.push(s, at: t); rec.value?.append(.them, s, at: t) }
                } else {
                    side = { s, t in rec.value?.append(.me, s, at: t) }
                }
                let s = StreamTranscriber(speaker: sp, coord: coord, vocab: opts.vocab, fix: fix,
                                          ring: sp == .them ? themRing : nil, gate: sp == .me ? gate : nil,
                                          gateWait: opts.fileMode ? nil : 0.15, side: side)
                try await s.start(locale: opts.locale)
                streams[sp] = s
            }
        } catch {
            fatal("Speech setup failed: \(error)")
            return
        }
        // Tests: start the files only once the models are up, so every final is checked.
        if opts.waitModels { await awaitModels(300) }
        guard !shuttingDown else { return }
        if let base = opts.record { startRecording(base) }
        let t0 = hostNow()
        coord.setClockStart(t0)
        if opts.fileMode { startFiles() } else { await startLive(t0: t0) }
    }

    private func startFiles() {
        let speed = opts.speed
        let coord = self.coord
        let gate = self.gate
        // "me" never runs ahead of the "them" reference of the echo gate.
        var follow: (@Sendable (Double) async -> Void)? = nil
        if let g = gate {
            follow = { @Sendable (pos: Double) async -> Void in
                while !g.refDone.value && g.ref.endTime < pos - 0.001 {
                    try? await Task.sleep(for: .milliseconds(5))
                }
            }
        }
        let followMe = follow
        for (sp, path) in [(Speaker.them, opts.fileThem), (Speaker.me, opts.fileMe)] {
            guard let path, let s = streams[sp] else { continue }
            fileTasks.append(Task.detached {
                do {
                    try await FileFeeder.run(path: path, speed: speed, stream: s, follow: sp == .me ? followMe : nil)
                    if sp == .them { await s.sync(); gate?.refDone.set(true) }
                    // Finalize this stream now; the other file may still be playing.
                    await s.finish()
                } catch is CancellationError {
                    if sp == .them { gate?.refDone.set(true) }
                } catch {
                    if sp == .them { gate?.refDone.set(true) }
                    coord.status(.error, "error", "Cannot read \(path): \(error.localizedDescription)")
                    await MainActor.run { [weak self] in self?.fileFailed = true }
                }
            })
        }
        openSink()
        coord.status(.info, "ready", "Transcribing \(opts.streams.map(\.rawValue).joined(separator: " + ")) from file (\(locale.value)).")
        // Tests only: the live silence watchdog, fed by the files.
        if opts.debugWatchdog { coord.startWatchdog(window: opts.silentWindow) }
        let tasks = fileTasks
        Task {
            for t in tasks { await t.value }
            shutdown(fileFailed ? 1 : 0, reason: "end of file")
        }
    }

    private func startLive(t0: Double) async {
        let coord = self.coord
        if let them = streams[.them] {
            let tap = SystemTap(
                onSamples: { samples, rate, host in them.push(samples, rate: rate, time: host - t0) },
                onStatus: { l, c, m in coord.status(l, c, m) })
            self.tap = tap
            do {
                // Off the main thread: the first start can sit behind the permission prompt.
                try await Task.detached { try tap.start() }.value
            } catch {
                gate?.refDone.set(true)   // no reference will come: do not hold the mic
                coord.status(.error, "error", "System audio capture failed: \(error). \"me\" keeps running.")
            }
        }
        if let me = streams[.me] {
            await startMic(me, t0: t0)
        }
        guard !shuttingDown else { return }
        openSink()
        coord.status(.info, "ready", "Listening: me (microphone) + them (system audio), \(locale.value).")
        // Silence alone never rebuilds the tap: see Coordinator.startWatchdog.
        coord.startWatchdog(window: opts.silentWindow)
        let nc = NSWorkspace.shared.notificationCenter
        observers.append(nc.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { [weak self] in
                self?.tap?.scheduleRebuild("wake", delay: 1.5)
                self?.mic?.restart("wake", delay: 1.5)
            }
        })
    }

    private func startMic(_ me: StreamTranscriber, t0: Double) async {
        var granted = false
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: granted = true
        case .notDetermined: granted = await AVCaptureDevice.requestAccess(for: .audio)
        default: granted = false
        }
        guard granted else {
            coord.status(.error, "mic_denied",
                         "Microphone access denied. Allow Earpiece in System Settings > Privacy & Security > Microphone, then restart it. \"them\" keeps running.")
            return
        }
        let coord = self.coord
        let mic = MicCapture(
            onSamples: { samples, rate, host in me.push(samples, rate: rate, time: host - t0) },
            onStatus: { l, c, m in coord.status(l, c, m) })
        do {
            try await Task.detached { try mic.start() }.value
            self.mic = mic
        } catch {
            coord.status(.error, "error", "Microphone capture failed: \(error). \"them\" keeps running.")
        }
    }

    // MARK: commands

    func handle(_ cmd: Command) {
        switch cmd {
        case .stop: shutdown(0, reason: "stop command from server")
        case .setLocale(let l): Task { await setLocale(l) }
        case .record(let base): if !shuttingDown { startRecording(base) }
        case .vocabReload: reloadVocab()
        }
    }

    private func reloadVocab() {
        guard let f = fix, !shuttingDown else {
            logErr("vocab_reload ignored: the vocabulary check is off")
            return
        }
        let coord = self.coord
        Task {
            let t0 = hostNow()
            do {
                try await f.load()
                let n = await f.termCount
                addFeatures(["vocabfix"])
                coord.status(.info, "vocabfix_ready", String(format: "Vocabulary reloaded (%d terms) in %.2f s.", n, hostNow() - t0))
            } catch {
                let on = await f.isReady
                coord.status(.warn, on ? "error" : "vocabfix_unavailable",
                             "vocab_reload failed (\(describe(error)))" + (on ? "; keeping the previous list." : "."))
            }
        }
    }

    private func setLocale(_ id: String) async {
        guard !shuttingDown, !localeBusy, id != locale.value else { return }
        localeBusy = true
        defer { localeBusy = false }
        do {
            try await AnalyzerSession.ensureAssets(id, coord: coord)
            for s in streams.values { try await s.switchLocale(id) }
            locale.set(id)
            coord.status(.info, "locale", "Locale set to \(id).")
        } catch {
            coord.status(.error, "error", "Could not switch locale to \(id): \(error)")
        }
    }

    // MARK: status

    fileprivate func onStatus(_ level: StatusLevel, _ code: String, _ message: String) {
        guard let menu else { return }
        switch (level, code) {
        case (_, "ready"), (_, "them_ok"):
            lastError = nil
            menu.set(.listening, opts.fileMode ? "Transcribing file" : "Listening", detail: nil)
        case (.error, _), (.warn, "them_silent"), (.warn, "mic_fallback"):
            lastError = message
            menu.set(.error, code == "them_silent" ? "No system audio" : code == "mic_denied" ? "Microphone denied" : "Error", detail: message)
        default:
            break
        }
    }

    fileprivate func connectionChanged(_ up: Bool) {
        guard let menu, lastError == nil, !shuttingDown else { return }
        if !up { menu.set(.idle, "Waiting for server…", detail: "\(opts.connectHost):\(opts.connectPort)") }
        else if menu.state == .idle { menu.set(.idle, "Connected, starting…") }
    }

    // MARK: shutdown

    private func fatal(_ message: String) {
        coord.status(.error, "error", message)
        shutdown(1, reason: message)
    }

    func shutdown(_ code: Int32, reason: String) {
        guard !shuttingDown else { return }
        shuttingDown = true
        logErr("shutting down (\(reason))")
        // Hard stop if something hangs (TCP flush can legitimately wait up to 30 s).
        DispatchQueue.main.asyncAfter(deadline: .now() + 40) { exit(code) }
        for t in fileTasks { t.cancel() }
        tap?.stop()
        mic?.stop()
        gate?.refDone.set(true)
        statsTimer?.cancel()
        coord.stopWatchdog()
        for o in observers { NSWorkspace.shared.notificationCenter.removeObserver(o) }
        observers.removeAll()
        menu?.set(.idle, "Stopping…")
        let all = Array(streams.values)
        let coord = self.coord
        let sink = self.sink
        let diar = diarizer
        let rec = recorder
        let gate = self.gate
        let fileMode = opts.fileMode
        openSink()
        Task {
            // File mode: a diarizer still loading gets its buffered audio processed
            // (up to 2 min). Live: the stop stays quick; what is still loading is dropped.
            if fileMode { await self.awaitModels(120) }
            await withTaskGroup(of: Void.self) { g in
                for s in all { g.addTask { await s.finish() } }
            }
            // Order: last finals, then the diarizer's tail, then the recordings closed.
            await diar?.finish()
            if let r = rec.value {
                rec.set(nil)
                let files = await r.close()
                if !files.isEmpty { logErr("recorded " + files.joined(separator: ", ")) }
            }
            if let gate { logErr(gate.summary()) }
            await coord.drainAndBye()
            island?.close()
            panel?.close()
            sink.close { exit(code) }
        }
    }

    private func installSignalHandlers() {
        for sig in [SIGINT, SIGTERM, SIGHUP] {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            src.setEventHandler { [weak self] in
                MainActor.assumeIsolated {
                    guard let self else { exit(1) }
                    if self.shuttingDown { exit(130) }
                    self.shutdown(0, reason: "signal \(sig)")
                }
            }
            src.resume()
            signalSources.append(src)
        }
    }
}

/// Lets closures created in `Controller.init` reach the controller later.
@MainActor
private final class StatusRelay: Sendable {
    weak var target: Controller?
}
