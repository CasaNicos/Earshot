import AVFoundation
import CoreLocation
import UIKit
import WebKit

/// What the web client last told us (see public/js/native.js in the main project).
struct EarshotState {
    struct Channel { let key: String; let name: String }
    var ready = false
    var live = false
    var label = ""
    var mode = ""
    var count = 0
    var micMode = "open"
    var muted = false
    var talking = false
    var listenOnly = false
    var sos = false
    var channels: [Channel] = []
    var channel = ""
    var convoyCode = ""

    init() {}

    init?(json: String) {
        guard let data = json.data(using: .utf8),
              let d = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        ready = d["ready"] as? Bool ?? false
        live = d["live"] as? Bool ?? false
        label = d["label"] as? String ?? ""
        mode = d["mode"] as? String ?? ""
        count = d["count"] as? Int ?? 0
        micMode = d["micMode"] as? String ?? "open"
        muted = d["muted"] as? Bool ?? false
        talking = d["talking"] as? Bool ?? false
        listenOnly = d["listenOnly"] as? Bool ?? false
        sos = d["sos"] as? Bool ?? false
        channel = d["channel"] as? String ?? ""
        convoyCode = d["convoyCode"] as? String ?? ""
        channels = (d["channels"] as? [[String: Any]] ?? []).compactMap {
            guard let key = $0["key"] as? String, let name = $0["name"] as? String else { return nil }
            return Channel(key: key, name: name)
        }
    }
}

extension Notification.Name {
    static let earshotStateChanged = Notification.Name("earshotStateChanged")
}

/// Owns the one web view that runs the Earshot client, and is the only thing that talks to it.
///
///   native -> page   window.__earshotNative.cmd(name, arg)
///   page -> native   EarshotNative.hello() / EarshotNative.state(json), delivered here as script messages
///
/// The same contract the Android shell uses.
final class Engine: NSObject, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate, CLLocationManagerDelegate {
    static let shared = Engine()

    private(set) var state = EarshotState()
    private(set) var webView: WKWebView!
    private var pageReady = false
    private var queued: [String] = []
    private let location = CLLocationManager()
    private var serverURL: URL!

    /// Put in the page before any of its own scripts run.
    /// 1. The bridge object the client looks for.
    /// 2. A stand-in for navigator.geolocation fed by this app, because the web view's own
    ///    location updates stop when the screen locks and ours (with the location background
    ///    mode) do not.
    private static let bootScript = """
    (function () {
      var post = function (m) { window.webkit.messageHandlers.earshot.postMessage(m); };
      window.EarshotNative = {
        hello: function () { post({ t: 'hello' }); },
        state: function (json) { post({ t: 'state', json: json }); }
      };
      var watchers = {}, nextId = 1, last = null;
      window.__earshotGeo = {
        fix: function (c) {
          last = { coords: c, timestamp: Date.now() };
          for (var id in watchers) { try { watchers[id](last); } catch (e) {} }
        }
      };
      var geo = Geolocation.prototype;
      geo.watchPosition = function (ok) {
        var id = nextId++;
        watchers[id] = ok;
        post({ t: 'geo', on: true });
        if (last) setTimeout(function () { ok(last); }, 0);
        return id;
      };
      geo.clearWatch = function (id) {
        delete watchers[id];
        if (!Object.keys(watchers).length) post({ t: 'geo', on: false });
      };
      geo.getCurrentPosition = function (ok) {
        if (last) return ok(last);
        var id = geo.watchPosition(function (p) { geo.clearWatch(id); ok(p); });
      };
    })();
    """

