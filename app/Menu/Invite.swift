import Foundation

struct Invite: Encodable, Equatable {
    let title: String
    let participants: [String]
    let context: String
}

struct Appointment: Equatable {
    let key: String
    let start, end: Date
    let invite: Invite
    let link: URL?

    var time: String {
        start.formatted(date: Calendar.current.isDateInToday(start) ? .omitted : .abbreviated, time: .shortened)
    }

    static func upcoming(_ events: [Self], now: Date) -> [Self] {
        var known = Set<String>()
        return events.filter { $0.end > now && $0.end > $0.start && known.insert($0.key).inserted }
            .sorted { $0.start == $1.start ? $0.key < $1.key : $0.start < $1.start }
    }

    // Keep the call available just after its start time. An imminent next
    // meeting takes priority over a longer one that is still on the calendar.
    static func featured(_ events: [Self], now: Date) -> Self? {
        let live = events.last { $0.start <= now && $0.end > now }
        let next = events.first { $0.start > now }
        if let next, next.start.timeIntervalSince(now) <= 5 * 60 { return next }
        return live ?? next
    }

    func shouldRemind(now: Date, minutes: Int) -> Bool {
        let delta = start.timeIntervalSince(now)
        return minutes > 0 && delta > 0 && delta <= Double(minutes * 60)
    }

    // Only a recognized conference URL can be opened, and only by a click.
    static func conference(_ fields: [String]) -> URL? {
        for field in fields {
            for match in field.matches(of: #/https:\/\/[^\s<>"']+/#) {
                let raw = String(match.output).trimmingCharacters(in: CharacterSet(charactersIn: ".,;)]"))
                guard let url = URL(string: raw), let host = url.host?.lowercased(),
                      url.user == nil, url.password == nil, url.port == nil else { continue }
                let path = url.path
                if host == "meet.google.com" && path.wholeMatch(of: #/\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?/#) != nil ||
                    (host == "zoom.us" || host.hasSuffix(".zoom.us")) && (path.hasPrefix("/j/") || path.hasPrefix("/my/")) ||
                    ["teams.microsoft.com", "teams.live.com"].contains(host) &&
                    (path.hasPrefix("/l/meetup-join/") || path.hasPrefix("/meet/")) {
                    return url
                }
            }
        }
        return nil
    }

    static func plain(_ text: String) -> String {
        text.replacing(#/<[^>]*>/#, with: " ")
            .replacing(#/(?i)(?:https?://|www\.)\S+|\S+@\S+/#, with: " ")
            .replacing(#/\s+/#, with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func notes(_ text: String) -> String {
        // Drop meeting boilerplate, dial-in numbers and passcodes before
        // building the request. The link stays in the menu process.
        var lines: [String] = []
        for line in text.replacing(#/(?i)<br\s*\/?>/#, with: "\n").components(separatedBy: .newlines) {
            let value = plain(line)
            if value.hasPrefix("___") || value.lowercased().hasPrefix("join with google meet") { break }
            if value.isEmpty || value.contains(#/(?i)passcode|password|meeting id|dial.in|\bpin\b|senha|código de acesso|\d[\d ().+-]{6,}\d/#) { continue }
            lines.append(value)
        }
        return String(lines.joined(separator: " ").prefix(1200))
    }
}
