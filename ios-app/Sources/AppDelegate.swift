import UIKit
import WebKit
import AVFoundation
import UniformTypeIdentifiers

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private weak var mainVC: CoopViewController?

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        UIApplication.shared.isIdleTimerDisabled = true
        configureGameAudioSession()
        let win = UIWindow(frame: UIScreen.main.bounds)
        win.backgroundColor = UIColor(red: 0.035, green: 0.043, blue: 0.067, alpha: 1.0)
        let vc = CoopViewController()
        self.mainVC = vc
        win.rootViewController = vc
        win.makeKeyAndVisible()
        self.window = win
        return true
    }

    func configureGameAudioSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
        try? session.setActive(true)
    }

    // Support "Share / Open in Boundless Co-op" directly from Safari, Zalo, Telegram, or Files!
    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        mainVC?.importExternalFile(url: url)
        return true
    }
}

final class NativeBridge: NSObject, WKScriptMessageHandler {
    private let lightGen = UIImpactFeedbackGenerator(style: .light)
    private let mediumGen = UIImpactFeedbackGenerator(style: .medium)
    private let rigidGen = UIImpactFeedbackGenerator(style: .rigid)
    weak var controller: CoopViewController?

    override init() {
        super.init()
        lightGen.prepare()
        mediumGen.prepare()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "haptic" {
            let kind = (message.body as? String) ?? "light"
            switch kind {
            case "medium":
                mediumGen.impactOccurred()
                mediumGen.prepare()
            case "rigid":
                rigidGen.impactOccurred()
                rigidGen.prepare()
            default:
                lightGen.impactOccurred(intensity: 0.75)
                lightGen.prepare()
            }
        } else if message.name == "nativePicker" {
            let mode = (message.body as? String) ?? "rom"
            DispatchQueue.main.async { [weak self] in
                self?.controller?.presentNativeDocumentPicker(mode: mode)
            }
        }
    }
}

final class CoopViewController: UIViewController, UIDocumentPickerDelegate {
    private var webView: WKWebView!
    private let localServer = LocalAppServer()
    private let bridge = NativeBridge()
    private var pendingPickerMode: String = "rom"

    override var prefersStatusBarHidden: Bool { true }
    override var prefersHomeIndicatorAutoHidden: Bool { true }
    override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge { [.bottom, .top] }

    override func viewDidLoad() {
        super.viewDidLoad()
        bridge.controller = self
        let bg = UIColor(red: 0.04, green: 0.05, blue: 0.09, alpha: 1.0)
        view.backgroundColor = bg

        let userContent = WKUserContentController()
        userContent.add(bridge, name: "haptic")
        userContent.add(bridge, name: "nativePicker")

        let config = WKWebViewConfiguration()
        config.userContentController = userContent
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []

        webView = WKWebView(frame: .zero, configuration: config)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.scrollView.isScrollEnabled = false
        webView.isOpaque = true
        webView.backgroundColor = bg
        webView.scrollView.backgroundColor = bg
        view.addSubview(webView)

        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])

        if let appUrl = try? localServer.start() {
            webView.load(URLRequest(url: appUrl))
        }

        NotificationCenter.default.addObserver(self, selector: #selector(onWillResignActive), name: UIApplication.willResignActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    func presentNativeDocumentPicker(mode: String) {
        self.pendingPickerMode = mode
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item, .data], asCopy: true)
        picker.delegate = self
        picker.allowsMultipleSelection = false
        present(picker, animated: true)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let url = urls.first else { return }
        importExternalFile(url: url)
    }

    func importExternalFile(url: URL) {
        let scoped = url.startAccessingSecurityScopedResource()
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard let self = self else { return }
            let ext = url.pathExtension.lowercased()
            let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]

            do {
                if ext == "nds" || (self.pendingPickerMode == "rom" && ext != "sav" && ext != "dsv") {
                    // Remove older .nds files in Documents/ so the newly chosen ROM becomes the active default
                    let existing = (try? FileManager.default.contentsOfDirectory(at: docs, includingPropertiesForKeys: nil)) ?? []
                    for f in existing where f.pathExtension.lowercased() == "nds" {
                        try? FileManager.default.removeItem(at: f)
                    }
                    let dest = docs.appendingPathComponent(url.lastPathComponent.hasSuffix(".nds") ? url.lastPathComponent : "BoundlessBlack2.nds")
                    try? FileManager.default.removeItem(at: dest)
                    try FileManager.default.copyItem(at: url, to: dest)
                    // Clear cached patched copy so fresh BPS check runs cleanly
                    let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
                    try? FileManager.default.removeItem(at: caches.appendingPathComponent("Boundless-Coop-Ready.nds"))
                    try? FileManager.default.removeItem(at: caches.appendingPathComponent("Boundless-Coop-Ready.meta"))
                    self.localServer.invalidateRomCache()

                    DispatchQueue.main.async {
                        let safeName = dest.lastPathComponent.replacingOccurrences(of: "'", with: "")
                        self.webView.evaluateJavaScript("window.__onNativeFileImported && window.__onNativeFileImported('rom', '\(safeName)');", completionHandler: nil)
                    }
                } else if ext == "sav" || ext == "dsv" || self.pendingPickerMode == "save" {
                    let raw = try Data(contentsOf: url)
                    let dsv = RomAndSaveUtils.savToDsv(raw)
                    let sav = RomAndSaveUtils.dsvToSav(dsv)
                    try dsv.write(to: docs.appendingPathComponent("BoundlessBlack2.dsv"), options: .atomic)
                    try sav.write(to: docs.appendingPathComponent("BoundlessBlack2.sav"), options: .atomic)
                    DispatchQueue.main.async {
                        let safeName = url.lastPathComponent.replacingOccurrences(of: "'", with: "")
                        self.webView.evaluateJavaScript("window.__onNativeFileImported && window.__onNativeFileImported('save', '\(safeName)');", completionHandler: nil)
                    }
                }
            } catch {
                DispatchQueue.main.async {
                    let msg = error.localizedDescription.replacingOccurrences(of: "'", with: "")
                    self.webView.evaluateJavaScript("window.__onNativeFileError && window.__onNativeFileError('\(msg)');", completionHandler: nil)
                }
            }
        }
    }

    @objc private func onWillResignActive() {
        _ = localServer.coordinator.clientSend(["type": "APP_STATE", "inBackground": true])
        webView.evaluateJavaScript("window.__onAppLifecycle && window.__onAppLifecycle('background');", completionHandler: nil)
    }

    @objc private func onDidBecomeActive() {
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [.mixWithOthers])
        try? AVAudioSession.sharedInstance().setActive(true)
        _ = localServer.coordinator.clientSend(["type": "APP_STATE", "inBackground": false])
        webView.evaluateJavaScript("window.__onAppLifecycle && window.__onAppLifecycle('foreground');", completionHandler: nil)
    }
}
