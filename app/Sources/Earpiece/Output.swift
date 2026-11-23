import Foundation
import Network

/// Server -> app commands (JSONL lines on the same TCP connection).
enum Command: Sendable {
    case stop
    case setLocale(String)
    case vocabReload
    case record(String)

    /// Parses one JSONL command line; nil (and a log line) when it is not one.
    static func parse(_ data: Data) -> Command? {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["type"] as? String else {
            logErr("ignoring unparseable server line: \(String(decoding: data, as: UTF8.self).prefix(200))")
            return nil
        }
        switch type {
        case "stop": return .stop
        case "set_locale":
            if let l = obj["locale"] as? String, !l.isEmpty { return .setLocale(l) }
            logErr("set_locale without locale")
        case "vocab_reload": return .vocabReload
        case "record":
            if let b = obj["base"] as? String, !b.isEmpty { return .record(b) }
            logErr("record without base")
        default: logErr("ignoring unknown server command: \(type)")
        }
        return nil
    }
}

/// Where JSONL lines go. `droppable` lines (partials, levels) may be discarded
/// while the server is unreachable; everything else is queued and delivered.
protocol LineSink: AnyObject, Sendable {
    func start()
    func send(_ line: String, droppable: Bool)
    /// Flush what is queued, close, then call `done` (on any queue).
    func close(_ done: @escaping @Sendable () -> Void)
}

// MARK: - stdout

final class StdoutSink: LineSink, @unchecked Sendable {
    // `broken`, `started`, `early` are only touched on `q`.
    private let q = DispatchQueue(label: "earpiece.stdout")
    private let hello: @Sendable () -> String
    private var broken = false
    private var started = false
    private var early: [String] = []

    init(hello: @escaping @Sendable () -> String) { self.hello = hello }

    /// `hello` first, then whatever was sent before (like the TCP queue).
    func start() {
        q.async {
            guard !self.started else { return }
            self.started = true
            self.write(self.hello())
            for l in self.early { self.write(l) }
            self.early = []
        }
    }

    func send(_ line: String, droppable: Bool) {
        q.async {
            guard self.started else { if !droppable { self.early.append(line) }; return }
            self.write(line)
        }
    }

    private func write(_ line: String) {
        guard !broken else { return }
        do {
            try FileHandle.standardOutput.write(contentsOf: Data((line + "\n").utf8))
        } catch {
            // Reader went away (EPIPE). Nothing left to talk to.
            broken = true
            logErr("stdout closed (\(error.localizedDescription)); exiting")
            exit(1)
        }
    }

    func close(_ done: @escaping @Sendable () -> Void) {
        start()
        q.async { done() }
    }
}

// MARK: - TCP

/// JSONL client for 127.0.0.1:4517. Retries every second; gives up after 30 s
/// without a connection (initially or after a drop) and calls `onGiveUp`.
/// Re-sends `hello` on every (re)connection. All mutable state lives on `q`.
final class TCPSink: LineSink, @unchecked Sendable {
    private let q = DispatchQueue(label: "earpiece.tcp")
    private let host: NWEndpoint.Host
    private let port: NWEndpoint.Port
    private let hello: @Sendable () -> String
    private let retryWindow: Double = 30
    private let maxQueued = 20_000

    /// Set once before `start()`.
    var onCommand: (@Sendable (Command) -> Void)?
    var onGiveUp: (@Sendable () -> Void)?
    var onConnection: (@Sendable (Bool) -> Void)?

    private var conn: NWConnection?
    private var ready = false
    private var queued: [String] = []
    private var downSince: Double?
    private var closing = false
    private var closeDone: (@Sendable () -> Void)?
    private var rx = Data()
    private var attempts = 0

    init(host: String, port: UInt16, hello: @escaping @Sendable () -> String) {
        self.host = NWEndpoint.Host(host)
        self.port = NWEndpoint.Port(rawValue: port) ?? 4517
        self.hello = hello
    }

    func start() {
        q.async {
            self.downSince = hostNow()
            self.connect()
        }
    }

