// Compile with Panel.swift. Runs in its own process, off screen. No capture,
// accounts, production server or audio permissions are involved.
import AppKit
import WebKit

func logErr(_ text: String) { print(text) }

@main @MainActor
struct PanelTests {
    static func main() async throws {
        _ = NSApplication.shared
        let defaults = UserDefaults.standard
        let original = defaults.string(forKey: PanelFinish.key)
        defer { defaults.set(original, forKey: PanelFinish.key) }
        defaults.set("glass", forKey: PanelFinish.key)
        let controller = PanelController(url: URL(filePath: "/dev/null"))
        defer { controller.close() }
        let panel = NSApp.windows.compactMap { $0 as? FloatingPanel }.first!
        let web = panel.contentView!.subviews.compactMap { $0 as? WKWebView }.first!
        let glass = panel.contentView!.subviews.compactMap { $0 as? NSGlassEffectView }.first!
        let chooser = panel.titlebarAccessoryViewControllers.first!.view as! NSPopUpButton
        precondition(!panel.isOpaque && panel.sharingType == .none && glass.style == .clear)
        if NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency {
            precondition(glass.isHidden && !chooser.isEnabled && chooser.titleOfSelectedItem == PanelFinish.focus.label)
        } else {
            for choice in [PanelFinish.transparent, .focus, .glass] {
                chooser.selectItem(withTitle: choice.label)
                precondition(chooser.sendAction(chooser.action!, to: chooser.target))
                precondition(glass.isHidden == (choice != .glass))
                precondition(defaults.string(forKey: PanelFinish.key) == choice.rawValue)
            }
        }
        func read(_ file: String) throws -> String { try String(contentsOfFile: "server/" + file, encoding: .utf8) }
        let actions = try FileManager.default.contentsOfDirectory(atPath: "server/prompts/buttons")
            .filter { $0.hasSuffix(".md") }.map { file in
                var fields: [String: String] = [:]
                for line in try read("prompts/buttons/" + file).components(separatedBy: "\n") {
                    let pair = line.components(separatedBy: ": ")
                    if pair.count == 2 && ["id", "label", "hotkey", "lane"].contains(pair[0]) { fields[pair[0]] = pair[1] }
                }
                return fields
            }.sorted { ($0["hotkey"] ?? "") < ($1["hotkey"] ?? "") }
        let buttons = String(decoding: try JSONSerialization.data(withJSONObject: actions), as: UTF8.self)
        let fixture = """
        const buttons = \(buttons);
        const state = {meeting:{open:true,id:"demo",title:"Design review",elapsedSec:732},
          capture:{connected:true,levels:{me:0.02,them:0.08}},llm:{running:true,fast:"warm"},
          usage:{fiveHour:0.12},auto:"questions",locale:"en-US",locales:["en-US","pt-BR"],buttons,
          cards:[{id:"sample",button:"answer",label:buttons[0].label,auto:true,status:"done",at:730,
            ttftMs:520,question:"Can we share a preview today?",
            text:"Yes, I’ll send the updated prototype after this call so everyone can try it."}]};
        window.fetch = async () => ({ok:true,json:async () => state});
        window.EventSource = class {addEventListener(key,fn) { if(key==="open") setTimeout(fn,0) }};
        """
        let html = try read("public/index.html")
            .replacingOccurrences(of: "<link rel=\"stylesheet\" href=\"/style.css\">", with: "<style>\(try read("public/style.css")) * { animation: none !important; transition: none !important }</style>")
            .replacingOccurrences(of: "<script src=\"/app.js\"></script>", with: "<script>\(fixture)\n\(try read("public/app.js"))</script>")
        web.loadHTMLString(html, baseURL: nil)
        for _ in 0..<100 {
            if !web.isLoading, try await web.evaluateJavaScript("!!document.querySelector('.card .say')") as? Bool == true { break }
            try await Task.sleep(for: .milliseconds(80))
        }
        for width in [400, 280, 340, 1000] {
            panel.setFrame(NSRect(x: 0, y: 0, width: width, height: 660), display: false)
            panel.contentView!.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(500))
            let result = try await web.evaluateJavaScript("""
            [innerWidth,innerHeight,getComputedStyle(document.documentElement).backgroundColor,
             document.querySelectorAll('.buttons button').length,
             [...document.querySelectorAll('.buttons button,.card,.card .icon,#startStop,#locale')].every(e =>
                e.getBoundingClientRect().right <= innerWidth && e.scrollWidth <= e.clientWidth + 1),
             document.querySelector('.say').textContent.length]
            """) as! [Any]
            print("Panel", result, "title bar", chooser.frame)
            precondition(result[0] as? Int == width && result[1] as! Int > 500)
            precondition(result[2] as? String == "rgba(0, 0, 0, 0)")
            precondition(result[3] as? Int == 8 && result[4] as? Bool == true && result[5] as! Int > 0)
            if let dir = ProcessInfo.processInfo.environment["PANEL_SNAPSHOTS"] {
                let image = try await web.takeSnapshot(configuration: nil)
                try NSBitmapImageRep(data: image.tiffRepresentation!)!.representation(using: .png, properties: [:])!
                    .write(to: URL(filePath: dir + "/panel-\(width).png"))
            }
        }
        print("Panel tests passed")
    }
}
