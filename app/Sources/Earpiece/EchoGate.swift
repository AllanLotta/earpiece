import Foundation
import Accelerate

/// Residual echo gate on the microphone. Before a ~100 ms "me" chunk goes to the
/// recognizer, its 16 kHz audio is correlated with the system audio ("them") of the
/// same moment, at every lag from 0 to 500 ms (8 kHz, one-sample resolution). When the
/// microphone is only the loudspeaker leaking back, the chunk is replaced by silence.
///
/// Rules (calibrated on simulated loudspeaker echo):
/// - mic quiet (rms < 0.003) or system audio quiet (rms < 0.002): pass.
/// - peak normalized correlation r >= 0.8, or r >= 0.6 once the echo level is known
///   and the mic is not louder than 1.6x the echo it predicts: echo (drop).
/// - 0.45 <= r < 0.6 with a known echo level and the mic at most 1.3x of it: echo.
/// - a chunk right after an echo chunk, with r >= 0.3 and no louder than that one: echo
///   (reverb tail).
/// - anything else passes. Correlated but louder than the echo = the user talking over
///   the other side ("double talk"): passes. It is only counted (`summary()`): the
///   voice extractor works on the system tap, which never has the user's voice.
/// The echo level (mic rms / system rms) is learned only from chunks with r >= 0.7.
/// With headphones r stays near chance (< 0.3) and nothing is ever dropped.
/// Confined to the "me" stream's queue, except the `Locked` members.
final class EchoGate: @unchecked Sendable {
    enum Decision: String { case pass, quiet, echo, doubleTalk = "double" }

    let ref: AudioRing           // "them" at 16 kHz
    let mic = AudioRing(seconds: 5)
    /// "them" has ended (file mode) or does not exist: stop waiting for reference.
    let refDone = Locked(false)
    private let onReport: @Sendable (Double, Double) -> Void

    private let maxLag = 0.5
    private var kEst: Double?           // log of mic/system rms ratio under pure echo
    private var kCount = 0
    private var prevEcho: (mic: Double, ok: Bool) = (0, false)
    private(set) var suppressed = 0.0
    private var unreported = 0.0
    private var lastReport: Double?
    private var decisions: [Decision: Int] = [:]
    private let debug = ProcessInfo.processInfo.environment["EARPIECE_DEBUG_ECHO"] != nil

    init(ref: AudioRing, onReport: @escaping @Sendable (_ seconds: Double, _ total: Double) -> Void) {
        self.ref = ref
        self.onReport = onReport
    }

    /// Reference for [t0, t1] is in (or will never come).
    func ready(_ t1: Double) -> Bool { refDone.value || ref.endTime >= t1 }

