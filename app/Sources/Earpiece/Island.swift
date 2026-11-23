import AppKit
import SwiftUI

// The "island" around the MacBook notch: a black shape that grows out of the notch
// during a call. Collapsed, it shows who is talking (a small live waveform) and the
// call clock; when the AI starts an answer, or on hover, it opens downwards with the
// card (the question and the part to say). A click opens the full panel.
// It is a borderless, non-activating panel above the menu bar, sized from
// NSScreen.auxiliaryTopLeftArea / auxiliaryTopRightArea. On a screen without a notch
// it becomes a pill in the middle of the menu bar.
// Data: the server's SSE stream (/api/events), the same one the panel reads.

// MARK: model

@MainActor @Observable
final class IslandModel {
    struct Card: Equatable {
        var id: String
        var label: String
        var button: String
        var auto: Bool
        var question: String
        var text: String
        var streaming: Bool
    }

    var meetingOpen = false
    var meetingStart: Date?
    var levelMe = 0.0
    var levelThem = 0.0
    var talking: String?          // "me" | "them" (live partial)
    var lastWho = ""              // display name of the last "them" turn
    var card: Card?
    var llmProblem: String?
    /// The note-line prefix the server announces in /api/state (`notePrefix`:
    /// "Note", or the assist-language code such as "PT"). "Note" until it arrives.
    var notePrefix = "Note"
    var hovering = false
    var holdOpenUntil: Date?
    fileprivate var names: [String: String] = [:]   // spk -> display name

    var expanded: Bool {
        guard meetingOpen else { return false }
        if hovering { return true }
        if let c = card, c.streaming { return true }
        if let h = holdOpenUntil, h > Date() { return true }
        return false
    }

    /// The part of the answer to say out loud: drops the "Q:" line and the side
    /// note lines.
    var spoken: String {
        guard let c = card else { return "" }
        return c.text.split(separator: "\n", omittingEmptySubsequences: false)
            .filter { !IslandModel.isAside(String($0), prefix: notePrefix) }
            .joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// A line that is not said out loud: "Q:", or a note line by the server's rule
    /// (server/lib/prompts.js noteText): an optional bullet (`-`, `*`, `•`), then
    /// "Note:" or the announced prefix plus ":", exactly as written. Nothing else,
    /// so a spoken line such as "QA: done" or "PR: merged" stays.
    static func isAside(_ line: String, prefix: String = "Note") -> Bool {
        var t = Substring(line).drop(while: { $0.isWhitespace })
        if t.hasPrefix("Q:") { return true }
        if let b = t.first, "-*•".contains(b) { t = t.dropFirst().drop(while: { $0.isWhitespace }) }
        return t.hasPrefix("Note:") || (!prefix.isEmpty && t.hasPrefix(prefix + ":"))
    }
}

// MARK: look (same gradients as the panel tiles, server/public/app.js LOOK)

enum IslandLook {
    static func colors(_ id: String) -> [Color] {
        let hex: [String] = switch id {
        case "answer": ["#3b82f6", "#22d3ee"]
        case "say": ["#ff4fa3", "#ff8a4c"]
        case "followup": ["#ffb020", "#ff6a3d"]
        case "recap": ["#12c98f", "#16b4c9"]
        case "explain": ["#8b5cf6", "#5b6cff"]
        case "context": ["#06b6d4", "#4f7bff"]
        case "deep": ["#b14dff", "#ff4f9a"]
        case "actions": ["#f5c400", "#ff8f1f"]
        default: ["#7c5cff", "#d04cff"]
        }
        return hex.map(color)
    }
    static func symbol(_ id: String) -> String {
        switch id {
        case "answer": "bubble.left.and.text.bubble.right.fill"
        case "say": "mic.fill"
        case "followup": "questionmark.circle.fill"
        case "recap": "list.bullet"
        case "explain": "lightbulb.fill"
        case "context": "book.closed.fill"
        case "deep": "sparkles"
        case "actions": "checkmark.square.fill"
        default: "pencil.and.scribble"
        }
    }
    static let accent = [color("#7c5cff"), color("#d04cff"), color("#ff5ca8")]
    static let them = [color("#22d3c5"), color("#34e29b")]
    static let me = [color("#6aa8ff"), color("#a78bff")]

