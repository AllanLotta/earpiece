import AppKit
@preconcurrency import EventKit

@MainActor
final class CalendarFeed: NSObject {
    private lazy var store = EKEventStore()
    private let defaults = UserDefaults.standard
    var selectedID: String? { defaults.string(forKey: "calendarID") }
    var minutes: Int { defaults.object(forKey: "reminderMinutes") as? Int ?? 5 }
    private var allowed: Bool { EKEventStore.authorizationStatus(for: .event) == .fullAccess }
    private(set) var events: [Appointment] = []
    private var notified = [String: Date]()
    private var card: NSPanel?
    private var shown: Appointment?
    private var nextRefresh = Date.distantPast
    var onStart: ((Appointment) -> Void)?
    var onError: ((String) -> Void)?

    override init() {
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(changed), name: .EKEventStoreChanged, object: nil)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(changed),
                                                           name: NSWorkspace.didWakeNotification, object: nil)
    }

    @objc nonisolated private func changed() {
        Task { @MainActor in self.nextRefresh = .distantPast }
    }

    private func calendars() -> [EKCalendar] {
        guard allowed else { return [] }
        return store.calendars(for: .event).filter { $0.type != .birthday }.sorted {
            $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending
        }
    }

    func connect() {
        Task {
            do {
                if !allowed {
                    let granted = try await store.requestFullAccessToEvents()
                    if !granted {
                        onError?("To read events, allow full access in System Settings → Privacy & Security → Calendars.")
                        return
                    }
                }
                choose()
            } catch { onError?(error.localizedDescription) }
        }
    }

    private func choose() {
        let options = calendars()
        let alert = NSAlert()
        alert.messageText = "Choose a work calendar"
        alert.informativeText = "Only this calendar is queried. Starting a call shares its title, invited names and agenda with Claude. To add Google, open Calendar → Settings → Accounts → + → Google, then select Calendars."
        let picker = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 330, height: 28))
        picker.addItem(withTitle: "Select a calendar…")
        for (index, calendar) in options.enumerated() {
            let item = NSMenuItem(title: calendar.title + " · " + calendar.source.title, action: nil, keyEquivalent: "")
            picker.menu?.addItem(item)
            if calendar.calendarIdentifier == selectedID { picker.selectItem(at: index + 1) }
        }
        alert.accessoryView = picker
        let save = alert.addButton(withTitle: "Use Calendar")
        save.isEnabled = !options.isEmpty
        alert.addButton(withTitle: "Cancel")
        alert.addButton(withTitle: "Open Calendar")
        alert.window.sharingType = .none
        NSApp.activate()
        switch alert.runModal() {
        case .alertFirstButtonReturn:
            guard picker.indexOfSelectedItem > 0 else { return }
            select(options[picker.indexOfSelectedItem - 1].calendarIdentifier)
        case .alertThirdButtonReturn:
            if let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.iCal") {
                NSWorkspace.shared.openApplication(at: app, configuration: .init())
            }
        default: break
        }
    }

    private func select(_ id: String?) {
        dismiss()
        defaults.set(id, forKey: "calendarID")
        notified.removeAll()
        reload()
    }

    private func appointment(_ event: EKEvent) -> Appointment? {
        guard !event.isAllDay, event.status != .canceled, let start = event.startDate, let end = event.endDate,
              let id = event.eventIdentifier, end > start else { return nil }
        let attendees = event.attendees ?? []
        if attendees.contains(where: { $0.isCurrentUser && $0.participantStatus == .declined }) { return nil }
        let link = Appointment.conference([event.url?.absoluteString, event.location, event.notes].compactMap { $0 })
        let people = (attendees + [event.organizer].compactMap { $0 }).filter {
            !$0.isCurrentUser && $0.participantStatus != .declined && $0.participantType != .room && $0.participantType != .resource
        }
        guard link != nil || !people.isEmpty else { return nil }
        var names: [String] = []
        for person in people {
            let mail = person.url.absoluteString.removingPercentEncoding ?? ""
            let displayName = person.name ?? ""
            let raw = displayName.isEmpty ? mail : displayName
            let name = raw.contains("@") ? raw.replacingOccurrences(of: "mailto:", with: "")
                .components(separatedBy: "@")[0].replacingOccurrences(of: ".", with: " ").capitalized : raw
            let label = String(Appointment.plain(name).prefix(60))
            if !label.isEmpty && !names.contains(label) { names.append(label) }
        }
        let title = Appointment.plain(event.title ?? "")
        let when = start.formatted(date: .abbreviated, time: .shortened) + " – " + end.formatted(date: .omitted, time: .shortened)
        let notes = Appointment.notes(event.notes ?? "")
        let invite = Invite(title: title.isEmpty ? "Meeting" : String(title.prefix(120)),
                            participants: Array(names.prefix(20)), context: [when, notes].filter { !$0.isEmpty }.joined(separator: " · "))
        return Appointment(key: id + "/" + String(Int(start.timeIntervalSince1970)), start: start, end: end, invite: invite, link: link)
    }

    func reload() {
        let now = Date()
        nextRefresh = now.addingTimeInterval(45)
        guard let id = selectedID, allowed, let calendar = store.calendar(withIdentifier: id) else {
            events = []
            dismiss()
            return
        }
        let predicate = store.predicateForEvents(withStart: now, end: now.addingTimeInterval(7 * 86400), calendars: [calendar])
        events = Appointment.upcoming(store.events(matching: predicate).compactMap { appointment($0) }, now: now)
        if let shown, !events.contains(shown) { dismiss() }
    }

    func tick(canStart: Bool) {
        guard selectedID != nil else { return }
        let now = Date()
        if now >= nextRefresh || (!events.isEmpty && !allowed) { reload() }
        if let shown, shown.start < now || !canStart { dismiss() }
        guard minutes > 0, canStart, shown == nil else { return }
        notified = notified.filter { $0.value > now }
        if let event = events.first(where: { $0.shouldRemind(now: now, minutes: minutes) && notified[$0.key] == nil }) {
            notified[event.key] = event.end
            remind(event)
        }
    }

    func populate(_ launcher: Launcher, canStart: Bool) {
        if selectedID != nil { reload() }
        let menu = launcher.menu
        if canStart, let next = Appointment.featured(events, now: Date()) {
            let title = String(next.invite.title.prefix(50))
            let start = launcher.add("Start · " + next.time + " · " + title, "calendar.badge.clock", #selector(startEvent(_:)))
            start.target = self
            start.representedObject = next
            start.toolTip = details(next)
            if let link = next.link {
                let join = launcher.add("Join and Start · " + (link.host ?? ""), "video", #selector(joinEvent(_:)))
                join.target = self
                join.representedObject = next
            }
            menu.addItem(.separator())
        }
        let group = launcher.add(selectedID == nil ? "Connect Calendar…" : "Calendar", "calendar", nil)
        if selectedID == nil {
            group.target = self
            group.action = #selector(setup)
            return
        }
        let options = NSMenu()
        options.autoenablesItems = false
        group.submenu = options
        func option(_ label: String, _ action: Selector?) -> NSMenuItem {
            let row = options.addItem(withTitle: label, action: action ?? #selector(ignore), keyEquivalent: "")
            row.target = self
            row.isEnabled = action != nil
            return row
        }
        if let id = selectedID {
            let name = allowed ? store.calendar(withIdentifier: id)?.title : nil
            _ = option(name ?? "Calendar unavailable · reconnect", nil)
            if events.isEmpty && name != nil { _ = option("No meetings in the next 7 days", nil) }
            for event in events.prefix(8) {
                let row = option(event.time + " · " + String(event.invite.title.prefix(50)), #selector(startEvent(_:)))
                row.representedObject = event
                row.toolTip = details(event)
                row.isEnabled = canStart
            }
            options.addItem(.separator())
            for value in [1, 5, 10, 0] {
                let row = option(value == 0 ? "Reminders off" : "Remind me · \(value) min before", #selector(setMinutes(_:)))
                row.tag = value
                row.state = value == minutes ? .on : .off
            }
            options.addItem(.separator())
            _ = option("Refresh", #selector(refreshNow))
            _ = option("Change Calendar…", #selector(setup))
            _ = option("Disconnect", #selector(disconnect))
        }
    }

    private func details(_ e: Appointment) -> String {
        (e.invite.participants + [e.invite.context]).joined(separator: " · ")
    }

    private func begin(_ appointment: Appointment, join: Bool) {
        reload()
        guard let current = events.first(where: { $0.key == appointment.key }), current == appointment else {
            onError?("This invitation changed. Reopen the menu to check the latest details.")
            return
        }
        dismiss()
        notified[current.key] = current.end
        onStart?(current)
        if join, let url = current.link { NSWorkspace.shared.open(url) }
    }

    @objc private func ignore() {}
    @objc private func setup() { connect() }
    @objc private func refreshNow() { reload() }
    @objc private func disconnect() { select(nil) }
    @objc private func setMinutes(_ sender: NSMenuItem) {
        defaults.set(sender.tag, forKey: "reminderMinutes")
        dismiss()
    }
    @objc private func startEvent(_ sender: NSMenuItem) {
        if let e = sender.representedObject as? Appointment { begin(e, join: false) }
    }
    @objc private func joinEvent(_ sender: NSMenuItem) {
        if let e = sender.representedObject as? Appointment { begin(e, join: true) }
    }
    @objc private func startReminder() {
        if let shown { begin(shown, join: shown.link != nil) }
    }
    @objc private func dismiss() {
        card?.orderOut(nil)
        card = nil
        shown = nil
    }

    private func remind(_ event: Appointment) {
        guard let screen = NSScreen.main else { return }
        let area = screen.visibleFrame
        let panel = NSPanel(contentRect: NSRect(x: area.maxX - 376, y: area.maxY - 152, width: 360, height: 136),
                            styleMask: [.nonactivatingPanel, .titled, .fullSizeContentView], backing: .buffered, defer: false)
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.sharingType = .none
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let heading = NSTextField(labelWithString: "Upcoming call · " + event.time)
        heading.font = .systemFont(ofSize: 12, weight: .medium)
        heading.textColor = .secondaryLabelColor
        let title = NSTextField(labelWithString: event.invite.title)
        title.font = .systemFont(ofSize: 17, weight: .semibold)
        title.lineBreakMode = .byTruncatingTail
        let go = NSButton(title: event.link == nil ? "Start Call" : "Join and Start", target: self, action: #selector(startReminder))
        let cancel = NSButton(title: "Dismiss", target: self, action: #selector(dismiss))
        go.bezelStyle = .rounded
        go.bezelColor = .controlAccentColor
        let buttons = NSStackView(views: [go, cancel])
        heading.frame = NSRect(x: 18, y: 98, width: 324, height: 20)
        title.frame = NSRect(x: 18, y: 64, width: 324, height: 28)
        buttons.frame = NSRect(x: 14, y: 14, width: 332, height: 34)
        buttons.distribution = .fillProportionally
        for view in [heading, title, buttons] { panel.contentView?.addSubview(view) }
        card = panel
        shown = event
        panel.orderFrontRegardless()
        DispatchQueue.main.asyncAfter(deadline: .now() + 45) { [weak self, weak panel] in
            if self?.card === panel { self?.dismiss() }
        }
    }
}
