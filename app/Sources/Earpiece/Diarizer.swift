import Foundation
import CoreML
import FluidAudio

/// WeSpeaker v2 embedding (FluidAudio `DiarizerManager.extractSpeakerEmbedding`, the
/// extractor of pyannote community-1). One 10 s window per call; longer audio is cut
/// in 10 s windows and averaged.
/// Not thread-safe: use from one queue at a time.
final class VoiceEmbedder: @unchecked Sendable {
    static let window = 160_000   // 10 s at 16 kHz
    private let manager: DiarizerManager

    private init(manager: DiarizerManager) { self.manager = manager }

    static func load() async throws -> VoiceEmbedder {
        let models = try await DiarizerModels.downloadIfNeeded()
        let m = DiarizerManager(config: DiarizerConfig())
        m.initialize(models: models)
        return VoiceEmbedder(manager: m)
    }

    /// Embedding of exactly one window (shorter input is filled by repeating it: the
    /// extractor uses an all-ones mask, so zero padding would dilute the voice).
    func embedWindow(_ samples: [Float]) throws -> [Float] {
        precondition(!samples.isEmpty)
        var w = samples
        while w.count < VoiceEmbedder.window { w += samples.prefix(VoiceEmbedder.window - w.count) }
        if w.count > VoiceEmbedder.window { w = Array(w.prefix(VoiceEmbedder.window)) }
        return try manager.extractSpeakerEmbedding(from: w)
    }

    /// Mean of the 10 s windows of `audio` (a last partial window counts if ≥ 1 s),
    /// L2-normalized. nil when there is less than 1 s.
    func embed(_ audio: [Float]) throws -> [Float]? {
        var sum: [Float]? = nil
        var p = 0
        while p < audio.count {
            let e = min(p + VoiceEmbedder.window, audio.count)
            if e - p >= 16_000 {
                let v = try embedWindow(Array(audio[p..<e]))
                if sum == nil { sum = v } else { for i in 0..<v.count { sum![i] += v[i] } }
            }
            p = e
        }
        return sum.map(VoiceEmbedder.normalized)
    }

    static func normalized(_ v: [Float]) -> [Float] {
        let n = sqrt(v.reduce(0) { $0 + $1 * $1 })
        return n > 0 ? v.map { $0 / n } : v
    }
}

/// Live diarization of the "them" stream: NVIDIA Nemotron 3
/// Diarization, preset `fast` (8 speaker slots, 0.72 s chunks, ~1 s latency), fed with
/// the stream's 16 kHz side-path audio on its own queue, so the recognizer never waits.
///
/// Emits `spk` for closed stretches of one slot: at the end of every model chunk
/// (0.72 s of audio) a run that is at least 0.2 s long is reported up to the newest
/// frame, and its tail when the slot goes quiet; runs under 0.2 s are dropped.
/// Labels are `S<slot+1>` (slots are arrival-ordered, stable for the run).
///
/// Voice: for each slot, solo speech (exactly one slot active, run ≥ 1 s, 50 ms trimmed
/// at each cut) is collected. The user talking at the same time does not matter: this
/// audio is the system tap, which never carries the user's voice (skipping "double
/// talk" here starved a speaker of 45 s of any voice in a live call). Every 10 s
/// collected is one WeSpeaker window. `voice` goes out at 10 s and again every +20 s,
/// with the mean of all windows so far.
final class LiveDiarizer: @unchecked Sendable {
    typealias SpkHandler = @Sendable (_ spk: String, _ t0: Double, _ t1: Double, _ conf: Double) -> Void
    typealias VoiceHandler = @Sendable (_ spk: String, _ dur: Double, _ emb: [Float]) -> Void
    typealias StatusHandler = @Sendable (StatusLevel, String, String) -> Void

    private let q = DispatchQueue(label: "earpiece.diar", qos: .utility)
    private let onSpk: SpkHandler
    private let onVoice: VoiceHandler
    private let onStatus: StatusHandler
    private let live: Bool

    // Everything below is confined to `q`.
    private var diarizer: Nemotron3Diarizer?
    private var embedder: VoiceEmbedder?
    private var state: LoadState = .loading
    private enum LoadState { case loading, ready, off }
    private var preload: [([Float], Double)] = []
    private var preloadSamples = 0

