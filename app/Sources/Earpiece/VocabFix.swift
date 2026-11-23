import Foundation
import FluidAudio

/// Vocabulary check on the audio of "them" finals. Apple's text stays; a word becomes
/// a vocabulary term only when the CTC 110M model (FluidAudio's vocabulary boosting)
/// hears the term better AND the precision guard agrees. Without the guard, the
/// rescorer's wrong swaps were almost all common English words that sound like a
/// term ("same" -> "Sam"); Apple's confidence does not separate those, word
/// frequency does.
actor VocabFix {
    struct Word: Sendable { var text: String; var start: Double; var end: Double; var conf: Double }
    struct Fix: Sendable { let from: String; let to: String }
    /// Output of `apply`: the new text as words, each with the index range of the
    /// original words it replaces (so word times can follow the new spelling).
    struct Result: Sendable {
        let tokens: [(text: String, from: Range<Int>)]
        let fixes: [Fix]
    }

    private var session: VocabularyBoostingSession?
    private var models: CtcModels?
    private var heard: [String: Set<String>] = [:]   // lowercased term -> lowercased heard forms
    private let common: Set<String>
    private let path: String
    private(set) var termCount = 0

    init(vocabPath: String, common: Set<String>) {
        self.path = vocabPath
        self.common = common
    }

    var isReady: Bool { session != nil }

    /// File format: `Term` or `Term<TAB>heard1|heard2`; `#` comments. Terms under 3
    /// letters are skipped (FluidAudio ignores them too). Which terms belong here is the
    /// server's call (it leaves out common English words and two-word full names).
    static func parse(_ raw: String) -> (terms: [CustomVocabularyTerm], heard: [String: Set<String>]) {
        var rows: [(String, [String])] = []
        for line in raw.split(whereSeparator: \.isNewline) {
            let parts = line.split(separator: "\t", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
            guard let t = parts.first, !t.isEmpty, !t.hasPrefix("#"), t.count >= 3, t.count <= 60 else { continue }
            let forms = parts.count > 1
                ? parts[1].split(separator: "|").map { $0.trimmingCharacters(in: .whitespaces).lowercased() }.filter { !$0.isEmpty }
                : []
            rows.append((t, forms))
        }
        var terms: [CustomVocabularyTerm] = []
        var heard: [String: Set<String>] = [:]
        var seen = Set<String>()
        for (t, forms) in rows {
            guard seen.insert(t.lowercased()).inserted else { continue }
            terms.append(CustomVocabularyTerm(text: t, aliases: forms.isEmpty ? nil : forms))
            heard[t.lowercased(), default: []].formUnion(forms)
        }
        return (terms, heard)
    }

    /// Loads the CTC model (first run downloads ~114 MB) and builds the session from
    /// the vocabulary file. Called at start and on `vocab_reload`; until a new session
    /// is ready the old one keeps working. Throws when nothing usable came out.
    func load() async throws {
        if debugFail("vocab") { throw CaptureError("simulated failure (EARPIECE_DEBUG_FAIL)") }
        let raw = try String(contentsOfFile: path, encoding: .utf8)
        let (terms, heard) = VocabFix.parse(raw)
        guard !terms.isEmpty else { throw CaptureError("no usable terms in \(path)") }
        let ctc: CtcModels
        if let m = models { ctc = m } else { ctc = try await CtcModels.downloadAndLoad(); models = ctc }
        let s = try await VocabularyBoostingSession(vocabulary: CustomVocabularyContext(terms: terms), ctcModels: ctc)
        session = s
        self.heard = heard
        termCount = terms.count
    }

    /// `audio`: 16 kHz mono from `audioStart` (capture time); word times are capture time.
    /// Returns nil when nothing changed.
    func apply(words: [Word], audio: [Float], audioStart: Double) async -> Result? {
        guard let session, !words.isEmpty, !audio.isEmpty else { return nil }
        let timings = words.map {
            TokenTiming(token: "▁" + $0.text, tokenId: 0, startTime: max(0, $0.start - audioStart),
                        endTime: max(0, $0.end - audioStart), confidence: Float($0.conf < 0 ? 0.5 : $0.conf))
        }
        let original = words.map(\.text).joined(separator: " ")
        guard session.hasCTCRescoringCandidates(text: original, tokenTimings: timings),
              let out = await session.rescore(text: original, tokenTimings: timings, audioSamples: audio),
              out.wasModified else { return nil }
        let r = guarded(original: words.map(\.text), rescored: out.text.split(separator: " ").map(String.init))
        return r.fixes.isEmpty ? nil : r
    }

    /// Keeps a changed chunk only if it is a respelling of two or more words, or every
    /// replaced word is rare in English, or it is a known heard form of the term.
    private func guarded(original a: [String], rescored b: [String]) -> Result {
        var out: [(String, Range<Int>)] = []
        var fixes: [Fix] = []
        var i = 0   // index into `a`
        for chunk in VocabFix.diff(a, b) {
            switch chunk {
            case .same(let w):
                for x in w { out.append((x, i..<(i + 1))); i += 1 }
            case .changed(let old, let new):
                let range = i..<(i + old.count)
                i += old.count
                let o = old.map(VocabFix.clean).filter { !$0.isEmpty }
                let n = new.map(VocabFix.clean).filter { !$0.isEmpty }.joined(separator: " ")
                let sim = VocabFix.similarity(o.joined(), n.replacingOccurrences(of: " ", with: ""))
                let ok = !o.isEmpty && !n.isEmpty && (
                    (o.count >= 2 && sim >= 0.8)
                    // A rare word must also look like the term: on real meetings, rarity
                    // alone let through swaps like "beeping" -> "Priya".
                    || (o.allSatisfy { !common.contains($0) } && sim >= VocabFix.rareSimilarity)
                    || (o.count == 1 && heard[n, default: []].contains(o[0])))
                if ok && !new.isEmpty {
                    let kept = VocabFix.keepPunctuation(old: old, new: new)
                    for w in kept { out.append((w, range)) }
                    fixes.append(Fix(from: VocabFix.bare(old.joined(separator: " ")), to: VocabFix.bare(new.joined(separator: " "))))
                } else {
                    for (k, w) in old.enumerated() { out.append((w, (range.lowerBound + k)..<(range.lowerBound + k + 1))) }
                }
            }
        }
        return Result(tokens: out, fixes: fixes)
    }

    /// Word times for the new text: an unchanged word keeps its time, the words of a
    /// replaced span share that span's time evenly.
    static func retime(_ res: Result, _ ws: [Word]) -> [Word] {
        var out: [Word] = []
        var i = 0
        while i < res.tokens.count {
            let range = res.tokens[i].from.clamped(to: 0..<ws.count)
            var j = i
            while j < res.tokens.count && res.tokens[j].from == res.tokens[i].from { j += 1 }
            guard !range.isEmpty else { i = j; continue }
            let src = ws[range]
            let a0 = src.first!.start, a1 = src.last!.end
            let step = (a1 - a0) / Double(j - i)
            let conf = src.map(\.conf).min() ?? -1
            for k in 0..<(j - i) {
                out.append(Word(text: res.tokens[i + k].text, start: a0 + step * Double(k),
                                end: a0 + step * Double(k + 1), conf: conf))
            }
            i = j
        }
        return out
    }

    /// The rescorer may drop the punctuation glued to the replaced word ("Mya," ->
    /// "Maya"); put the original's leading/trailing punctuation back.
    static func keepPunctuation(old: [String], new: [String]) -> [String] {
        guard let first = old.first, let last = old.last, !new.isEmpty else { return new }
        var out = new
        let lead = String(first.prefix { !$0.isLetter && !$0.isNumber })
        let trail = String(last.reversed().prefix { !$0.isLetter && !$0.isNumber }.reversed())
        if !lead.isEmpty, !out[0].hasPrefix(lead) { out[0] = lead + out[0] }
        if !trail.isEmpty, !out[out.count - 1].hasSuffix(trail) { out[out.count - 1] += trail }
        return out
    }

    /// Text without surrounding punctuation, for the `fixes` list.
    static func bare(_ s: String) -> String {
        s.trimmingCharacters(in: CharacterSet.punctuationCharacters.union(.whitespaces).union(.symbols))
    }

    /// Spelling similarity a rare-word replacement needs (rule b of the guard).
    static let rareSimilarity = 0.65

    enum Chunk { case same([String]); case changed([String], [String]) }

    /// Word-level LCS diff (finals are short: a few dozen words).
    static func diff(_ a: [String], _ b: [String]) -> [Chunk] {
        var l = Array(repeating: Array(repeating: 0, count: b.count + 1), count: a.count + 1)
        for i in stride(from: a.count - 1, through: 0, by: -1) {
            for j in stride(from: b.count - 1, through: 0, by: -1) {
                l[i][j] = a[i] == b[j] ? l[i + 1][j + 1] + 1 : max(l[i + 1][j], l[i][j + 1])
            }
        }
        var res: [Chunk] = []; var i = 0, j = 0; var oa: [String] = [], ob: [String] = []
        func flush() { if !oa.isEmpty || !ob.isEmpty { res.append(.changed(oa, ob)); oa = []; ob = [] } }
        while i < a.count || j < b.count {
            if i < a.count, j < b.count, a[i] == b[j] { flush(); res.append(.same([a[i]])); i += 1; j += 1 }
            else if j < b.count, i == a.count || l[i][j + 1] >= l[i + 1][j] { ob.append(b[j]); j += 1 }
            else { oa.append(a[i]); i += 1 }
        }
        flush()
        return res
    }

    static func clean(_ w: String) -> String { w.lowercased().filter { $0.isLetter || $0.isNumber || $0 == "'" } }

    /// Ratcliff/Obershelp-like ratio (same idea as Python difflib), enough for short words.
    static func similarity(_ x: String, _ y: String) -> Double {
        let a = Array(x), b = Array(y)
        func m(_ a: ArraySlice<Character>, _ b: ArraySlice<Character>) -> Int {
            var best = (0, a.startIndex, b.startIndex)
            for i in a.indices { for j in b.indices {
                var k = 0
                while i + k < a.endIndex, j + k < b.endIndex, a[i + k] == b[j + k] { k += 1 }
                if k > best.0 { best = (k, i, j) }
            } }
            guard best.0 > 0 else { return 0 }
            return best.0 + m(a[a.startIndex..<best.1], b[b.startIndex..<best.2])
                + m(a[(best.1 + best.0)...], b[(best.2 + best.0)...])
        }
        return a.isEmpty && b.isEmpty ? 1 : 2.0 * Double(m(a[...], b[...])) / Double(a.count + b.count)
    }

    /// ~19k common English words (Zipf >= 3.3, from wordfreq, CC BY-SA 4.0; see
    /// Resources/README.md). In the .app it is `Contents/Resources/common-en.txt`; a
    /// `swift build` binary finds `app/Resources/common-en.txt` by walking up from the
    /// executable.
    static func loadCommonWords() -> Set<String>? {
        var candidates: [URL] = []
        if let u = Bundle.main.url(forResource: "common-en", withExtension: "txt") { candidates.append(u) }
        if let exe = Bundle.main.executableURL?.resolvingSymlinksInPath() {
            var dir = exe.deletingLastPathComponent()
            for _ in 0..<5 {
                candidates.append(dir.appendingPathComponent("Resources/common-en.txt"))
                dir = dir.deletingLastPathComponent()
            }
        }
        for u in candidates {
            if let s = try? String(contentsOf: u, encoding: .utf8) {
                let set = Set(s.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces).lowercased() })
                if set.count > 1000 { return set }
            }
        }
        return nil
    }
}

/// Runs `op` but gives up waiting after `seconds` (the work keeps going in the
/// background and its result is dropped). Unlike a task group, returning early
/// does not wait for a child that ignores cancellation (Core ML calls do).
func withDeadline<T: Sendable>(_ seconds: Double, _ op: @escaping @Sendable () async -> T?) async -> T? {
    let done = Locked(false)
    return await withCheckedContinuation { (c: CheckedContinuation<T?, Never>) in
        let finish: @Sendable (T?) -> Void = { v in
            let first = done.update { d -> Bool in if d { return false }; d = true; return true }
            if first { c.resume(returning: v) }
        }
        Task { finish(await op()) }
        Task { try? await Task.sleep(for: .seconds(seconds)); finish(nil) }
    }
}
