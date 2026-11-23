import Foundation
import AVFoundation
import CoreMedia

/// "me": the default input device through AVAudioEngine. Restarts on engine
/// configuration changes (device switch, sample-rate change) and on wake.
/// If the engine tap delivers nothing within 3 s (reported with some Bluetooth
/// mics on macOS 26) it falls back to AVCaptureSession.
/// Mutable state is confined to `q`; the tap/delegate callbacks only use
/// immutable captures plus the thread-safe `lastCallback`.
final class MicCapture: @unchecked Sendable {
    typealias SampleHandler = @Sendable (_ samples: [Float], _ rate: Double, _ hostTime: Double) -> Void
    typealias StatusHandler = @Sendable (StatusLevel, String, String) -> Void

    private let q = DispatchQueue(label: "earpiece.mic", qos: .userInitiated)
    private let onSamples: SampleHandler
    private let onStatus: StatusHandler
    private let lastCallback = Locked<Double>(0)

    private var wanted = false
    private var engine: AVAudioEngine?
    private var configObserver: NSObjectProtocol?
    private var session: AVCaptureSession?
    private var sessionDelegate: CaptureDelegate?
    private var usingFallback = false
    private var restartScheduled = false
    private var generation = 0

    init(onSamples: @escaping SampleHandler, onStatus: @escaping StatusHandler) {
        self.onSamples = onSamples
        self.onStatus = onStatus
    }

    func start() throws {
        try q.sync {
            wanted = true
            try startEngine()
        }
    }

    func stop() {
        q.sync {
            wanted = false
            teardown()
        }
    }

    func restart(_ reason: String, delay: Double = 0.5) {
        q.async {
            guard self.wanted, !self.restartScheduled else { return }
            self.restartScheduled = true
            self.q.asyncAfter(deadline: .now() + delay) {
                self.restartScheduled = false
                guard self.wanted else { return }
                self.teardown()
                do {
                    if self.usingFallback { try self.startCaptureSession() } else { try self.startEngine() }
                    logErr("mic restarted (\(reason))")
                } catch {
                    self.onStatus(.error, "error", "Microphone restart failed (\(reason)): \(error)")
                }
            }
        }
    }

    // MARK: on q

    private func teardown() {
        generation += 1
        if let o = configObserver { NotificationCenter.default.removeObserver(o) }
        configObserver = nil
        if let e = engine {
            e.inputNode.removeTap(onBus: 0)
            e.stop()
        }
        engine = nil
        session?.stopRunning()
        session = nil
        sessionDelegate = nil
    }

    private func startEngine() throws {
        let e = AVAudioEngine()
        let input = e.inputNode
        let fmt = input.outputFormat(forBus: 0)
        guard fmt.sampleRate > 0, fmt.channelCount > 0 else {
            throw CaptureError("no usable input device (format \(fmt))")
        }
        let rate = fmt.sampleRate
        let onSamples = self.onSamples
        let stamp = self.lastCallback
        input.installTap(onBus: 0, bufferSize: 4800, format: fmt) { buf, when in
            guard let ch = buf.floatChannelData else { return }
            let n = Int(buf.frameLength)
            guard n > 0 else { return }
            // Channel 0 only: averaging multi-channel interfaces can halve or cancel the voice.
            let samples = Array(UnsafeBufferPointer(start: ch[0], count: n))
            let host = when.isHostTimeValid ? AVAudioTime.seconds(forHostTime: when.hostTime) : hostNow()
            stamp.set(hostNow())
            onSamples(samples, rate, host)
        }
        e.prepare()
        try e.start()
        engine = e
        configObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: e, queue: nil
        ) { [weak self] _ in
            self?.restart("input configuration changed")
        }
        logErr(String(format: "mic up (AVAudioEngine): %.0f Hz, %d ch", rate, fmt.channelCount))
        let gen = generation
        let started = hostNow()
        q.asyncAfter(deadline: .now() + 3) { [weak self] in
            guard let self, self.wanted, self.generation == gen, !self.usingFallback else { return }
            if self.lastCallback.value < started {
                self.onStatus(.warn, "mic_fallback", "The microphone engine delivered no audio in 3 s; switching to AVCaptureSession.")
                self.teardown()
                self.usingFallback = true
                do { try self.startCaptureSession() } catch {
                    self.onStatus(.error, "error", "Microphone capture failed: \(error)")
                }
            }
        }
    }

    private func startCaptureSession() throws {
        guard let dev = AVCaptureDevice.default(for: .audio) else { throw CaptureError("no audio input device") }
        let s = AVCaptureSession()
        let input = try AVCaptureDeviceInput(device: dev)
        guard s.canAddInput(input) else { throw CaptureError("cannot add \(dev.localizedName) to a capture session") }
        s.addInput(input)
        let out = AVCaptureAudioDataOutput()
        out.audioSettings = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsNonInterleaved: false,
            AVLinearPCMIsBigEndianKey: false,
            AVNumberOfChannelsKey: 1,
        ]
        let d = CaptureDelegate(onSamples: onSamples, stamp: lastCallback)
        out.setSampleBufferDelegate(d, queue: DispatchQueue(label: "earpiece.mic.capture", qos: .userInitiated))
        guard s.canAddOutput(out) else { throw CaptureError("cannot add an audio output to the capture session") }
        s.addOutput(out)
        s.startRunning()
        session = s
        sessionDelegate = d
        logErr("mic up (AVCaptureSession): \(dev.localizedName)")
    }
}

/// AVCaptureSession fallback delivery. Immutable apart from the Locked stamp.
private final class CaptureDelegate: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate, @unchecked Sendable {
    private let onSamples: MicCapture.SampleHandler
    private let stamp: Locked<Double>

    init(onSamples: @escaping MicCapture.SampleHandler, stamp: Locked<Double>) {
        self.onSamples = onSamples
        self.stamp = stamp
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sb: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let fd = CMSampleBufferGetFormatDescription(sb),
              let asbdP = CMAudioFormatDescriptionGetStreamBasicDescription(fd) else { return }
        let asbd = asbdP.pointee
        guard asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0, asbd.mBitsPerChannel == 32, asbd.mSampleRate > 0 else { return }
        var abl = AudioBufferList()
        var block: CMBlockBuffer?
        let st = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sb, bufferListSizeNeededOut: nil, bufferListOut: &abl,
            bufferListSize: MemoryLayout<AudioBufferList>.size, blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil, flags: 0, blockBufferOut: &block)
        guard st == noErr, let raw = abl.mBuffers.mData else { return }
        let ch = max(1, Int(abl.mBuffers.mNumberChannels))
        let frames = Int(abl.mBuffers.mDataByteSize) / (MemoryLayout<Float>.size * ch)
        guard frames > 0 else { return }
        let p = raw.assumingMemoryBound(to: Float.self)
        var samples = [Float](repeating: 0, count: frames)
        for i in 0..<frames { samples[i] = p[i * ch] }
        let now = hostNow()
        let pts = CMSampleBufferGetPresentationTimeStamp(sb)
        let host = pts.isValid && abs(pts.seconds - now) < 5 ? pts.seconds : now - Double(frames) / asbd.mSampleRate
        stamp.set(now)
        onSamples(samples, asbd.mSampleRate, host)
    }
}
