import Foundation
import AVFoundation
import Speech
import CoreMedia
import Accelerate

/// One SpeechAnalyzer + SpeechTranscriber pair (one per stream, per locale).
final class AnalyzerSession: @unchecked Sendable {
    // Immutable after `make`; the analyzer and continuation are thread-safe.
    let locale: String
    let format: AVAudioFormat
    let input: AsyncStream<AnalyzerInput>.Continuation
    private let analyzer: SpeechAnalyzer
    private let reader: Task<Void, Never>
    private let coord: Coordinator
    private let speaker: Speaker

    private init(locale: String, format: AVAudioFormat, input: AsyncStream<AnalyzerInput>.Continuation,
                 analyzer: SpeechAnalyzer, reader: Task<Void, Never>, coord: Coordinator, speaker: Speaker) {
        self.locale = locale; self.format = format; self.input = input
        self.analyzer = analyzer; self.reader = reader; self.coord = coord; self.speaker = speaker
    }

    static func resolve(_ id: String) async throws -> Locale {
        guard let loc = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: id)) else {
            throw CaptureError("locale \(id) is not supported by SpeechTranscriber")
        }
        return loc
    }

    static func makeTranscriber(_ loc: Locale) -> SpeechTranscriber {
        SpeechTranscriber(locale: loc, transcriptionOptions: [],
                          reportingOptions: [.volatileResults, .fastResults],
                          attributeOptions: [.audioTimeRange, .transcriptionConfidence])
    }

    /// Download the speech model for `id` if needed (~40 s once per language).
    static func ensureAssets(_ id: String, coord: Coordinator) async throws {
        guard SpeechTranscriber.isAvailable else { throw CaptureError("SpeechTranscriber is not available on this Mac") }
        let loc = try await resolve(id)
        let t = makeTranscriber(loc)
        var status = await AssetInventory.status(forModules: [t])
        if status == .unsupported { throw CaptureError("speech assets for \(id) are unsupported") }
        if status != .installed, await SpeechTranscriber.installedLocales.contains(where: {
            $0.identifier(.bcp47) == loc.identifier(.bcp47)
        }) {
            status = .installed
        }
        if status != .installed {
            coord.status(.info, "asset_download", "Downloading the \(id) speech model (about 40 s, only once).")
        }
        let t0 = hostNow()
        // This can return a request even when installed; it then completes in ~0.1 s.
        if let req = try await AssetInventory.assetInstallationRequest(supporting: [t]) {
            try await req.downloadAndInstall()
        }
        if status != .installed {
            logErr(String(format: "speech model %@ installed in %.1f s", id, hostNow() - t0))
        }
    }

    /// Terms from a vocabulary file: one per line, `#` comments and blanks
    /// skipped, duplicates dropped, at most 300.
    static func loadVocab(_ path: String?) -> [String] {
        guard let path, let raw = try? String(contentsOfFile: path, encoding: .utf8) else { return [] }
        var seen = Set<String>()
        var out: [String] = []
        for line in raw.split(whereSeparator: \.isNewline) {
            // `Term<TAB>heard forms`: the second column is only for the vocabulary check.
            let t = String(line.split(separator: "\t", maxSplits: 1).first ?? "").trimmingCharacters(in: .whitespaces)
            if t.isEmpty || t.hasPrefix("#") || t.count > 60 { continue }
            if seen.insert(t.lowercased()).inserted { out.append(t) }
            if out.count >= 300 { break }
        }
        return out
    }

    static func make(locale id: String, speaker: Speaker, coord: Coordinator, vocab: String? = nil,
                     fix: VocabFix? = nil, ring: AudioRing? = nil) async throws -> AnalyzerSession {
        let loc = try await resolve(id)
        let transcriber = makeTranscriber(loc)
        let (stream, cont) = AsyncStream<AnalyzerInput>.makeStream()
        let analyzer = SpeechAnalyzer(modules: [transcriber],
                                      options: .init(priority: .userInitiated, modelRetention: .processLifetime))
        guard let fmt = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
            throw CaptureError("no audio format available for the \(id) transcriber")
        }
        // Names and jargon the recognizer should prefer (contextual strings).
        // On macOS 26.6 SpeechTranscriber accepts the context but its output does
        // not change (DictationTranscriber does honor it). Kept so the list applies
        // as soon as the model uses it; the vocabulary check (VocabFix) is what
        // actually fixes names today.
        let terms = loadVocab(vocab)
        if !terms.isEmpty {
            let ctx = AnalysisContext()
            ctx.contextualStrings[.general] = terms
            do {
                try await analyzer.setContext(ctx)
                logErr("\(speaker.rawValue): vocabulary of \(terms.count) terms (\(id))")
            } catch {
                coord.status(.warn, "error", "\(speaker.rawValue): vocabulary not applied: \(error.localizedDescription)")
            }
        } else if let vocab {
            logErr("\(speaker.rawValue): vocabulary file \(vocab) is missing or empty")
        }
        try await analyzer.prepareToAnalyze(in: fmt)
        let debugRuns = ProcessInfo.processInfo.environment["EARPIECE_DEBUG_RUNS"] != nil
        // Vocabulary check only on English "them" finals (the CTC model is English).
        let fix = (speaker == .them && id.lowercased().hasPrefix("en")) ? fix : nil
        let reader = Task {
            do {
                for try await r in transcriber.results {
                    if debugRuns {
                        let d = r.text.runs.map { run -> String in
                            let tr = run.audioTimeRange
                            return "[\(String(r.text[run.range].characters))|\(tr.map { String(format: "%.2f-%.2f", $0.start.seconds, $0.end.seconds) } ?? "nil")]"
                        }.joined()
                        logErr("runs final=\(r.isFinal) range=\(String(format: "%.2f-%.2f", r.range.start.seconds, r.range.end.seconds)) \(d)")
                    }
                    guard r.isFinal else {
                        coord.result(speaker, isFinal: false,
                                     start: r.range.start.seconds, end: r.range.end.seconds,
                                     wordStart: nil, wordEnd: nil, text: String(r.text.characters))
                        continue
                    }
                    let span = AnalyzerSession.wordSpan(r.text)
                    var words = AnalyzerSession.timedWords(r.text)
                    var text = String(r.text.characters)
                    var raw: String? = nil
                    var fixes: [VocabFix.Fix] = []
                    if let fix, let ring, !words.isEmpty,
                       let a = ring.slice(r.range.start.seconds - 0.15, r.range.end.seconds + 0.15) {
                        let ws = words
                        let c0 = hostNow()
                        // 250 ms budget; past that the Apple text goes out unchanged.
                        let res = await withDeadline(0.25) {
                            await fix.apply(words: ws, audio: a.samples, audioStart: a.start)
                        }
                        coord.noteVocabCheck(hostNow() - c0, changed: res != nil)
                        if let res {
                            raw = text.trimmingCharacters(in: .whitespacesAndNewlines)
                            fixes = res.fixes
                            words = VocabFix.retime(res, ws)
                            text = words.map(\.text).joined(separator: " ")
                        }
                    }
                    coord.result(speaker, isFinal: true,
                                 start: r.range.start.seconds, end: r.range.end.seconds,
                                 wordStart: span?.start, wordEnd: span?.end, text: text,
                                 words: words.map { ($0.start, $0.end, $0.text) }, raw: raw,
                                 fixes: fixes.map { ($0.from, $0.to) })
                }
            } catch is CancellationError {
            } catch {
                coord.status(.error, "error", "\(speaker.rawValue) transcriber failed: \(error.localizedDescription)")
            }
        }
        try await analyzer.start(inputSequence: stream)
        return AnalyzerSession(locale: id, format: fmt, input: cont, analyzer: analyzer,
                               reader: reader, coord: coord, speaker: speaker)
    }

    /// First word start and last word end of a final result. `r.range` spans all
    /// the audio the result covers (leading and trailing silence included), which
    /// would hide the pauses between phrases. The first word also tends to absorb
    /// the silence before it, so its start is capped at 0.5 s before its end.
    /// Volatile results carry one coarse run, so this is only used for finals.
    static func wordSpan(_ text: AttributedString) -> (start: Double, end: Double)? {
        var start: Double?
        var end: Double?
        for run in text.runs {
            guard let tr = run.audioTimeRange, tr.start.isNumeric, tr.end.isNumeric else { continue }
            if String(text[run.range].characters).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
            if start == nil { start = max(tr.start.seconds, tr.end.seconds - 0.5) }
            end = max(end ?? -.infinity, tr.end.seconds)
        }
        guard let s = start, let e = end, e >= s else { return nil }
        return (s, e)
    }

    /// Words of a final with capture-time ranges and Apple's confidence: the text split
    /// on whitespace (so the words read exactly like the text), each word timed by the
    /// runs it is made of. A word without a numeric range takes the previous word's end.
    static func timedWords(_ text: AttributedString) -> [VocabFix.Word] {
        var out: [VocabFix.Word] = []
        var cur = ""
        var t0 = Double.nan, t1 = Double.nan, conf = Double.nan
        func close() {
            guard !cur.isEmpty else { return }
            let prev = out.last?.end ?? 0
            let s = t0.isFinite ? t0 : prev, e = t1.isFinite ? t1 : s
            out.append(VocabFix.Word(text: cur, start: s, end: max(e, s), conf: conf.isFinite ? conf : -1))
            cur = ""; t0 = .nan; t1 = .nan; conf = .nan
        }
        for run in text.runs {
            let str = String(text[run.range].characters)
            let tr = run.audioTimeRange
            let rs = tr.flatMap { $0.start.isNumeric ? $0.start.seconds : nil }
            let re = tr.flatMap { $0.end.isNumeric ? $0.end.seconds : nil }
            let c = run.transcriptionConfidence
            for ch in str {
                if ch.isWhitespace { close(); continue }
                cur.append(ch)
                if let rs { t0 = t0.isFinite ? min(t0, rs) : rs }
                if let re { t1 = t1.isFinite ? max(t1, re) : re }
                if let c { conf = conf.isFinite ? min(conf, c) : c }
            }
        }
        close()
        return out
    }

    /// Finalize everything fed so far and wait for the last results.
    func finish() async {
        input.finish()
        do {
            try await analyzer.finalizeAndFinishThroughEndOfInput()
        } catch {
            coord.status(.warn, "error", "\(speaker.rawValue) transcriber finalize: \(error.localizedDescription)")
            reader.cancel()
        }
        await reader.value
    }
}

