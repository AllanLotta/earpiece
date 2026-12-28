import AppKit

struct Status: Decodable {
    let app: String
    let id: String?
    let closing, connected, replay: Bool
    let seconds, turns: Int
}

// Pass user input as separate arguments. The launcher owns capture permissions,
// recovery, file naming and the entire finalization sequence.
func invoke(_ node: String, _ args: [String], input: Data? = nil) -> String? {
    let task = Process()
    task.executableURL = URL(fileURLWithPath: node)
    task.arguments = args
    task.standardOutput = FileHandle.nullDevice
    let pipe = Pipe()
    if input != nil { task.standardInput = pipe }
    let errors = Pipe()
    task.standardError = errors
    do { try task.run() } catch { return error.localizedDescription }
    if let input {
        do {
            try pipe.fileHandleForWriting.write(contentsOf: input)
            try pipe.fileHandleForWriting.close()
        } catch { return error.localizedDescription }
    }
    let data = errors.fileHandleForReading.readDataToEndOfFile()
    task.waitUntilExit()
    if task.terminationStatus == 0 { return nil }
    return data.isEmpty ? "Command failed." : String(decoding: data.prefix(500), as: UTF8.self)
}

func recentCalls(in folder: URL) -> [URL] {
    let files = (try? FileManager.default.contentsOfDirectory(at: folder,
        includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey], options: .skipsHiddenFiles)) ?? []
    return Array(files.filter { url in
        guard url.lastPathComponent.range(of: #"^\d{4}-\d{2}-\d{2}-\d{4}-.+\.md$"#, options: .regularExpression) != nil,
              let meta = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]) else { return false }
        return meta.isRegularFile == true && meta.isSymbolicLink != true
    }.sorted { $0.lastPathComponent.localizedStandardCompare($1.lastPathComponent) == .orderedDescending }.prefix(5))
}

@MainActor
final class Launcher: NSObject, NSMenuDelegate {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let menu = NSMenu()
    let feed = CalendarFeed()
    var canStart: Bool { busy == nil && pendingStart == nil && status?.id == nil && status?.closing != true }
    let node = CommandLine.arguments[1]
    let cli = CommandLine.arguments[2]
    let pid = CommandLine.arguments[3] + "/server.pid"
    let folder = URL(fileURLWithPath: CommandLine.arguments[4], isDirectory: true)
    let endpoint = URL(string: "http://127.0.0.1:\(CommandLine.arguments[5])/api/menu")!
    private var lastLabel = ""
    var status: Status?
    var busy: String?
    var checking = false
    var pendingStart: Date?

    override init() {
        super.init()
        feed.onStart = { [weak self] event in
            guard let self, self.canStart, let data = try? JSONEncoder().encode(event.invite) else { return }
            self.run(["start", "--invite"], input: data)
        }
        feed.onError = { [weak self] error in self?.showError(error) }
        menu.autoenablesItems = false
        menu.delegate = self
        item.menu = menu
        item.button?.window?.sharingType = .none
        display()
        refresh()
        let timer = Timer(timeInterval: 3, target: self, selector: #selector(refresh), userInfo: nil, repeats: true)
        timer.tolerance = 0.5
        RunLoop.main.add(timer, forMode: .common)
    }

    var summary: String {
        if let busy { return busy }
        if pendingStart != nil { return "Connecting…" }
        if status?.closing == true { return "Saving…" }
        guard let s = status, s.id != nil else { return "Ready" }
        let mode = s.replay ? "Replay" : s.connected ? "Live" : "Capture disconnected"
        return "\(mode) · \(s.seconds / 60) min · \(s.turns) turns"
    }

    func display() {
        let active = status?.id != nil
        let symbol = busy != nil || pendingStart != nil || status?.closing == true ? "hourglass" :
            active ? (status?.connected == true ? "headphones.circle.fill" : "exclamationmark.triangle") : "headphones"
        let label = "Earpiece · " + summary
        guard label != lastLabel else { return }
        lastLabel = label
        let icon = NSImage(systemSymbolName: symbol, accessibilityDescription: label)
        icon?.isTemplate = true
        item.button?.image = icon
        item.button?.toolTip = label
        menu.items.first?.title = label
    }

    @objc func refresh() {
        guard !checking else { return }
        // No idle server, workers, microphone or network requests between calls.
        guard FileManager.default.fileExists(atPath: pid) else { update(nil); return }
        checking = true
        Task {
            defer { checking = false }
            do {
                let request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1.5)
                let (data, _) = try await URLSession.shared.data(for: request)
                let snapshot = try JSONDecoder().decode(Status.self, from: data)
                update(snapshot.app == "earpiece" ? snapshot : nil)
            } catch { update(nil) }
        }
    }

    func update(_ snapshot: Status?) {
        status = snapshot
        feed.tick(canStart: canStart)
        if status?.connected == true || status?.closing == true { pendingStart = nil }
        if let deadline = pendingStart, deadline < Date() {
            pendingStart = nil
            showError("Capture didn't connect. Check the microphone and system audio permissions.")
        }
        display()
    }