    func start() {
        guard webView == nil else { return }
        let fromSettings = UserDefaults.standard.string(forKey: "serverURL")
        let fromPlist = Bundle.main.object(forInfoDictionaryKey: "EarshotServerURL") as? String
        serverURL = URL(string: fromSettings ?? fromPlist ?? "") ?? URL(string: "https://localhost:8443")!

        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.userContentController.add(self, name: "earshot")
        config.userContentController.addUserScript(WKUserScript(source: Engine.bootScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        webView = WKWebView(frame: UIScreen.main.bounds, configuration: config)
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = .black
        webView.scrollView.bounces = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        if #available(iOS 16.4, *) { webView.isInspectable = true }

        location.delegate = self
        location.desiredAccuracy = kCLLocationAccuracyBestForNavigation
        location.activityType = .automotiveNavigation
        location.pausesLocationUpdatesAutomatically = false

        webView.load(URLRequest(url: serverURL))
    }

    // MARK: commands to the page

    func send(_ name: String, _ arg: [String: Any]? = nil) {
        var argJS = "{}"
        if let arg, let data = try? JSONSerialization.data(withJSONObject: arg), let text = String(data: data, encoding: .utf8) {
            argJS = text
        }
        let js = "window.__earshotNative && window.__earshotNative.cmd(\(quoted(name)), \(argJS));"
        if pageReady { webView.evaluateJavaScript(js, completionHandler: nil) } else { queued.append(js) }
    }

    private func quoted(_ s: String) -> String {
        let data = try? JSONSerialization.data(withJSONObject: [s])
        let text = data.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
        return String(text.dropFirst().dropLast())
    }

    // MARK: messages from the page

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let kind = body["t"] as? String else { return }
        switch kind {
        case "hello":
            pageReady = true
            for js in queued { webView.evaluateJavaScript(js, completionHandler: nil) }
            queued.removeAll()
        case "state":
            guard let json = body["json"] as? String, let next = EarshotState(json: json) else { return }
            let wasLive = state.live
            state = next
            if next.live != wasLive { next.live ? enterRoom() : leaveRoom() }
            NotificationCenter.default.post(name: .earshotStateChanged, object: nil)
        case "geo":
            if body["on"] as? Bool ?? false { startLocation() } else { location.stopUpdatingLocation() }
        default:
            break
        }
    }

    // MARK: audio session: what keeps the app alive and talking with the screen locked

    private func enterRoom() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker])
            try session.setActive(true)
        } catch {
            print("Earshot: audio session failed: \(error)")
        }
        UIApplication.shared.isIdleTimerDisabled = true
    }

    private func leaveRoom() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        UIApplication.shared.isIdleTimerDisabled = false
    }

    // MARK: location

    private func startLocation() {
        if location.authorizationStatus == .notDetermined { location.requestWhenInUseAuthorization() }
        location.allowsBackgroundLocationUpdates = true
        location.showsBackgroundLocationIndicator = true
        location.startUpdatingLocation()
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let fix = locations.last else { return }
        let speed = fix.speed >= 0 ? String(fix.speed) : "null"
        let heading = fix.course >= 0 ? String(fix.course) : "null"
        let js = "window.__earshotGeo && window.__earshotGeo.fix({latitude:\(fix.coordinate.latitude),longitude:\(fix.coordinate.longitude),accuracy:\(max(0, fix.horizontalAccuracy)),speed:\(speed),heading:\(heading),altitude:null,altitudeAccuracy:null});"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        if manager.authorizationStatus == .authorizedWhenInUse || manager.authorizationStatus == .authorizedAlways {
            if state.live { manager.startUpdatingLocation() }
        }
    }

    // MARK: web view delegates

    /// The page is ours, so it does not need to ask for the microphone a second time:
    /// iOS has already asked the person on the app's behalf.
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(origin.host == serverURL.host ? .grant : .deny)
    }

    /// Stay on the Earshot server; anything else opens in Safari.
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
        if url.scheme == "tel" {
            UIApplication.shared.open(url) // the "Call 911" link on the SOS bar
            return decisionHandler(.cancel)
        }
        if navigationAction.targetFrame?.isMainFrame == false || url.host == serverURL.host || url.scheme == "about" || url.scheme == "blob" {
            return decisionHandler(.allow)
        }
        UIApplication.shared.open(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        // a reload starts a new page: it will say hello again
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        pageReady = false
        state = EarshotState()
        NotificationCenter.default.post(name: .earshotStateChanged, object: nil)
        webView.reload()
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        pageReady = false
    }
}