    static func color(_ hex: String) -> Color {
        var v: UInt64 = 0
        Scanner(string: String(hex.dropFirst())).scanHexInt64(&v)
        return Color(red: Double((v >> 16) & 0xff) / 255, green: Double((v >> 8) & 0xff) / 255, blue: Double(v & 0xff) / 255)
    }
}

// MARK: shape

/// Flat top flush with the screen edge, small concave "shoulders" at the top
/// corners (so it reads as part of the notch) and rounded bottom corners.
struct IslandShape: Shape {
    var shoulder: CGFloat
    var bottom: CGFloat
    var animatableData: AnimatablePair<CGFloat, CGFloat> {
        get { AnimatablePair(shoulder, bottom) }
        set { shoulder = newValue.first; bottom = newValue.second }
    }

    func path(in r: CGRect) -> Path {
        let s = min(shoulder, r.width / 4), b = min(bottom, r.height / 2, (r.width - 2 * s) / 2)
        var p = Path()
        p.move(to: CGPoint(x: r.minX, y: r.minY))
        p.addLine(to: CGPoint(x: r.maxX, y: r.minY))
        p.addQuadCurve(to: CGPoint(x: r.maxX - s, y: r.minY + s), control: CGPoint(x: r.maxX - s, y: r.minY))
        p.addLine(to: CGPoint(x: r.maxX - s, y: r.maxY - b))
        p.addQuadCurve(to: CGPoint(x: r.maxX - s - b, y: r.maxY), control: CGPoint(x: r.maxX - s, y: r.maxY))
        p.addLine(to: CGPoint(x: r.minX + s + b, y: r.maxY))
        p.addQuadCurve(to: CGPoint(x: r.minX + s, y: r.maxY - b), control: CGPoint(x: r.minX + s, y: r.maxY))
        p.addLine(to: CGPoint(x: r.minX + s, y: r.minY + s))
        p.addQuadCurve(to: CGPoint(x: r.minX, y: r.minY), control: CGPoint(x: r.minX + s, y: r.minY))
        p.closeSubpath()
        return p
    }
}

// MARK: views

struct Waveform: View {
    var level: Double          // 0...1
    var colors: [Color]
    var bars = 5
    var maxHeight: CGFloat = 14

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30)) { ctx in
            let t = ctx.date.timeIntervalSinceReferenceDate
            HStack(alignment: .center, spacing: 2.2) {
                ForEach(0..<bars, id: \.self) { i in
                    let wobble = 0.55 + 0.45 * sin(t * (5.5 + Double(i) * 1.3) + Double(i) * 1.7)
                    let h = max(3, maxHeight * CGFloat(min(1, 0.12 + level * wobble)))
                    Capsule()
                        .fill(LinearGradient(colors: colors, startPoint: .bottom, endPoint: .top))
                        .frame(width: 3, height: h)
                }
            }
            .frame(height: maxHeight)
        }
    }
}

struct IconTile: View {
    var id: String
    var size: CGFloat = 26
    var body: some View {
        RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
            .fill(LinearGradient(colors: IslandLook.colors(id), startPoint: .topLeading, endPoint: .bottomTrailing))
            .overlay(
                RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
                    .strokeBorder(.white.opacity(0.28), lineWidth: 0.6)
            )
            .overlay(Image(systemName: IslandLook.symbol(id)).font(.system(size: size * 0.46, weight: .bold)).foregroundStyle(.white))
            .frame(width: size, height: size)
            .shadow(color: IslandLook.colors(id).last!.opacity(0.55), radius: 6, y: 2)
    }
}

struct IslandView: View {
    @Bindable var model: IslandModel
    let notch: CGSize
    let collapsedWidth: CGFloat
    let expandedSize: CGSize
    var onClick: () -> Void

    private var level: Double {
        let raw = model.talking == "me" ? model.levelMe : max(model.levelThem, model.talking == nil ? model.levelMe : 0)
        return min(1, sqrt(max(0, raw)) * 2.6)
    }
    private var waveColors: [Color] { model.talking == "me" ? IslandLook.me : IslandLook.them }