/// One audio stream ("me" or "them"): takes mono Float32 samples at any rate
/// from live capture or a file, measures levels, batches ~100 ms, converts to the
/// analyzer format and feeds the current AnalyzerSession with capture-timeline
/// timestamps. Live and file mode both go through `push`.
///
/// Every push is also converted to 16 kHz right away (`side`: diarizer,
/// recorder, vocabulary-check ring, echo gate). On "me" with an echo gate, each
/// ~100 ms chunk waits (live: at most 150 ms) until the system audio of the same
/// moment is in, and goes to the recognizer as silence when the gate calls it echo.
/// All mutable state is confined to `q`.
final class StreamTranscriber: @unchecked Sendable {
    let speaker: Speaker
    private let coord: Coordinator
    private let vocab: String?
    private let fix: VocabFix?
    /// 16 kHz copy of this stream (30 s on "them" for the vocabulary check and the
    /// echo gate's reference; nil on "me", whose copy lives in the gate).
    let ring: AudioRing?
    private let gate: EchoGate?
    /// Live: how long a "me" chunk may wait for the reference. nil = until it is in.
    private let gateWait: Double?
    private let side: (@Sendable ([Float], Double) -> Void)?
    private let q: DispatchQueue

    private var session: AnalyzerSession?
    private var paused = false
    private var accepting = true

