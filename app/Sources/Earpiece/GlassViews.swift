import SwiftUI
import AppKit

// Material is applied to the background only. Never fade the whole panel.
struct DisplayMaterial<S: Shape>: View {
    @Environment(\.accessibilityReduceTransparency) private var reduce
    @AppStorage(PanelFinish.key) var finish = PanelFinish.glass
    let shape: S
    var light = false
    var solid = false
    var body: some View {
        let opaque = reduce || solid || finish == .focus
        let tint = light ? Color(red: 0.92, green: 0.96, blue: 1) : Color(red: 0.04, green: 0.07, blue: 0.14)
        let opacity = opaque ? 1.0 : finish == .glass ? (light ? 0.57 : 0.50) : (light ? 0.39 : 0.35)
        shape.fill(solid ? .black : tint.opacity(opacity))
            .background {
                if !opaque && finish == .glass {
                    Color.clear.glassEffect(.clear, in: RoundedRectangle(cornerRadius: 22))
                        .clipShape(shape)
                }
            }
            .overlay(shape.stroke(.linearGradient(colors: [.white.opacity(0.84), .white.opacity(0.2), .white.opacity(0.55)],
                                                   startPoint: .topLeading, endPoint: .bottomTrailing), lineWidth: solid ? 0 : 1))
            .allowsHitTesting(false)
    }
}

struct ModeMenu: View {
    @Bindable var model: MeetingDisplay
    @Environment(\.accessibilityReduceTransparency) private var reduced
    @AppStorage(PanelFinish.key) var finish = PanelFinish.glass
    @AppStorage("displayTheme") private var theme = "light"
    var body: some View {
        Menu {
            ForEach(DisplayMode.allCases, id: \.self) { mode in
                if mode != .island || model.allowsIsland {
                    Button(mode.label, systemImage: model.mode == mode ? "checkmark" : mode.icon) { model.switchMode(mode) }
                }
            }
            Divider()
            Picker("Background", selection: $finish) {
                ForEach(PanelFinish.allCases, id: \.self) { item in Text(item.label).tag(item) }
            }.disabled(reduced)
            Picker("Panel appearance", selection: $theme) {
                Text("Light").tag("light")
                Text("Dark").tag("dark")
                Text("System").tag("system")
            }
            if let value = model.usage { Text("5-hour usage · \(value)%") }
            if !model.preview {
                Divider()
                Button("Tools and history", systemImage: "wrench.and.screwdriver") { model.tools() }
            }
        } label: {
            Image(systemName: "slider.horizontal.3").font(.system(size: 15, weight: .medium))
                .frame(width: 23, height: 23)
        }
        .menuIndicator(.hidden).menuStyle(.button).buttonStyle(.plain)
        .frame(width: 28, height: 28)
        .background(Circle().fill(.white.opacity(0.18)).glassEffect(.clear.interactive(), in: Circle()))
        .overlay(Circle().stroke(.white.opacity(0.45), lineWidth: 0.8).allowsHitTesting(false))
        .accessibilityLabel("Modes and appearance").help("Modes and appearance")
    }
}

struct Elapsed: View {
    let start: Date?
    var body: some View {
        TimelineView(.periodic(from: Date(), by: 1)) { ctx in
            let t = max(0, Int(ctx.date.timeIntervalSince(start ?? ctx.date)))
            Text(t >= 3600 ? String(format: "%d:%02d:%02d", t / 3600, t / 60 % 60, t % 60)
                           : String(format: "%02d:%02d", t / 60, t % 60))
                .monospacedDigit().fixedSize().foregroundStyle(.secondary)
        }
    }
}

struct AudioPulse: View {
    let model: MeetingDisplay
    var body: some View {
        HStack(spacing: 2.4) {
            ForEach(0..<5) { i in
                let factor = [0.28, 0.68, 1, 0.54, 0.32][i]
                Capsule().frame(width: 3, height: max(3, factor * (10 + 14 * model.level)))
            }
        }
        .frame(height: 24)
        .foregroundStyle(model.listening && model.connected ? Color.mint : Color.orange)
        .animation(.easeOut(duration: 0.15), value: model.level)
        .accessibilityLabel(model.listening ? "Listening" : "No capture")
    }
}

