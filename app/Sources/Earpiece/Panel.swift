import AppKit
import WebKit

/// Only the backdrop changes. Keeping text and controls at full opacity
/// lets the user read an answer even with a bright window underneath.
enum PanelFinish: String, CaseIterable {
    static let key = "panelFinish"
    case glass, transparent, focus

    var label: String {
        switch self {
        case .glass: "Glass"
        case .transparent: "Clear"
        case .focus: "Focus"
        }
    }

    var opacity: CGFloat {
        switch self {
        case .glass: 0.36
        case .transparent: 0.18
        case .focus: 1
        }
    }
}

/// Non-activating, always-on-top floating panel with a WKWebView on the
/// server UI. It never activates the app; it becomes key (takes keystrokes)
/// only when the user clicks into an editable element, or when the page asks
/// via `webkit.messageHandlers.earpiece.postMessage("focus")`.
@MainActor
final class PanelController: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    private let panel: FloatingPanel
    private let web: PanelWebView
    private let glass = NSGlassEffectView()
    private let shade = NSView()
    private let finishMenu = NSPopUpButton()
    private let url: URL
    private var showingTarget = false
    private var probe: Task<Void, Never>?
    private static let autosaveName = "EarpiecePanel"

    init(url: URL, hideFromSharing: Bool = true) {
        self.url = url
        let config = WKWebViewConfiguration()
        let ucc = WKUserContentController()
        config.userContentController = ucc
        config.websiteDataStore = .default()
        web = PanelWebView(frame: .zero, configuration: config)
        web.isInspectable = true
        web.setValue(false, forKey: "drawsBackground")

        web.underPageBackgroundColor = .clear
        panel = FloatingPanel(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 640),
            styleMask: [.titled, .closable, .resizable, .utilityWindow, .nonactivatingPanel, .fullSizeContentView],
            backing: .buffered, defer: false)
        super.init()

        ucc.add(WeakMessageHandler(self), name: "earpiece")
        ucc.addUserScript(WKUserScript(source: PanelController.focusScript, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        ucc.addUserScript(WKUserScript(source: "document.documentElement.classList.add('native')",
                                       injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        web.navigationDelegate = self

        panel.title = "Earpiece"
        panel.titlebarAppearsTransparent = true
        panel.titleVisibility = .hidden
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        // By default the panel is a private view for the user: it is excluded from screen
        // sharing, recordings and screenshots. `--share-panel` includes it.
        panel.sharingType = hideFromSharing ? .none : .readOnly
        panel.becomesKeyOnlyIfNeeded = true
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.minSize = NSSize(width: 280, height: 220)
        installBackdrop()
        if !panel.setFrameUsingName(PanelController.autosaveName) {
            if let vf = NSScreen.main?.visibleFrame {
                panel.setFrame(NSRect(x: vf.maxX - 420, y: vf.maxY - 680, width: 400, height: 660), display: false)
            }
        }
        panel.setFrameAutosaveName(PanelController.autosaveName)
        showWaiting()
    }

    private func installBackdrop() {
        let root = NSView()
        panel.contentView = root
        glass.style = .clear
        glass.cornerRadius = 16
        shade.wantsLayer = true
        for layer in [glass, shade] {
            layer.frame = root.bounds
            layer.autoresizingMask = [.width, .height]
            root.addSubview(layer)
        }

        // Keep the title bar draggable and the page below the native controls.
        root.addSubview(web)
        web.translatesAutoresizingMaskIntoConstraints = false
        let guide = panel.contentLayoutGuide as! NSLayoutGuide
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: guide.topAnchor),
            web.bottomAnchor.constraint(equalTo: root.bottomAnchor),
            web.leadingAnchor.constraint(equalTo: root.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: root.trailingAnchor)
        ])

        finishMenu.addItems(withTitles: PanelFinish.allCases.map(\.label))
        finishMenu.controlSize = .small
        finishMenu.font = .systemFont(ofSize: NSFont.smallSystemFontSize, weight: .medium)
        finishMenu.toolTip = "Panel and island transparency"
        finishMenu.setAccessibilityLabel(finishMenu.toolTip)
        finishMenu.target = self
        finishMenu.action = #selector(changeFinish)
        finishMenu.sizeToFit()
        let accessory = NSTitlebarAccessoryViewController()
        accessory.layoutAttribute = .right
        accessory.view = finishMenu
        panel.addTitlebarAccessoryViewController(accessory)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(updateBackdrop),
            name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
        updateBackdrop()
    }

    @objc private func changeFinish() {
        guard let finish = PanelFinish.allCases.first(where: { $0.label == finishMenu.titleOfSelectedItem }) else { return }
        UserDefaults.standard.set(finish.rawValue, forKey: PanelFinish.key)
        updateBackdrop()
    }

    @objc private func updateBackdrop() {
        let reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        let saved = PanelFinish(rawValue: UserDefaults.standard.string(forKey: PanelFinish.key) ?? "") ?? .glass
        let finish: PanelFinish = reduced ? .focus : saved
        finishMenu.isEnabled = !reduced
        finishMenu.selectItem(withTitle: finish.label)
        glass.isHidden = finish != .glass
        shade.layer?.backgroundColor = NSColor(srgbRed: 0.055, green: 0.085, blue: 0.13, alpha: finish.opacity).cgColor
    }

    func show() { panel.orderFrontRegardless() }

    func close() {
        probe?.cancel()
        probe = nil
        panel.saveFrame(usingName: PanelController.autosaveName)
        panel.orderOut(nil)
    }

    // MARK: loading

    private func showWaiting() {
        showingTarget = false
        web.loadHTMLString(PanelController.waitingHTML(url.absoluteString), baseURL: nil)
        startProbe()
    }

    private func loadTarget() {
        showingTarget = true
        web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5))
    }

    /// Quietly poll the server every 2 s until it answers, then load it.
    private func startProbe() {
        guard probe == nil else { return }
        let target = url
        probe = Task { [weak self] in
            while !Task.isCancelled {
                if await PanelController.reachable(target) {
                    self?.probe = nil
                    self?.loadTarget()
                    return
                }
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    nonisolated static func reachable(_ url: URL) async -> Bool {
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1.5)
        req.httpMethod = "HEAD"
        do {
            let (_, resp) = try await URLSession.shared.data(for: req)
            return resp is HTTPURLResponse
        } catch {
            return false
        }
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if showingTarget { logErr("panel loaded \(url.absoluteString)") }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if showingTarget { showWaiting() }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if showingTarget && (error as NSError).code != NSURLErrorCancelled { showWaiting() }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if showingTarget { loadTarget() } else { showWaiting() }
    }

    // MARK: focus

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let s = message.body as? String else { return }
        if s == "editable" || s == "focus" { panel.makeKey() }
    }

    private static let focusScript = """
    (function(){
      function editable(e){ return !!e && (e.isContentEditable || (e.closest && e.closest('input,textarea,select,[contenteditable=""],[contenteditable="true"]'))); }
      function post(m){ try { window.webkit.messageHandlers.earpiece.postMessage(m); } catch(_){} }
      document.addEventListener('mousedown', function(ev){ if (editable(ev.target)) post('editable'); }, true);
      document.addEventListener('focusin', function(ev){ if (editable(ev.target)) post('editable'); }, true);
    })();
    """

    private static func waitingHTML(_ url: String) -> String {
        let safe = url.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
        return """
        <!doctype html><html><head><meta charset="utf-8"><style>
        :root{color-scheme:dark}
        html,body{margin:0;height:100%;color:white;text-shadow:0 1px 4px #000;font:13px -apple-system,system-ui,sans-serif}
        body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;-webkit-user-select:none}
        body{background:rgba(9,18,30,.48)}small{opacity:.85;font-size:11px}
        </style></head><body><div>Waiting for server…</div><small>\(safe)</small></body></html>
        """
    }
}

/// Avoids the WKUserContentController -> handler retain cycle.
@MainActor
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: (any WKScriptMessageHandler)?
    init(_ t: any WKScriptMessageHandler) { target = t }
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(ucc, didReceive: message)
    }
}

final class FloatingPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

final class PanelWebView: WKWebView {
    /// Clicks act immediately even though the panel is not key.
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}
