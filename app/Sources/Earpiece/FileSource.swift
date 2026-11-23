import Foundation
import AVFoundation

/// File mode: reads an audio file in 100 ms chunks and pushes them through the
/// same StreamTranscriber path as live capture. Needs no TCC permission.
enum FileFeeder {
    /// `follow` (echo gate in file mode): awaited before each chunk with the chunk's
    /// end position, so "me" never runs ahead of the "them" reference.
    static func run(path: String, speed: Double, stream: StreamTranscriber,
                    follow: (@Sendable (Double) async -> Void)? = nil) async throws {
        let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
        let fmt = file.processingFormat   // Float32, deinterleaved
        let rate = fmt.sampleRate
        let chunk = AVAudioFrameCount(max(1, (rate * 0.1).rounded()))
        guard let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: chunk) else {
            throw CaptureError("cannot allocate a buffer for \(path)")
        }
        let channels = Int(fmt.channelCount)
        var pos: Int64 = 0
        let start = hostNow()
        logErr(String(format: "%@: %@ (%.2f s at %.0f Hz, %d ch), speed %g", stream.speaker.rawValue,
                      (path as NSString).lastPathComponent, Double(file.length) / rate, rate, channels, speed))
        while file.framePosition < file.length {
            try Task.checkCancellation()
            try file.read(into: buf, frameCount: chunk)
            let n = Int(buf.frameLength)
            if n == 0 { break }
            guard let data = buf.floatChannelData else { throw CaptureError("unexpected file format for \(path)") }
            var samples = Array(UnsafeBufferPointer(start: data[0], count: n))
            if channels > 1 {
                for c in 1..<channels {
                    for i in 0..<n { samples[i] += data[c][i] }
                }
                let k = 1 / Float(channels)
                for i in 0..<n { samples[i] *= k }
            }
            if let follow { await follow(Double(pos + Int64(n)) / rate) }
            stream.push(samples, rate: rate, time: Double(pos) / rate)
            pos += Int64(n)
            if speed > 0 {
                let wait = start + Double(pos) / rate / speed - hostNow()
                if wait > 0 { try await Task.sleep(for: .seconds(wait)) }
            } else if pos % Int64(rate * 2) < Int64(chunk) {
                await Task.yield()
            }
        }
    }
}
