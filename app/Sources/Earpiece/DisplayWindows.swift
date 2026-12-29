import SwiftUI
import AppKit

private final class DisplayHost<Content: View>: NSHostingView<Content> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

// Each surface owns a frame. The same display model survives every switch.
// This controller has no audio, calendar or inference dependencies.
@MainActor
final class DisplayWindows: NSObject {
    let model: MeetingDisplay
    private let present: (NSPanel) -> Void
    private let hiddenFromSharing: Bool
    private var advanced: PanelController?
    private var monitor: Any?
    private var stopped = false
    private var didOpen = false
    private var notchSize = CGSize.zero
    private var smallWidth: CGFloat = 0
    private var largeSize = CGSize.zero
    private var previousExpanded: Bool?
    private var previousToolbar = true
    private var shrink: Task<Void, Never>?
    private(set) var full: FloatingPanel!
    private(set) var compact: FloatingPanel!
    private(set) var island: FloatingPanel?
    private let modeKey = "nativeDisplayMode"

    init(model: MeetingDisplay, hideFromSharing: Bool = true,
         present: @escaping (NSPanel) -> Void = { $0.orderFrontRegardless() }) {
        self.present = present
        self.model = model
        hiddenFromSharing = hideFromSharing
        super.init()
        model.switchMode = { [weak self] in self?.show($0) }
        model.tools = { [weak self] in self?.showTools() }
        model.focus = { [weak self] in self?.visiblePanel?.makeKey() }
        full = makeFull()
        compact = makeCompact()
        if model.allowsIsland { configureIsland() }
        NotificationCenter.default.addObserver(self, selector: #selector(screenChanged),
            name: NSApplication.didChangeScreenParametersNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(updateTheme),
            name: UserDefaults.didChangeNotification, object: nil)
        updateTheme()
    }

    private var visiblePanel: FloatingPanel? {
        if island?.isKeyWindow == true || model.mode == .island { return island }
        return model.mode == .full ? full : compact
    }

    private func window(_ mask: NSWindow.StyleMask, size: CGSize) -> FloatingPanel {
        let panel = FloatingPanel(contentRect: NSRect(origin: .zero, size: size),
                                  styleMask: mask.union(.nonactivatingPanel), backing: .buffered, defer: false)
        panel.isFloatingPanel = true
        panel.isReleasedWhenClosed = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hidesOnDeactivate = false
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        panel.sharingType = hiddenFromSharing ? .none : .readOnly
        panel.acceptsMouseMovedEvents = true
        return panel
    }

    private func makeFull() -> FloatingPanel {
        let panel = window([.titled, .closable, .resizable, .miniaturizable, .fullSizeContentView],
                           size: CGSize(width: 428, height: 628))
        panel.titlebarAppearsTransparent = true
        panel.title = MeetingDisplay.appName
        panel.titleVisibility = .hidden
        panel.minSize = CGSize(width: 322, height: 280)
        let root = NSView(frame: panel.contentView!.bounds)
        panel.contentView = root
        let backdrop = DisplayHost(rootView: FullBackdrop())
        backdrop.sizingOptions = []
        backdrop.safeAreaRegions = []
        backdrop.frame = root.bounds
        backdrop.autoresizingMask = [.width, .height]
        root.addSubview(backdrop)
        let title = NSTextField(labelWithString: MeetingDisplay.appName)
        title.font = .systemFont(ofSize: 15, weight: .semibold)
        title.textColor = .labelColor
        title.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(title)
        let host = DisplayHost(rootView: FullDisplay(model: model))
        host.sizingOptions = []
        host.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(host)
        let guide = panel.contentLayoutGuide as! NSLayoutGuide
        NSLayoutConstraint.activate([
            title.centerXAnchor.constraint(equalTo: root.centerXAnchor),
            title.topAnchor.constraint(equalTo: root.topAnchor, constant: 9),
            host.topAnchor.constraint(equalTo: guide.topAnchor),
            host.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            host.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            host.trailingAnchor.constraint(equalTo: root.trailingAnchor)
        ])
        let menu = DisplayHost(rootView: ModeMenu(model: model).controlSize(.small))
        menu.sizingOptions = []
        menu.safeAreaRegions = []
        menu.frame = NSRect(x: 0, y: 0, width: 46, height: 36)
        let accessory = NSTitlebarAccessoryViewController()
        accessory.layoutAttribute = .right
        let container = NSView(frame: menu.frame)
        container.addSubview(menu)
        accessory.view = container
        panel.addTitlebarAccessoryViewController(accessory)
        if let bounds = NSScreen.main?.visibleFrame {
            let h = min(628, bounds.height - 24)
            panel.setFrame(NSRect(x: bounds.maxX - 448, y: bounds.maxY - h - 12, width: 428, height: h), display: false)
        }
        panel.setFrameAutosaveName("GlassFullPanel")
        return panel
    }

