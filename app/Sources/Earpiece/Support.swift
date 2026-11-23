import Foundation
import AVFoundation
import Synchronization

enum Speaker: String, Sendable, CaseIterable {
    case me, them
}

enum StatusLevel: String, Sendable {
    case info, warn, error
}

/// Host clock in seconds (mach absolute time). Core Audio, AVAudioEngine and
/// AVCaptureSession timestamps all live on this clock.
func hostNow() -> Double {
    AVAudioTime.seconds(forHostTime: mach_absolute_time())
}

/// Human-readable diagnostics go to stderr; JSONL goes to stdout/TCP.
func logErr(_ s: String) {
    try? FileHandle.standardError.write(contentsOf: Data("earpiece: \(s)\n".utf8))
}

/// Tiny ordered JSON object writer, so lines read like the protocol docs
/// (`type` first) and numbers are short.
struct JSONLine {
    private var parts: [String] = []

    init(_ type: String) { add("type", type) }

    mutating func add(_ key: String, _ value: String) {
        parts.append("\"\(key)\":\(JSONLine.quote(value))")
    }
    mutating func add(_ key: String, _ value: Int) {
        parts.append("\"\(key)\":\(value)")
    }
    mutating func add(_ key: String, _ value: Double, decimals: Int) {
        parts.append("\"\(key)\":\(JSONLine.number(value, decimals: decimals))")
    }
    mutating func add(_ key: String, _ value: [String]) {
        parts.append("\"\(key)\":[\(value.map(JSONLine.quote).joined(separator: ","))]")
    }
    /// Array of numbers with a fixed number of decimals (voice embeddings).
    mutating func add(_ key: String, _ value: [Float], decimals: Int) {
        parts.append("\"\(key)\":[\(value.map { JSONLine.number(Double($0), decimals: decimals) }.joined(separator: ","))]")
    }
    /// Already-encoded JSON (arrays of objects, nested arrays). The caller builds it
    /// with `quote` / `number`, so it is valid by construction.
    mutating func addRaw(_ key: String, _ json: String) {
        parts.append("\"\(key)\":\(json)")
    }

    static func number(_ value: Double, decimals: Int) -> String {
        let p = pow(10.0, Double(decimals))
        let v = (value * p).rounded() / p
        let s = v.isFinite ? "\(v)" : "0"
        return s.hasSuffix(".0") ? String(s.dropLast(2)) : s
    }

    var text: String { "{" + parts.joined(separator: ",") + "}" }

    static func quote(_ s: String) -> String {
        var out = "\""
        out.reserveCapacity(s.utf8.count + 2)
        for u in s.unicodeScalars {
            switch u {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if u.value < 0x20 || u.value == 0x2028 || u.value == 0x2029 {
                    out += String(format: "\\u%04x", u.value)
                } else {
                    out.unicodeScalars.append(u)
                }
            }
        }
        return out + "\""
    }
}

/// A lock-protected value that can be shared across threads.
final class Locked<T: Sendable>: Sendable {
    private let m: Mutex<T>
    init(_ v: T) { m = Mutex(v) }
    var value: T { m.withLock { $0 } }
    func set(_ v: T) { m.withLock { $0 = v } }
    func update<R: Sendable>(_ f: (inout T) -> R) -> R { m.withLock { f(&$0) } }
}

extension DispatchQueue {
    /// Run `body` on this serial queue and await its result.
    func run<T: Sendable>(_ body: @escaping @Sendable () -> T) async -> T {
        await withCheckedContinuation { c in
            self.async { c.resume(returning: body()) }
        }
    }
}

struct CaptureError: Error, CustomStringConvertible {
    let description: String
    init(_ d: String) { description = d }
}

/// Resident memory of this process in MB (mach task info), -1 if unavailable.
func currentRssMB() -> Double {
    var info = mach_task_basic_info()
    var count = mach_msg_type_number_t(MemoryLayout<mach_task_basic_info>.size) / 4
    let kr = withUnsafeMutablePointer(to: &info) {
        $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
            task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), $0, &count)
        }
    }
    return kr == KERN_SUCCESS ? Double(info.resident_size) / 1_048_576.0 : -1
}
