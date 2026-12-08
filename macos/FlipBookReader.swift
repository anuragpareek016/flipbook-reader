import AppKit
import WebKit
import AVFoundation
import Foundation
import UniformTypeIdentifiers
import SwiftUI
import Translation

@available(macOS 15.0, *)
private final class NativeTranslateModel: ObservableObject {
    var isPresented: Bool = false {
        willSet { objectWillChange.send() }
    }
    var text: String = "" {
        willSet { objectWillChange.send() }
    }
}

@available(macOS 15.0, *)
private struct NativeTranslateAnchorView: View {
    @ObservedObject var model: NativeTranslateModel
    var onDismiss: () -> Void

    var body: some View {
        let binding = Binding<Bool>(
            get: { model.isPresented },
            set: { next in
                model.isPresented = next
                if !next {
                    onDismiss()
                }
            }
        )
        Color.clear
            .frame(width: 24, height: 24)
            .translationPresentation(isPresented: binding, text: model.text)
    }
}

@available(macOS 15.0, *)
private final class NativeTranslateBridge {
    private var hostView: NSHostingView<NativeTranslateAnchorView>?
    private var model = NativeTranslateModel()

    func present(text: String, at point: NSPoint, in parent: NSView) {
        dismiss()
        let nextModel = NativeTranslateModel()
        nextModel.text = text
        model = nextModel
        let root = NativeTranslateAnchorView(model: nextModel) { [weak self] in
            DispatchQueue.main.async {
                self?.dismiss()
            }
        }
        let hv = NSHostingView(rootView: root)
        let clampedX = max(12, min(point.x, max(12, parent.bounds.width - 12)))
        let clampedY = max(12, min(point.y, max(12, parent.bounds.height - 12)))
        hv.frame = NSRect(x: clampedX - 12, y: clampedY - 12, width: 24, height: 24)
        parent.addSubview(hv)
        hostView = hv
        DispatchQueue.main.async { [weak nextModel] in
            nextModel?.isPresented = true
        }
    }

    func dismiss() {
        hostView?.removeFromSuperview()
        hostView = nil
    }
}

/// Native AVAudioPlayer pool with sleep/wake recovery so WKWebView process throttling never silences page turns.
final class NativeFlipSoundEngine {
    private let publicDir: URL
    private let audioQueue = DispatchQueue(label: "dev.openfrontierlabs.flipbook.audio", qos: .userInteractive)
    private var voicesByPreset: [String: [AVAudioPlayer]] = [:]
    private var voiceCursors: [String: Int] = [:]
    private var synthWavData: Data?
    private let poolSize = 3

    init(publicDir: URL) {
        self.publicDir = publicDir
        self.synthWavData = Self.makePaperSynthWavData()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleSystemWake),
            name: NSWorkspace.didWakeNotification,
            object: nil
        )
        audioQueue.async { [weak self] in
            self?.warmupAllPresets()
        }
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    @objc private func handleSystemWake(_ note: Notification) {
        audioQueue.async { [weak self] in
            self?.reloadAllPresets()
        }
    }

    func prepare(presetId: String? = nil) {
        audioQueue.async { [weak self] in
            guard let self else { return }
            if let id = presetId {
                _ = self.ensureVoices(for: id)
            } else {
                self.warmupAllPresets()
            }
        }
    }

    func play(presetId: String, volume: Float) {
        let clampedVol = max(0.0, min(1.0, volume))
        audioQueue.async { [weak self] in
            guard let self else { return }
            var pool = self.ensureVoices(for: presetId)
            if pool.isEmpty { return }

            let cursor = self.voiceCursors[presetId] ?? 0
            let chosenIdx = pool.firstIndex(where: { !$0.isPlaying }) ?? (cursor % pool.count)
            self.voiceCursors[presetId] = (chosenIdx + 1) % pool.count

            var player = pool[chosenIdx]
            Self.configureAndStart(player: player, volume: clampedVol)

            // If macOS audio hardware re-routed or suspended this player, rebuild the pool seamlessly and retry.
            if !player.isPlaying {
                pool = self.rebuildVoices(for: presetId)
                if let fresh = pool.first {
                    player = fresh
                    Self.configureAndStart(player: player, volume: clampedVol)
                }
            }
        }
    }

    private static func configureAndStart(player: AVAudioPlayer, volume: Float) {
        if player.isPlaying {
            player.stop()
        }
        player.currentTime = 0
        player.volume = volume
        player.enableRate = true
        player.rate = Float.random(in: 0.98...1.02)
        player.prepareToPlay()
        player.play()
    }

    private func warmupAllPresets() {
        for id in ["uppbeat-book", "small-page", "classic-synth"] {
            _ = ensureVoices(for: id)
        }
    }

    private func reloadAllPresets() {
        for id in ["uppbeat-book", "small-page", "classic-synth"] {
            _ = rebuildVoices(for: id)
        }
    }

    private func ensureVoices(for presetId: String) -> [AVAudioPlayer] {
        if let existing = voicesByPreset[presetId], !existing.isEmpty {
            return existing
        }
        return rebuildVoices(for: presetId)
    }

    private func rebuildVoices(for presetId: String) -> [AVAudioPlayer] {
        var created: [AVAudioPlayer] = []
        for _ in 0..<poolSize {
            if let player = makePlayer(for: presetId) {
                player.enableRate = true
                player.prepareToPlay()
                created.append(player)
            }
        }
        voicesByPreset[presetId] = created
        return created
    }

    private func makePlayer(for presetId: String) -> AVAudioPlayer? {
        if presetId == "classic-synth" {
            guard let data = synthWavData else { return nil }
            return try? AVAudioPlayer(data: data)
        }
        let filename = presetId == "small-page" ? "flipsound.mp3" : "flipsound-uppbeat.mp3"
        let url = publicDir.appendingPathComponent(filename)
        guard FileManager.default.fileExists(atPath: url.path) else {
            return synthWavData.flatMap { try? AVAudioPlayer(data: $0) }
        }
        return try? AVAudioPlayer(contentsOf: url)
    }

    private static func makePaperSynthWavData() -> Data? {
        let sampleRate = 44100.0
        let dur = 0.78
        let len = Int(sampleRate * dur)
        var samples = [Int16](repeating: 0, count: len)

        var seed: UInt64 = 0x9E3779B97F4A7C15
        var pink = 0.0
        var lp1 = 0.0
        var bp1 = 0.0
        var lp2 = 0.0
        var bp2 = 0.0

        for i in 0..<len {
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            let u = Double((seed >> 11) & 0x1FFFFF) / Double(0x1FFFFF)
            let w = u * 2.0 - 1.0
            pink = (pink + 0.15 * w) / 1.15
            let raw = w * 0.65 + pink * 0.85

            let t = Double(i) / sampleRate
            var env = 0.0
            if t < 0.24 {
                env = 0.03 + 0.08 * (t / 0.24)
            } else if t < 0.31 {
                let dt = (t - 0.275) / 0.016
                env = 0.06 + 0.42 * exp(-dt * dt)
            } else if t < 0.54 {
                let p = (t - 0.31) / 0.23
                env = 0.20 * sin(Double.pi * p) + 0.03
            } else if t < 0.78 {
                let dt = (t - 0.66) / 0.045
                let tailFade = max(0.0, 1.0 - (t - 0.54) / 0.24)
                env = (0.09 * exp(-dt * dt) + 0.025) * tailFade
            }

            let fc1 = t < 0.33 ? 5400.0 - 1800.0 * (t / 0.33) : max(2200.0, 4800.0 - 2400.0 * ((t - 0.33) / 0.40))
            let f1 = 2.0 * sin((Double.pi * min(fc1, sampleRate * 0.42)) / sampleRate)
            let hp1 = raw - lp1 - 0.62 * bp1
            bp1 += f1 * hp1
            lp1 += f1 * bp1

            let f2 = 2.0 * sin((Double.pi * min(6800.0, sampleRate * 0.42)) / sampleRate)
            let hp2 = raw - lp2 - 0.8 * bp2
            bp2 += f2 * hp2
            lp2 += f2 * bp2

            let val = max(-0.95, min(0.95, (bp1 * 0.85 + bp2 * 0.35) * env))
            samples[i] = Int16(val * 32767.0)
        }

        let dataSize = UInt32(len * 2)
        let riffSize = UInt32(36) + dataSize
        var data = Data()
        data.append(contentsOf: "RIFF".utf8)
        withUnsafeBytes(of: riffSize.littleEndian) { data.append(contentsOf: $0) }
        data.append(contentsOf: "WAVEfmt ".utf8)
        withUnsafeBytes(of: UInt32(16).littleEndian) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt16(1).littleEndian) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt16(1).littleEndian) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt32(44100).littleEndian) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt32(88200).littleEndian) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt16(2).littleEndian) { data.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt16(16).littleEndian) { data.append(contentsOf: $0) }
        data.append(contentsOf: "data".utf8)
        withUnsafeBytes(of: dataSize.littleEndian) { data.append(contentsOf: $0) }
        samples.withUnsafeBytes { data.append(contentsOf: $0) }
        return data
    }
}