    private func makeCompact() -> FloatingPanel {
        let panel = window([.borderless, .resizable], size: CGSize(width: 620, height: 249))
        panel.isMovableByWindowBackground = true
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.minSize = CGSize(width: 422, height: 220)
        panel.hasShadow = true
        if let bounds = NSScreen.main?.visibleFrame {
            let width = min(640, bounds.width - 32)
            panel.setFrame(NSRect(x: bounds.midX - width / 2, y: bounds.minY + 90,
                                  width: width, height: 249), display: false)
        }
        // Save the expanded height even when the floating toolbar is hidden.
        if panel.setFrameUsingName("GlassCompactPanel"), panel.frame.height < 220 {
            panel.setContentSize(NSSize(width: panel.frame.width, height: 249))
        }
        return panel
    }

    @objc private func updateTheme() {
        switch UserDefaults.standard.string(forKey: "displayTheme") {
        case "dark": full.appearance = NSAppearance(named: .darkAqua)
        case "system": full.appearance = nil
        default: full.appearance = NSAppearance(named: .aqua)
        }
    }

    private var screen: NSScreen? {
        NSScreen.screens.first { $0.safeAreaInsets.top > 0 } ?? NSScreen.main
    }

    @objc private func screenChanged() {
        if model.allowsIsland { configureIsland(); sync() }
    }