    var body: some View {
        let open = model.expanded
        let w = open ? expandedSize.width : collapsedWidth
        let h = open ? expandedSize.height : notch.height
        ZStack(alignment: .top) {
            IslandShape(shoulder: open ? 14 : 8, bottom: open ? 26 : 12)
                .fill(Color.black)
                .overlay(
                    IslandShape(shoulder: open ? 14 : 8, bottom: open ? 26 : 12)
                        .stroke(LinearGradient(colors: IslandLook.accent, startPoint: .leading, endPoint: .trailing), lineWidth: 1)
                        .opacity(open ? 0.45 : 0)
                )
                .shadow(color: .black.opacity(open ? 0.5 : 0), radius: 18, y: 8)
            if open { expandedContent.transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .top))) }
            else { collapsedContent.transition(.opacity) }
        }
        .frame(width: w, height: h)
        .contentShape(IslandShape(shoulder: 8, bottom: 12))
        .onHover { model.hovering = $0 }
        .onTapGesture { onClick() }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .animation(.spring(response: 0.42, dampingFraction: 0.78), value: open)
        .preferredColorScheme(.dark)
    }

    // Collapsed: wings to the left and right of the notch.
    private var collapsedContent: some View {
        HStack(spacing: 0) {
            HStack(spacing: 6) {
                Circle()
                    .fill(LinearGradient(colors: IslandLook.accent, startPoint: .topLeading, endPoint: .bottomTrailing))
                    .frame(width: 8, height: 8)
                    .shadow(color: IslandLook.accent[1].opacity(0.8), radius: 4)
                Waveform(level: level, colors: waveColors, bars: 4, maxHeight: 12)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, 16)
            Color.clear.frame(width: notch.width)
            HStack(spacing: 5) {
                if model.llmProblem != nil {
                    Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 10, weight: .bold)).foregroundStyle(IslandLook.color("#ffc24b"))
                } else if let c = model.card, c.streaming {
                    Image(systemName: "sparkles").font(.system(size: 11, weight: .bold))
                        .foregroundStyle(LinearGradient(colors: IslandLook.accent, startPoint: .leading, endPoint: .trailing))
                        .symbolEffect(.pulse)
                }
                clock(size: 11.5)
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.trailing, 16)
        }
        .frame(height: notch.height)
    }

    private var expandedContent: some View {
        VStack(alignment: .leading, spacing: 9) {
            // first row sits beside the notch, like the collapsed wings
            HStack(spacing: 8) {
                Waveform(level: level, colors: waveColors, bars: 5, maxHeight: 14)
                Text(model.talking == "me" ? "You" : (model.lastWho.isEmpty ? "Listening" : model.lastWho))
                    .font(.system(size: 11.5, weight: .semibold)).foregroundStyle(.white.opacity(0.75)).lineLimit(1)
                Spacer(minLength: notch.width + 8)
                clock(size: 12)
            }
            .frame(height: max(18, notch.height - 10))
            .padding(.top, 5)

            if let c = model.card {
                HStack(spacing: 8) {
                    IconTile(id: c.button, size: 22)
                    Text(c.label).font(.system(size: 13, weight: .bold)).foregroundStyle(.white)
                    if c.auto {
                        Text("AUTO").font(.system(size: 9, weight: .heavy)).tracking(0.5)
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(Capsule().fill(IslandLook.color("#34e29b").opacity(0.18)))
                            .foregroundStyle(IslandLook.color("#7ff0c0"))
                    }
                    Spacer()
                    if c.streaming { ProgressView().controlSize(.mini).tint(.white) }
                }
                if !c.question.isEmpty {
                    Text(c.question).font(.system(size: 11.5)).foregroundStyle(.white.opacity(0.55)).lineLimit(1)
                }
                Text(model.spoken.isEmpty ? "…" : model.spoken)
                    .font(.system(size: 15, weight: .semibold)).foregroundStyle(.white)
                    .lineLimit(4).fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentTransition(.opacity)
            } else {
                HStack(spacing: 10) {
                    IconTile(id: "ask", size: 26)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(model.llmProblem ?? "Ready. When someone asks you something, the answer shows up here.")
                            .font(.system(size: 12.5, weight: .semibold)).foregroundStyle(.white.opacity(0.85)).lineLimit(2)
                        Text("Click to open the panel").font(.system(size: 11)).foregroundStyle(.white.opacity(0.45))
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 26)
        .padding(.bottom, 14)
        .frame(width: expandedSize.width, height: expandedSize.height, alignment: .topLeading)
    }

    private func clock(size: CGFloat) -> some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            Text(Self.format(model.meetingStart.map { ctx.date.timeIntervalSince($0) } ?? 0))
                .font(.system(size: size, weight: .semibold, design: .rounded)).monospacedDigit()
                .foregroundStyle(.white.opacity(0.85))
        }
    }

    static func format(_ s: Double) -> String {
        let t = max(0, Int(s)); let h = t / 3600, m = (t % 3600) / 60, r = t % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, r) : String(format: "%02d:%02d", m, r)
    }
}