extension DisplayAction {
    var icon: String {
        switch id {
        case "answer": "bubble.left"
        case "say": "mic"
        case "followup": "questionmark.circle"
        case "recap": "list.bullet"
        case "explain": "lightbulb"
        case "context": "book"
        case "deep": "sparkles"
        case "actions": "checklist"
        default: "pencil"
        }
    }
    var color: Color {
        switch id {
        case "answer", "context": .blue
        case "say": .teal
        case "followup", "explain": .orange
        case "recap", "deep": .purple
        case "actions": .green
        default: .primary
        }
    }
}

struct PinButton: View {
    let model: MeetingDisplay
    var body: some View {
        let pinned = model.pinned.contains { $0.id == model.current?.id }
        Button(pinned ? "Unpin" : "Pin to Notes", systemImage: pinned ? "pin.fill" : "pin") { model.pin() }
            .labelStyle(.iconOnly).disabled(model.current == nil)
            .help(pinned ? "Unpin" : "Pin to Notes")
    }
}

struct CopyAnswer: View {
    let model: MeetingDisplay
    var body: some View {
        Button("Copy answer", systemImage: "doc.on.doc") { model.copy() }
            .labelStyle(.iconOnly).disabled(model.parts.spoken.isEmpty).help("Copy answer")
    }
}

struct AnswerBody: View {
    let model: MeetingDisplay
    var fontSize: CGFloat = 21
    var detail = false
    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            if let card = model.current {
                let parts = model.parts
                if !card.question.isEmpty {
                    Text(verbatim: card.question).font(.system(size: fontSize * 0.78, weight: .medium))
                        .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
                if !parts.spoken.isEmpty {
                    Text(verbatim: parts.spoken.replacingOccurrences(of: "**", with: ""))
                        .font(.system(size: fontSize, weight: .bold)).lineSpacing(2)
                        .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
                if detail && !parts.aside.isEmpty {
                    Divider()
                    Text(verbatim: parts.aside).font(.callout).foregroundStyle(.secondary)
                }
                if card.streaming { ProgressView().controlSize(.small) }
                if let error = card.error { Text(verbatim: error).font(.callout).foregroundStyle(.orange) }
                else if card.status == "interrupted" { Text("Interrupted").font(.caption) }
            } else {
                Text(model.open ? "Waiting for a question…" : "No active meeting")
                    .font(.system(size: fontSize - 2, weight: .semibold)).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct DisplayStatus: View {
    let model: MeetingDisplay
    var message: String? {
        if !model.connected { return "Connecting to server…" }
        if model.closing { return "Saving meeting…" }
        if let note = model.notice { return note }
        if let issue = model.warning ?? model.aiProblem { return issue }
        if model.open && !model.listening { return "No capture" }
        return nil
    }
    var body: some View {
        if let message {
            Text(verbatim: message).font(.system(size: 12, weight: .medium)).lineLimit(2)
                .padding(.vertical, 4).padding(.horizontal, 10)
                .background(.quaternary, in: Capsule()).help(message)
        }
    }
}

struct AskBar: View {
    @Bindable var model: MeetingDisplay
    var compact = false
    @FocusState private var editing: Bool
    var body: some View {
        HStack(spacing: 5) {
            TextField(compact ? "Ask…" : "Ask anything…", text: $model.draft, axis: .vertical)
                .textFieldStyle(.plain).font(.system(size: compact ? 14 : 16)).lineLimit(1...(compact ? 1 : 3))
                .focused($editing)
                .onKeyPress(.return, phases: .down) { key in
                    if key.modifiers.contains(.shift) { return .ignored }
                    model.submit(deep: key.modifiers.contains(.command) || key.modifiers.contains(.control))
                    return .handled
                }
                .onSubmit { model.submit() }
                .onKeyPress(.escape) { editing = false; return .handled }
                .onChange(of: model.focusRequest) {
                    if model.mode == (compact ? .compact : .full) { model.focus(); editing = true }
                }
                .onChange(of: editing) { if model.mode == (compact ? .compact : .full) { model.typing = editing } }
                .onDisappear { editing = false }
            Button { model.submit() } label: {
                Image(systemName: "arrow.up").font(.system(size: 15, weight: .bold))
                    .frame(width: compact ? 20 : 24, height: compact ? 20 : 24)
            }
            .buttonStyle(.plain).foregroundStyle(.white).padding(4)
            .background {
                Circle().fill(compact ? Color.white.opacity(0.24) : Color(red: 0.04, green: 0.42, blue: 1))
                    .background(Color.clear.glassEffect(.clear.interactive(), in: Circle()))
            }
            .disabled(!model.canAct || model.sending).accessibilityLabel("Send")
            .help("Enter · ⌘Enter for a deep answer")
        }
        .padding(.leading, compact ? 10 : 16).padding(.trailing, 5).padding(.vertical, 5)
        .background(.primary.opacity(0.065), in: Capsule())
        .overlay(Capsule().stroke(.white.opacity(0.45), lineWidth: 0.8))
        .contentShape(Capsule())
        .simultaneousGesture(TapGesture().onEnded { if !editing { model.focus(); editing = true } })
    }
}

struct LiveTranscript: View {
    @Bindable var model: MeetingDisplay
    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
                if model.turns.isEmpty && model.partial.values.allSatisfy(\.isEmpty) {
                    Text("Waiting for speech…").foregroundStyle(.secondary)
                }
                ForEach(model.turns) { turn in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: turn.me ? "Me" : model.names[turn.speaker] ?? turn.name)
                            .font(.caption.bold()).foregroundStyle(.secondary)
                        Text(verbatim: turn.text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(6).background(model.selection == turn.text ? Color.blue.opacity(0.22) : .clear, in: .rect(cornerRadius: 9))
                    .contextMenu {
                        Button("Focus on this turn") { model.selection = turn.text }
                        Button("Copy") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(turn.text, forType: .string)
                        }
                    }
                }
                ForEach(["me","them"], id: \.self) { key in
                    if let text = model.partial[key], !text.isEmpty {
                        Text(verbatim: text).italic().foregroundStyle(.secondary)
                    }
                }
            }.frame(maxWidth: .infinity, alignment: .leading)
        }.defaultScrollAnchor(.bottom)
    }
}

