import AppKit

/// Menu bar item: state (idle / listening / error), "Show Panel", the two privacy
/// settings panes, "Quit".
@MainActor
final class StatusMenu: NSObject {
    enum State { case idle, listening, error }

    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private let stateItem = NSMenuItem(title: "Starting…", action: nil, keyEquivalent: "")
    private let detailItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private let onShowPanel: ((DisplayMode) -> Void)?
    private let onQuit: () -> Void
    private(set) var state: State = .idle

    init(hasPanel: Bool, hideFromSharing: Bool = true, allowsIsland: Bool, onShowPanel: ((DisplayMode) -> Void)?, onQuit: @escaping () -> Void) {
        self.onShowPanel = onShowPanel
        self.onQuit = onQuit
        super.init()
        let menu = NSMenu()
        stateItem.isEnabled = false
        detailItem.isEnabled = false
        detailItem.isHidden = true
        menu.addItem(stateItem)
        menu.addItem(detailItem)
        menu.addItem(.separator())
        for (index, mode) in DisplayMode.allCases.enumerated() where allowsIsland || mode != .island {
            let item = NSMenuItem(title: mode.label, action: #selector(showPanel(_:)), keyEquivalent: "")
            item.target = self
            item.image = NSImage(systemSymbolName: mode.icon, accessibilityDescription: mode.label)
            item.tag = index
            item.isEnabled = hasPanel
            menu.addItem(item)
        }
        let mic = NSMenuItem(title: "Microphone Settings…", action: #selector(openMic), keyEquivalent: "")
        mic.target = self
        menu.addItem(mic)
        let sys = NSMenuItem(title: "System Audio Settings…", action: #selector(openSystemAudio), keyEquivalent: "")
        sys.target = self
        menu.addItem(sys)
        menu.addItem(.separator())
        let quit = NSMenuItem(title: "Quit Earpiece", action: #selector(quit), keyEquivalent: "q")
        quit.target = self
        menu.addItem(quit)
        menu.autoenablesItems = false
        item.menu = menu
        // Like the panel, the icon is excluded from screen sharing unless `--share-panel`.
        if hideFromSharing { item.button?.window?.sharingType = .none }
        set(.idle, "Starting…")
    }

    func set(_ s: State, _ text: String, detail: String? = nil) {
        state = s
        stateItem.title = text
        if let d = detail, !d.isEmpty {
            detailItem.title = d.count > 90 ? String(d.prefix(89)) + "…" : d
            detailItem.toolTip = d
            detailItem.isHidden = false
        } else {
            detailItem.isHidden = true
        }
        let (symbol, label): (String, String) = switch s {
        case .idle: ("waveform.circle", "Earpiece: idle")
        case .listening: ("waveform.circle.fill", "Earpiece: listening")
        case .error: ("exclamationmark.triangle.fill", "Earpiece: needs attention")
        }
        let img = NSImage(systemSymbolName: symbol, accessibilityDescription: label)
        img?.isTemplate = true
        item.button?.image = img
        item.button?.toolTip = text
    }


    @objc private func showPanel(_ sender: NSMenuItem) { onShowPanel?(DisplayMode.allCases[sender.tag]) }
    @objc private func quit() { onQuit() }
    @objc private func openMic() {
        open("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
    }
    @objc private func openSystemAudio() {
        // The "Screen & System Audio Recording" pane; the audio-only list is inside it.
        open("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
    }
    private func open(_ s: String) {
        if let u = URL(string: s) { NSWorkspace.shared.open(u) }
    }
}