// MARK: window

/// Borderless panel that never takes focus; its frame follows the island
/// (small while collapsed, so it never blocks clicks below the menu bar).
final class IslandWindow: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

@MainActor
final class IslandController {
    private let model = IslandModel()
    private let window: IslandWindow
    private let base: URL
    private let screen: NSScreen
    private let notch: CGSize
    private let collapsedWidth: CGFloat
    private let expandedSize: CGSize
    private var stream: Task<Void, Never>?
    private var shown = false
    private var lastExpanded = false

    init?(base: URL, hideFromSharing: Bool, onOpenPanel: @escaping @MainActor () -> Void) {
        guard let scr = NSScreen.screens.first(where: { $0.safeAreaInsets.top > 0 }) ?? NSScreen.main else { return nil }
        screen = scr
        self.base = base
        if let l = scr.auxiliaryTopLeftArea, let r = scr.auxiliaryTopRightArea, scr.safeAreaInsets.top > 0 {
            notch = CGSize(width: scr.frame.width - l.width - r.width, height: scr.safeAreaInsets.top)
        } else {
            // No notch (external display, older Mac): a pill over the middle of the menu bar.
            notch = CGSize(width: 0, height: max(24, NSStatusBar.system.thickness))
        }
        collapsedWidth = notch.width + (notch.width > 0 ? 150 : 170)
        expandedSize = CGSize(width: max(440, notch.width + 260), height: notch.height + 150)

        window = IslandWindow(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = false
        window.level = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 3)
        window.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        window.isReleasedWhenClosed = false
        window.hidesOnDeactivate = false
        window.acceptsMouseMovedEvents = true
        window.sharingType = hideFromSharing ? .none : .readOnly

        let m = model
        let host = NSHostingView(rootView: IslandView(model: m, notch: notch, collapsedWidth: collapsedWidth, expandedSize: expandedSize,
                                                     onClick: { m.holdOpenUntil = nil; m.hovering = false; onOpenPanel() }))
        host.sizingOptions = []
        window.contentView = host
        place(expanded: false)
        observe()
        startStream()
    }

    func close() {
        stream?.cancel()
        window.orderOut(nil)
    }

    // MARK: frame

    private func place(expanded: Bool) {
        let size = expanded ? expandedSize : CGSize(width: collapsedWidth, height: notch.height)
        let f = screen.frame
        window.setFrame(NSRect(x: f.midX - size.width / 2, y: f.maxY - size.height, width: size.width, height: size.height), display: true)
    }

    /// Grow the window before the shape opens; shrink it after the shape has closed.
    private func observe() {
        withObservationTracking { [model] in
            _ = model.expanded
            _ = model.meetingOpen
        } onChange: { [weak self] in
            Task { @MainActor in self?.sync(); self?.observe() }
        }
        sync()
    }