    @discardableResult
    func add(_ text: String, _ icon: String, _ action: Selector?, to parent: NSMenu? = nil) -> NSMenuItem {
        let row = NSMenuItem(title: text, action: action, keyEquivalent: "")
        row.target = self
        row.image = NSImage(systemSymbolName: icon, accessibilityDescription: nil)
        (parent ?? menu).addItem(row)
        return row
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        add("Earpiece · " + summary, "headphones", nil).isEnabled = false
        menu.addItem(.separator())
        feed.populate(self, canStart: canStart)
        if busy == nil && pendingStart == nil && status?.closing != true {
            if let s = status, let id = s.id {
                if !s.connected && !s.replay {
                    add("Reconnect Capture", "arrow.clockwise", #selector(start))
                }
                add("End and Save", "stop.circle", #selector(stop(_:))).representedObject = id
            } else {
                add("Start Call", "play.circle.fill", #selector(start))
                add("Start Daily", "calendar", #selector(daily))
                add("Call with Details…", "slider.horizontal.3", #selector(details))
            }
            menu.addItem(.separator())
        }
        let recent = NSMenu()
        recent.autoenablesItems = false
        for file in recentCalls(in: folder) {
            let parts = file.deletingPathExtension().lastPathComponent.split(separator: "-", maxSplits: 4)
            let time = parts[3]
            let title = parts[4].replacingOccurrences(of: "-", with: " ").capitalized
            let label = "\(parts[1])/\(parts[2])  \(time.prefix(2)):\(time.suffix(2))   \(title.prefix(52))"
            let link = add(label, "doc.text", #selector(openCall(_:)), to: recent)
            link.representedObject = file
            link.toolTip = file.lastPathComponent
        }
        let row = add("Recent Calls", "clock", nil)
        row.submenu = recent
        row.isEnabled = !recent.items.isEmpty
        add("Open Calls Folder", "folder", #selector(openFolder))
        menu.addItem(.separator())
        add("Quit Menu Until Login", "power", #selector(quit)).isEnabled = busy == nil
    }

    func showError(_ text: String) {
        let alert = NSAlert()
        alert.messageText = "Earpiece"
        alert.informativeText = text
        NSApp.activate()
        alert.runModal()
    }

    func run(_ args: [String], input: Data? = nil) {
        guard busy == nil, pendingStart == nil else { return }
        let starting = args.first == "start"
        busy = starting ? "Starting…" : "Saving…"
        display()
        Task {
            let error = await Task.detached { [node, cli] in invoke(node, [cli] + args, input: input) }.value
            busy = nil
            if let error { showError(error) }
            else if starting && status?.connected != true { pendingStart = Date().addingTimeInterval(20) }
            refresh()
            display()
        }
    }

    @objc func start() { run(["start"]) }
    @objc func daily() { run(["start", "--title", "Daily"]) }
    @objc func stop(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        run(["stop", "--if-meeting", id])
    }
    @objc func openCall(_ sender: NSMenuItem) {
        if let file = sender.representedObject as? URL, !NSWorkspace.shared.open(file) {
            NSWorkspace.shared.activateFileViewerSelecting([file])
        }
    }
    @objc func openFolder() {
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            NSWorkspace.shared.open(folder)
        } catch { showError(error.localizedDescription) }
    }
    @objc func quit() { NSApp.terminate(nil) }

    @objc func details() {
        let alert = NSAlert()
        alert.messageText = "New call"
        alert.informativeText = "Title and participants are optional."
        let title = NSTextField(string: "")
        let people = NSTextField(string: "")
        title.placeholderString = "Call title"
        people.placeholderString = "Participants, separated by commas"
        let language = NSPopUpButton()
        language.addItems(withTitles: ["Default language", "English (US)", "Português (Brasil)", "Español (España)"])
        let stack = NSStackView(views: [title, people, language])
        stack.orientation = .vertical
        stack.alignment = .width
        stack.frame = NSRect(x: 0, y: 0, width: 320, height: 100)
        alert.accessoryView = stack
        alert.addButton(withTitle: "Start Call")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = title
        alert.window.sharingType = .none
        NSApp.activate()
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        var args = ["start"]
        for (key, field) in [("--title", title), ("--with", people)] {
            let value = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.hasPrefix("--") else { showError("A field cannot start with --."); return }
            if !value.isEmpty { args += [key, value] }
        }
        if language.indexOfSelectedItem > 0 {
            args += ["--locale", ["", "en-US", "pt-BR", "es-ES"][language.indexOfSelectedItem]]
        }
        run(args)
    }
}

signal(SIGPIPE, SIG_IGN)
guard CommandLine.arguments.count == 6, UInt16(CommandLine.arguments[5]) != nil else { exit(2) }
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
// Accessory apps have no default Edit menu for the details form.
let edit = NSMenu()
for (title, action, key) in [("Cut", "cut:", "x"), ("Copy", "copy:", "c"),
                              ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")] {
    edit.addItem(withTitle: title, action: NSSelectorFromString(action), keyEquivalent: key)
}
let mainMenu = NSMenu()
let editItem = NSMenuItem()
mainMenu.addItem(editItem)
editItem.submenu = edit
app.mainMenu = mainMenu
let launcher = Launcher()
app.run()