    private var srcRate: Double = 0
    private var pending: [Float] = []
    private var pendingStart: Double = 0
    private var expectedNext: Double?
    private var explicitNext = true

    private var converter: AVAudioConverter?
    private var convIn: AVAudioFormat?
    private var convOut: AVAudioFormat?
    private let resampler = Resampler16k()

    private struct GateItem {
        let session: AnalyzerSession
        let input: AnalyzerInput
        let buffer: AVAudioPCMBuffer
        let t0: Double
        let dur: Double
        let queued: Double
        let deadline: Double
    }
    private var gateQueue: [GateItem] = []
    private var gateRetry = false
    private var gateWaited = 0.0
    private var gateItems = 0

    private var lvSumSq: Double = 0
    private var lvCount = 0
    private var lvPeak: Float = 0

    private let chunkSeconds = 0.1
    private let levelSeconds = 0.5
    /// Larger forward jumps in capture time are passed to the analyzer as a gap.
    private let gapThreshold = 0.25

    init(speaker: Speaker, coord: Coordinator, vocab: String? = nil, fix: VocabFix? = nil,
         ring: AudioRing? = nil, gate: EchoGate? = nil, gateWait: Double? = nil,
         side: (@Sendable ([Float], Double) -> Void)? = nil) {
        self.speaker = speaker
        self.coord = coord
        self.vocab = vocab
        self.fix = speaker == .them ? fix : nil
        self.ring = ring
        self.gate = speaker == .me ? gate : nil
        self.gateWait = gateWait
        self.side = side
        self.q = DispatchQueue(label: "earpiece.stream.\(speaker.rawValue)", qos: .userInitiated)
    }