    private let config = Nemotron3Config.fast
    private let ns = 8
    private let step = 5120                 // 320 ms per appendAudio
    private var stepBuf: [Float] = []
    private var samplesFed = 0              // samples handed to the model
    private var expectedTime: Double?       // capture time of the next sample
    /// Sample index -> capture time; a new anchor at every gap in the timeline.
    private var anchors: [(sample: Int, time: Double)] = []
    private var framesOut = 0               // 10 ms output frames received so far
    private let audio = IndexRing(capacity: 16_000 * 40)

    private struct Run { var start: Int; var pieceStart: Int; var sum: Double = 0; var n = 0; var emitted = false }
    private var runs: [Int: Run] = [:]
    private var soloStart: [Int: Int] = [:]
    private struct VoiceAcc { var buf: [Float] = []; var sum: [Float]? = nil; var windows = 0; var lastSent = 0 }
    private var voices: [Int: VoiceAcc] = [:]

    private let backlog = Locked(0)          // samples pushed but not yet processed
    private var lastStats = hostNow()
    private(set) var emittedSpk = 0
    private(set) var emittedVoice = 0
    private var computeSeconds = 0.0

    init(live: Bool,
         onSpk: @escaping SpkHandler, onVoice: @escaping VoiceHandler, onStatus: @escaping StatusHandler) {
        self.live = live
        self.onSpk = onSpk
        self.onVoice = onVoice
        self.onStatus = onStatus
    }

    /// Loads the models in the background. Returns which parts are up (for `hello`):
    /// (diarization, voice). Audio pushed meanwhile is buffered (up to 120 s).
    func load() async -> (diar: Bool, voice: Bool) {
        let t0 = hostNow()
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("FluidAudio/Models")
        let nemoPath = base.appendingPathComponent("nemotron-3-diarization/\(config.hubSubdirectory)/\(config.modelFileName)/coremldata.bin").path
        if !FileManager.default.fileExists(atPath: nemoPath) {
            onStatus(.info, "asset_download", "Downloading the diarization model (Nemotron 3 fast, ~190 MB, only once).")
        }
        let models: Nemotron3Models
        do {
            if debugFail("diar") { throw CaptureError("simulated failure (EARPIECE_DEBUG_FAIL)") }
            models = try await Nemotron3Models.loadFromHuggingFace(config: config, computeUnits: .all)
        } catch {
            await q.run { self.state = .off; self.preload = [] }
            onStatus(.warn, "diar_unavailable", "Diarization off: \(describe(error))")
            return (false, false)
        }
        var emb: VoiceEmbedder? = nil
        var voiceErr: String? = nil
        do {
            if debugFail("voice") { throw CaptureError("simulated failure (EARPIECE_DEBUG_FAIL)") }
            emb = try await VoiceEmbedder.load()
        } catch { voiceErr = describe(error) }
        nonisolated(unsafe) let d = Nemotron3Diarizer(config: config, models: models)
        d.reset()
        let embedder = emb
        let used: Bool = await q.run {
            guard self.state == .loading else { return false }   // stopped while loading
            self.diarizer = d
            self.embedder = embedder
            self.state = .ready
            let buffered = self.preload
            self.preload = []
            self.preloadSamples = 0
            for (s, t) in buffered { self.ingest(s, at: t) }
            return true
        }
        guard used else { return (false, false) }
        // A voice-only failure is not `diar_unavailable` (the labels work): it is said
        // in `diar_ready` and "voice" stays out of `features`.
        var msg = String(format: "Diarization ready (Nemotron 3 fast%@) in %.1f s.",
                         embedder != nil ? " + WeSpeaker voices" : "", hostNow() - t0)
        if let voiceErr { msg += " Voice embeddings off: \(voiceErr)." }
        onStatus(.info, "diar_ready", msg)
        return (true, embedder != nil)
    }