    /// Decide for the mic audio [t0, t0 + dur] (capture time). Echo time is counted
    /// for the `echo_gate` status (first one at once, then at most every 30 s).
    func decide(t0: Double, dur: Double) -> Decision {
        let n16 = Int((dur * 16_000).rounded())
        guard n16 >= 320 else { return .pass }
        let (m16, mCov) = mic.window(from: t0, count: n16)
        guard mCov > n16 / 2 else { return .pass }
        let m = EchoGate.decimate(m16)
        let lagN = Int(maxLag * 8_000)
        let (r16, rCov) = ref.window(from: t0 - maxLag, count: n16 + lagN * 2)
        let x = EchoGate.decimate(r16)
        let micRms = EchoGate.rms(m)
        let refRms = EchoGate.rms(x)   // over every lag the correlation looks at
        var d: Decision
        var r = 0.0, ratio = 0.0
        if micRms < 0.003 {
            d = .quiet
        } else if rCov < r16.count / 3 || refRms < 0.002 {
            d = .pass
        } else {
            let (bestR, bestE) = EchoGate.peakCorrelation(mic: m, ref: x, lags: lagN + 1)
            r = bestR
            let refAt = sqrt(bestE / Double(m.count))
            ratio = refAt > 1e-6 ? micRms / refAt : .infinity
            let k = kEst.map { exp($0) }
            if r >= 0.8 && (k == nil || ratio <= 1.6 * k!) {
                d = .echo
            } else if r >= 0.6, let k, ratio <= 1.6 * k {
                d = .echo
            } else if r >= 0.45, let k, ratio <= 1.3 * k {
                d = .echo
            } else if prevEcho.ok, r >= 0.3, micRms <= prevEcho.mic {
                d = .echo
            } else if r >= 0.45 || micRms > 0.01 {
                d = .doubleTalk   // correlated but louder than the echo, or both sides talking
            } else {
                d = .pass
            }
            if r >= 0.7 && d == .echo && ratio.isFinite && ratio > 0 {
                let l = log(ratio)
                kEst = kEst.map { $0 + 0.2 * (l - $0) } ?? l
                kCount += 1
            }
        }
        prevEcho = (micRms, d == .echo)
        decisions[d, default: 0] += 1
        if d == .echo {
            suppressed += dur
            unreported += dur
            let now = hostNow()
            if lastReport == nil || now - lastReport! >= 30 {
                lastReport = now
                onReport(unreported, suppressed)
                unreported = 0
            }
        }
        if debug {
            logErr(String(format: "echo t=%.2f dur=%.2f mic=%.4f ref=%.4f r=%.3f ratio=%.2f k=%@ -> %@",
                          t0, dur, micRms, refRms, r, ratio, kEst.map { String(format: "%.2f", exp($0)) } ?? "-", d.rawValue))
        }
        return d
    }

    func summary() -> String {
        let parts = decisions.sorted { $0.key.rawValue < $1.key.rawValue }.map { "\($0.key.rawValue) \($0.value)" }
        return String(format: "echo gate: suppressed %.1f s of mic (%@)", suppressed, parts.joined(separator: ", "))
    }

    // MARK: DSP

    /// 16 kHz -> 8 kHz by averaging sample pairs (crude low-pass, plenty for a correlation).
    static func decimate(_ s: [Float]) -> [Float] {
        let n = s.count / 2
        var out = [Float](repeating: 0, count: n)
        for i in 0..<n { out[i] = 0.5 * (s[2 * i] + s[2 * i + 1]) }
        return out
    }

    static func rms(_ s: [Float]) -> Double {
        guard !s.isEmpty else { return 0 }
        var ss: Float = 0
        vDSP_svesq(s, 1, &ss, vDSP_Length(s.count))
        return sqrt(Double(ss) / Double(s.count))
    }

    /// Peak |normalized cross-correlation| of `mic` against `ref` over `lags` offsets
    /// (ref[n ..< n + mic.count] for n in 0..<lags), and the reference energy at the peak.
    static func peakCorrelation(mic: [Float], ref: [Float], lags: Int) -> (Double, Double) {
        let p = mic.count
        let lags = min(lags, ref.count - p + 1)
        guard p > 0, lags > 0 else { return (0, 0) }
        var c = [Float](repeating: 0, count: lags)
        ref.withUnsafeBufferPointer { rp in
            mic.withUnsafeBufferPointer { mp in
                vDSP_conv(rp.baseAddress!, 1, mp.baseAddress!, 1, &c, 1, vDSP_Length(lags), vDSP_Length(p))
            }
        }
        var em: Float = 0
        vDSP_svesq(mic, 1, &em, vDSP_Length(p))
        // Sliding energy of the reference windows.
        var e = 0.0
        for i in 0..<p { e += Double(ref[i] * ref[i]) }
        var best = 0.0, bestE = 0.0
        for n in 0..<lags {
            if n > 0 {
                let out = Double(ref[n - 1]), inn = Double(ref[n + p - 1])
                e += inn * inn - out * out
            }
            if e > 1e-9 {
                let r = abs(Double(c[n])) / sqrt(Double(em) * e)
                if r > best { best = r; bestE = e }
            }
        }
        return (min(best, 1), bestE)
    }
}
