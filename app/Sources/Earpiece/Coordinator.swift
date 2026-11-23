import Foundation

/// Turns raw transcriber results into protocol messages: per-speaker `seg`
/// numbering (partials then one final), monotonic t0/t1, the echo rule for
/// "me", level lines and the `them_silent` watchdog.
/// All mutable state is confined to `q`.
final class Coordinator: @unchecked Sendable {
    let q = DispatchQueue(label: "earpiece.core", qos: .userInitiated)

    private let sink: LineSink
    private let echoDedupe: Bool
    private let debugWall: Bool
    private let onStatus: @Sendable (StatusLevel, String, String) -> Void

    // MARK: state (on q)

    private struct Open {
        var seg: Int
        var t0: Double
        var t1: Double
        var text: String
    }
    private struct SpeakerState {
        var seg = 0
        var open: Open?
        var lastFinalT1 = 0.0
    }
    struct FinalMsg {
        let speaker: Speaker
        let seg: Int
        let t0: Double
        let t1: Double
        let text: String
        let wall: Double
        var words: [(Double, Double, String)] = []
        /// Apple's text before the vocabulary check (only when `fixes` is not empty).
        var raw: String? = nil
        var fixes: [(String, String)] = []
    }
    private enum MeItem {
        case line(String, droppable: Bool)
        case final(FinalMsg)
    }
    struct RecentFinal {
        let t0: Double
        let t1: Double
        let tokens: [String]
    }

    private var clockStart = hostNow()
    private var st: [Speaker: SpeakerState] = [.me: SpeakerState(), .them: SpeakerState()]
    private var recentThem: [RecentFinal] = []
    private var meQueue: [MeItem] = []
    private var holding: (msg: FinalMsg, deadline: Double)?
    private var draining = false
    private var echoDropped = 0
    private var vocabChecks: [Double] = []
    private var vocabChanged = 0

    // watchdog
    private var lastLevel: [Speaker: Double] = [:]
    private var lastNonZero: [Speaker: Double] = [:]
    private var themSilent = false
    private var watchdog: DispatchSourceTimer?
    /// The system stream has delivered real (non-zero) audio since capture
    /// start or since the last tap rebuild. Once it has, silence only means
    /// nobody on the call is talking.
    private var themHeard = false
    private var themEpochStart: Double?
    /// How long the system stream may stay at digital silence, from capture
    /// start or a tap rebuild, before `them_silent` (mic active meanwhile).
    private var silentWindow = 30.0

    /// Echo window: a "me" final is dropped when a near-identical "them" final
    /// ended within the previous 3 s, with a little slack for "them"
    /// finishing slightly after "me" because the two analyzers run independently.
    private let echoWindow = 3.0
    private let echoSlackAfter = 1.5
    /// How long a "me" final may wait for an overlapping "them" segment to finalize.
    private let echoHold = 1.5

    init(sink: LineSink, echoDedupe: Bool, debugWall: Bool,
         onStatus: @escaping @Sendable (StatusLevel, String, String) -> Void) {
        self.sink = sink
        self.echoDedupe = echoDedupe
        self.debugWall = debugWall
        self.onStatus = onStatus
    }

    // MARK: public API (any thread)

    func setClockStart(_ t: Double) { q.async { self.clockStart = t } }

    func status(_ level: StatusLevel, _ code: String, _ message: String) {
        q.async { self.emitStatus(level, code, message) }
    }

    func result(_ sp: Speaker, isFinal: Bool, start: Double, end: Double,
                wordStart: Double?, wordEnd: Double?, text: String,
                words: [(Double, Double, String)] = [], raw: String? = nil, fixes: [(String, String)] = []) {
        q.async {
            self.handleResult(sp, isFinal: isFinal, start: start, end: end,
                              wordStart: wordStart, wordEnd: wordEnd, raw: text,
                              words: words, asr: raw, fixes: fixes)
        }
    }

    /// One closed stretch of a "them" speaker (live diarization or post pass).
    func spk(_ label: String, t0: Double, t1: Double, conf: Double, src: String) {
        q.async {
            var j = JSONLine("spk")
            j.add("speaker", "them")
            j.add("t0", t0, decimals: 2)
            j.add("t1", t1, decimals: 2)
            j.add("spk", label)
            j.add("conf", conf, decimals: 2)
            j.add("src", src)
            if self.debugWall { j.add("wall", hostNow() - self.clockStart, decimals: 3) }
            self.sink.send(j.text, droppable: false)
        }
    }

