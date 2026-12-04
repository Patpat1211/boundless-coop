import UIKit
import WebKit

@main
class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        UIApplication.shared.isIdleTimerDisabled = true // Keep iPhone screen awake during Co-op battles
        let win = UIWindow(frame: UIScreen.main.bounds)
        win.rootViewController = CoopViewController()
        win.makeKeyAndVisible()
        self.window = win
        return true
    }
}

final class CoopViewController: UIViewController {
    private var webView: WKWebView!
    private let localServer = LocalAppServer()

    override var prefersStatusBarHidden: Bool { true }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.04, green: 0.06, blue: 0.11, alpha: 1.0)

        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []

        webView = WKWebView(frame: view.bounds, configuration: config)
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.scrollView.bounces = false
        webView.isOpaque = false
        webView.backgroundColor = .clear
        view.addSubview(webView)

        if let appUrl = try? localServer.start() {
            webView.load(URLRequest(url: appUrl))
        }

        NotificationCenter.default.addObserver(self, selector: #selector(onWillResignActive), name: UIApplication.willResignActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(onDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    @objc private func onWillResignActive() {
        _ = localServer.coordinator.clientSend(["type": "APP_STATE", "inBackground": true])
        webView.evaluateJavaScript("window.__onAppLifecycle && window.__onAppLifecycle('background');", completionHandler: nil)
    }

    @objc private func onDidBecomeActive() {
        _ = localServer.coordinator.clientSend(["type": "APP_STATE", "inBackground": false])
        webView.evaluateJavaScript("window.__onAppLifecycle && window.__onAppLifecycle('foreground');", completionHandler: nil)
    }
}
