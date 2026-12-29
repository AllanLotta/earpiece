import SwiftUI
import AppKit

func logErr(_ text: String) { print(text) }

#if !DISPLAY_PREVIEW
@main
#endif
@MainActor
struct DisplayTests {
    static let question = "Can we ship this week?"
    static let answer = "Yes, we're on track for Friday. I'll share a preview tomorrow."
    static func sample() -> MeetingDisplay {
        let model = MeetingDisplay(base: nil)
        let ids = ["answer","say","followup","recap","explain","context","deep","actions"]
        let labels = ["Answer","Say","Questions","Recap","Explain","Context","Go deeper","Tasks"]
        let actions = ids.enumerated().map { ["id": $1, "label": labels[$0], "hotkey": String($0 + 1)] }
        model.receive("snapshot", [
            "meeting": ["id": "demo", "open": true, "title": "Design review", "elapsedSec": 732.0],
            "buttons": actions, "locale": "en-US", "locales": ["en-US","pt-BR"],
            "capture": ["connected": true], "levels": ["them": 0.12],
            "turns": [["idx": 0, "speaker": "them", "text": question]],
            "cards": [["id": "sample","auto": true,"question": question,"status": "done","text": answer]]
        ])
        return model
    }

    static func snapshot(_ window: NSPanel, _ path: String) async throws {
        try await Task.sleep(for: .milliseconds(520))
        let view = window.contentView!
        view.layoutSubtreeIfNeeded()
        let bounds = view.bounds
        print(path, bounds.size)
        precondition(bounds.width > 250 && bounds.height > 100)
        if let directory = ProcessInfo.processInfo.environment["DISPLAY_SNAPSHOTS"] {
            let rep = view.bitmapImageRepForCachingDisplay(in: bounds)!
            view.cacheDisplay(in: bounds, to: rep)
            try rep.representation(using: .png, properties: [:])!.write(to: URL(filePath: directory + "/" + path + ".png"))
        }
    }

    static func main() async throws {
        _ = NSApplication.shared
        let model = sample()
        precondition(model.actions.count == 8 && model.parts.spoken == answer && model.turns.count == 1)
        precondition(model.actions.allSatisfy { NSImage(systemSymbolName: $0.icon, accessibilityDescription: nil) != nil })
        var presented = 0
        let windows = DisplayWindows(model: model, present: { _ in presented += 1 })
        defer { windows.close() }
        windows.start()
        windows.show(.full, persist: false)
        let full = windows.full!
        full.setFrame(NSRect(x: 0, y: 0, width: 428, height: 690), display: false)
        try await snapshot(full, "full")
        full.setFrame(NSRect(x: 0, y: 0, width: 322, height: 565), display: false)
        try await snapshot(full, "narrow")
        model.draft = "A draft"
        windows.show(.compact, persist: false)
        let compact = windows.compact!
        compact.setFrame(NSRect(x: 0, y: 0, width: 640, height: 249), display: false)
        try await snapshot(compact, "compact")
        model.toolbar = false
        try await snapshot(compact, "compact-hidden")
        precondition(compact.frame.height == 188)
        windows.show(.island, persist: false)
        let island = windows.island!
        precondition([full, compact, island].allSatisfy { !$0.isOpaque && $0.sharingType == .none })
        precondition(model.draft == "A draft" && model.expanded && model.parts.spoken == answer)
        try await snapshot(island, "island")
        model.islandTab = 1
        try await snapshot(island, "transcript")
        model.islandTab = 2
        model.pin()
        model.noteDraft = "Example note"
        model.saveNote()
        try await snapshot(island, "notes")
        precondition(model.notes == ["Example note"] && model.pinned.count == 1 && presented > 0)
        model.fold()
        try await Task.sleep(for: .milliseconds(520))
        precondition(island.frame.height < 90)
        model.receive("transcript.turn", ["idx": 0, "speaker": "them", "update": true, "text": "Revised"])
        precondition(model.turns.count == 1 && model.turns.first?.text == "Revised")
        model.receive("card.start", ["id":"two", "text":"partial"])
        precondition(model.expanded && model.current?.streaming == true)
        model.receive("card.delta", ["id":"two", "replace":true, "text":"New\nNote: Context", "asked":"Question"])
        model.receive("card.done", ["id":"two","status":"done"])
        precondition(model.parts.spoken == "New" && model.parts.aside == "Context" && model.current?.question == "Question")
        model.receive("card.done", ["id":"two","status":"discarded"])
        precondition(model.parts.spoken == answer)
        model.receive("meeting", ["id":"other","open":true])
        precondition(model.notes.isEmpty && model.draft.isEmpty && model.pinned.isEmpty && model.answers.isEmpty && model.turns.isEmpty)
        print("Native display tests passed")
    }
}

#if DISPLAY_PREVIEW
@main @MainActor
struct StandalonePreview {
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let preview = PreviewDelegate(DisplayTests.sample())
        app.delegate = preview
        withExtendedLifetime(preview) { app.run() }
    }
}

@MainActor
final class PreviewDelegate: NSObject, NSApplicationDelegate {
    let windows: DisplayWindows
    let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    init(_ model: MeetingDisplay) {
        windows = DisplayWindows(model: model)
        super.init()
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        status.button?.title = "Preview"
        let menu = NSMenu()
        for (index, mode) in DisplayMode.allCases.enumerated() {
            let item = menu.addItem(withTitle: mode.label, action: #selector(selectMode(_:)), keyEquivalent: String(index + 1))
            item.tag = index
            item.target = self
        }
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit preview", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        status.menu = menu
        windows.start()
        windows.show(.full, persist: false)
    }
    @objc func selectMode(_ item: NSMenuItem) { windows.show(DisplayMode.allCases[item.tag]) }
    func applicationWillTerminate(_ notification: Notification) { windows.close() }
}
#endif