    /// Voice embedding (L2-normalized) of a "them" cluster.
    func voice(_ label: String, dur: Double, emb: [Float]) {
        q.async {
            var j = JSONLine("voice")
            j.add("speaker", "them")
            j.add("spk", label)
            j.add("dur", dur, decimals: 1)
            j.add("model", "wespeaker")
            j.add("emb", emb, decimals: 5)
            if self.debugWall { j.add("wall", hostNow() - self.clockStart, decimals: 3) }
            self.sink.send(j.text, droppable: false)
        }
    }

    /// Time the vocabulary check took on one final (for the end-of-run summary).
    func noteVocabCheck(_ seconds: Double, changed: Bool) {
        q.async {
            self.vocabChecks.append(seconds)
            if changed { self.vocabChanged += 1 }
        }
    }

    /// `end`: capture time of the window's last sample, so the server can tell
    /// the tail of a phrase from speech that starts after it.
    func level(_ sp: Speaker, rms: Float, peak: Float, end: Double) {
        q.async {
            let now = hostNow()
            self.lastLevel[sp] = now
            if peak > 1e-7 {
                self.lastNonZero[sp] = now
                if sp == .them { self.themHeard = true }
            }
            var j = JSONLine("level")
            j.add("speaker", sp.rawValue)
            j.add("rms", Double(rms), decimals: 4)
            if end.isFinite { j.add("t", end, decimals: 2) }
            self.sink.send(j.text, droppable: true)
        }
    }

    /// Live mode: emit `them_silent` when the system stream has delivered only
    /// digital silence since capture start (or since the last tap rebuild) for
    /// `window` seconds while the mic is delivering real audio. That pattern
    /// means a broken capture (almost always the missing System Audio
    /// permission). Silence after real audio was heard is just a quiet call:
    /// never a warning, never a tap rebuild.
    func startWatchdog(window: Double = 30) {
        q.async {
            self.silentWindow = window
            if self.themEpochStart == nil { self.themEpochStart = hostNow() }
            let t = DispatchSource.makeTimerSource(queue: self.q)
            t.schedule(deadline: .now() + 2, repeating: 2, leeway: .milliseconds(500))
            t.setEventHandler { [weak self] in self?.watchdogTick() }
            t.resume()
            self.watchdog = t
        }
    }

    func stopWatchdog() {
        q.async {
            self.watchdog?.cancel()
            self.watchdog = nil
        }
    }

    /// Release anything held for echo checking, then send `bye`.
    func drainAndBye() async {
        await q.run {
            self.draining = true
            self.pumpMe()
            if self.echoDropped > 0 { logErr("echo rule dropped \(self.echoDropped) \"me\" final(s)") }
            if !self.vocabChecks.isEmpty {
                let v = self.vocabChecks.sorted()
                logErr(String(format: "vocabulary check: %d finals, %d changed, %.0f ms median, %.0f ms p90, %.0f ms max",
                              v.count, self.vocabChanged, 1000 * v[v.count / 2], 1000 * v[min(v.count - 1, Int(Double(v.count) * 0.9))], 1000 * v.last!))
            }
            self.sink.send(JSONLine("bye").text, droppable: false)
        }
    }

    // MARK: results (on q)