struct CallNotes: View {
    @Bindable var model: MeetingDisplay
    @FocusState private var editing: Bool
    var body: some View {
        VStack(spacing: 8) {
            ScrollView {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(model.pinned) { answer in
                        Label(answer.parts(prefix: model.prefix).spoken, systemImage: "pin.fill")
                            .textSelection(.enabled)
                    }
                    ForEach(model.notes.indices, id: \.self) { index in
                        Label(model.notes[index], systemImage: "note.text").textSelection(.enabled)
                    }
                    if model.pinned.isEmpty && model.notes.isEmpty { Text("Notes and pinned answers").foregroundStyle(.secondary) }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }.defaultScrollAnchor(.bottom)
            HStack {
                TextField("Add a note…", text: $model.noteDraft)
                    .textFieldStyle(.roundedBorder).focused($editing).onSubmit { model.saveNote() }
                    .simultaneousGesture(TapGesture().onEnded { model.focus(); editing = true })
                    .onChange(of: editing) { model.editingNote = editing }
                    .onDisappear { model.editingNote = false }
                Button("Save") { model.saveNote() }.buttonStyle(.borderedProminent).tint(.blue)
                    .disabled(!model.canAct || model.noteDraft.isEmpty || model.saving)
            }
        }
    }
}

struct FullDisplay: View {
    @Bindable var model: MeetingDisplay
    @State private var showTranscript = false
    @State private var showNotes = false
    @State private var confirmID: String?
    @AppStorage("displayTheme") private var theme = "light"
    @Environment(\.colorScheme) private var system
    @State private var width: CGFloat = 428
    private var light: Bool { theme == "light" || theme == "system" && system == .light }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 13) {
                header
                DisplayStatus(model: model)
                answerCard
                shortcuts(width: width)
                if !model.chips.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack {
                            ForEach(model.chips, id: \.self) { text in
                                Button(text) { model.post("ask", ["text": text, "lane": "fast"]) }.buttonStyle(.glass)
                            }
                        }
                    }
                }
                if !model.selection.isEmpty {
                    Button { model.selection = "" } label: {
                        Label(model.selection, systemImage: "xmark.circle.fill").lineLimit(1)
                    }.buttonStyle(.plain).font(.caption)
                }
                AskBar(model: model)
                Divider()
                DisclosureGroup("Transcript", isExpanded: $showTranscript) {
                    LiveTranscript(model: model).frame(height: 180)
                }.font(.system(size: 14, weight: .medium))
                DisclosureGroup("Notes", isExpanded: $showNotes) {
                    CallNotes(model: model).frame(height: 150)
                }.font(.system(size: 14, weight: .medium))
            }
            .padding(.horizontal, width < 360 ? 12 : 19)
            .padding(.vertical, 14)
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(Color.clear.contentShape(Rectangle()).onTapGesture { model.focus() })
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .environment(\.colorScheme, light ? .light : .dark)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 9) {
                AudioPulse(model: model)
                if model.open {
                    Text(verbatim: model.title).font(.system(size: 20, weight: .bold)).lineLimit(1)
                        .help(model.title)
                    Elapsed(start: model.start).font(.system(size: 14, weight: .medium))
                    Spacer(minLength: 0)
                    Button {
                        let id = model.meetingID
                        if confirmID == id { confirmID = nil; model.post("meeting/stop", [:]); return }
                        confirmID = id
                        Task {
                            try? await Task.sleep(for: .seconds(3))
                            if confirmID == id { confirmID = nil }
                        }
                    } label: {
                        if confirmID == model.meetingID { Text("Confirm?") }
                        else { Image(systemName: "phone.down.fill").font(.system(size: 16)).frame(width: 26, height: 26) }
                    }.buttonStyle(.plain).foregroundStyle(.white)
                        .padding(.horizontal, confirmID == model.meetingID ? 11 : 6).frame(height: 38)
                        .background(Capsule().fill(Color.red.opacity(0.9)).glassEffect(.clear.interactive(), in: Capsule()))
                        .disabled(!model.canAct)
                        .help("End and save").accessibilityLabel(confirmID == model.meetingID ? "Confirm?" : "End and save")
                } else {
                    TextField("Meeting title", text: $model.inputTitle).textFieldStyle(.roundedBorder)
                        .simultaneousGesture(TapGesture().onEnded { model.focus() })
                    Button("Start") { model.post("meeting/start", ["title": model.inputTitle]) }
                        .buttonStyle(.glassProminent).tint(.blue).disabled(!model.connected)
                }
            }
            HStack(spacing: 12) {
                if model.locales.count > 1 {
                    Picker("Language", selection: Binding(get: { model.locale }, set: { model.post("locale", ["locale": $0]) })) {
                        ForEach(model.locales, id: \.self) { item in Text(item.prefix(2).uppercased()).tag(item) }
                    }.labelsHidden().pickerStyle(.segmented).frame(maxWidth: 116)
                }
                Menu {
                    Picker("Auto", selection: Binding(get: { model.automatic }, set: { model.post("auto", ["mode": $0]) })) {
                        Text("Off").tag("off")
                        Text("Questions").tag("questions")
                        Text("Proactive").tag("proactive")
                    }
                } label: {
                    Text(model.automatic == "off" ? "Manual" : model.automatic == "proactive" ? "Proactive" : "Auto")
                }
                .menuStyle(.button).buttonStyle(.glass).fixedSize()
                Spacer()
                Button("Compact", systemImage: "rectangle.compress.vertical") { model.switchMode(.compact) }
                    .labelStyle(.iconOnly).buttonStyle(.plain).foregroundStyle(.secondary).help("Compact")
            }
        }
    }

    private var answerCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                Menu {
                    ForEach(model.answers.reversed()) { answer in
                        Button(String((answer.question.isEmpty ? answer.label : answer.question).prefix(64))) {
                            model.selected = answer.id
                        }
                    }
                } label: {
                    Label(model.current?.label ?? "Suggested answer", systemImage: "sparkles")
                        .font(.system(size: 14, weight: .semibold)).lineLimit(1).foregroundStyle(.blue)
                }.menuStyle(.button).buttonStyle(.plain).menuIndicator(model.answers.count > 1 ? .visible : .hidden)
                    .fixedSize(horizontal: false, vertical: true).help("Recent answers")
                Spacer(minLength: 2)
                CopyAnswer(model: model)
                PinButton(model: model)
            }.buttonStyle(.plain).font(.system(size: 16)).foregroundStyle(.secondary)
            AnswerBody(model: model, fontSize: 20, detail: true)
        }
        .padding(16)
        .frame(maxWidth: .infinity, minHeight: 126, alignment: .topLeading)
        .background((light ? Color.white : .black).opacity(0.27), in: .rect(cornerRadius: 21))
        .overlay(RoundedRectangle(cornerRadius: 21).stroke(.white.opacity(0.5), lineWidth: 0.8))
    }

    private func shortcuts(width: CGFloat) -> some View {
        let size = min(58, max(40, width / 7.3))
        return LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: 4), spacing: 12) {
            ForEach(model.actions) { item in
                Button { model.submit(action: item.id) } label: {
                    VStack(spacing: 5) {
                        Circle().fill(.white.opacity(light ? 0.24 : 0.09))
                            .glassEffect(.clear.interactive(), in: Circle())
                            .overlay(Circle().stroke(.white.opacity(0.62), lineWidth: 0.8))
                            .overlay {
                                Image(systemName: item.icon).font(.system(size: size * 0.46, weight: .medium))
                                    .symbolRenderingMode(.monochrome).foregroundStyle(item.color)
                            }
                            .shadow(color: .black.opacity(0.08), radius: 4, y: 2)
                            .frame(width: size, height: size)
                        Text(verbatim: item.label).font(.system(size: 12, weight: .medium))
                            .lineLimit(1).minimumScaleFactor(0.72)
                    }.frame(maxWidth: .infinity).contentShape(Rectangle())
                }
                .buttonStyle(.plain).disabled(!model.canAct || model.sending)
                .help(item.label + "  " + item.key)
            }
        }
    }
}

