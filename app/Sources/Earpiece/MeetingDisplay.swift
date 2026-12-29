import AppKit
import Observation

enum DisplayMode: String, CaseIterable {
    case full, compact, island
    var label: String {
        switch self {
        case .full: "Full panel"
        case .compact: "Compact"
        case .island: "Island"
        }
    }
    var icon: String {
        switch self {
        case .full: "rectangle.grid.2x2"
        case .compact: "rectangle.compress.vertical"
        case .island: "macbook"
        }
    }
}

typealias DisplayData = [String: Any]

struct DisplayAction: Identifiable, Equatable {
    let id, label, key: String
    init?(_ data: DisplayData) {
        guard let id = data["id"] as? String, let label = data["label"] as? String else { return nil }
        self.id = id
        self.label = ["What do I say?": "Say", "My tasks": "Tasks"][label] ?? label
        key = data["hotkey"] as? String ?? ""
    }
}

struct DisplayAnswer: Identifiable, Equatable {
    let id: String
    let label: String
    var text: String
    var question: String
    var status: String
    var error: String?
    var streaming: Bool { status == "streaming" }
    init?(_ d: DisplayData) {
        guard let id = d["id"] as? String else { return nil }
        self.id = id
        label = d["auto"] as? Bool == true ? "Suggested answer" : d["label"] as? String ?? "Answer"
        question = d["asked"] as? String ?? d["question"] as? String ?? ""
        text = d["text"] as? String ?? ""
        status = d["status"] as? String ?? "streaming"
        error = d["error"] as? String
    }

    func parts(prefix: String) -> (spoken: String, aside: String) {
        var spoken = [String](), aside = [String]()
        for line in text.components(separatedBy: .newlines) {
            var t = line.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("Q:") { continue }
            if let c = t.first, "-*•".contains(c) { t = t.dropFirst().trimmingCharacters(in: .whitespaces) }
            if let marker = ["Note:", prefix + ":"].first(where: { t.hasPrefix($0) }) {
                aside.append(t.dropFirst(marker.count).trimmingCharacters(in: .whitespaces))
            } else { spoken.append(line) }
        }
        return (spoken.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines),
                aside.joined(separator: "\n"))
    }
}

struct DisplayTurn: Identifiable, Equatable {
    let id: Int
    let me: Bool
    let speaker: String
    let name: String
    let text: String
    init?(_ d: DisplayData) {
        guard let idx = d["idx"] as? Int, let text = d["text"] as? String else { return nil }
        id = idx
        self.text = text
        me = d["speaker"] as? String == "me"
        name = d["who"] as? String ?? "Them"
        speaker = d["spk"] as? String ?? ""
    }
}

// One stream per call. Windows only observe the properties they actually draw.
@MainActor @Observable
final class MeetingDisplay {
    static let appName = "Earpiece"
    let base: URL?
    let allowsIsland: Bool
    var mode: DisplayMode = .full
    var connected = false
    var meetingID = ""
    var open: Bool { !meetingID.isEmpty }
    var closing = false
    var title = ""
    var start: Date?
    var locale = "en-US"
    var locales = ["en-US"]
    var automatic = "questions"
    var prefix = "Note"
    var actions: [DisplayAction] = []
    var chips: [String] = []
    var answers: [DisplayAnswer] = []
    var selected: String?
    var pinned: [DisplayAnswer] = []
    var current: DisplayAnswer? { answers.first(where: { $0.id == selected }) ?? answers.last }
    var parts: (spoken: String, aside: String) { current?.parts(prefix: prefix) ?? ("", "") }
    var turns: [DisplayTurn] = []
    var names: [String:String] = [:]
    var partial: [String:String] = [:]
    var notes: [String] = []
    var draft = ""
    var noteDraft = ""
    var selection = ""
    var inputTitle = ""
    var sending = false
    var saving = false
    var warning: String?
    var aiProblem: String?
    var notice: String?
    var usage: Int?
    var level = 0.0
    var listening = false
    var islandTab = 0
    var toolbar = true
    var compactHover = false
    var typing = false
    var lastAction = "answer"
    var hover = false
    var editingNote = false
    var held = false
    var folded = false
    var expanded: Bool { open && !closing && !folded && (hover || editingNote || (mode == .island && (held || current?.streaming == true))) }
    var canAct: Bool { connected && open && !closing }
    var preview: Bool { base == nil }
    @ObservationIgnored var switchMode: (DisplayMode) -> Void = { _ in }
    @ObservationIgnored var tools: () -> Void = {}
    @ObservationIgnored var focus: () -> Void = {}
    var focusRequest = 0
    @ObservationIgnored private var stream: Task<Void, Never>?
    @ObservationIgnored private var hold: Task<Void, Never>?
    @ObservationIgnored private var toast: Task<Void, Never>?
    @ObservationIgnored private var dismissed = Set<String>()