    /// Partials carry provisional times: t0 = start of the not-yet-finalized
    /// audio, t1 = end of the audio analyzed so far (never decreasing within a
    /// seg). Finals carry word-level times (first word start, last word end), so
    /// gaps between finals are real pauses; a final's t0 is never before the
    /// previous final's t1 nor before the seg's partial t0.
    private func handleResult(_ sp: Speaker, isFinal: Bool, start rawStart: Double, end rawEnd: Double,
                              wordStart: Double?, wordEnd: Double?, raw: String,
                              words: [(Double, Double, String)] = [], asr: String? = nil, fixes: [(String, String)] = []) {
        var s = st[sp]!
        defer { st[sp] = s }
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let wall = hostNow() - clockStart
        let start = rawStart.isFinite ? rawStart : s.lastFinalT1
        let end = rawEnd.isFinite ? rawEnd : start

        if !isFinal {
            if text.isEmpty { return }
            // A volatile result entirely inside already-finalized audio is stale.
            if s.open == nil && end <= s.lastFinalT1 { return }
            if s.open == nil {
                s.seg += 1
                let t0 = max(start, s.lastFinalT1)
                s.open = Open(seg: s.seg, t0: t0, t1: t0, text: "")
            }
            var o = s.open!
            let t1 = max(o.t1, end)
            if text == o.text && t1 == o.t1 { return }
            o.t1 = t1
            o.text = text
            s.open = o
            var j = JSONLine("partial")
            j.add("speaker", sp.rawValue)
            j.add("seg", o.seg)
            j.add("t0", o.t0, decimals: 2)
            j.add("t1", o.t1, decimals: 2)
            j.add("text", text)
            if debugWall { j.add("wall", wall, decimals: 3) }
            route(sp, .line(j.text, droppable: true))
            return
        }

        // Final.
        let floor = max(s.lastFinalT1, s.open?.t0 ?? s.lastFinalT1)
        let t0 = max(wordStart ?? s.open?.t0 ?? start, floor)
        let t1 = max(wordEnd ?? end, t0)
        let seg: Int
        if let o = s.open {
            seg = o.seg
        } else if text.isEmpty {
            // Nothing was shown for this stretch; nothing to close.
            return
        } else {
            s.seg += 1
            seg = s.seg
        }
        s.open = nil
        s.lastFinalT1 = max(s.lastFinalT1, t1)
        var f = FinalMsg(speaker: sp, seg: seg, t0: t0, t1: t1, text: text, wall: wall)
        if !text.isEmpty {
            // Word times inside the final's own span; the first word starts at t0 (its
            // raw start tends to swallow the silence before it).
            f.words = words.enumerated().map { i, w in
                let a = i == 0 ? t0 : min(max(w.0, t0), t1)
                return (a, min(max(w.1, a), t1), w.2)
            }
            if !fixes.isEmpty { f.raw = asr; f.fixes = fixes }
        }
        if sp == .them {
            sink.send(finalLine(f, droppedEcho: false), droppable: false)
            if !text.isEmpty {
                recentThem.append(RecentFinal(t0: t0, t1: t1, tokens: Coordinator.tokens(text)))
                recentThem.removeAll { $0.t1 < t1 - 30 }
            }
            // A "me" final may be waiting for exactly this.
            st[sp] = s
            pumpMe()
        } else {
            route(.me, .final(f))
        }
    }

    private func finalLine(_ f: FinalMsg, droppedEcho: Bool) -> String {
        var j = JSONLine("final")
        j.add("speaker", f.speaker.rawValue)
        j.add("seg", f.seg)
        j.add("t0", f.t0, decimals: 2)
        j.add("t1", f.t1, decimals: 2)
        j.add("text", droppedEcho ? "" : f.text)
        if !droppedEcho, let raw = f.raw, !f.fixes.isEmpty {
            j.add("raw", raw)
            // Each fix: the recognizer's text (`from`) and the vocabulary term that replaced it (`to`).
            j.addRaw("fixes", "[" + f.fixes.map {
                "{\"from\":\(JSONLine.quote($0.0)),\"to\":\(JSONLine.quote($0.1)),\"via\":\"ctc\"}"
            }.joined(separator: ",") + "]")
        }
        if !droppedEcho, !f.words.isEmpty {
            j.addRaw("words", "[" + f.words.map {
                "[\(JSONLine.number($0.0, decimals: 2)),\(JSONLine.number($0.1, decimals: 2)),\(JSONLine.quote($0.2))]"
            }.joined(separator: ",") + "]")
        }
        if droppedEcho { j.add("dropped", "echo") }
        if debugWall { j.add("wall", f.wall, decimals: 3) }
        return j.text
    }

    // MARK: echo rule (on q)

    private func route(_ sp: Speaker, _ item: MeItem) {
        guard sp == .me, echoDedupe else {
            switch item {
            case .line(let l, let d): sink.send(l, droppable: d)
            case .final(let f): sink.send(finalLine(f, droppedEcho: false), droppable: false)
            }
            return
        }
        meQueue.append(item)
        pumpMe()
    }

    private enum EchoDecision { case keep, drop, hold }

    /// Emit queued "me" items in order; stop while a final is held.
    private func pumpMe() {
        while true {
            if let h = holding {
                let allowHold = !draining && hostNow() < h.deadline
                switch echoDecision(h.msg, allowHold: allowHold) {
                case .hold: return
                case .drop:
                    echoDropped += 1
                    sink.send(finalLine(h.msg, droppedEcho: true), droppable: false)
                case .keep:
                    sink.send(finalLine(h.msg, droppedEcho: false), droppable: false)
                }
                holding = nil
            }
            guard !meQueue.isEmpty else { return }
            switch meQueue.removeFirst() {
            case .line(let l, let d):
                sink.send(l, droppable: d)
            case .final(let f):
                holding = (f, hostNow() + echoHold)
                q.asyncAfter(deadline: .now() + echoHold + 0.05) { [weak self] in self?.pumpMe() }
            }
        }
    }