struct CompactDisplay: View {
    @Bindable var model: MeetingDisplay
    @State private var hide: Task<Void, Never>?
    @Environment(\.accessibilityReduceMotion) private var reduce
    var body: some View {
        VStack(spacing: 9) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 10) {
                    AudioPulse(model: model)
                    Text(MeetingDisplay.appName).font(.system(size: 16, weight: .semibold))
                    Elapsed(start: model.start).font(.system(size: 15))
                    Spacer()
                    PinButton(model: model)
                    Button("Open panel", systemImage: "arrow.up.left.and.arrow.down.right") { model.switchMode(.full) }
                        .labelStyle(.iconOnly).help("Open panel")
                }.buttonStyle(.plain).font(.system(size: 16))
                DisplayStatus(model: model)
                ScrollView {
                    AnswerBody(model: model, fontSize: 23)
                }.scrollBounceBehavior(.basedOnSize)
            }
            .padding(.horizontal, 24).padding(.vertical, 16)
            .background(DisplayMaterial(shape: RoundedRectangle(cornerRadius: 30)))
            if model.toolbar {
                HStack(spacing: 7) {
                    ForEach(["answer","say","recap","deep"], id: \.self) { id in
                        if let item = model.actions.first(where: { $0.id == id }) {
                            Button {
                                model.submit(action: id)
                            } label: {
                                Image(systemName: item.icon).font(.system(size: 17, weight: .medium))
                                    .frame(width: 36, height: 32)
                                    .background(id == (model.current?.label == "Suggested answer" ? "answer" : model.lastAction)
                                                ? Color.blue : .clear, in: Capsule())
                            }.buttonStyle(.plain).help(item.label).accessibilityLabel(item.label)
                                .disabled(!model.canAct || model.sending)
                        }
                    }
                    Divider().frame(height: 21)
                    AskBar(model: model, compact: true)
                    ModeMenu(model: model)
                }
                .padding(.horizontal, 10).frame(maxWidth: 490).frame(height: 52)
                .background(DisplayMaterial(shape: Capsule()))
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .contentShape(Rectangle())
        .onTapGesture { model.focus() }
        .onHover { inside in
            hide?.cancel()
            model.compactHover = inside
            if inside { model.toolbar = true }
            else { scheduleHide() }
        }
        .onChange(of: model.typing) { if !model.typing { scheduleHide() } }
        .onAppear { scheduleHide() }
        .onChange(of: model.draft) { if model.draft.isEmpty { scheduleHide() } }
        .onDisappear { hide?.cancel() }
        .animation(reduce ? nil : .easeOut(duration: 0.18), value: model.toolbar)
        .environment(\.colorScheme, .dark)
    }
    private func scheduleHide() {
        hide?.cancel()
        hide = Task {
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled && !model.typing && model.draft.isEmpty && !model.compactHover && !NSWorkspace.shared.isVoiceOverEnabled {
                model.toolbar = false
            }
        }
    }
}