    init(base: URL?, allowsIsland: Bool = true) {
        self.base = base
        self.allowsIsland = allowsIsland
    }

    func showNotice(_ text: String) {
        toast?.cancel()
        notice = text
        toast = Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { self?.notice = nil }
        }
    }

    func pin() {
        guard let answer = current else { return }
        if pinned.contains(where: { $0.id == answer.id }) { pinned.removeAll { $0.id == answer.id } }
        else { pinned.insert(answer, at: 0); showNotice("Pinned to Notes") }
    }

    func copy() {
        let text = parts.spoken
        guard !text.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        showNotice("Answer copied")
    }

    func dismiss() {
        guard let id = current?.id else { return }
        dismissed.insert(id)
        answers.removeAll { $0.id == id }
        selected = nil
        held = false
    }

    func reveal(seconds: Double) {
        hold?.cancel()
        held = true
        folded = false
        hold = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            if !Task.isCancelled { self?.held = false }
        }
    }

    func fold() {
        held = false
        hover = false
        folded = true
        editingNote = false
    }

    func startStream() {
        guard let base, stream == nil else { return }
        let url = base.appending(path: "api/events").appending(queryItems: [.init(name: "snapshot", value: "1")])
        stream = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 45)
                    request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    let (bytes, response) = try await URLSession.shared.bytes(for: request)
                    guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
                    var event = ""
                    for try await line in bytes.lines {
                        guard !Task.isCancelled, self != nil else { return }
                        if line.hasPrefix("event:") { event = line.dropFirst(6).trimmingCharacters(in: .whitespaces) }
                        if line.hasPrefix("data:") {
                            if let object = try JSONSerialization.jsonObject(with: Data(line.dropFirst(5).utf8)) as? DisplayData {
                                self?.receive(event, object)
                            }
                            event = ""
                        }
                    }
                } catch { if Task.isCancelled { return } }
                self?.connected = false
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    func close() {
        stream?.cancel()
        stream = nil
        hold?.cancel()
        toast?.cancel()
    }

    private func meeting(_ data: DisplayData) {
        let id = data["open"] as? Bool == true ? data["id"] as? String ?? "" : ""
        if id != meetingID {
            meetingID = id
            answers = []; turns = []; pinned = []; dismissed = []; names = [:]; partial = [:]
            inputTitle = ""; selection = ""; draft = ""; notes = []; noteDraft = ""; chips = []; selected = nil
            sending = false; saving = false; islandTab = 0; notice = nil; folded = false
            held = false; editingNote = false; hover = false; hold?.cancel()
        }
        title = data["title"] as? String ?? ""
        closing = data["closing"] as? Bool == true
        start = open ? Date().addingTimeInterval(-(data["elapsedSec"] as? Double ?? 0)) : nil
    }

    private func status(_ d: DisplayData) {
        if let value = d["locale"] as? String { locale = value }
        if let value = d["auto"] as? String { automatic = value }
        if let info = d["llm"] as? DisplayData {
            aiProblem = info["auth"] is DisplayData ? "AI signed out" : info["fast"] as? String == "error" ? "AI error" : nil
        }
        if let capture = d["capture"] as? DisplayData {
            listening = capture["connected"] as? Bool == true
            warning = (capture["warnings"] as? [String:DisplayData])?.values.first?["text"] as? String
        }
        if let levels = d["levels"] as? [String:Double] {
            level = min(1, sqrt(max(0, levels.values.max() ?? 0)) * 2.6)
        }
        if let text = (d["notice"] as? DisplayData)?["text"] as? String { showNotice(text) }
    }

    func receive(_ event: String, _ data: DisplayData) {
        switch event {
        case "snapshot":
            connected = true
            meeting(data["meeting"] as? DisplayData ?? [:])
            closing = closing || data["closing"] as? Bool == true
            status(data)
            if let values = data["locales"] as? [String], !values.isEmpty { locales = values }
            prefix = data["notePrefix"] as? String ?? prefix
            actions = (data["buttons"] as? [DisplayData] ?? []).compactMap(DisplayAction.init)
            chips = data["chips"] as? [String] ?? []
            turns = (data["turns"] as? [DisplayData] ?? []).compactMap(DisplayTurn.init)
            partial = data["live"] as? [String:String] ?? [:]
            answers = (data["cards"] as? [DisplayData] ?? []).compactMap(DisplayAnswer.init)
                .filter { !dismissed.contains($0.id) && $0.status != "discarded" }
            notes = (data["notes"] as? [DisplayData] ?? []).compactMap { $0["text"] as? String }
            receive("speakers", data["speakers"] as? DisplayData ?? [:])
            receive("usage", data["usage"] as? DisplayData ?? [:])
        case "meeting": meeting(data)
        case "meeting.note":
            if let text = data["text"] as? String { notes.append(text) }
        case "chips": chips = data["items"] as? [String] ?? []
        case "usage": usage = (data["fiveHour"] as? Double).map { Int(($0 * 100).rounded()) }
        case "status": status(data)
        case "speakers":
            names = [:]
            for c in data["clusters"] as? [DisplayData] ?? [] {
                if let key = c["spk"] as? String { names[key] = c["who"] as? String ?? c["label"] as? String }
            }
        case "transcript.partial":
            if let key = data["speaker"] as? String { partial[key] = data["text"] as? String }
        case "transcript.turn":
            guard let turn = DisplayTurn(data) else { return }
            if let i = turns.firstIndex(where: { $0.id == turn.id }) { turns[i] = turn }
            else if data["update"] as? Bool != true {
                turns.append(turn)
                if turns.count > 300 { turns.removeFirst() }
            }
        case "card.start":
            guard let answer = DisplayAnswer(data), !dismissed.contains(answer.id) else { return }
            answers.removeAll { $0.id == answer.id }
            answers.append(answer)
            if answers.count > 60 { answers.removeFirst() }
            selected = nil
            folded = false
            if !editingNote && !hover { islandTab = 0 }
        case "card.delta", "card.done":
            guard let id = data["id"] as? String, let i = answers.firstIndex(where: { $0.id == id }) else { return }
            if event == "card.delta" {
                if data["replace"] as? Bool == true { answers[i].text = "" }
                if let value = data["asked"] as? String, !value.isEmpty { answers[i].question = value }
                if let value = data["text"] as? String { answers[i].text += value }
            } else if data["status"] as? String == "discarded" {
                answers.remove(at: i)
                pinned.removeAll { $0.id == id }
                if selected == id { selected = nil }
                return
            } else {
                answers[i].status = data["status"] as? String ?? "done"
                answers[i].error = data["error"] as? String
                if current?.id == id && !folded { reveal(seconds: answers[i].status == "done" ? 12 : 4) }
            }
            if let j = pinned.firstIndex(where: { $0.id == id }) { pinned[j] = answers[i] }
        default: break
        }
    }

    func submit(action: String? = nil, deep: Bool = false) {
        guard canAct, !sending else { return }
        let value = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard action != nil || !value.isEmpty else { return }
        if let action {
            lastAction = action
            post("action", ["button": action, "input": value, "selection": selection])
        } else { post("ask", ["text": value, "lane": deep ? "deep" : "fast"]) }
    }

    func saveNote() {
        let text = noteDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canAct, !saving, !text.isEmpty else { return }
        guard text.utf16.count <= 2000 else { showNotice("Use up to 2000 characters"); return }
        post("meeting/note", ["text": text])
    }

    func post(_ route: String, _ args: [String:String]) {
        let id = meetingID
        let oldDraft = draft, oldNote = noteDraft, oldSelection = selection
        var body = args
        if !id.isEmpty { body["id"] = id }
        guard let base else {
            switch route {
            case "locale": locale = args["locale"] ?? locale
            case "auto": automatic = args["mode"] ?? automatic
            case "meeting/note": notes.append(oldNote); noteDraft = ""
            case "meeting/stop": showNotice("Preview without capture")
            default: showNotice("Preview without AI")
            }
            return
        }
        let asking = route == "action" || route == "ask"
        if asking { sending = true }
        if route == "meeting/note" { saving = true }
        Task {
            defer {
                if meetingID == id {
                    if asking { sending = false }
                    if route == "meeting/note" { saving = false }
                }
            }
            do {
                var req = URLRequest(url: base.appending(path: "api/" + route), timeoutInterval: route == "meeting/stop" ? 160 : 15)
                req.httpMethod = "POST"
                req.setValue("application/json", forHTTPHeaderField: "Content-Type")
                req.httpBody = try JSONEncoder().encode(body)
                let (data, resp) = try await URLSession.shared.data(for: req)
                guard meetingID == id else { return }
                let result = try JSONSerialization.jsonObject(with: data) as? DisplayData
                guard (resp as? HTTPURLResponse)?.statusCode == 200 else {
                    showNotice(result?["error"] as? String ?? "Could not complete the request")
                    return
                }
                if asking {
                    if draft == oldDraft { draft = "" }
                    if selection == oldSelection { selection = "" }
                }
                if route == "meeting/note" && noteDraft == oldNote { noteDraft = "" }
                if route == "meeting/start" { inputTitle = "" }
            } catch { if meetingID == id { showNotice(error.localizedDescription) } }
        }
    }
}