    private func sync() {
        if model.meetingOpen != shown {
            shown = model.meetingOpen
            if shown { place(expanded: false); window.orderFrontRegardless() } else { window.orderOut(nil) }
        }
        let open = model.expanded
        guard open != lastExpanded else { return }
        lastExpanded = open
        if open { place(expanded: true) }
        else {
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(450))
                guard let self, !self.model.expanded else { return }
                self.place(expanded: false)
            }
        }
    }

    // MARK: server events

    private func startStream() {
        stream = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.loadState()
                await self.readEvents()
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    private func loadState() async {
        guard let (data, _) = try? await URLSession.shared.data(from: base.appending(path: "api/state")),
              let s = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        if let m = s["meeting"] as? [String: Any] { applyMeeting(m) }
        if let l = s["llm"] as? [String: Any] { applyLlm(l) }
        if let p = s["notePrefix"] as? String, !p.isEmpty, p.count <= 12 { model.notePrefix = p }
        if let sp = s["speakers"] as? [String: Any] { applySpeakers(sp) }
    }

    private func readEvents() async {
        var req = URLRequest(url: base.appending(path: "api/events"))
        req.timeoutInterval = 3600
        guard let (bytes, resp) = try? await URLSession.shared.bytes(for: req),
              (resp as? HTTPURLResponse)?.statusCode == 200 else { return }
        var event = ""
        do {
            for try await line in bytes.lines {
                if Task.isCancelled { return }
                if line.hasPrefix("event:") { event = line.dropFirst(6).trimmingCharacters(in: .whitespaces) }
                else if line.hasPrefix("data:") {
                    // `lines` skips blank lines, so dispatch on each data line (the server
                    // sends one per event).
                    let data = Data(line.dropFirst(5).drop(while: { $0 == " " }).utf8)
                    if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                        handle(event, obj)
                    }
                    event = ""
                }
            }
        } catch {}
        model.meetingOpen = false
    }

    private func handle(_ event: String, _ d: [String: Any]) {
        switch event {
        case "meeting": applyMeeting(d)
        case "status":
            if let lv = d["levels"] as? [String: Any] {
                model.levelMe = (lv["me"] as? Double) ?? 0
                model.levelThem = (lv["them"] as? Double) ?? 0
            }
            if let l = d["llm"] as? [String: Any] { applyLlm(l) }
        case "speakers": applySpeakers(d)
        case "transcript.partial":
            let sp = d["speaker"] as? String
            let text = (d["text"] as? String) ?? ""
            if !text.isEmpty { model.talking = sp } else if model.talking == sp { model.talking = nil }
        case "transcript.turn":
            if (d["speaker"] as? String) == "them" {
                let spk = d["spk"] as? String
                model.lastWho = spk.flatMap { model.names[$0] } ?? "Speaker"
            }
        case "card.start":
            guard let id = d["id"] as? String else { return }
            let auto = (d["auto"] as? Bool) ?? false
            let button = (d["button"] as? String) ?? (auto ? "answer" : "ask")
            let q = (d["asked"] as? String) ?? (d["question"] as? String) ?? ""
            model.card = .init(id: id, label: (d["label"] as? String) ?? "Answer", button: button, auto: auto,
                               question: q, text: (d["text"] as? String) ?? "", streaming: true)
            model.holdOpenUntil = nil
        case "card.delta":
            guard let id = d["id"] as? String, model.card?.id == id else { return }
            if (d["replace"] as? Bool) == true { model.card?.text = "" }
            if let a = d["asked"] as? String, !a.isEmpty { model.card?.question = a }
            if let t = d["text"] as? String, !t.isEmpty { model.card?.text += t }
        case "card.done":
            guard let id = d["id"] as? String, model.card?.id == id else { return }
            let status = (d["status"] as? String) ?? "done"
            if status == "discarded" { model.card = nil; return }
            model.card?.streaming = false
            model.holdOpenUntil = Date().addingTimeInterval(status == "done" ? 12 : 4)
            let until = model.holdOpenUntil
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(status == "done" ? 12.1 : 4.1))
                guard let self, self.model.holdOpenUntil == until else { return }
                self.model.holdOpenUntil = nil   // re-evaluates `expanded`
            }
        default: break
        }
    }

    private func applyMeeting(_ m: [String: Any]) {
        let open = (m["open"] as? Bool) ?? false && (m["closing"] as? Bool) != true
        if open, let e = m["elapsedSec"] as? Double { model.meetingStart = Date().addingTimeInterval(-e) }
        if !open { model.card = nil; model.holdOpenUntil = nil; model.talking = nil; model.lastWho = "" }
        model.meetingOpen = open
    }

    private func applyLlm(_ l: [String: Any]) {
        if let a = l["auth"] as? [String: Any], a["code"] != nil { model.llmProblem = "Claude is signed out. Run claude auth login in Terminal." }
        else if (l["running"] as? Bool) == true, (l["fast"] as? String) == "error" { model.llmProblem = "The AI hit an error. Open the panel for details." }
        else { model.llmProblem = nil }
    }

    private func applySpeakers(_ s: [String: Any]) {
        guard let cs = s["clusters"] as? [[String: Any]] else { return }
        var n: [String: String] = [:]
        for c in cs {
            guard let spk = c["spk"] as? String else { continue }
            if let who = c["who"] as? String, !who.isEmpty { n[spk] = String(who.split(separator: " ").first ?? Substring(who)) }
            else { n[spk] = (c["label"] as? String) ?? spk }
        }
        model.names = n
    }
}
