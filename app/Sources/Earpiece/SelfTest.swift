import Foundation
import AVFoundation
import FluidAudio

/// `--selftest`: 10 s of live capture without speech recognition. Plays a short
/// system sound three times (through `afplay`, a separate process, so the tap
/// that excludes Earpiece still hears it), prints per-second levels for both
/// streams and a verdict. Exit 0 when both streams carry audio, 1 otherwise.
/// Meanwhile it loads the diarization, voice and vocabulary-check models
/// and says whether each one came up (the verdict is still about audio only).
@MainActor
enum SelfTest {
    private struct Stat: Sendable {
        var sumSq: Double = 0
        var count = 0
        var peak: Float = 0
        var buffers = 0
        var maxPeak: Float = 0
        mutating func add(_ s: [Float]) {
            for x in s { sumSq += Double(x * x); peak = max(peak, abs(x)) }
            count += s.count
            buffers += 1
            maxPeak = max(maxPeak, peak)
        }
        mutating func take() -> (rms: Double, peak: Float, buffers: Int) {
            let r = (count > 0 ? sqrt(sumSq / Double(count)) : 0, peak, buffers)
            sumSq = 0; count = 0; peak = 0; buffers = 0
            return r
        }
    }

    static func run() {
        Task { await runAsync() }
    }

    private static func say(_ s: String) {
        try? FileHandle.standardOutput.write(contentsOf: Data((s + "\n").utf8))
    }

    private static func runAsync() async {
        let me = Locked(Stat())
        let them = Locked(Stat())
        let issues = Locked<[String]>([])
        let onStatus: @Sendable (StatusLevel, String, String) -> Void = { l, c, m in
            if l != .info { issues.update { $0.append("\(c): \(m)") } }
        }

        say("Earpiece selftest: 10 s of live capture. A short sound plays 3 times to test system audio.")
        let models = Task.detached { await SelfTest.checkModels() }
        let micAuth = AVCaptureDevice.authorizationStatus(for: .audio)
        var micGranted = micAuth == .authorized
        if micAuth == .notDetermined {
            say("Asking for microphone access…")
            micGranted = await AVCaptureDevice.requestAccess(for: .audio)
        }

        let tap = SystemTap(onSamples: { s, _, _ in them.update { $0.add(s) } }, onStatus: onStatus)
        var tapError: String?
        do { try tap.start() } catch { tapError = "\(error)" }

        var mic: MicCapture?
        var micError: String?
        if micGranted {
            let m = MicCapture(onSamples: { s, _, _ in me.update { $0.add(s) } }, onStatus: onStatus)
            do { try m.start(); mic = m } catch { micError = "\(error)" }
        }

        var players: [Process] = []
        for sec in 1...10 {
            if sec == 2 || sec == 5 || sec == 8 { if let p = playSound() { players.append(p) } }
            try? await Task.sleep(for: .seconds(1))
            let a = me.update { $0.take() }
            let b = them.update { $0.take() }
            say(String(format: "t=%2ds  me rms %.4f peak %.4f (%d buf)  |  them rms %.4f peak %.4f (%d buf)",
                       sec, a.rms, a.peak, a.buffers, b.rms, b.peak, b.buffers))
        }
        tap.stop()
        mic?.stop()
        for p in players where p.isRunning { p.terminate() }
        for p in players { p.waitUntilExit() }

        let mePeak = me.value.maxPeak
        let themPeak = them.value.maxPeak
        let meOK = micGranted && micError == nil && mePeak > 1e-4
        let themOK = tapError == nil && themPeak > 1e-4

        say("")
        if !micGranted {
            say("me (microphone): DENIED. Allow Earpiece in System Settings > Privacy & Security > Microphone.")
        } else if let e = micError {
            say("me (microphone): FAILED to start: \(e)")
        } else if !meOK {
            say(String(format: "me (microphone): SILENT (peak %.6f). Check the input device and its volume in System Settings > Sound > Input.", mePeak))
        } else {
            say(String(format: "me (microphone): OK (peak %.3f)", mePeak))
        }
        if let e = tapError {
            say("them (system audio): FAILED to start the tap: \(e)")
        } else if !themOK {
            say(String(format: "them (system audio): SILENT (peak %.6f). Most likely the permission is missing: System Settings > Privacy & Security > Screen & System Audio Recording > System Audio Recording Only > enable Earpiece, then run the selftest again. Also check the output volume is not muted.", themPeak))
        } else {
            say(String(format: "them (system audio): OK (peak %.3f)", themPeak))
        }
        for i in issues.value { say("note: \(i)") }
        let m = await withDeadline(90) { await models.value } ?? ModelCheck(diar: "timeout", voice: "timeout", vocabfix: "timeout", detail: [])
        for d in m.detail { say("models: \(d)") }
        let verdict = meOK && themOK ? "PASS" : "FAIL"
        say("VERDICT: \(verdict)")
        var j = JSONLine("selftest")
        j.add("me", !micGranted ? "denied" : meOK ? "ok" : "silent")
        j.add("them", tapError != nil ? "error" : themOK ? "ok" : "silent")
        j.add("me_peak", Double(mePeak), decimals: 5)
        j.add("them_peak", Double(themPeak), decimals: 5)
        j.add("diar", m.diar)
        j.add("voice", m.voice)
        j.add("vocabfix", m.vocabfix)
        j.add("verdict", verdict.lowercased())
        say(j.text)
        exit(meOK && themOK ? 0 : 1)
    }

    struct ModelCheck: Sendable {
        var diar: String, voice: String, vocabfix: String
        var detail: [String]
    }

    /// Loads each FluidAudio model once (downloading what is missing) and reports.
    nonisolated static func checkModels() async -> ModelCheck {
        var m = ModelCheck(diar: "unavailable", voice: "unavailable", vocabfix: "unavailable", detail: [])
        var t = hostNow()
        do {
            _ = try await Nemotron3Models.loadFromHuggingFace(config: .fast, computeUnits: .all)
            m.diar = "ok"
            m.detail.append(String(format: "diarization (Nemotron 3 fast): OK, %.1f s", hostNow() - t))
        } catch { m.detail.append("diarization (Nemotron 3 fast): UNAVAILABLE: \(error.localizedDescription)") }
        t = hostNow()
        do {
            _ = try await VoiceEmbedder.load()
            m.voice = "ok"
            m.detail.append(String(format: "voice embeddings (WeSpeaker): OK, %.1f s", hostNow() - t))
        } catch { m.detail.append("voice embeddings (WeSpeaker): UNAVAILABLE: \(error.localizedDescription)") }
        t = hostNow()
        do {
            _ = try await CtcModels.downloadAndLoad()
            let common = VocabFix.loadCommonWords() != nil
            m.vocabfix = common ? "ok" : "unavailable"
            m.detail.append(String(format: "vocabulary check (CTC 110M): %@, %.1f s", common ? "OK" : "UNAVAILABLE (common-en.txt missing)", hostNow() - t))
        } catch { m.detail.append("vocabulary check (CTC 110M): UNAVAILABLE: \(error.localizedDescription)") }
        return m
    }

    private static func playSound() -> Process? {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/afplay")
        p.arguments = ["-v", "0.35", "/System/Library/Sounds/Glass.aiff"]
        do { try p.run(); return p } catch { return nil }
    }
}