/// Native AVAudioPlayer ambient soundscape engine playing macOS ComfortSounds natively with seamless looping.
final class NativeAmbientSoundEngine {
    private let comfortDir = URL(fileURLWithPath: "/System/Library/PrivateFrameworks/HearingUtilities.framework/Resources", isDirectory: true)
    private let allowedPresets: Set<String> = [
        "Rain", "RainOnRoof", "Stream", "Ocean", "Fire", "Night", "QuietNight",
        "Steam", "BrownNoise", "PinkNoise", "WhiteNoise", "Train", "Airplane",
        "Boat", "Bus", "Babble"
    ]
    private let audioQueue = DispatchQueue(label: "dev.openfrontierlabs.flipbook.ambient", qos: .userInitiated)
    private var currentPreset: String = "off"
    private var targetVolume: Float = 0.0
    private var player: AVAudioPlayer?

    init() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleSystemWake),
            name: NSWorkspace.didWakeNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        player?.stop()
    }

    @objc private func handleSystemWake(_ note: Notification) {
        audioQueue.async { [weak self] in
            guard let self, self.currentPreset != "off", let p = self.player else { return }
            if !p.isPlaying {
                p.prepareToPlay()
                p.play()
                p.volume = self.linearGain(self.targetVolume)
            }
        }
    }

    private func linearGain(_ volPercent: Float) -> Float {
        let clamped = max(0.0, min(100.0, volPercent))
        if clamped <= 0 { return 0 }
        return pow(clamped / 100.0, 1.35) * 0.88
    }

    func setAmbient(preset: String, volume: Float) {
        let norm = allowedPresets.contains(preset) ? preset : "off"
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.targetVolume = max(0.0, min(100.0, volume))
            let gain = self.linearGain(self.targetVolume)

            if norm == "off" {
                self.currentPreset = "off"
                if let existing = self.player {
                    existing.setVolume(0, fadeDuration: 0.14)
                    DispatchQueue.global().asyncAfter(deadline: .now() + 0.16) { [weak self] in
                        self?.audioQueue.async {
                            guard let self, self.currentPreset == "off" else { return }
                            self.player?.stop()
                            self.player = nil
                        }
                    }
                }
                return
            }

            if self.currentPreset == norm, let existing = self.player {
                if !existing.isPlaying {
                    existing.prepareToPlay()
                    existing.play()
                }
                existing.setVolume(gain, fadeDuration: 0.08)
                return
            }

            self.currentPreset = norm
            self.player?.stop()
            self.player = nil

            let url = self.comfortDir.appendingPathComponent("\(norm).m4a")
            guard FileManager.default.fileExists(atPath: url.path),
                  let nextPlayer = try? AVAudioPlayer(contentsOf: url) else {
                return
            }
            nextPlayer.numberOfLoops = -1
            nextPlayer.volume = 0
            nextPlayer.prepareToPlay()
            if nextPlayer.play() {
                nextPlayer.setVolume(gain, fadeDuration: 0.18)
                self.player = nextPlayer
            }
        }
    }

    func setVolume(_ volume: Float) {
        audioQueue.async { [weak self] in
            guard let self else { return }
            self.targetVolume = max(0.0, min(100.0, volume))
            guard self.currentPreset != "off", let p = self.player else { return }
            p.setVolume(self.linearGain(self.targetVolume), fadeDuration: 0.06)
        }
    }
}

