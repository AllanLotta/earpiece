import Foundation
import CoreAudio
import AVFoundation

/// "them": system audio through a Core Audio process tap (macOS 14.4+).
/// A mono global tap that excludes this process, inside a private aggregate
/// device clocked by the default output device; an IOProc copies the samples out.
///
/// Rebuilt from scratch (IOProc -> aggregate -> tap) when the default output
/// device changes, when its nominal sample rate or the tap format changes, after
/// wake and on request (silence watchdog). Without the System Audio Recording
/// permission every call still succeeds and the tap delivers zeros, which the
/// coordinator's `them_silent` watchdog reports.
///
/// All mutable state is confined to `q`; the IOProc runs on `ioQueue` and only
/// touches immutable values captured at build time.
final class SystemTap: @unchecked Sendable {
    typealias SampleHandler = @Sendable (_ samples: [Float], _ rate: Double, _ hostTime: Double) -> Void
    typealias StatusHandler = @Sendable (StatusLevel, String, String) -> Void

    private let q = DispatchQueue(label: "earpiece.tap", qos: .userInitiated)
    private let ioQueue = DispatchQueue(label: "earpiece.tap.io", qos: .userInteractive)
    private let onSamples: SampleHandler
    private let onStatus: StatusHandler

    private var wanted = false
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggID = AudioObjectID(kAudioObjectUnknown)
    private var procID: AudioDeviceIOProcID?
    private var outputDevice = AudioObjectID(kAudioObjectUnknown)
    private var outputName = ""
    private var rate: Double = 0
    private var builtAt: Double = 0
    private var rebuildScheduled = false
    private var rebuildReasons: [String] = []
    private var failures = 0

    private var systemListener: AudioObjectPropertyListenerBlock?
    private var deviceListeners: [(AudioObjectID, AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)] = []

    init(onSamples: @escaping SampleHandler, onStatus: @escaping StatusHandler) {
        self.onSamples = onSamples
        self.onStatus = onStatus
    }

    /// Throws if the first build fails; listeners stay installed so a later
    /// device change or wake can still bring the tap up.
    func start() throws {
        try q.sync {
            wanted = true
            installSystemListener()
            try build()
        }
    }

    func stop() {
        q.sync {
            wanted = false
            removeSystemListener()
            teardown()
        }
    }

    func scheduleRebuild(_ reason: String, delay: Double = 0.5) {
        q.async {
            guard self.wanted else { return }
            self.rebuildReasons.append(reason)
            guard !self.rebuildScheduled else { return }
            self.rebuildScheduled = true
            self.q.asyncAfter(deadline: .now() + delay) { self.rebuild() }
        }
    }

    // MARK: on q

    private func rebuild() {
        rebuildScheduled = false
        guard wanted else { return }
        let reasons = rebuildReasons
        rebuildReasons.removeAll()
        let oldRate = rate, oldName = outputName
        teardown()
        do {
            try build()
            failures = 0
            var msg = "System audio tap rebuilt (\(Array(Set(reasons)).sorted().joined(separator: ", ")))"
            if oldName != outputName { msg += "; output \(oldName.isEmpty ? "?" : oldName) -> \(outputName)" }
            if oldRate != rate { msg += String(format: "; %.0f Hz -> %.0f Hz", oldRate, rate) }
            onStatus(.info, "tap_rebuilt", msg)
        } catch {
            failures += 1
            onStatus(.error, "error", "System audio tap rebuild failed: \(error)")
            if failures <= 5 {
                rebuildReasons.append("retry after failure")
                rebuildScheduled = true
                q.asyncAfter(deadline: .now() + 3) { self.rebuild() }
            }
        }
    }