    func start(locale: String) async throws {
        let s = try await AnalyzerSession.make(locale: locale, speaker: speaker, coord: coord, vocab: vocab, fix: fix, ring: ring)
        await q.run {
            self.session = s
            self.explicitNext = true
        }
    }

    /// Swap to a new locale without losing audio: the old analyzer finalizes
    /// first (its finals are emitted), then buffered audio goes to the new one.
    func switchLocale(_ locale: String) async throws {
        // The vocabulary file is read again, so a list the server rewrote applies too.
        let new = try await AnalyzerSession.make(locale: locale, speaker: speaker, coord: coord, vocab: vocab, fix: fix, ring: ring)
        let old: AnalyzerSession? = await q.run {
            self.flushPending()
            self.drainGate(force: true)
            self.paused = true
            return self.session
        }
        await old?.finish()
        await q.run {
            self.session = new
            self.paused = false
            self.explicitNext = true
            if self.pending.count >= Int(self.srcRate * self.chunkSeconds) { self.flushPending() }
        }
    }

    /// Feed samples. `time` is the capture-timeline position (seconds since
    /// capture start) of the first sample, or nil if contiguous with the last push.
    func push(_ samples: [Float], rate: Double, time: Double?) {
        q.async { self.ingest(samples, rate: rate, time: time) }
    }

    /// Wait until everything pushed so far went through `ingest` (file pacing).
    func sync() async { await q.run {} }

    /// Stop accepting audio, flush, finalize. Safe to call more than once.
    func finish() async {
        let s: AnalyzerSession? = await q.run {
            self.paused = false
            self.flushPending()
            self.drainGate(force: true)
            let first = self.accepting
            self.accepting = false
            let s = self.session
            self.session = nil
            if first && self.gateItems > 0 {
                logErr(String(format: "%@: echo gate held %d chunks, %.0f ms on average", self.speaker.rawValue,
                              self.gateItems, 1000 * self.gateWaited / Double(self.gateItems)))
            }
            return s
        }
        await s?.finish()
    }

    // MARK: on q

    private func ingest(_ samples: [Float], rate: Double, time: Double?) {
        guard accepting, !samples.isEmpty, rate > 0 else { return }

        if rate != srcRate {
            flushPending()
            srcRate = rate
            explicitNext = true
            if let t = time { pendingStart = t } else if let e = expectedNext { pendingStart = e }
        } else if let t = time, let e = expectedNext, t - e > gapThreshold {
            // Capture gap (tap rebuild, wake, dropped buffers): keep the timeline honest.
            flushPending()
            pendingStart = t
            explicitNext = true
        } else if pending.isEmpty, expectedNext == nil, let t = time {
            pendingStart = t
        }
        // Capture-timeline position of this push's first sample (level window times).
        let pushStart = pendingStart + Double(pending.count) / srcRate
        measureLevel(samples, rate: rate, start: pushStart)
        if side != nil || ring != nil || gate != nil,
           let (s16, t16) = resampler.convert(samples, rate: rate, time: pushStart) {
            ring?.append(s16, at: t16)
            gate?.mic.append(s16, at: t16)
            side?(s16, t16)
        }
        pending.append(contentsOf: samples)
        expectedNext = pendingStart + Double(pending.count) / srcRate
        if !paused && pending.count >= Int(srcRate * chunkSeconds) { flushPending() }
    }

    private func measureLevel(_ samples: [Float], rate: Double, start: Double) {
        var i = 0
        let window = max(1, Int(rate * levelSeconds))
        samples.withUnsafeBufferPointer { p in
            guard let base = p.baseAddress else { return }
            while i < p.count {
                let n = min(window - lvCount, p.count - i)
                var ss: Float = 0
                var mx: Float = 0
                vDSP_svesq(base + i, 1, &ss, vDSP_Length(n))
                vDSP_maxmgv(base + i, 1, &mx, vDSP_Length(n))
                lvSumSq += Double(ss)
                lvPeak = max(lvPeak, mx)
                lvCount += n
                i += n
                if lvCount >= window {
                    let rms = Float(sqrt(lvSumSq / Double(lvCount)))
                    coord.level(speaker, rms: rms, peak: lvPeak, end: start + Double(i) / rate)
                    lvSumSq = 0; lvCount = 0; lvPeak = 0
                }
            }
        }
    }

