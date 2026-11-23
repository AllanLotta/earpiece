import AppKit
import WebKit

/// Non-activating, always-on-top floating panel with a WKWebView on the
/// server UI. It never activates the app; it becomes key (takes keystrokes)
/// only when the user clicks into an editable element, or when the page asks
/// via `webkit.messageHandlers.earpiece.postMessage("focus")`.
@MainActor
final class PanelController: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    private let panel: FloatingPanel
    private let web: PanelWebView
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

        panel = FloatingPanel(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 640),
            styleMask: [.titled, .closable, .resizable, .utilityWindow, .nonactivatingPanel],
            backing: .buffered, defer: false)
        super.init()

        ucc.add(WeakMessageHandler(self), name: "earpiece")
        ucc.addUserScript(WKUserScript(source: PanelController.focusScript, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        web.navigationDelegate = self

        panel.title = "Earpiece"
        // Dark, borderless-looking title bar in the page's top color.
        panel.titlebarAppearsTransparent = true
        panel.titleVisibility = .hidden
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.backgroundColor = NSColor(srgbRed: 0.102, green: 0.063, blue: 0.212, alpha: 1)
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
        panel.contentView = web
        if !panel.setFrameUsingName(PanelController.autosaveName) {
            if let vf = NSScreen.main?.visibleFrame {
                panel.setFrame(NSRect(x: vf.maxX - 420, y: vf.maxY - 680, width: 400, height: 660), display: false)
            }
        }
        panel.setFrameAutosaveName(PanelController.autosaveName)
        showWaiting()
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
        html,body{margin:0;height:100%;background:radial-gradient(120% 60% at 0% 0%,rgba(140,82,255,.38),transparent 60%),linear-gradient(180deg,#1a1036,#0d0a1d);color:rgba(232,226,255,.6);font:13px -apple-system,system-ui,sans-serif}
        body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;-webkit-user-select:none}
        small{opacity:.7;font-size:11px}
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
