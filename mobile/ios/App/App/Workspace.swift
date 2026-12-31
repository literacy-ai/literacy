import Capacitor
import UIKit
import WebKit

final class LiteracyController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(Workspace())
    }
}

// Only the packaged launcher can call this plugin. Do not install script
// handlers or inject the Capacitor bridge into a user-selected server.
@objc(Workspace)
final class Workspace: CAPPlugin, CAPBridgedPlugin, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    let identifier = "Workspace"
    let jsName = "Workspace"
    let pluginMethods: [CAPPluginMethod] = ["open", "close", "deliver"].map {
        CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise)
    }

    private var page: WKWebView?
    private var themeObservation: NSKeyValueObservation?
    private let backdrop = UIView()
    private var origin = ""
    private var downloads = [ObjectIdentifier: URL]()
    private var lastRestart = Date.distantPast

    private func action(_ name: String) {
        notifyListeners("action", data: ["action": name])
    }

    private func matches(_ url: URL?) -> Bool {
        guard let url, url.user == nil, url.password == nil else { return false }
        return url.absoluteString.hasPrefix(origin + "/")
    }

    // The workspace already publishes its resolved background as theme-color.
    // Paint the insets behind the page, leaving its safe layout bounds intact.
    private func followTheme(of view: WKWebView) {
        themeObservation = view.observe(\.themeColor, options: [.initial, .new]) { [weak self] view, _ in
            guard let self, view === self.page else { return }
            let color = view.themeColor ?? view.underPageBackgroundColor ?? .systemBackground
            self.backdrop.backgroundColor = color
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0
            color.getRed(&r, green: &g, blue: &b, alpha: nil)
            let light = 0.299 * r + 0.587 * g + 0.114 * b > 0.5
            // Only change contrast. Overriding device appearance would break System mode.
            self.bridge?.statusBarStyle = light ? .darkContent : .lightContent
        }
    }

    @objc func open(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let host = self.bridge?.viewController?.view,
                  let origin = call.getString("origin"), let url = URL(string: origin + "/"),
                  url.host != nil, url.user == nil, url.password == nil, url.path == "/",
                  url.query == nil, url.fragment == nil else { return call.reject("Invalid address") }
            var allowed = url.scheme == "https"
            #if DEBUG
            allowed = allowed || (url.scheme == "http" && ["localhost", "127.0.0.1"].contains(url.host))
            #endif
            guard allowed, self.page == nil else { return call.reject("Invalid server") }
            self.origin = origin
            self.lastRestart = .distantPast
            let config = WKWebViewConfiguration()
            // Cookies don't distinguish ports. Keep sessions and drafts per server.
            let key = "workspace:" + origin
            let store = UserDefaults.standard.string(forKey: key).flatMap(UUID.init(uuidString:)) ?? UUID()
            UserDefaults.standard.set(store.uuidString, forKey: key)
            config.websiteDataStore = WKWebsiteDataStore(forIdentifier: store)
            config.applicationNameForUserAgent = "LiteracyMobile/1.0"
            config.allowsInlineMediaPlayback = true
            let view = WKWebView(frame: .zero, configuration: config)
            self.page = view
            view.navigationDelegate = self
            view.uiDelegate = self
            view.allowsBackForwardNavigationGestures = true
            view.scrollView.contentInsetAdjustmentBehavior = .never
            view.translatesAutoresizingMaskIntoConstraints = false
            view.isHidden = true
            #if DEBUG
            view.isInspectable = true
            #endif
            self.backdrop.frame = host.bounds
            self.backdrop.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            host.addSubview(self.backdrop)
            self.backdrop.addSubview(view)
            let safe = self.backdrop.safeAreaLayoutGuide
            NSLayoutConstraint.activate([
                view.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
                view.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
                view.topAnchor.constraint(equalTo: safe.topAnchor),
                view.bottomAnchor.constraint(equalTo: safe.bottomAnchor)
            ])
            view.load(URLRequest(url: url))
            call.resolve()
        }
    }

    private func dismiss(_ reason: String) {
        themeObservation = nil
        bridge?.statusBarStyle = .default
        backdrop.removeFromSuperview()
        backdrop.backgroundColor = nil
        page?.navigationDelegate = nil
        page?.uiDelegate = nil
        page?.stopLoading()
        page?.removeFromSuperview()
        page = nil
        action(reason)
    }

    @objc func close(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if self.page?.isHidden == true { self.dismiss("failure") }
            call.resolve()
        }
    }

    @objc func deliver(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let view = self.page, let detail = call.getObject("detail"),
                  self.origin == call.getString("origin"), self.matches(view.url) else {
                return call.reject("Server changed")
            }
            // Using the Swift callAsyncJavaScript overlay prevents startup on iOS 18.5.
            guard let data = try? JSONSerialization.data(withJSONObject: ["expected": self.origin, "detail": detail]),
                  let payload = String(data: data, encoding: .utf8) else { return call.reject("Invalid sign-in") }
            view.evaluateJavaScript("""
                (({expected, detail}) => {
                    if (location.origin === expected)
                        window.dispatchEvent(new CustomEvent("literacy:mobile-sign-in", {detail}));
                })(\(payload))
                """)
            call.resolve()
        }
    }

    func webView(_ view: WKWebView, decidePolicyFor request: WKNavigationAction,
                 decisionHandler decide: @escaping (WKNavigationActionPolicy) -> Void) {
        guard request.targetFrame?.isMainFrame != false else { return decide(.allow) }
        guard let url = request.request.url else { return decide(.cancel) }
        if !matches(url) {
            if request.sourceFrame.isMainFrame, ["https", "http", "mailto", "tel"].contains(url.scheme),
               request.navigationType == .linkActivated || request.targetFrame == nil {
                UIApplication.shared.open(url)
            }
            if view.isHidden { dismiss("failure") }
            return decide(.cancel)
        }
        if request.sourceFrame.isMainFrame, matches(request.sourceFrame.request.url) {
            switch url.path {
            case "/auth/mobile/connect": action("connect"); return decide(.cancel)
            case "/auth/mobile/cancel": action("cancel"); return decide(.cancel)
            case "/auth/mobile/settings": dismiss("settings"); return decide(.cancel)
            default: break
            }
        }
        if url.path.hasPrefix("/uploads/") {
            // Never load a raw attachment as the app's top-level document.
            return decide(request.shouldPerformDownload ? .download : .cancel)
        }
        if request.targetFrame == nil {
            view.load(request.request)
            return decide(.cancel)
        }
        decide(.allow)
    }

    func webView(_ view: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename name: String, completionHandler done: @escaping (URL?) -> Void) {
        guard matches(response.url), (response as? HTTPURLResponse)?.statusCode == 200,
              !name.isEmpty, name != ".", name != "..", !name.contains("/") else { return done(nil) }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)
            let file = folder.appendingPathComponent(name)
            downloads[ObjectIdentifier(download)] = file
            done(file)
        } catch { done(nil) }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        let cleanup = { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        guard download.webView === page, let controller = bridge?.viewController else { _ = cleanup(); return }
        let share = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        share.popoverPresentationController?.sourceView = controller.view
        share.completionWithItemsHandler = { _, _, _, _ in _ = cleanup() }
        controller.present(share, animated: true)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let file = downloads.removeValue(forKey: ObjectIdentifier(download)) {
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
        }
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        view.evaluateJavaScript("document.documentElement.dataset.literacyMobile") { value, _ in
            guard view === self.page else { return }
            guard self.matches(view.url), value as? String == "1" else { return self.dismiss("failure") }
            if view.isHidden { self.followTheme(of: view) }
            view.isHidden = false
            self.action("ready")
        }
    }

    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled && view.isHidden { dismiss("failure") }
    }

    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled { dismiss("failure") }
    }

    func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
        guard page === view else { return }
        guard Date().timeIntervalSince(lastRestart) > 60 else { return dismiss("failure") }
        lastRestart = Date()
        view.reload()
    }

    func webView(_ view: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler done: @escaping (Bool) -> Void) {
        guard frame.isMainFrame, let controller = bridge?.viewController else { return done(false) }
        let prompt = UIAlertController(title: view.url?.host, message: message, preferredStyle: .alert)
        prompt.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in done(false) })
        prompt.addAction(UIAlertAction(title: "OK", style: .default) { _ in done(true) })
        controller.present(prompt, animated: true)
    }
}