    private func echoDecision(_ f: FinalMsg, allowHold: Bool) -> EchoDecision {
        let me = Coordinator.tokens(f.text)
        if me.isEmpty { return .keep }
        // "them" finals that overlap this "me" final in time.
        let cands = recentThem.filter { $0.t1 >= f.t0 - 1 && $0.t0 <= f.t1 + echoSlackAfter }
        let inWindow = cands.contains { $0.t1 >= f.t1 - echoWindow && $0.t1 <= f.t1 + echoSlackAfter }
        if inWindow {
            if me.count <= 2 {
                // Short utterances ("yeah", "okay") only count as echo on an exact match.
                if cands.contains(where: { $0.tokens == me }) { return .drop }
            } else {
                let them = cands.sorted { $0.t0 < $1.t0 }.flatMap(\.tokens)
                if Double(Coordinator.lcs(me, them)) >= 0.8 * Double(me.count) { return .drop }
            }
        }
        // A slice of a longer "them" final, said during it: "Hey, everyone." out
        // of "Hey everyone, thanks for joining." The window above misses it
        // when the "them" final runs on for seconds after the slice. The time
        // containment is what keeps a genuine short reply ("Yeah", "Sure"):
        // the user answers after the other person, not in the middle of them.
        for c in cands where Coordinator.within(f, c) {
            if Coordinator.isSlice(me, of: c.tokens) { return .drop }
            if me.count >= 3 && Double(Coordinator.lcs(me, c.tokens)) >= 0.8 * Double(me.count) { return .drop }
        }
        // "them" is still speaking over this stretch: wait for its final.
        if allowHold, let o = st[.them]?.open, o.t0 <= f.t1 + 0.5, o.t1 >= f.t0 - 1 {
            return .hold
        }
        return .keep
    }

    /// The "me" final lies inside the "them" final's time span (with slack for
    /// the two recognizers' word timing).
    static func within(_ f: FinalMsg, _ c: RecentFinal, slack: Double = 0.6) -> Bool {
        f.t0 >= c.t0 - slack && f.t1 <= c.t1 + slack
    }

    /// `part` appears as a contiguous run in `whole` (and is shorter or equal).
    static func isSlice(_ part: [String], of whole: [String]) -> Bool {
        guard !part.isEmpty, part.count <= whole.count else { return false }
        for i in 0...(whole.count - part.count) where Array(whole[i..<(i + part.count)]) == part { return true }
        return false
    }

    static func tokens(_ s: String) -> [String] {
        let folded = s.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
        var out: [String] = []
        var cur = ""
        for ch in folded {
            if ch.isLetter || ch.isNumber { cur.append(ch) } else if !cur.isEmpty { out.append(cur); cur = "" }
        }
        if !cur.isEmpty { out.append(cur) }
        return out
    }

    /// Longest common subsequence length over tokens.
    static func lcs(_ a: [String], _ b: [String]) -> Int {
        if a.isEmpty || b.isEmpty { return 0 }
        var prev = [Int](repeating: 0, count: b.count + 1)
        var cur = prev
        for x in a {
            for (j, y) in b.enumerated() {
                cur[j + 1] = x == y ? prev[j] + 1 : max(prev[j + 1], cur[j])
            }
            swap(&prev, &cur)
        }
        return prev[b.count]
    }

    // MARK: status + watchdog (on q)

    private func emitStatus(_ level: StatusLevel, _ code: String, _ message: String) {
        var j = JSONLine("status")
        j.add("level", level.rawValue)
        j.add("code", code)
        j.add("message", message)
        sink.send(j.text, droppable: false)
        logErr("[\(level.rawValue)] \(code): \(message)")
        onStatus(level, code, message)
        // A rebuilt tap (new device, format, wake) can be broken in a new way:
        // judge it on its own audio.
        if code == "tap_rebuilt" {
            themHeard = false
            themEpochStart = hostNow()
        }
    }

    private func watchdogTick() {
        let now = hostNow()
        let never = -1e12
        let micDelivering = now - (lastLevel[.me] ?? never) < 3
        let micHasSignal = now - (lastNonZero[.me] ?? never) < 20
        let since = themEpochStart ?? clockStart
        if !themSilent {
            if !themHeard && now - since >= silentWindow && micDelivering && micHasSignal {
                themSilent = true
                emitStatus(.warn, "them_silent",
                           String(format: "No system audio at all in %.0f s (only digital silence) while the mic is active. Allow Earpiece in System Settings > Privacy & Security > Screen & System Audio Recording (System Audio Recording Only), then restart Earpiece.", now - since))
            }
        } else if themHeard {
            themSilent = false
            emitStatus(.info, "them_ok", "System audio is coming through again.")
        }
    }
}