    private func build() throws {
        let out = try SystemTap.defaultOutputDevice()
        let outUID = try SystemTap.stringProperty(out, kAudioDevicePropertyDeviceUID)
        outputDevice = out
        outputName = (try? SystemTap.stringProperty(out, kAudioObjectPropertyName)) ?? outUID

        let me = SystemTap.processObject(pid: getpid())
        let desc = CATapDescription(monoGlobalTapButExcludeProcesses: me == kAudioObjectUnknown ? [] : [me])
        desc.uuid = UUID()
        desc.name = "Earpiece system audio"
        desc.isPrivate = true
        desc.muteBehavior = .unmuted

        var tap = AudioObjectID(kAudioObjectUnknown)
        try check(AudioHardwareCreateProcessTap(desc, &tap), "AudioHardwareCreateProcessTap")
        tapID = tap

        let aggDesc: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Earpiece Tap",
            kAudioAggregateDeviceUIDKey: "io.github.allanlotta.earpiece.tap.\(UUID().uuidString)",
            kAudioAggregateDeviceMainSubDeviceKey: outUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outUID]],
            kAudioAggregateDeviceTapListKey: [[
                kAudioSubTapUIDKey: desc.uuid.uuidString,
                kAudioSubTapDriftCompensationKey: true,
            ]],
        ]
        var agg = AudioObjectID(kAudioObjectUnknown)
        try check(AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &agg), "AudioHardwareCreateAggregateDevice")
        aggID = agg

        let asbd = try SystemTap.tapFormat(tap)
        guard asbd.mFormatID == kAudioFormatLinearPCM,
              asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0,
              asbd.mBitsPerChannel == 32, asbd.mSampleRate > 0 else {
            throw CaptureError("unexpected tap format: \(asbd)")
        }
        let sr = asbd.mSampleRate
        rate = sr
        let onSamples = self.onSamples

        var proc: AudioDeviceIOProcID?
        try check(AudioDeviceCreateIOProcIDWithBlock(&proc, agg, ioQueue) { _, inInputData, inInputTime, _, _ in
            // The tap's stream comes after any input streams of the clock sub-device.
            let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
            guard let buf = list.last, let raw = buf.mData else { return }
            let ch = max(1, Int(buf.mNumberChannels))
            let frames = Int(buf.mDataByteSize) / (MemoryLayout<Float>.size * ch)
            guard frames > 0 else { return }
            let p = raw.assumingMemoryBound(to: Float.self)
            var samples = [Float](repeating: 0, count: frames)
            if ch == 1 {
                samples.withUnsafeMutableBufferPointer { $0.baseAddress!.update(from: p, count: frames) }
            } else {
                let k = 1 / Float(ch)
                for i in 0..<frames {
                    var s: Float = 0
                    for c in 0..<ch { s += p[i * ch + c] }
                    samples[i] = s * k
                }
            }
            let ts = inInputTime.pointee
            let host = ts.mFlags.contains(.hostTimeValid) ? AVAudioTime.seconds(forHostTime: ts.mHostTime) : hostNow()
            onSamples(samples, sr, host)
        }, "AudioDeviceCreateIOProcIDWithBlock")
        procID = proc
        try check(AudioDeviceStart(agg, proc), "AudioDeviceStart")
        builtAt = hostNow()
        installDeviceListeners()
        logErr(String(format: "system audio tap up: output \"%@\", %.0f Hz, %d ch", outputName, sr, asbd.mChannelsPerFrame))
    }

    private func teardown() {
        removeDeviceListeners()
        if aggID != kAudioObjectUnknown {
            if let p = procID {
                AudioDeviceStop(aggID, p)
                AudioDeviceDestroyIOProcID(aggID, p)
            }
            AudioHardwareDestroyAggregateDevice(aggID)
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
        }
        procID = nil
        aggID = AudioObjectID(kAudioObjectUnknown)
        tapID = AudioObjectID(kAudioObjectUnknown)
    }

    // MARK: listeners (on q)

    private func installSystemListener() {
        guard systemListener == nil else { return }
        var addr = SystemTap.address(kAudioHardwarePropertyDefaultOutputDevice)
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            self?.scheduleRebuild("default output device changed")
        }
        if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, q, block) == noErr {
            systemListener = block
        }
    }

    private func removeSystemListener() {
        guard let b = systemListener else { return }
        var addr = SystemTap.address(kAudioHardwarePropertyDefaultOutputDevice)
        AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &addr, q, b)
        systemListener = nil
    }

    private func installDeviceListeners() {
        let watch: [(AudioObjectID, AudioObjectPropertySelector, String)] = [
            (outputDevice, kAudioDevicePropertyNominalSampleRate, "output sample rate changed"),
            (outputDevice, kAudioDevicePropertyDeviceIsAlive, "output device went away"),
            (tapID, kAudioTapPropertyFormat, "tap format changed"),
        ]
        for (obj, sel, reason) in watch where obj != kAudioObjectUnknown {
            var addr = SystemTap.address(sel)
            let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
                guard let self else { return }
                // Our own build fires some of these; ignore the first second.
                if hostNow() - self.builtAt < 1 { return }
                self.scheduleRebuild(reason)
            }
            if AudioObjectAddPropertyListenerBlock(obj, &addr, q, block) == noErr {
                deviceListeners.append((obj, addr, block))
            }
        }
    }

    private func removeDeviceListeners() {
        for (obj, a, block) in deviceListeners {
            var addr = a
            AudioObjectRemovePropertyListenerBlock(obj, &addr, q, block)
        }
        deviceListeners.removeAll()
    }

    // MARK: Core Audio helpers

    private func check(_ status: OSStatus, _ what: String) throws {
        if status != noErr { throw CaptureError("\(what) failed: \(SystemTap.fourCC(status))") }
    }

    static func fourCC(_ s: OSStatus) -> String {
        let u = UInt32(bitPattern: s)
        let bytes = [24, 16, 8, 0].map { UInt8((u >> UInt32($0)) & 0xFF) }
        if bytes.allSatisfy({ $0 >= 32 && $0 < 127 }) { return "'\(String(decoding: bytes, as: UTF8.self))' (\(s))" }
        return "\(s)"
    }

    static func address(_ sel: AudioObjectPropertySelector,
                        scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: sel, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    }

    static func defaultOutputDevice() throws -> AudioObjectID {
        var addr = address(kAudioHardwarePropertyDefaultOutputDevice)
        var dev = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let st = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &dev)
        guard st == noErr, dev != kAudioObjectUnknown else {
            throw CaptureError("no default output device (\(fourCC(st)))")
        }
        return dev
    }

    static func stringProperty(_ obj: AudioObjectID, _ sel: AudioObjectPropertySelector) throws -> String {
        var addr = address(sel)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let st = AudioObjectGetPropertyData(obj, &addr, 0, nil, &size, &value)
        guard st == noErr, let v = value else { throw CaptureError("cannot read property \(fourCC(Int32(bitPattern: sel))) (\(fourCC(st)))") }
        return v.takeRetainedValue() as String
    }

    static func processObject(pid: pid_t) -> AudioObjectID {
        var addr = address(kAudioHardwarePropertyTranslatePIDToProcessObject)
        var p = pid
        var obj = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let st = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr,
                                            UInt32(MemoryLayout<pid_t>.size), &p, &size, &obj)
        return st == noErr ? obj : AudioObjectID(kAudioObjectUnknown)
    }

    static func tapFormat(_ tap: AudioObjectID) throws -> AudioStreamBasicDescription {
        var addr = address(kAudioTapPropertyFormat)
        var asbd = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        let st = AudioObjectGetPropertyData(tap, &addr, 0, nil, &size, &asbd)
        guard st == noErr else { throw CaptureError("cannot read the tap format (\(fourCC(st)))") }
        return asbd
    }
}
