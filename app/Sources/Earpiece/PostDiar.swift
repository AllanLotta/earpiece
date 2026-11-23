import Foundation
import FluidAudio

/// `--post-diar <audio>`: offline diarization of a recording
/// (pyannote community-1 as ported by FluidAudio, `OfflineDiarizerManager`), then one
/// WeSpeaker voice per speaker, the same extractor as the live `voice` lines. Prints
/// `spk` (src "post", times in seconds from the start of the file) and `voice` lines on
/// stdout, then `bye`. No capture, no permission, no panel; the network is only used if
/// a model is missing.
enum PostDiar {
    /// Solo speech used per voice (most of the benefit comes in the first 30 s).
    static let maxVoiceSeconds = 120.0

    static func run(path: String) async -> Int32 {
        let t0 = hostNow()
        func out(_ line: String) { try? FileHandle.standardOutput.write(contentsOf: Data((line + "\n").utf8)) }
        func fail(_ msg: String) -> Int32 {
            var j = JSONLine("status")
            j.add("level", "error"); j.add("code", "diar_unavailable"); j.add("message", msg)
            out(j.text)
            out(JSONLine("bye").text)
            logErr(msg)
            return 1
        }
        let audio: [Float]
        do {
            audio = try AudioConverter().resampleAudioFile(path: path)
        } catch {
            return fail("cannot read \(path): \(error.localizedDescription)")
        }
        let dur = Double(audio.count) / 16_000
        logErr(String(format: "post-diar: %@ (%.1f s)", (path as NSString).lastPathComponent, dur))
        let segments: [TimedSpeakerSegment]
        do {
            let m = OfflineDiarizerManager(config: OfflineDiarizerConfig())
            try await m.prepareModels()
            segments = try await m.process(audio: audio).segments
        } catch {
            return fail("offline diarization failed: \(error.localizedDescription)")
        }
        // Labels by first appearance: S1 is the first voice heard.
        var order: [String] = []
        for s in segments.sorted(by: { $0.startTimeSeconds < $1.startTimeSeconds }) where !order.contains(s.speakerId) {
            order.append(s.speakerId)
        }
        let label = Dictionary(uniqueKeysWithValues: order.enumerated().map { ($1, "S\($0 + 1)") })
        for s in segments.sorted(by: { $0.startTimeSeconds < $1.startTimeSeconds }) where s.endTimeSeconds > s.startTimeSeconds {
            var j = JSONLine("spk")
            j.add("speaker", "them")
            j.add("t0", Double(s.startTimeSeconds), decimals: 2)
            j.add("t1", Double(s.endTimeSeconds), decimals: 2)
            j.add("spk", label[s.speakerId] ?? s.speakerId)
            if s.qualityScore.isFinite { j.add("conf", Double(min(max(s.qualityScore, 0), 1)), decimals: 2) }
            j.add("src", "post")
            out(j.text)
        }
        // One voice per speaker, from its solo stretches (no other speaker overlapping).
        var embedder: VoiceEmbedder? = nil
        do { embedder = try await VoiceEmbedder.load() } catch {
            logErr("post-diar: voice embeddings off: \(error.localizedDescription)")
        }
        var voices = 0
        if let embedder {
            for id in order {
                let mine = segments.filter { $0.speakerId == id }.sorted { $0.startTimeSeconds < $1.startTimeSeconds }
                let others = segments.filter { $0.speakerId != id }
                var clip: [Float] = []
                for s in mine {
                    for (a, b) in solo(Double(s.startTimeSeconds), Double(s.endTimeSeconds), others) where b - a >= 1.1 {
                        let i = max(0, Int((a + 0.05) * 16_000)), e = min(audio.count, Int((b - 0.05) * 16_000))
                        if e > i { clip += audio[i..<e] }
                    }
                    if Double(clip.count) / 16_000 >= maxVoiceSeconds { break }
                }
                if Double(clip.count) / 16_000 > maxVoiceSeconds { clip = Array(clip.prefix(Int(maxVoiceSeconds * 16_000))) }
                guard clip.count >= 16_000 * 3 else { continue }   // under 3 s: not worth a voice
                do {
                    guard let emb = try embedder.embed(clip) else { continue }
                    var j = JSONLine("voice")
                    j.add("speaker", "them")
                    j.add("spk", label[id] ?? id)
                    j.add("dur", Double(clip.count) / 16_000, decimals: 1)
                    j.add("model", "wespeaker")
                    j.add("src", "post")
                    j.add("emb", emb, decimals: 5)
                    out(j.text)
                    voices += 1
                } catch {
                    logErr("post-diar: voice for \(id) failed: \(error.localizedDescription)")
                }
            }
        }
        out(JSONLine("bye").text)
        logErr(String(format: "post-diar: %d segments, %d speakers, %d voices in %.1f s", segments.count, order.count, voices, hostNow() - t0))
        return 0
    }

    /// Parts of [a, b] not covered by any of `others`.
    static func solo(_ a: Double, _ b: Double, _ others: [TimedSpeakerSegment]) -> [(Double, Double)] {
        var parts = [(a, b)]
        for o in others {
            let oa = Double(o.startTimeSeconds), ob = Double(o.endTimeSeconds)
            guard oa < b, ob > a else { continue }
            parts = parts.flatMap { p -> [(Double, Double)] in
                guard oa < p.1, ob > p.0 else { return [p] }
                var r: [(Double, Double)] = []
                if oa > p.0 { r.append((p.0, oa)) }
                if ob < p.1 { r.append((ob, p.1)) }
                return r
            }
        }
        return parts
    }
}