    private func configureIsland() {
        guard let screen else { return }
        if let l = screen.auxiliaryTopLeftArea, let r = screen.auxiliaryTopRightArea, screen.safeAreaInsets.top > 0 {
            notchSize = CGSize(width: screen.frame.width - l.width - r.width, height: screen.safeAreaInsets.top)
        } else { notchSize = CGSize(width: 0, height: max(24, NSStatusBar.system.thickness)) }
        smallWidth = notchSize.width + 176
        largeSize = CGSize(width: min(screen.frame.width, max(560, notchSize.width + 310)), height: notchSize.height + 245)
        let panel = island ?? window(.borderless, size: largeSize)
        panel.level = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 3)
        panel.collectionBehavior.insert(.stationary)
        panel.hasShadow = false
        panel.appearance = NSAppearance(named: .darkAqua)
        let host = DisplayHost(rootView: IslandView(model: model, notch: notchSize,
                                                     collapsedWidth: smallWidth, expandedSize: largeSize))
        host.sizingOptions = []
        panel.contentView = host
        island = panel
        previousExpanded = nil
        placeIsland(false)
    }

    private func placeIsland(_ open: Bool) {
        guard let screen else { return }
        let size = open ? largeSize : CGSize(width: smallWidth, height: notchSize.height)
        island?.setFrame(NSRect(x: screen.frame.midX - size.width / 2, y: screen.frame.maxY - size.height,
                                width: size.width, height: size.height), display: true)
    }

    func start() {
        let saved = UserDefaults.standard.string(forKey: modeKey).flatMap(DisplayMode.init(rawValue:)) ?? .full
        show(saved, persist: false)
        observe()
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .leftMouseDown]) { [weak self] event in
            guard let self else { return event }
            return self.handle(event)
        }
        model.startStream()
    }

    func show(_ requested: DisplayMode = .full, persist: Bool = true) {
        let mode: DisplayMode = requested == .island && island == nil ? .full : requested
        if persist { UserDefaults.standard.set(mode.rawValue, forKey: modeKey) }
        model.mode = mode
        model.typing = false
        model.editingNote = false
        if mode != .full { full.makeFirstResponder(nil); full.orderOut(nil) }
        if mode != .compact {
            compact.makeFirstResponder(nil)
            compact.orderOut(nil)
            compact.contentView = nil
        }
        switch mode {
        case .full:
            if full.isMiniaturized { full.deminiaturize(nil) }
            present(full)
        case .compact:
            model.toolbar = true
            model.compactHover = false
            let host = DisplayHost(rootView: CompactDisplay(model: model))
            host.sizingOptions = []
            compact.contentView = host
            present(compact)
        case .island:
            model.reveal(seconds: 12)
        }
        sync()
    }

    private func showTools() {
        guard let base = model.base else { return }
        if advanced == nil { advanced = PanelController(url: base, hideFromSharing: hiddenFromSharing) }
        advanced?.show()
    }

    private func observe() {
        guard !stopped else { return }
        withObservationTracking {
            _ = model.expanded
            _ = model.open
            _ = model.closing
            _ = model.connected
            _ = model.toolbar
        } onChange: { [weak self] in
            Task { @MainActor in self?.sync(); self?.observe() }
        }
    }

    private func sync() {
        guard !stopped else { return }
        if model.open && !didOpen {
            didOpen = true
            if model.mode == .island { model.reveal(seconds: 12) }
        }
        if !model.open && model.connected {
            didOpen = false
            if model.mode != .full { show(.full, persist: false); return }
        }
        if model.mode == .compact && previousToolbar != model.toolbar {
            previousToolbar = model.toolbar
            // Keep the top edge fixed. The hidden toolbar must not intercept clicks.
            let delta: CGFloat = model.toolbar ? 61 : -61
            var f = compact.frame
            f.origin.y -= delta
            f.size.height += delta
            compact.minSize = CGSize(width: 422, height: model.toolbar ? 220 : 159)
            compact.setFrame(f, display: true)
        }
        guard let island else { return }
        if model.open && !model.closing {
            if !island.isVisible { present(island) }
        } else { island.orderOut(nil) }
        let expanded = model.expanded
        guard previousExpanded != expanded else { return }
        previousExpanded = expanded
        shrink?.cancel()
        if expanded { placeIsland(true) }
        else {
            shrink = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(380))
                guard let self, !Task.isCancelled, !self.model.expanded else { return }
                self.placeIsland(false)
            }
        }
    }

    private func handle(_ event: NSEvent) -> NSEvent? {
        guard let window = event.window, window === full || window === compact || window === island else { return event }
        if event.type == .leftMouseDown {
            if window === island && model.islandTab == 2 { window.makeKey() }
            return event
        }
        guard window.isKeyWindow, !model.editingNote else { return event }
        if model.typing {
            if event.keyCode == 36 && !event.modifierFlags.contains(.shift) {
                model.submit(deep: !event.modifierFlags.intersection([.command,.control]).isEmpty)
                return nil
            }
            return event
        }
        guard !(window.firstResponder is NSTextView), event.modifierFlags.intersection([.command,.control,.option]).isEmpty else { return event }
        if event.keyCode == 53 { model.dismiss(); return nil }
        if event.characters == "/" {
            if model.mode == .island { show(.full) }
            model.toolbar = true
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(80))
                model.focusRequest += 1
            }
            return nil
        }
        if let key = event.characters, let action = model.actions.first(where: { $0.key == key && !$0.key.isEmpty }) {
            model.submit(action: action.id)
            return nil
        }
        return event
    }

    func close() {
        stopped = true
        if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
        NotificationCenter.default.removeObserver(self)
        shrink?.cancel()
        model.close()
        advanced?.close()
        full.orderOut(nil)
        if !previousToolbar {
            var frame = compact.frame
            frame.origin.y -= 61
            frame.size.height += 61
            compact.setFrame(frame, display: false)
        }
        compact.saveFrame(usingName: "GlassCompactPanel")
        compact.orderOut(nil)
        island?.orderOut(nil)
    }
}

private struct FullBackdrop: View {
    @Environment(\.colorScheme) private var scheme
    var body: some View {
        DisplayMaterial(shape: RoundedRectangle(cornerRadius: 22), light: scheme == .light)
    }
}
