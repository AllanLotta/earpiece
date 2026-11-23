import Foundation
import AVFoundation

/// Call recording: `<base>.them.m4a` and `<base>.me.m4a`, AAC mono
/// 16 kHz (~32 kbit/s, ~15 MB/h each), from the 16 kHz side path (before the echo
/// gate: the raw microphone). Both files share t = 0: the capture time of the first
/// sample either stream delivers after the start (`offset` in `rec_started`). A
/// stream that starts later is padded with silence, and gaps in the capture timeline
/// (tap rebuild, wake) are filled with silence, so file time = capture time - offset.
/// All work happens on its own queue.
final class Recorder: @unchecked Sendable {
    let base: String
    private let q = DispatchQueue(label: "earpiece.rec", qos: .utility)
    private let onStatus: @Sendable (StatusLevel, String, String) -> Void
    private var writers: [Speaker: Writer] = [:]
    private var origin: Double?
    private var failed = false
    private var closed = false
    private let streams: [Speaker]

    private final class Writer {
        let file: AVAudioFile
        let path: String
        var next: Double?          // capture time of the next sample to write
        var pending: [Float] = []
        var written = 0
        init(file: AVAudioFile, path: String) { self.file = file; self.path = path }
    }

    static let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!

    init(base: String, streams: [Speaker], onStatus: @escaping @Sendable (StatusLevel, String, String) -> Void) {
        self.base = base
        self.streams = streams
        self.onStatus = onStatus
    }

    func path(_ sp: Speaker) -> String { "\(base).\(sp.rawValue).m4a" }

    /// Creates the files. Refuses to overwrite an existing recording.
    func open() throws {
        try q.sync {
            guard base.hasPrefix("/") else { throw CaptureError("record base must be an absolute path: \(base)") }
            let dir = (base as NSString).deletingLastPathComponent
            try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
            for sp in streams where FileManager.default.fileExists(atPath: path(sp)) {
                throw CaptureError("\(path(sp)) already exists")
            }
            let settings: [String: Any] = [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 16_000,
                AVNumberOfChannelsKey: 1,
                AVEncoderBitRateKey: 32_000,
            ]
            for sp in streams {
                let p = path(sp)
                let f = try AVAudioFile(forWriting: URL(fileURLWithPath: p), settings: settings,
                                        commonFormat: .pcmFormatFloat32, interleaved: false)
                writers[sp] = Writer(file: f, path: p)
            }
        }
    }

    /// 16 kHz mono samples of `sp` starting at capture time `t`.
    func append(_ sp: Speaker, _ samples: [Float], at t: Double) {
        q.async {
            guard !self.closed, !self.failed, let w = self.writers[sp] else { return }
            if self.origin == nil {
                self.origin = t
                var msg = String(format: "offset=%.3f", t)
                for s in self.streams { msg += " \(s.rawValue)=\(self.path(s))" }
                self.onStatus(.info, "rec_started", msg)
            }
            let origin = self.origin!
            var s = samples
            var start = t
            if start < origin {   // this stream started before the shared t = 0
                let cut = Int(((origin - start) * 16_000).rounded())
                guard cut < s.count else { return }
                s.removeFirst(cut); start = origin
            }
            let next = w.next ?? origin
            let gap = start - next
            if gap > 0.05 {
                // Silence for capture gaps (capped at 10 min per gap).
                w.pending += [Float](repeating: 0, count: Int(min(gap, 600) * 16_000))
            } else if gap < -0.05 {
                // Overlap (clock jitter after a rebuild): drop what was already written.
                let cut = Int((-gap * 16_000).rounded())
                guard cut < s.count else { return }
                s.removeFirst(cut)
                start += Double(cut) / 16_000
            }
            w.pending += s
            w.next = start + Double(s.count) / 16_000
            if w.pending.count >= 8_000 { self.flush(w) }
        }
    }

    /// Flush and close both files. Safe to call more than once.
    func close() async -> [String] {
        await q.run {
            guard !self.closed else { return [] }
            self.closed = true
            var out: [String] = []
            for sp in self.streams {
                guard let w = self.writers[sp] else { continue }
                self.flush(w)
                w.file.close()
                out.append(String(format: "%@ %.1f s", (w.path as NSString).lastPathComponent, Double(w.written) / 16_000))
            }
            self.writers = [:]
            return out
        }
    }

    var offset: Double? { q.sync { origin } }

    private func flush(_ w: Writer) {
        guard !w.pending.isEmpty, !failed else { return }
        let n = w.pending.count
        guard let buf = AVAudioPCMBuffer(pcmFormat: Recorder.format, frameCapacity: AVAudioFrameCount(n)) else { return }
        buf.frameLength = AVAudioFrameCount(n)
        w.pending.withUnsafeBufferPointer { p in buf.floatChannelData![0].update(from: p.baseAddress!, count: n) }
        do {
            try w.file.write(from: buf)
            w.written += n
        } catch {
            failed = true
            onStatus(.warn, "rec_error", "Recording stopped: cannot write \(w.path): \(error.localizedDescription)")
        }
        w.pending.removeAll(keepingCapacity: true)
    }
}
