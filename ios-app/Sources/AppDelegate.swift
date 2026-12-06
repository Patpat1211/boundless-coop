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

    func applicationWillTerminate(_ application: UIApplication) {
        mainVC?.handleAppWillTerminate()
    }
}

final class NativeBridge: NSObject, WKScriptMessageHandler {
    private let lightGen = UIImpactFeedbackGenerator(style: .light)
    private let mediumGen = UIImpactFeedbackGenerator(style: .medium)
    private let rigidGen = UIImpactFeedbackGenerator(style: .rigid)
    private let sendQueue = DispatchQueue(label: "com.boundless.coop.roomSend", qos: .userInitiated)
    weak var controller: CoopViewController?

    override init() {
        super.init()
        lightGen.prepare()
        mediumGen.prepare()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "roomSend" {
            // Direct zero-socket in-memory Co-op send (eliminates 10-15 HTTP/TCP handshakes + TIME_WAIT sockets/sec!)
            if let dict = message.body as? [String: Any], let coord = controller?.coordinatorRef {
                sendQueue.async {
                    _ = coord.clientSend(dict)
                }
            }
            return
        }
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
        } else if message.name == "textInputFocus" {
            let editing = (message.body as? Bool) ?? false
            DispatchQueue.main.async { [weak self] in
                self?.controller?.setTextInputEditing(editing)
            }
        }
    }
}

final class GameWebView: WKWebView {
    var isEditingTextInput: Bool = false

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if !isEditingTextInput {
            return false
        }
        return super.canPerformAction(action, withSender: sender)
    }

    override func buildMenu(with builder: UIMenuBuilder) {
        if !isEditingTextInput {
            if #available(iOS 16.0, *) {
                builder.remove(menu: .lookup)
                builder.remove(menu: .share)
            }
            builder.remove(menu: .standardEdit)
            builder.remove(menu: .replace)
            builder.remove(menu: .format)
            return
        }
        super.buildMenu(with: builder)
    }

    override func didAddSubview(_ subview: UIView) {
        super.didAddSubview(subview)
        suppressSelectionGestures(in: subview)
    }

    func suppressSelectionGestures(in root: UIView) {
        if let recognizers = root.gestureRecognizers {
            for gr in recognizers {
                let cls = String(describing: type(of: gr))
                if cls.contains("Highlight") || cls.contains("VariableDelayLoupe") || cls.contains("LongPress") {
                    if let lp = gr as? UILongPressGestureRecognizer, lp.minimumPressDuration >= 0.35 {
                        lp.isEnabled = false
                    }
                }
            }
        }
        for child in root.subviews {
            suppressSelectionGestures(in: child)
        }
    }
}

final class CoopViewController: UIViewController, UIDocumentPickerDelegate, WKNavigationDelegate {
    private var webView: GameWebView!
    private let localServer = LocalAppServer()
    var coordinatorRef: NativeCoopCoordinator { localServer.coordinator }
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
        userContent.add(bridge, name: "textInputFocus")
        userContent.add(bridge, name: "roomSend")

        let noSelectJs = """
        (function(){
          var s = document.createElement('style');
          s.textContent = '* { -webkit-user-select: none !important; user-select: none !important; -webkit-touch-callout: none !important; -webkit-tap-highlight-color: transparent !important; } input, textarea, select { -webkit-user-select: text !important; user-select: text !important; -webkit-touch-callout: default !important; }';
          (document.head || document.documentElement).appendChild(s);
          function isEd(el){ return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable); }
          document.addEventListener('focusin', function(e){
            try { window.webkit.messageHandlers.textInputFocus.postMessage(isEd(e.target)); } catch(_){}
          }, true);
          document.addEventListener('focusout', function(){
            setTimeout(function(){
              try { window.webkit.messageHandlers.textInputFocus.postMessage(isEd(document.activeElement)); } catch(_){}
            }, 30);
          }, true);
          document.addEventListener('selectionchange', function(){
            if (!isEd(document.activeElement)) {
              var sel = window.getSelection && window.getSelection();
              if (sel && sel.rangeCount > 0) sel.removeAllRanges();
            }
          });
        })();
        """
        userContent.addUserScript(WKUserScript(source: noSelectJs, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        let config = WKWebViewConfiguration()
        config.userContentController = userContent
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []

        webView = GameWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.allowsLinkPreview = false
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.scrollView.isScrollEnabled = false
        webView.isOpaque = true
        webView.backgroundColor = bg
        webView.scrollView.backgroundColor = bg
        view.addSubview(webView)
        webView.suppressSelectionGestures(in: webView)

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
        NotificationCenter.default.addObserver(self, selector: #selector(onThermalStateChanged), name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
    }

    @objc private func onThermalStateChanged() {
        let level = ProcessInfo.processInfo.thermalState.rawValue
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript("window.__onThermalState && window.__onThermalState(\(level));", completionHandler: nil)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        self.webView.suppressSelectionGestures(in: self.webView)
        onThermalStateChanged()
    }

    func setTextInputEditing(_ editing: Bool) {
        webView?.isEditingTextInput = editing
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

    func handleAppWillTerminate() {
        localServer.coordinator.leaveAll()
    }
}
