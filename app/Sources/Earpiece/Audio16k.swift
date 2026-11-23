import Foundation
import AVFoundation

/// 16 kHz side path: every pushed buffer is also converted to 16 kHz mono Float32
/// on the capture timeline, right at push time (not in the 100 ms batches of the
/// recognizer path). Feeds the diarizer, the recorder, the vocabulary check ring
/// and the echo gate. The recognizer path is untouched.
/// Only used on its stream's queue.
final class Resampler16k {
    static let rate = 16000.0
    private var converter: AVAudioConverter?
    private var inFmt: AVAudioFormat?
    private let outFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Resampler16k.rate,
                                       channels: 1, interleaved: false)!
    /// Capture time of the first output sample since the last reset, and how many
    /// samples came out since. Output times are derived from this, so the
    /// converter's own block jitter never accumulates.
    private var epoch = 0.0
    private var produced = 0

    /// Next output sample's capture time.
    var nextTime: Double { epoch + Double(produced) / Resampler16k.rate }

    /// Drop the converter state (rate change, timeline gap).
    private func reset(at time: Double, rate: Double) {
        converter = nil
        epoch = time
        produced = 0
        consumedIn = 0
        inRate = rate
    }

    /// Converts `samples` (mono, `rate`) and returns the 16 kHz output with the
    /// capture time of its first sample. `time` is the input's capture time; a
    /// jump of more than 50 ms from the expected position restarts the timeline.
    func convert(_ samples: [Float], rate: Double, time: Double) -> (samples: [Float], start: Double)? {
        guard !samples.isEmpty, rate > 0 else { return nil }
        // 16 kHz input needs no converter; any other rate retries a converter that
        // could not be created.
        let needsConverter = rate != Resampler16k.rate && converter == nil
        if inFmt?.sampleRate != rate || needsConverter || abs(time - nextTimeForInput()) > 0.05 {
            reset(at: time, rate: rate)
            inFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false)
            if rate == Resampler16k.rate {
                converter = nil
            } else if let f = inFmt {
                converter = AVAudioConverter(from: f, to: outFmt)
            }
        }
        consumedIn += samples.count
        let start = nextTime
        if rate == Resampler16k.rate {
            produced += samples.count
            return (samples, start)
        }
        guard let conv = converter, let f = inFmt,
              let inBuf = AVAudioPCMBuffer(pcmFormat: f, frameCapacity: AVAudioFrameCount(samples.count)) else { return nil }
        inBuf.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { p in inBuf.floatChannelData![0].update(from: p.baseAddress!, count: samples.count) }
        let cap = AVAudioFrameCount((Double(samples.count) * Resampler16k.rate / rate).rounded(.up)) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: outFmt, frameCapacity: cap) else { return nil }
        let feeder = OneShotInput(inBuf)
        var err: NSError?
        _ = conv.convert(to: out, error: &err) { _, status in feeder.next(status) }
        guard err == nil, out.frameLength > 0, let p = out.floatChannelData?[0] else { return nil }
        let res = Array(UnsafeBufferPointer(start: p, count: Int(out.frameLength)))
        produced += res.count
        return (res, start)
    }

    // Input-side bookkeeping, to detect gaps against the input timeline (the output
    // lags by the resampler's filter delay, a few ms, which is not a gap).
    private var consumedIn = 0
    private var inRate = 0.0
    private func nextTimeForInput() -> Double {
        inRate > 0 ? epoch + Double(consumedIn) / inRate : -1e9
    }
}

/// The last `seconds` of one stream at 16 kHz on the capture timeline. Written by
/// the stream's queue, read by the result reader (vocabulary check), the echo gate
/// and the voice extractor. A gap of more than 50 ms restarts the ring.
final class AudioRing: @unchecked Sendable {
    private let lock = NSLock()
    private var buf: [Float] = []
    private var head = 0          // index of the oldest sample still kept
    private var start = 0.0       // capture time of buf[head]
    private let cap: Int
    /// Capture time just after the newest sample (-1e9 while empty).
    var endTime: Double { lock.withLock { _endTime } }
    private var _endTime = -1e9

    init(seconds: Double) {
        cap = Int(seconds * Resampler16k.rate)
        buf.reserveCapacity(cap * 2)
    }

    func append(_ s: [Float], at t: Double) {
        lock.lock(); defer { lock.unlock() }
        let count = buf.count - head
        let expected = start + Double(count) / Resampler16k.rate
        if count == 0 || abs(t - expected) > 0.05 {
            buf.removeAll(keepingCapacity: true); head = 0
            start = t
        }
        buf.append(contentsOf: s)
        let live = buf.count - head
        if live > cap {
            let drop = live - cap
            head += drop
            start += Double(drop) / Resampler16k.rate
        }
        // Compact once the dead prefix is as large as the window (amortized O(1)).
        if head >= cap {
            buf.removeFirst(head)
            head = 0
        }
        _endTime = start + Double(buf.count - head) / Resampler16k.rate
    }

    /// Samples in [a, b) (clipped to what is kept) and the capture time of the first one.
    func slice(_ a: Double, _ b: Double) -> (samples: [Float], start: Double)? {
        lock.lock(); defer { lock.unlock() }
        let n = buf.count - head
        let i = max(0, Int(((a - start) * Resampler16k.rate).rounded()))
        let j = min(n, Int(((b - start) * Resampler16k.rate).rounded()))
        guard i < j else { return nil }
        return (Array(buf[(head + i)..<(head + j)]), start + Double(i) / Resampler16k.rate)
    }

    /// Like `slice`, but always `count` samples starting at capture time `a`; missing
    /// samples (before the ring, after its end, or across a restart) are zeros, and
    /// `covered` says how many of them were real.
    func window(from a: Double, count: Int) -> (samples: [Float], covered: Int) {
        lock.lock(); defer { lock.unlock() }
        var out = [Float](repeating: 0, count: count)
        let n = buf.count - head
        let off = Int(((a - start) * Resampler16k.rate).rounded())
        let lo = max(0, off), hi = min(n, off + count)
        guard lo < hi else { return (out, 0) }
        for k in lo..<hi { out[k - off] = buf[head + k] }
        return (out, hi - lo)
    }
}