    /// 16 kHz mono samples of "them" starting at capture time `t`.
    func push(_ samples: [Float], at t: Double) {
        backlog.update { $0 += samples.count }
        q.async {
            self.backlog.update { $0 -= samples.count }
            switch self.state {
            case .off: return
            case .loading:
                guard self.preloadSamples < 16_000 * 120 else { return }
                self.preload.append((samples, t))
                self.preloadSamples += samples.count
            case .ready:
                if self.live && self.backlog.value > 16_000 * 30 {
                    self.disable("diarization fell more than 30 s behind the audio")
                    return
                }
                self.ingest(samples, at: t)
            }
        }
    }

    /// Flush the tail (closes every open run) once everything pushed so far is processed.
    func finish() async {
        await q.run {
            if self.state == .loading { self.state = .off; self.preload = [] }
            guard self.state == .ready, let d = self.diarizer else { return }
            do {
                if !self.stepBuf.isEmpty { d.appendAudio(self.stepBuf); self.stepBuf = [] }
                var results = try d.processBufferedAudio()
                results += try d.finishStream()
                for r in results { self.consume(r) }
            } catch {
                self.onStatus(.warn, "error", "diarization finish: \(error.localizedDescription)")
            }
            self.closeAll(at: self.framesOut)
            self.state = .off
            logErr(String(format: "diarization: %d spk, %d voice lines, %.1f s of compute", self.emittedSpk, self.emittedVoice, self.computeSeconds))
        }
    }

    /// Queued samples not processed yet (for the stats line).
    var backlogSeconds: Double { Double(backlog.value) / 16_000 }

    // MARK: on q

    private func disable(_ why: String) {
        state = .off
        diarizer = nil
        stepBuf = []
        onStatus(.warn, "diar_unavailable", "Diarization off: \(why).")
    }

    private func ingest(_ samples: [Float], at t: Double) {
        if let e = expectedTime, abs(t - e) > 0.05 {
            // Timeline gap (tap rebuild, wake): the model sees contiguous audio, the
            // anchors keep the mapping back to capture time honest.
            anchors.append((samplesFed + stepBuf.count, t))
        } else if anchors.isEmpty {
            anchors.append((0, t))
        }
        expectedTime = t + Double(samples.count) / 16_000
        stepBuf += samples
        audio.append(samples)
        while stepBuf.count >= step {
            let chunk = Array(stepBuf.prefix(step))
            stepBuf.removeFirst(step)
            feed(chunk)
            if state != .ready { return }
        }
    }

    private func feed(_ chunk: [Float]) {
        guard let d = diarizer else { return }
        let c0 = hostNow()
        d.appendAudio(chunk)
        samplesFed += chunk.count
        do {
            for r in try d.processBufferedAudio() { consume(r) }
        } catch {
            disable("model error: \(error.localizedDescription)")
            return
        }
        computeSeconds += hostNow() - c0
    }

    /// Capture time of output frame `f` (10 ms frames from the stream start).
    private func time(ofFrame f: Int) -> Double {
        let s = f * 160
        var a = anchors.first ?? (0, 0)
        for x in anchors where x.sample <= s { a = x }
        return a.time + Double(s - a.sample) / 16_000
    }

    private func consume(_ r: Nemotron3ChunkResult) {
        let n = r.numSpeakers
        for k in 0..<r.frameCount {
            let f = framesOut + k
            var active: [Int] = []
            for s in 0..<n {
                let p = r.probabilities[k * n + s]
                if p > 0.5 {
                    active.append(s)
                    var run = runs[s] ?? Run(start: f, pieceStart: f)
                    run.sum += Double(p); run.n += 1
                    runs[s] = run
                } else if var run = runs[s] {
                    if run.emitted || f - run.start >= 20 { emit(s, &run, to: f) }
                    runs[s] = nil
                }
            }
            trackSolo(frame: f, active: active)
        }
        framesOut += r.frameCount
        // A run still going on is reported up to the newest frame at every model
        // chunk (0.72 s), once it is 0.2 s long: the label is as fresh as the model.
        for (s, var run) in runs where framesOut - run.start >= 20 && framesOut > run.pieceStart {
            emit(s, &run, to: framesOut)
            runs[s] = run
        }
        if hostNow() - lastStats > 30, ProcessInfo.processInfo.environment["EARPIECE_DEBUG_STATS"] != nil {
            lastStats = hostNow()
            logErr(String(format: "stats diar: backlog %.1f s, frames %d, compute %.1f s", backlogSeconds, framesOut, computeSeconds))
        }
    }