    func send(_ line: String, droppable: Bool) {
        q.async {
            if self.ready, let c = self.conn {
                self.write(line, on: c)
            } else if !droppable {
                if self.queued.count >= self.maxQueued { self.queued.removeFirst(self.queued.count / 10) }
                self.queued.append(line)
            }
        }
    }

    func close(_ done: @escaping @Sendable () -> Void) {
        q.async {
            self.closing = true
            self.closeDone = done
            if self.ready, let c = self.conn {
                self.finishClose(c)
            } else if self.queued.isEmpty {
                self.conn?.cancel()
                self.conn = nil
                self.complete()
            }
            // else: still trying to connect; flush on connect or give up after the window.
        }
    }

    // MARK: private (on q)

    private func connect() {
        attempts += 1
        let c = NWConnection(host: host, port: port, using: .tcp)
        conn = c
        c.stateUpdateHandler = { [weak self] state in
            // Runs on `q` (the connection's queue).
            guard let self, self.conn === c else { return }
            switch state {
            case .ready:
                self.ready = true
                self.downSince = nil
                if self.attempts > 1 { logErr("connected to \(self.host):\(self.port) after \(self.attempts) attempt(s)") }
                self.attempts = 0
                self.onConnection?(true)
                self.write(self.hello(), on: c)
                let pending = self.queued
                self.queued.removeAll()
                for l in pending { self.write(l, on: c) }
                self.receive(on: c)
                if self.closing { self.finishClose(c) }
            case .waiting(let e), .failed(let e):
                self.dropped(c, reason: "\(e)")
            default:
                break
            }
        }
        c.start(queue: q)
    }

    private func write(_ line: String, on c: NWConnection) {
        c.send(content: Data((line + "\n").utf8), completion: .contentProcessed { [weak self] err in
            guard let self, let err else { return }
            self.dropped(c, reason: "send: \(err)")
        })
    }

    private func receive(on c: NWConnection) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            guard let self, self.conn === c else { return }
            if let data, !data.isEmpty {
                self.rx.append(data)
                while let nl = self.rx.firstIndex(of: 0x0A) {
                    let lineData = self.rx[self.rx.startIndex..<nl]
                    self.rx.removeSubrange(self.rx.startIndex...nl)
                    self.handleCommand(Data(lineData))
                }
            }
            if isComplete || error != nil {
                self.dropped(c, reason: error.map { "\($0)" } ?? "server closed the connection")
                return
            }
            self.receive(on: c)
        }
    }

    private func handleCommand(_ data: Data) {
        if let c = Command.parse(data) { onCommand?(c) }
    }

    private func dropped(_ c: NWConnection, reason: String) {
        guard conn === c else { return }
        let wasReady = ready
        ready = false
        conn = nil
        rx.removeAll()
        c.stateUpdateHandler = nil
        c.cancel()
        if wasReady {
            logErr("connection lost: \(reason)")
            onConnection?(false)
        }
        if closing && queued.isEmpty && wasReady {
            complete()
            return
        }
        let now = hostNow()
        if downSince == nil { downSince = now }
        if now - (downSince ?? now) >= retryWindow {
            logErr("server \(host):\(port) unreachable for \(Int(retryWindow)) s, giving up (\(reason))")
            onGiveUp?()
            return
        }
        if attempts <= 1 || attempts % 10 == 0 {
            logErr("server \(host):\(port) not reachable (\(reason)); retrying every 1 s")
        }
        q.asyncAfter(deadline: .now() + 1) { [weak self] in
            guard let self, self.conn == nil else { return }
            self.connect()
        }
    }

    private func finishClose(_ c: NWConnection) {
        c.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self] _ in
            c.cancel()
            self?.complete()
        })
    }

    private func complete() {
        let d = closeDone
        closeDone = nil
        d?()
    }
}

/// `--commands-stdin` (tests): server commands as JSONL on stdin, for `--stdout` runs.
enum StdinCommands {
    static func start(_ handler: @escaping @Sendable (Command) -> Void) {
        Thread.detachNewThread {
            while let line = readLine(strippingNewline: true) {
                if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
                if let c = Command.parse(Data(line.utf8)) { handler(c) }
            }
        }
    }
}
