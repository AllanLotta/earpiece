import Foundation

@main
struct CalendarTests {
    static func main() throws {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        let invite = Invite(title: "Planning", participants: ["Jordan"], context: "Set priorities")
        let meet = Appointment.conference(["Join https://meet.google.com/abc-defg-hij?authuser=1"])
        precondition(meet?.host == "meet.google.com")
        precondition(Appointment.conference(["https://video.zoom.us/j/1234?pwd=example"]) != nil)
        precondition(Appointment.conference(["https://teams.microsoft.com/l/meetup-join/123"]) != nil)
        for invalid in ["https://meet.google.com.example.com/abc-defg-hij", "http://zoom.us/j/1",
                        "https://zoom.us@example.org/j/123", "https://example.org/j/1", "file:///tmp/example"] {
            precondition(Appointment.conference([invalid]) == nil)
        }
        let notes = Appointment.notes("<b>Set priorities</b><br>https://example.org\nPasscode: 123\nname@example.com\nJoin with Google Meet\nextra")
        precondition(notes == "Set priorities")
        func item(_ key: String, _ start: Double, _ end: Double) -> Appointment {
            Appointment(key: key, start: now.addingTimeInterval(start), end: now.addingTimeInterval(end), invite: invite, link: meet)
        }
        let past = item("past", -500, -1)
        let current = item("current", -10, 40)
        let next = item("next", 300, 600)
        let later = item("later", 601, 900)
        let sorted = Appointment.upcoming([next, past, later, current, next], now: now)
        precondition(sorted == [current, next, later])
        precondition(Appointment.featured(sorted, now: now) == next)
        precondition(Appointment.featured([current, later], now: now) == current)
        precondition(Appointment.featured([], now: now) == nil)
        precondition(next.shouldRemind(now: now, minutes: 5))
        precondition(!next.shouldRemind(now: now, minutes: 0))
        precondition(!current.shouldRemind(now: now, minutes: 10))
        precondition(!later.shouldRemind(now: now, minutes: 10))
        let payload = String(decoding: try JSONEncoder().encode(next.invite), as: UTF8.self)
        precondition(!payload.contains("meet.google.com") && payload.contains("Set priorities"))
        print("Calendar selection, conference links, reminders and payload passed")
    }
}