/// Subclassed WKWebView forwarding macOS trackpad two-finger double-tap (Smart Zoom) cleanly into FlipBook JS
/// and intercepting Finder PDF drops natively so books stream via the backend and persist in library.json.
final class FlipBookWebView: WKWebView {
    var onDropPdfURLs: (([URL]) -> Void)?
    private var magnifyLockUntil: TimeInterval = 0
    private var isNativeMagnifying = false

    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        registerForDraggedTypes([.fileURL])
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        registerForDraggedTypes([.fileURL])
    }

    override func magnify(with event: NSEvent) {
        let now = ProcessInfo.processInfo.systemUptime
        let phaseStr: String
        switch event.phase {
        case .began, .mayBegin:
            phaseStr = "began"
            isNativeMagnifying = true
            magnifyLockUntil = max(magnifyLockUntil, now + 0.55)
        case .changed:
            phaseStr = "changed"
            isNativeMagnifying = true
            magnifyLockUntil = max(magnifyLockUntil, now + 0.45)
        case .ended:
            phaseStr = "ended"
            isNativeMagnifying = false
            magnifyLockUntil = max(magnifyLockUntil, now + 0.14)
        case .cancelled:
            phaseStr = "cancelled"
            isNativeMagnifying = false
            magnifyLockUntil = max(magnifyLockUntil, now + 0.14)
        default:
            phaseStr = "changed"
            isNativeMagnifying = false
            magnifyLockUntil = max(magnifyLockUntil, now + 0.14)
        }

        let loc = convert(event.locationInWindow, from: nil)
        let y = isFlipped ? loc.y : (bounds.height - loc.y)
        let js = "window.__flipbookHandleNativePinch && window.__flipbookHandleNativePinch('\(phaseStr)', \(Double(event.magnification)), \(Double(loc.x)), \(Double(y)));"
        evaluateJavaScript(js, completionHandler: nil)
    }

    override func scrollWheel(with event: NSEvent) {
        let now = ProcessInfo.processInfo.systemUptime
        if isNativeMagnifying && now >= magnifyLockUntil {
            isNativeMagnifying = false
        }
        if (isNativeMagnifying || now < magnifyLockUntil) &&
           !event.modifierFlags.contains(.control) {
            return
        }
        super.scrollWheel(with: event)
    }

    override func smartMagnify(with event: NSEvent) {
        let loc = convert(event.locationInWindow, from: nil)
        let y = isFlipped ? loc.y : (bounds.height - loc.y)
        let js = "window.__flipbookHandleTwoFingerZoom && window.__flipbookHandleTwoFingerZoom(\(Double(loc.x)), \(Double(y)));"
        evaluateJavaScript(js, completionHandler: nil)
    }

    private func extractDroppedPdfURLs(from sender: NSDraggingInfo) -> [URL] {
        guard let urls = sender.draggingPasteboard.readObjects(
            forClasses: [NSURL.self],
            options: [.urlReadingFileURLsOnly: true]
        ) as? [URL] else {
            return []
        }
        return urls.compactMap { url in
            guard url.isFileURL else { return nil }
            let resolved = url.resolvingSymlinksInPath()
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: resolved.path, isDirectory: &isDir),
                  !isDir.boolValue,
                  resolved.pathExtension.lowercased() == "pdf" else {
                return nil
            }
            return resolved
        }
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        if !extractDroppedPdfURLs(from: sender).isEmpty {
            return .copy
        }
        if sender.draggingPasteboard.types?.contains(.fileURL) == true {
            return []
        }
        return super.draggingEntered(sender)
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        if !extractDroppedPdfURLs(from: sender).isEmpty {
            return .copy
        }
        if sender.draggingPasteboard.types?.contains(.fileURL) == true {
            return []
        }
        return super.draggingUpdated(sender)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let pdfs = extractDroppedPdfURLs(from: sender)
        if !pdfs.isEmpty {
            onDropPdfURLs?(pdfs)
            return true
        }
        if sender.draggingPasteboard.types?.contains(.fileURL) == true {
            return false
        }
        return super.performDragOperation(sender)
    }
}

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(target: WKScriptMessageHandler) {
        self.target = target
        super.init()
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

final class FlipBookWindowController: NSObject, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    unowned let owner: FlipBookAppDelegate
    let window: NSWindow
    let webView: FlipBookWebView
    var isWebLoaded = false
    var currentBookId: String?
    var currentRequestedUrl: String?
    private var recentCrashTimestamps: [TimeInterval] = []
    private var translateBridgeObj: AnyObject?
    private var didDetachHandler = false

    init(owner: FlipBookAppDelegate, frame: NSRect, autosaveName: NSWindow.FrameAutosaveName? = nil) {
        self.owner = owner

        self.window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        self.window.isReleasedWhenClosed = false
        self.window.title = "FlipBook Reader"
        self.window.titleVisibility = .hidden
        self.window.titlebarAppearsTransparent = true
        self.window.appearance = NSAppearance(named: .darkAqua)
        self.window.backgroundColor = NSColor(calibratedRed: 76/255.0, green: 76/255.0, blue: 76/255.0, alpha: 1.0)
        self.window.minSize = NSSize(width: 680, height: 480)
        self.window.collectionBehavior = [.fullScreenPrimary]
        if let autosaveName {
            self.window.setFrameAutosaveName(autosaveName)
        }

        let config = WKWebViewConfiguration()
        let contentController = WKUserContentController()
        config.userContentController = contentController
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")

        self.webView = FlipBookWebView(frame: frame, configuration: config)
        self.webView.setValue(false, forKey: "drawsBackground")
        self.webView.allowsBackForwardNavigationGestures = false

        super.init()

        contentController.add(WeakScriptMessageHandler(target: self), name: "flipbook")
        self.webView.navigationDelegate = self
        self.webView.uiDelegate = self
        self.webView.onDropPdfURLs = { [weak self] urls in
            guard let self else { return }
            self.owner.handleDroppedPdfURLs(urls, targetWindow: self)
        }

        self.window.contentView = self.webView
        self.window.delegate = self
    }

    deinit {
        detachScriptHandler()
    }

    func detachScriptHandler() {
        guard !didDetachHandler else { return }
        didDetachHandler = true
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "flipbook")
    }

    func updateUrlTracking(_ urlStr: String) {
        currentRequestedUrl = urlStr
        if let comps = URLComponents(string: urlStr),
           let bookItem = comps.queryItems?.first(where: { $0.name == "book" }),
           let val = bookItem.value, !val.isEmpty {
            currentBookId = val
        } else if let comps = URLComponents(string: urlStr),
                  comps.queryItems?.contains(where: { $0.name == "library" && $0.value == "1" }) == true {
            currentBookId = nil
        }
    }

    func loadUrl(_ urlStr: String) {
        guard let url = URL(string: urlStr) else { return }
        updateUrlTracking(urlStr)
        webView.load(URLRequest(url: url))
    }

    func reloadForServerPort(_ port: Int) {
        guard port > 0 else { return }
        isWebLoaded = false
        if let id = currentBookId, !id.isEmpty,
           let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            loadUrl("http://127.0.0.1:\(port)/?book=\(encoded)")
        } else if let prev = currentRequestedUrl,
                  var comps = URLComponents(string: prev) {
            comps.port = port
            if let rebuilt = comps.url?.absoluteString {
                loadUrl(rebuilt)
                return
            }
            loadUrl("http://127.0.0.1:\(port)/")
        } else {
            loadUrl("http://127.0.0.1:\(port)/")
        }
    }

    func syncWindowChromeState(isFullScreen: Bool? = nil) {
        guard isWebLoaded else { return }
        let full = isFullScreen ?? window.styleMask.contains(.fullScreen)
        webView.evaluateJavaScript(
            "document.documentElement.classList.add('mac-native-window'); document.documentElement.classList.toggle('mac-fullscreen', \(full ? "true" : "false"));",
            completionHandler: nil
        )
    }

    func flushStateAsync(completion: @escaping () -> Void) {
        guard isWebLoaded else {
            completion()
            return
        }
        var done = false
        let finish: () -> Void = {
            DispatchQueue.main.async {
                guard !done else { return }
                done = true
                completion()
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) {
            finish()
        }
        webView.callAsyncJavaScript(
            "return await (window.__flipbookFlushOnQuit ? window.__flipbookFlushOnQuit() : false);",
            arguments: [:],
            in: nil,
            in: .page
        ) { _ in
            finish()
        }
    }

    func presentAlertSheet(title: String, message: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        if window.attachedSheet == nil {
            alert.beginSheetModal(for: window, completionHandler: nil)
        } else {
            alert.runModal()
        }
    }

    func resolveNativeJsCallback(_ callbackId: String?, ok: Bool) {
        guard let id = callbackId, !id.isEmpty else { return }
        let safeId = id
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "'", with: "\\'")
        DispatchQueue.main.async { [weak self] in
            self?.webView.evaluateJavaScript(
                "window.__flipbookResolveNative && window.__flipbookResolveNative('\(safeId)', \(ok ? "true" : "false"));",
                completionHandler: nil
            )
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isWebLoaded = true
        if let urlStr = webView.url?.absoluteString,
           let url = webView.url,
           owner.isLocalServerURL(url) {
            updateUrlTracking(urlStr)
        }
        syncWindowChromeState()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        presentAlertSheet(title: "Navigation Error", message: error.localizedDescription)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        presentAlertSheet(title: "Failed to Load Reader", message: error.localizedDescription)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        isWebLoaded = false
        let port = owner.currentServerPort
        guard port > 0 else { return }

        let now = ProcessInfo.processInfo.systemUptime
        recentCrashTimestamps = recentCrashTimestamps.filter { (now - $0) < 15.0 }
        recentCrashTimestamps.append(now)

        let targetUrl: String
        if let activeUrl = webView.url, owner.isLocalServerURL(activeUrl) {
            targetUrl = activeUrl.absoluteString
        } else if let prev = currentRequestedUrl {
            targetUrl = prev
        } else {
            targetUrl = "http://127.0.0.1:\(port)/"
        }

        if recentCrashTimestamps.count >= 3 {
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "Page Renderer Restarted Repeatedly"
            alert.informativeText = "This PDF may be too complex for the current renderer memory budget. Would you like to return to the Library or retry loading?"
            alert.addButton(withTitle: "Open Library")
            alert.addButton(withTitle: "Reload Page")
            alert.addButton(withTitle: "Cancel")
            let handleChoice: (NSApplication.ModalResponse) -> Void = { [weak self] resp in
                guard let self else { return }
                self.recentCrashTimestamps.removeAll()
                if resp == .alertFirstButtonReturn {
                    self.loadUrl("http://127.0.0.1:\(port)/?library=1")
                } else if resp == .alertSecondButtonReturn {
                    self.loadUrl(targetUrl)
                }
            }
            if window.attachedSheet == nil {
                alert.beginSheetModal(for: window, completionHandler: handleChoice)
            } else {
                handleChoice(alert.runModal())
            }
            return
        }

        loadUrl(targetUrl)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        if owner.isLocalServerURL(url) {
            decisionHandler(.allow)
            return
        }
        let scheme = url.scheme?.lowercased() ?? ""
        if !isMainFrame && (scheme == "about" || scheme == "blob" || scheme == "data") {
            decisionHandler(.allow)
            return
        }
        if url.isFileURL {
            let resolved = url.resolvingSymlinksInPath()
            if resolved.pathExtension.lowercased() == "pdf" {
                owner.openLocalPdfPath(resolved.path, targetWindow: self)
            }
            decisionHandler(.cancel)
            return
        }
        if scheme == "http" || scheme == "https" || scheme == "mailto" {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.title = "Open PDF Book"
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.allowedContentTypes = [.pdf]

        let handleResponse: (NSApplication.ModalResponse) -> Void = { resp in
            completionHandler(resp == .OK ? panel.urls : nil)
        }
        if window.attachedSheet == nil {
            panel.beginSheetModal(for: window, completionHandler: handleResponse)
        } else {
            handleResponse(panel.runModal())
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "FlipBook Reader"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        if window.attachedSheet == nil {
            alert.beginSheetModal(for: window) { _ in completionHandler() }
        } else {
            alert.runModal()
            completionHandler()
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "FlipBook Reader"
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        if window.attachedSheet == nil {
            alert.beginSheetModal(for: window) { resp in
                completionHandler(resp == .alertFirstButtonReturn)
            }
        } else {
            completionHandler(alert.runModal() == .alertFirstButtonReturn)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = NSAlert()
        alert.messageText = "FlipBook Reader"
        alert.informativeText = prompt
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        let finish: (NSApplication.ModalResponse) -> Void = { resp in
            completionHandler(resp == .alertFirstButtonReturn ? input.stringValue : nil)
        }
        if window.attachedSheet == nil {
            alert.beginSheetModal(for: window, completionHandler: finish)
        } else {
            finish(alert.runModal())
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if owner.isLocalServerURL(url) {
                webView.load(navigationAction.request)
            } else {
                let scheme = url.scheme?.lowercased() ?? ""
                if scheme == "http" || scheme == "https" || scheme == "mailto" {
                    NSWorkspace.shared.open(url)
                }
            }
        }
        return nil
    }

    // MARK: - NSWindowDelegate

    func windowDidBecomeKey(_ notification: Notification) {
        owner.windowControllerDidBecomeKey(self)
    }

    func windowWillEnterFullScreen(_ notification: Notification) {
        syncWindowChromeState(isFullScreen: true)
    }

    func windowDidEnterFullScreen(_ notification: Notification) {
        syncWindowChromeState(isFullScreen: true)
    }

    func windowWillExitFullScreen(_ notification: Notification) {
        syncWindowChromeState(isFullScreen: false)
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        syncWindowChromeState(isFullScreen: false)
    }

    func windowWillClose(_ notification: Notification) {
        owner.windowControllerWillClose(self)
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let dict = message.body as? [String: Any],
              let action = dict["action"] as? String else { return }
        let callbackId = dict["callbackId"] as? String
        if action == "pickFile" {
            let relinkFromId = dict["relinkFromId"] as? String
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.owner.openFileDialog(relinkFromId: relinkFromId, in: self)
            }
        } else if action == "toggleFullscreen" {
            DispatchQueue.main.async { [weak self] in
                self?.window.toggleFullScreen(nil)
            }
        } else if action == "playSound" {
            let preset = (dict["preset"] as? String) ?? "uppbeat-book"
            let volume = (dict["volume"] as? NSNumber)?.floatValue ?? 0.84
            owner.soundEngine?.play(presetId: preset, volume: volume)
        } else if action == "prepareSound" {
            let preset = dict["preset"] as? String
            owner.soundEngine?.prepare(presetId: preset)
        } else if action == "setAmbient" {
            let preset = (dict["preset"] as? String) ?? "off"
            let volume = (dict["volume"] as? NSNumber)?.floatValue ?? 30.0
            owner.ambientEngine?.setAmbient(preset: preset, volume: volume)
        } else if action == "setAmbientVolume" {
            let volume = (dict["volume"] as? NSNumber)?.floatValue ?? 30.0
            owner.ambientEngine?.setVolume(volume)
        } else if action == "copyPng" {
            let raw = (dict["dataUrl"] as? String) ?? ""
            let b64 = raw.components(separatedBy: ",").last ?? raw
            guard let pngData = Data(base64Encoded: b64) else {
                resolveNativeJsCallback(callbackId, ok: false)
                return
            }
            DispatchQueue.main.async { [weak self] in
                let pb = NSPasteboard.general
                pb.clearContents()
                var ok = pb.setData(pngData, forType: .png)
                if !ok, let img = NSImage(data: pngData) {
                    ok = pb.writeObjects([img])
                }
                self?.resolveNativeJsCallback(callbackId, ok: ok)
            }
        } else if action == "copyText" {
            let text = (dict["text"] as? String) ?? ""
            DispatchQueue.main.async { [weak self] in
                let pb = NSPasteboard.general
                pb.clearContents()
                let ok = pb.setString(text, forType: .string)
                self?.resolveNativeJsCallback(callbackId, ok: ok)
            }
        } else if action == "lookUp" {
            let text = ((dict["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return }
            let x = (dict["x"] as? NSNumber)?.doubleValue ?? Double(webView.bounds.midX)
            let y = (dict["y"] as? NSNumber)?.doubleValue ?? Double(webView.bounds.midY)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                let clipped = String(text.prefix(120))
                let pt = NSPoint(
                    x: max(12, min(CGFloat(x), max(12, self.webView.bounds.width - 12))),
                    y: max(12, min(CGFloat(y), max(12, self.webView.bounds.height - 12)))
                )
                self.webView.showDefinition(for: NSAttributedString(string: clipped), at: pt)
            }
        } else if action == "translate" {
            let text = ((dict["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return }
            let x = (dict["x"] as? NSNumber)?.doubleValue ?? Double(webView.bounds.midX)
            let y = (dict["y"] as? NSNumber)?.doubleValue ?? Double(webView.bounds.midY)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                let clipped = String(text.prefix(1500))
                if #available(macOS 15.0, *) {
                    let bridge: NativeTranslateBridge
                    if let existing = self.translateBridgeObj as? NativeTranslateBridge {
                        bridge = existing
                    } else {
                        bridge = NativeTranslateBridge()
                        self.translateBridgeObj = bridge
                    }
                    bridge.present(text: clipped, at: NSPoint(x: x, y: y), in: self.webView)
                } else {
                    var comps = URLComponents(string: "https://translate.google.com/")!
                    comps.queryItems = [
                        URLQueryItem(name: "sl", value: "auto"),
                        URLQueryItem(name: "tl", value: "en"),
                        URLQueryItem(name: "text", value: clipped),
                    ]
                    if let url = comps.url {
                        NSWorkspace.shared.open(url)
                    }
                }
            }
        } else if action == "saveFile" {
            let filename = (dict["filename"] as? String) ?? "export.bin"
            let ext = (dict["ext"] as? String) ?? ""
            var fileData: Data?
            if let b64 = dict["dataBase64"] as? String {
                let clean = b64.components(separatedBy: ",").last ?? b64
                fileData = Data(base64Encoded: clean)
            } else if let txt = dict["text"] as? String {
                fileData = txt.data(using: .utf8)
            }
            guard let dataToWrite = fileData else {
                resolveNativeJsCallback(callbackId, ok: false)
                return
            }
            DispatchQueue.main.async { [weak self] in
                self?.saveFileWithPanel(filename: filename, data: dataToWrite, ext: ext, callbackId: callbackId)
            }
        }
    }

    private func saveFileWithPanel(filename: String, data: Data, ext: String, callbackId: String?) {
        let panel = NSSavePanel()
        panel.title = ext == "png" ? "Save Snip PNG" : "Save File"
        panel.nameFieldStringValue = filename.replacingOccurrences(of: "/", with: "-")
        panel.canCreateDirectories = true
        if !ext.isEmpty, let ut = UTType(filenameExtension: ext) {
            panel.allowedContentTypes = [ut]
        }
        let handleResponse: (NSApplication.ModalResponse) -> Void = { [weak self] resp in
            guard resp == .OK, let dest = panel.url else {
                self?.resolveNativeJsCallback(callbackId, ok: false)
                return
            }
            do {
                try data.write(to: dest, options: .atomic)
                self?.resolveNativeJsCallback(callbackId, ok: true)
            } catch {
                self?.resolveNativeJsCallback(callbackId, ok: false)
            }
        }
        if window.attachedSheet == nil {
            panel.beginSheetModal(for: window, completionHandler: handleResponse)
        } else {
            handleResponse(panel.runModal())
        }
    }
}

final class FlipBookAppDelegate: NSObject, NSApplicationDelegate {
    private var windowControllers: [FlipBookWindowController] = []
    private weak var activeWindowController: FlipBookWindowController?
    private var closingFlushControllers: [FlipBookWindowController] = []
    private var serverProcess: Process?
    private var serverStdinWriteHandle: FileHandle?
    private var serverOutputHandle: FileHandle?
    private let serverPipeQueue = DispatchQueue(label: "dev.openfrontierlabs.flipbook.serverpipe")
    private var serverPort: Int = 0
    private var pendingFilePaths: [String] = []
    private var isTerminating = false
    private var hasCompletedQuitFlush = false
    private var didReportServerReady = false
    private var hasStartedServerOnce = false
    private var didShowStartupError = false
    private var isShowingServerDisconnectAlert = false
    private var serverRestartTimestamps: [TimeInterval] = []
    private var isRestartScheduled = false
    private var appActivity: NSObjectProtocol?
    private(set) var soundEngine: NativeFlipSoundEngine?
    private(set) var ambientEngine: NativeAmbientSoundEngine?

    private let devRoot: String = FlipBookAppDelegate.resolveDeveloperRoot()

    var currentServerPort: Int { serverPort }

    private static func resolveDeveloperRoot() -> String {
        let fm = FileManager.default
        if let envRoot = ProcessInfo.processInfo.environment["DEVELOPER_ROOT"], !envRoot.isEmpty {
            let candidate = URL(fileURLWithPath: envRoot, isDirectory: true).standardizedFileURL.path
            if fm.fileExists(atPath: "\(candidate)/opt/flipbook-reader/server.mjs") {
                return candidate
            }
        }
        // When launched via Finder/LaunchServices, derive root from <DEV_ROOT>/apps/FlipBook Reader.app
        let bundleParent = Bundle.main.bundleURL
            .resolvingSymlinksInPath()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .standardizedFileURL.path
        if fm.fileExists(atPath: "\(bundleParent)/opt/flipbook-reader/server.mjs") {
            return bundleParent
        }
        return "/Users/openfrontierlabs/Developer"
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Keep timers & audio responsive even after idle reading intervals (prevent macOS App Nap suspension).
        appActivity = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
            reason: "Interactive FlipBook reading and sound effects"
        )
        soundEngine = NativeFlipSoundEngine(
            publicDir: URL(fileURLWithPath: "\(devRoot)/opt/flipbook-reader/public", isDirectory: true)
        )
        ambientEngine = NativeAmbientSoundEngine()
        setupMainMenu()
        _ = createWindowController(loadUrlString: nil, activate: true)
        collectCliFiles()
        startBackendServer()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            if let existing = windowControllers.first {
                existing.window.makeKeyAndOrderFront(nil)
            } else {
                let url = serverPort > 0 ? "http://127.0.0.1:\(serverPort)/" : nil
                _ = createWindowController(loadUrlString: url, activate: true)
            }
        }
        NSApp.activate(ignoringOtherApps: true)
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let loaded = (windowControllers + closingFlushControllers).filter { $0.isWebLoaded }
        guard !hasCompletedQuitFlush,
              let proc = serverProcess, proc.isRunning,
              !loaded.isEmpty else {
            return .terminateNow
        }

        var replied = false
        let finishQuit: () -> Void = { [weak self] in
            DispatchQueue.main.async {
                guard !replied else { return }
                replied = true
                self?.hasCompletedQuitFlush = true
                self?.closingFlushControllers.removeAll()
                NSApp.reply(toApplicationShouldTerminate: true)
            }
        }

        DispatchQueue.main.asyncAfter(deadline: .now() + 0.55) {
            finishQuit()
        }

        let group = DispatchGroup()
        for wc in loaded {
            group.enter()
            wc.flushStateAsync {
                group.leave()
            }
        }
        group.notify(queue: .main) {
            finishQuit()
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        isTerminating = true
        for wc in windowControllers + closingFlushControllers {
            wc.detachScriptHandler()
        }
        closingFlushControllers.removeAll()
        serverOutputHandle?.readabilityHandler = nil
        serverOutputHandle = nil
        try? serverStdinWriteHandle?.close()
        serverStdinWriteHandle = nil
        if let proc = serverProcess, proc.isRunning {
            proc.terminate()
        }
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        let pdfPaths = urls.compactMap { url -> String? in
            guard url.isFileURL else { return nil }
            let resolved = url.resolvingSymlinksInPath()
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: resolved.path, isDirectory: &isDir),
                  !isDir.boolValue,
                  resolved.pathExtension.lowercased() == "pdf" else {
                return nil
            }
            return resolved.path
        }
        guard !pdfPaths.isEmpty else { return }

        if serverPort == 0 {
            for p in pdfPaths where !pendingFilePaths.contains(p) {
                pendingFilePaths.append(p)
            }
            NSApp.activate(ignoringOtherApps: true)
            return
        }

        for p in pdfPaths {
            if let blankWin = windowControllers.first(where: { ($0.currentBookId ?? "").isEmpty }) {
                openLocalPdfPath(p, targetWindow: blankWin)
                blankWin.window.makeKeyAndOrderFront(nil)
            } else {
                openLocalPdfPath(p, openInNewWindow: !windowControllers.isEmpty)
            }
        }
        NSApp.activate(ignoringOtherApps: true)
    }

    private func collectCliFiles() {
        for arg in CommandLine.arguments.dropFirst() {
            if arg.hasPrefix("-") { continue }
            let resolved = URL(fileURLWithPath: arg).resolvingSymlinksInPath()
            var isDir: ObjCBool = false
            if FileManager.default.fileExists(atPath: resolved.path, isDirectory: &isDir),
               !isDir.boolValue,
               resolved.pathExtension.lowercased() == "pdf",
               !pendingFilePaths.contains(resolved.path) {
                pendingFilePaths.append(resolved.path)
            }
        }
    }

    private func preferredWindowController() -> FlipBookWindowController? {
        if let keyWin = NSApp.keyWindow,
           let match = windowControllers.first(where: { $0.window === keyWin }) {
            return match
        }
        if let active = activeWindowController,
           windowControllers.contains(where: { $0 === active }) {
            return active
        }
        return windowControllers.first
    }

    @discardableResult
    private func createWindowController(loadUrlString: String?, activate: Bool = true) -> FlipBookWindowController {
        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let width = min(1360, screenFrame.width * 0.9)
        let height = min(880, screenFrame.height * 0.9)
        let isPrimary = windowControllers.isEmpty
        var rect = NSRect(
            x: screenFrame.midX - width / 2,
            y: screenFrame.midY - height / 2,
            width: width,
            height: height
        )
        if let ref = preferredWindowController()?.window.frame, !isPrimary {
            let w = min(ref.width, screenFrame.width)
            let h = min(ref.height, screenFrame.height)
            let nextX = min(screenFrame.maxX - w, max(screenFrame.minX, ref.origin.x + 28))
            let nextY = max(screenFrame.minY, min(screenFrame.maxY - h, ref.origin.y - 28))
            rect = NSRect(x: nextX, y: nextY, width: w, height: h)
        }

        let wc = FlipBookWindowController(
            owner: self,
            frame: rect,
            autosaveName: isPrimary ? "FlipBookMainWindow" : nil
        )
        windowControllers.append(wc)
        activeWindowController = wc
        if let urlStr = loadUrlString {
            wc.loadUrl(urlStr)
        }
        wc.window.makeKeyAndOrderFront(nil)
        if activate {
            NSApp.activate(ignoringOtherApps: true)
        }
        return wc
    }

    func windowControllerDidBecomeKey(_ controller: FlipBookWindowController) {
        activeWindowController = controller
    }

    func windowControllerWillClose(_ controller: FlipBookWindowController) {
        let isLastWindow = windowControllers.count <= 1
        windowControllers.removeAll { $0 === controller }
        if activeWindowController === controller {
            activeWindowController = windowControllers.first
        }
        if isLastWindow && controller.isWebLoaded {
            // Retain briefly until applicationShouldTerminate flushes state synchronously.
            closingFlushControllers.append(controller)
        } else {
            controller.flushStateAsync { [weak controller] in
                controller?.detachScriptHandler()
            }
        }
    }

    func handleDroppedPdfURLs(_ urls: [URL], targetWindow: FlipBookWindowController) {
        guard let first = urls.first else { return }
        openLocalPdfPath(first.path, targetWindow: targetWindow)
        for extra in urls.dropFirst() {
            openLocalPdfPath(extra.path, openInNewWindow: true)
        }
        targetWindow.window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // App menu
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenuItem.submenu = appMenu
        let aboutItem = NSMenuItem(title: "About FlipBook Reader", action: #selector(showAboutPanel), keyEquivalent: "")
        aboutItem.target = self
        appMenu.addItem(aboutItem)
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "Hide FlipBook Reader", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "Quit FlipBook Reader", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        // File menu
        let fileMenuItem = NSMenuItem()
        mainMenu.addItem(fileMenuItem)
        let fileMenu = NSMenu(title: "File")
        fileMenuItem.submenu = fileMenu
        let newWindowItem = NSMenuItem(title: "New Window", action: #selector(newReaderWindow), keyEquivalent: "n")
        newWindowItem.target = self
        fileMenu.addItem(newWindowItem)
        let openItem = NSMenuItem(title: "Open PDF…", action: #selector(openFileDialogFromMenu), keyEquivalent: "o")
        openItem.target = self
        fileMenu.addItem(openItem)
        let openNewWinItem = NSMenuItem(title: "Open PDF in New Window…", action: #selector(openFileInNewWindowFromMenu), keyEquivalent: "O")
        openNewWinItem.keyEquivalentModifierMask = [.shift, .command]
        openNewWinItem.target = self
        fileMenu.addItem(openNewWinItem)
        fileMenu.addItem(NSMenuItem.separator())
        fileMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")

        // Edit menu (enables Cmd+C / Cmd+A inside text layer & search box)
        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "Edit")
        editMenuItem.submenu = editMenu
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        // View menu (use Ctrl+Cmd+F so Cmd+F goes to in-book Search)
        let viewMenuItem = NSMenuItem()
        mainMenu.addItem(viewMenuItem)
        let viewMenu = NSMenu(title: "View")
        viewMenuItem.submenu = viewMenu
        let doubleModeItem = NSMenuItem(title: "Double Page Flip", action: #selector(selectLayoutMode(_:)), keyEquivalent: "1")
        doubleModeItem.target = self
        doubleModeItem.representedObject = "double"
        viewMenu.addItem(doubleModeItem)
        let singleModeItem = NSMenuItem(title: "Single Page Flip", action: #selector(selectLayoutMode(_:)), keyEquivalent: "2")
        singleModeItem.target = self
        singleModeItem.representedObject = "single"
        viewMenu.addItem(singleModeItem)
        let scrollModeItem = NSMenuItem(title: "Continuous Scroll", action: #selector(selectLayoutMode(_:)), keyEquivalent: "3")
        scrollModeItem.target = self
        scrollModeItem.representedObject = "scroll"
        viewMenu.addItem(scrollModeItem)
        viewMenu.addItem(NSMenuItem.separator())
        let toggleScrollItem = NSMenuItem(title: "Toggle Book Flip / Scroll", action: #selector(selectLayoutMode(_:)), keyEquivalent: "")
        toggleScrollItem.target = self
        toggleScrollItem.representedObject = "toggleScroll"
        viewMenu.addItem(toggleScrollItem)
        let togglePageItem = NSMenuItem(title: "Toggle Single / Double Page", action: #selector(selectLayoutMode(_:)), keyEquivalent: "")
        togglePageItem.target = self
        togglePageItem.representedObject = "togglePage"
        viewMenu.addItem(togglePageItem)
        viewMenu.addItem(NSMenuItem.separator())
        let fullScreenItem = NSMenuItem(title: "Toggle Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullScreenItem.keyEquivalentModifierMask = [.control, .command]
        viewMenu.addItem(fullScreenItem)

        // Window menu
        let windowMenuItem = NSMenuItem()
        mainMenu.addItem(windowMenuItem)
        let windowMenu = NSMenu(title: "Window")
        windowMenuItem.submenu = windowMenu
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.miniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.zoom(_:)), keyEquivalent: "")
        windowMenu.addItem(NSMenuItem.separator())
        windowMenu.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")

        NSApp.mainMenu = mainMenu
    }

    @objc private func showAboutPanel() {
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .center
        paragraph.lineSpacing = 3.0

        let creditsText = "Crafted by OpenFrontier Labs.\nDeveloped by Anurag Pareek.\n\nTactile PDF book reading with realistic\ncorner-curl physics, focus tools, and\nstudy annotations."
        let credits = NSMutableAttributedString(
            string: creditsText,
            attributes: [
                .font: NSFont.systemFont(ofSize: 11.5),
                .foregroundColor: NSColor.secondaryLabelColor,
                .paragraphStyle: paragraph,
            ]
        )
        let highlightAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 12.0, weight: .semibold),
            .foregroundColor: NSColor.labelColor,
        ]
        for token in ["OpenFrontier Labs", "Anurag Pareek"] {
            let range = (creditsText as NSString).range(of: token)
            if range.location != NSNotFound {
                credits.addAttributes(highlightAttrs, range: range)
            }
        }

        NSApp.orderFrontStandardAboutPanel(options: [
            .applicationName: "FlipBook Reader",
            .credits: credits,
        ])
    }

    private func startBackendServer() {
        let nodeCandidates = [
            "\(devRoot)/bin/node",
            "\(devRoot)/opt/node/bin/node",
            "\(devRoot)/homebrew/bin/node",
            "/usr/local/bin/node",
            "/opt/homebrew/bin/node"
        ]
        guard let nodeBin = nodeCandidates.first(where: { FileManager.default.isExecutableFile(atPath: $0) }) else {
            showStartupError("Could not find Node.js runtime under \(devRoot)/bin/node")
            return
        }

        let serverScript = "\(devRoot)/opt/flipbook-reader/server.mjs"
        guard FileManager.default.fileExists(atPath: serverScript) else {
            showStartupError("Could not find FlipBook server script at \(serverScript)")
            return
        }

        didReportServerReady = false
        serverOutputHandle?.readabilityHandler = nil
        serverOutputHandle = nil
        try? serverStdinWriteHandle?.close()
        serverStdinWriteHandle = nil

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = [serverScript, "--port", "0", "--no-server-info", "--watch-stdin"]

        var env = ProcessInfo.processInfo.environment
        env["DEVELOPER_ROOT"] = devRoot
        let currentPath = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        env["PATH"] = "\(devRoot)/bin:\(currentPath)"
        proc.environment = env

        let stdinPipe = Pipe()
        proc.standardInput = stdinPipe
        serverStdinWriteHandle = stdinPipe.fileHandleForWriting

        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = pipe

        let handle = pipe.fileHandleForReading
        serverOutputHandle = handle
        var buffer = Data()
        var readyParsed = false

        handle.readabilityHandler = { [weak self] fh in
            let chunk = fh.availableData
            self?.serverPipeQueue.async {
                if chunk.isEmpty {
                    fh.readabilityHandler = nil
                    DispatchQueue.main.async {
                        guard let self, !self.isTerminating, !self.didReportServerReady else { return }
                        if self.hasStartedServerOnce {
                            self.handleUnexpectedServerExit(status: nil)
                        } else {
                            self.showStartupError("FlipBook backend server exited before becoming ready.")
                        }
                    }
                    return
                }
                if readyParsed {
                    // Continue draining stdout/stderr so the 64 KB pipe buffer never blocks Node.js.
                    return
                }
                buffer.append(chunk)
                if buffer.count > 65536 {
                    buffer = buffer.suffix(16384)
                }
                guard let text = String(data: buffer, encoding: .utf8) else { return }
                if let range = text.range(of: #"FLIPBOOK_READY port=(\d+)"#, options: .regularExpression) {
                    let line = String(text[range])
                    let digits = line.replacingOccurrences(of: "FLIPBOOK_READY port=", with: "")
                    if let port = Int(digits), port > 0 {
                        readyParsed = true
                        buffer.removeAll(keepingCapacity: false)
                        DispatchQueue.main.async {
                            guard let self else { return }
                            self.didReportServerReady = true
                            self.hasStartedServerOnce = true
                            self.isRestartScheduled = false
                            self.onServerReady(port: port)
                        }
                    }
                }
            }
        }

        proc.terminationHandler = { [weak self] finishedProc in
            DispatchQueue.main.async {
                guard let self, !self.isTerminating else { return }
                self.handleUnexpectedServerExit(status: finishedProc.terminationStatus)
            }
        }

        do {
            try proc.run()
            self.serverProcess = proc
        } catch {
            try? serverStdinWriteHandle?.close()
            serverStdinWriteHandle = nil
            handle.readabilityHandler = nil
            showStartupError("Failed to start FlipBook server: \(error.localizedDescription)")
        }
    }

    private func handleUnexpectedServerExit(status: Int32?) {
        guard !isTerminating else { return }
        if !hasStartedServerOnce && !didReportServerReady {
            let suffix = status.map { " (status \($0))" } ?? ""
            showStartupError("FlipBook server terminated unexpectedly before startup\(suffix).")
            return
        }
        guard !isRestartScheduled, !isShowingServerDisconnectAlert else { return }

        serverProcess = nil
        serverPort = 0
        didReportServerReady = false
        serverOutputHandle?.readabilityHandler = nil
        serverOutputHandle = nil
        try? serverStdinWriteHandle?.close()
        serverStdinWriteHandle = nil

        let now = ProcessInfo.processInfo.systemUptime
        serverRestartTimestamps = serverRestartTimestamps.filter { (now - $0) < 30.0 }
        serverRestartTimestamps.append(now)

        if serverRestartTimestamps.count <= 3 {
            isRestartScheduled = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                guard let self, !self.isTerminating else { return }
                self.isRestartScheduled = false
                self.startBackendServer()
            }
            return
        }

        isShowingServerDisconnectAlert = true
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = "FlipBook Backend Disconnected"
        alert.informativeText = "The local PDF server stopped unexpectedly\(status.map { " (exit code \($0))" } ?? ""). Would you like to restart it?"
        alert.addButton(withTitle: "Restart Server")
        alert.addButton(withTitle: "Quit")
        let resp = alert.runModal()
        isShowingServerDisconnectAlert = false
        if resp == .alertFirstButtonReturn {
            serverRestartTimestamps.removeAll()
            startBackendServer()
        } else {
            NSApp.terminate(nil)
        }
    }

    private func onServerReady(port: Int) {
        serverPort = port
        if windowControllers.isEmpty {
            _ = createWindowController(loadUrlString: nil, activate: true)
        }
        let queued = pendingFilePaths
        pendingFilePaths.removeAll()

        if !queued.isEmpty {
            for (idx, filePath) in queued.enumerated() {
                if idx == 0, let primary = preferredWindowController() {
                    registerAndLoad(filePath: filePath, targetWindow: primary)
                } else {
                    openLocalPdfPath(filePath, openInNewWindow: true)
                }
            }
            return
        }

        for wc in windowControllers {
            wc.reloadForServerPort(port)
        }
    }

    func isLocalServerURL(_ url: URL) -> Bool {
        guard serverPort > 0,
              url.scheme?.lowercased() == "http",
              let host = url.host?.lowercased(),
              host == "127.0.0.1" || host == "localhost" else {
            return false
        }
        return (url.port ?? 80) == serverPort
    }

    func openLocalPdfPath(
        _ path: String,
        relinkFromId: String? = nil,
        targetWindow: FlipBookWindowController? = nil,
        openInNewWindow: Bool = false
    ) {
        if serverPort == 0 {
            if !pendingFilePaths.contains(path) {
                pendingFilePaths.append(path)
            }
            return
        }
        if openInNewWindow {
            let wc = createWindowController(loadUrlString: nil, activate: true)
            registerAndLoad(filePath: path, relinkFromId: relinkFromId, targetWindow: wc)
            return
        }
        let win = targetWindow ?? preferredWindowController() ?? createWindowController(loadUrlString: nil, activate: true)
        registerAndLoad(filePath: path, relinkFromId: relinkFromId, targetWindow: win)
    }

    private func registerAndLoad(
        filePath: String,
        relinkFromId: String? = nil,
        targetWindow: FlipBookWindowController
    ) {
        guard serverPort > 0,
              let url = URL(string: "http://127.0.0.1:\(serverPort)/api/open") else { return }

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var payload: [String: Any] = ["path": filePath]
        if let relinkId = relinkFromId, !relinkId.isEmpty {
            payload["relinkFromId"] = relinkId
        }
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)

        URLSession.shared.dataTask(with: req) { [weak self, weak targetWindow] data, resp, err in
            guard let self else { return }
            let httpStatus = (resp as? HTTPURLResponse)?.statusCode ?? 0
            let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            if httpStatus == 200, let id = json?["id"] as? String, !id.isEmpty {
                let relocated = (json?["relocatedFrom"] as? String)?.isEmpty == false
                DispatchQueue.main.async {
                    guard let win = targetWindow else { return }
                    win.currentBookId = id
                    win.currentRequestedUrl = "http://127.0.0.1:\(self.serverPort)/?book=\(id)"
                    if win.isWebLoaded {
                        let safeId = id
                            .replacingOccurrences(of: "\\", with: "\\\\")
                            .replacingOccurrences(of: "'", with: "\\'")
                        win.webView.evaluateJavaScript(
                            "if (typeof window.openBookById === 'function') { window.openBookById('\(safeId)', null, \(relocated ? "true" : "false")); } else { window.location.href = '/?book=\(safeId)'; }",
                            completionHandler: nil
                        )
                    } else {
                        win.loadUrl("http://127.0.0.1:\(self.serverPort)/?book=\(id)")
                    }
                    win.window.makeKeyAndOrderFront(nil)
                }
                return
            }

            let errMsg = (json?["error"] as? String)
                ?? err?.localizedDescription
                ?? "Server returned status \(httpStatus)"
            DispatchQueue.main.async {
                guard let win = targetWindow else { return }
                if !win.isWebLoaded {
                    win.loadUrl("http://127.0.0.1:\(self.serverPort)/")
                }
                win.presentAlertSheet(
                    title: "Could Not Open PDF",
                    message: "\(URL(fileURLWithPath: filePath).lastPathComponent): \(errMsg)"
                )
            }
        }.resume()
    }

    @objc private func selectLayoutMode(_ sender: NSMenuItem) {
        guard let mode = sender.representedObject as? String, !mode.isEmpty else { return }
        let safeMode = mode.replacingOccurrences(of: "'", with: "")
        DispatchQueue.main.async { [weak self] in
            self?.preferredWindowController()?.webView.evaluateJavaScript(
                "window.__flipbookApplyLayout && window.__flipbookApplyLayout('\(safeMode)');",
                completionHandler: nil
            )
        }
    }

    @objc private func newReaderWindow() {
        let url: String?
        if serverPort > 0 {
            let hasOpenBook = windowControllers.contains { !($0.currentBookId ?? "").isEmpty }
            url = hasOpenBook
                ? "http://127.0.0.1:\(serverPort)/?library=1"
                : "http://127.0.0.1:\(serverPort)/"
        } else {
            url = nil
        }
        _ = createWindowController(loadUrlString: url, activate: true)
    }

    @objc private func openFileDialogFromMenu() {
        openFileDialog(relinkFromId: nil, in: preferredWindowController())
    }

    @objc private func openFileInNewWindowFromMenu() {
        let panel = NSOpenPanel()
        panel.title = "Open PDF in New Window"
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.allowedContentTypes = [.pdf]
        let handleResponse: (NSApplication.ModalResponse) -> Void = { [weak self] resp in
            if resp == .OK, let url = panel.url {
                self?.openLocalPdfPath(url.path, openInNewWindow: true)
            }
        }
        if let win = preferredWindowController()?.window, win.attachedSheet == nil {
            panel.beginSheetModal(for: win, completionHandler: handleResponse)
        } else {
            handleResponse(panel.runModal())
        }
    }

    func openFileDialog(relinkFromId: String? = nil, in targetWindow: FlipBookWindowController? = nil) {
        let panel = NSOpenPanel()
        panel.title = (relinkFromId?.isEmpty == false) ? "Locate Moved PDF Book" : "Open PDF Book"
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.allowedContentTypes = [.pdf]
        let winController = targetWindow ?? preferredWindowController()
        let handleResponse: (NSApplication.ModalResponse) -> Void = { [weak self, weak winController] resp in
            if resp == .OK, let url = panel.url {
                self?.openLocalPdfPath(url.path, relinkFromId: relinkFromId, targetWindow: winController)
            }
        }
        if let win = winController?.window, win.attachedSheet == nil {
            panel.beginSheetModal(for: win, completionHandler: handleResponse)
        } else {
            handleResponse(panel.runModal())
        }
    }

    private func showStartupError(_ msg: String) {
        guard !didShowStartupError else { return }
        didShowStartupError = true
        let alert = NSAlert()
        alert.messageText = "FlipBook Reader Error"
        alert.informativeText = msg
        alert.runModal()
    }
}

let app = NSApplication.shared
let delegate = FlipBookAppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