    private func flushPending() {
        guard !pending.isEmpty, !paused, let s = session, srcRate > 0 else { return }
        let n = pending.count
        let startTime = pendingStart
        defer {
            pendingStart += Double(n) / srcRate
            pending.removeAll(keepingCapacity: true)
        }
        guard let inFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: srcRate, channels: 1, interleaved: false),
              let inBuf = AVAudioPCMBuffer(pcmFormat: inFmt, frameCapacity: AVAudioFrameCount(n)) else { return }
        inBuf.frameLength = AVAudioFrameCount(n)
        pending.withUnsafeBufferPointer { p in
            inBuf.floatChannelData![0].update(from: p.baseAddress!, count: n)
        }
        let outFmt = s.format
        if converter == nil || convIn != inFmt || convOut != outFmt {
            converter = AVAudioConverter(from: inFmt, to: outFmt)
            convIn = inFmt
            convOut = outFmt
        }
        guard let conv = converter else {
            coord.status(.error, "error", "cannot convert \(inFmt) to \(outFmt)")
            return
        }
        let cap = AVAudioFrameCount((Double(n) * outFmt.sampleRate / srcRate).rounded(.up)) + 256
        guard let out = AVAudioPCMBuffer(pcmFormat: outFmt, frameCapacity: cap) else { return }
        let feeder = OneShotInput(inBuf)
        var err: NSError?
        // `.noDataNow` (not `.endOfStream`) keeps the resampler state across chunks.
        _ = conv.convert(to: out, error: &err) { _, status in feeder.next(status) }
        if let err {
            coord.status(.error, "error", "audio conversion failed: \(err.localizedDescription)")
            return
        }
        guard out.frameLength > 0 else { return }
        let input: AnalyzerInput
        if explicitNext {
            let ts = CMTime(value: CMTimeValue((startTime * outFmt.sampleRate).rounded()),
                            timescale: CMTimeScale(outFmt.sampleRate))
            input = AnalyzerInput(buffer: out, bufferStartTime: ts)
            explicitNext = false
        } else {
            input = AnalyzerInput(buffer: out)
        }
        guard gate != nil else {
            s.input.yield(input)
            return
        }
        let now = hostNow()
        gateQueue.append(GateItem(session: s, input: input, buffer: out, t0: startTime, dur: Double(n) / srcRate,
                                  queued: now, deadline: gateWait.map { now + $0 } ?? .infinity))
        drainGate(force: false)
    }

    /// Release gated "me" chunks in order, each once its reference is in (or its wait
    /// is over); echo chunks go to the recognizer as silence.
    private func drainGate(force: Bool) {
        guard let gate else { return }
        while let item = gateQueue.first {
            let now = hostNow()
            guard force || gate.ready(item.t0 + item.dur) || now >= item.deadline else {
                if !gateRetry {
                    gateRetry = true
                    q.asyncAfter(deadline: .now() + 0.02) { [weak self] in
                        self?.gateRetry = false
                        self?.drainGate(force: false)
                    }
                }
                return
            }
            gateQueue.removeFirst()
            if gate.decide(t0: item.t0, dur: item.dur) == .echo { StreamTranscriber.silence(item.buffer) }
            gateWaited += now - item.queued
            gateItems += 1
            item.session.input.yield(item.input)
        }
    }

    private static func silence(_ b: AVAudioPCMBuffer) {
        for ab in UnsafeMutableAudioBufferListPointer(b.mutableAudioBufferList) {
            if let d = ab.mData { memset(d, 0, Int(ab.mDataByteSize)) }
        }
    }
}

/// Hands one buffer to AVAudioConverter, then reports "no data for now" (not
/// end of stream, so the converter keeps its resampler state across calls).
/// Only used synchronously inside `convert(to:error:withInputFrom:)`.
final class OneShotInput: @unchecked Sendable {
    private var buffer: AVAudioPCMBuffer?
    init(_ b: AVAudioPCMBuffer) { buffer = b }
    func next(_ status: UnsafeMutablePointer<AVAudioConverterInputStatus>) -> AVAudioBuffer? {
        if let b = buffer {
            buffer = nil
            status.pointee = .haveData
            return b
        }
        status.pointee = .noDataNow
        return nil
    }
}