    private func emit(_ s: Int, _ run: inout Run, to end: Int) {
        guard end > run.pieceStart else { return }
        let conf = run.n > 0 ? run.sum / Double(run.n) : 0.5
        let t0 = time(ofFrame: run.pieceStart), t1 = time(ofFrame: end)
        onSpk("S\(s + 1)", t0, t1, conf)
        emittedSpk += 1
        run.pieceStart = end
        run.sum = 0; run.n = 0
        run.emitted = true
    }

    private func closeAll(at f: Int) {
        for (s, var run) in runs where run.emitted || f - run.start >= 20 { emit(s, &run, to: f) }
        runs = [:]
        for (s, a) in soloStart { harvest(s, from: a, to: f) }
        soloStart = [:]
    }

    // MARK: voices (on q)

    private func trackSolo(frame f: Int, active: [Int]) {
        let solo = active.count == 1 ? active[0] : nil
        for (s, a) in soloStart where s != solo {
            harvest(s, from: a, to: f)
            soloStart[s] = nil
        }
        if let s = solo {
            if let a = soloStart[s] {
                if f - a >= 500 { harvest(s, from: a, to: f); soloStart[s] = f }   // long monologue: cut every 5 s
            } else {
                soloStart[s] = f
            }
        }
    }

    private func harvest(_ s: Int, from a: Int, to b: Int) {
        guard embedder != nil, b - a >= 100 else { return }
        let fa = a + 5, fb = b - 5
        guard let clip = audio.slice(fa * 160, fb * 160), !clip.isEmpty else { return }
        var acc = voices[s] ?? VoiceAcc()
        acc.buf += clip
        while acc.buf.count >= VoiceEmbedder.window, let e = embedder {
            let w = Array(acc.buf.prefix(VoiceEmbedder.window))
            acc.buf.removeFirst(VoiceEmbedder.window)
            do {
                let c0 = hostNow()
                let v = try e.embedWindow(w)
                computeSeconds += hostNow() - c0
                if acc.sum == nil { acc.sum = v } else { for i in 0..<v.count { acc.sum![i] += v[i] } }
                acc.windows += 1
            } catch {
                logErr("voice embedding failed: \(error.localizedDescription)")
            }
            // 10 s, then every +20 s (windows 1, 3, 5, ...).
            let dur = acc.windows * 10
            if let sum = acc.sum, dur >= 10, acc.lastSent == 0 || dur - acc.lastSent >= 20 {
                acc.lastSent = dur
                onVoice("S\(s + 1)", Double(dur), VoiceEmbedder.normalized(sum))
                emittedVoice += 1
            }
        }
        voices[s] = acc
    }
}

/// The last `capacity` samples fed to the diarizer, addressed by absolute sample index.
final class IndexRing {
    private var buf: [Float] = []
    private var base = 0   // absolute index of buf[0]
    private let capacity: Int
    init(capacity: Int) { self.capacity = capacity; buf.reserveCapacity(capacity * 2) }

    func append(_ s: [Float]) {
        buf += s
        if buf.count > capacity * 2 {
            let drop = buf.count - capacity
            buf.removeFirst(drop)
            base += drop
        }
    }

    func slice(_ a: Int, _ b: Int) -> [Float]? {
        let i = max(a, base) - base, j = min(b, base + buf.count) - base
        guard i < j else { return nil }
        return Array(buf[i..<j])
    }
}

/// Tests: `EARPIECE_DEBUG_FAIL=diar,voice,vocab` makes those model loads fail, to check
/// that the capture degrades to `*_unavailable` and goes on.
func debugFail(_ what: String) -> Bool {
    (ProcessInfo.processInfo.environment["EARPIECE_DEBUG_FAIL"] ?? "").split(separator: ",").contains { $0 == what }
}

/// Readable error text: LocalizedError's description when there is one, else the value.
func describe(_ e: Error) -> String {
    if let l = e as? LocalizedError, let d = l.errorDescription { return d }
    if e is CaptureError { return "\(e)" }
    return e.localizedDescription
}
