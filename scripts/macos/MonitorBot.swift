import AppKit
import WebKit

// Keep the existing workbench as the sole UI. The only native bridge is a private pipe
// from our launcher containing the one-use loopback URL. No JavaScript-to-shell bridge.
final class Desktop: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1180, height: 810),
                                  styleMask: [.titled, .closable, .miniaturizable, .resizable],
                                  backing: .buffered, defer: false)
    private let status = NSTextField(labelWithString: "正在启动 MonitorBot…")
    private let service = Process()
    private let owner = Pipe()
    private let events = Pipe()
    private let verifying = CommandLine.arguments.contains("--verify-installation")
    private var workbench: WKWebView!
    private var port: Int?
    private var buffer = Data()
    private var quitting = false
    private var verified = false
    private var scratch: URL?

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        NSApp.mainMenu = menu
        func submenu(_ title: String, _ actions: [(String, String, String)]) {
            let group = NSMenu(title: title)
            menu.addItem(withTitle: title, action: nil, keyEquivalent: "").submenu = group
            for (label, selector, key) in actions {
                group.addItem(withTitle: label, action: NSSelectorFromString(selector), keyEquivalent: key)
            }
        }
        submenu("MonitorBot", [("隐藏 MonitorBot", "hide:", "h"), ("退出 MonitorBot", "terminate:", "q")])
        submenu("编辑", [("撤销", "undo:", "z"), ("重做", "redo:", "Z"), ("剪切", "cut:", "x"),
                         ("拷贝", "copy:", "c"), ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a")])
        submenu("窗口", [("收起窗口", "performMiniaturize:", "m"), ("关闭窗口", "performClose:", "w")])

        let configuration = WKWebViewConfiguration()
        if verifying { configuration.websiteDataStore = .nonPersistent() }
        workbench = WKWebView(frame: .zero, configuration: configuration)
        workbench.navigationDelegate = self
        workbench.uiDelegate = self
        window.title = "MonitorBot"
        window.minSize = NSSize(width: 530, height: 480)
        window.isReleasedWhenClosed = false
        window.center()
        if !verifying { window.setFrameAutosaveName("MonitorBot") }
        let content = window.contentView!
        workbench.frame = content.bounds
        workbench.autoresizingMask = [.width, .height]
        content.addSubview(workbench)
        workbench.isHidden = true
        status.translatesAutoresizingMaskIntoConstraints = false
        status.alignment = .center
        status.textColor = .secondaryLabelColor
        status.maximumNumberOfLines = 3
        content.addSubview(status)
        NSLayoutConstraint.activate([status.centerXAnchor.constraint(equalTo: content.centerXAnchor),
                                     status.centerYAnchor.constraint(equalTo: content.centerYAnchor),
                                     status.widthAnchor.constraint(lessThanOrEqualTo: content.widthAnchor, constant: -40)])
        if !verifying {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
        do { try launch() } catch { unavailable() }
    }

    private func launch() throws {
        let files = FileManager.default
        let bin = Bundle.main.executableURL!.deletingLastPathComponent()
        let app = Bundle.main.resourceURL!.appendingPathComponent("app")
        let user = files.homeDirectoryForCurrentUser
        var home = user
        var path = [bin.path, "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        if verifying {
            home = files.temporaryDirectory.appendingPathComponent("MonitorBot Test " + UUID().uuidString)
            scratch = home
            try files.createDirectory(at: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            DispatchQueue.main.asyncAfter(deadline: .now() + 110) { self.finishVerification(false) }
        } else {
            path += ["/opt/homebrew/bin", "/usr/local/bin", user.path + "/.local/bin", user.path + "/.npm-global/bin",
                     user.path + "/.volta/bin", user.path + "/.bun/bin", user.path + "/.cargo/bin"]
        }
        let logs = home.appendingPathComponent("Library/Application Support/MonitorBot/desktop/logs")
        try files.createDirectory(at: logs, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let log = logs.appendingPathComponent("desktop.log")
        if !files.fileExists(atPath: log.path) { files.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600]) }
        let errors = try FileHandle(forWritingTo: log)
        try errors.seekToEnd()
        service.executableURL = bin.appendingPathComponent("node")
        service.currentDirectoryURL = app
        service.arguments = [app.appendingPathComponent("runtime.mjs").path]
        service.environment = ["HOME": home.path, "NODE_ENV": "production", "PATH": path.joined(separator: ":"),
                               "TMPDIR": verifying ? home.path : NSTemporaryDirectory(), "LANG": "en_US.UTF-8",
                               "USER": NSUserName(), "LOGNAME": NSUserName()]
        service.standardInput = owner
        service.standardOutput = events
        service.standardError = errors
        events.fileHandleForReading.readabilityHandler = { [weak self] reader in
            let data = reader.availableData
            if data.isEmpty { reader.readabilityHandler = nil; return }
            DispatchQueue.main.async { self?.receive(data) }
        }
        service.terminationHandler = { process in
            DispatchQueue.main.async {
                if self.verifying {
                    if let temp = self.scratch { try? files.removeItem(at: temp) }
                    exit(self.verified && process.terminationStatus == 0 ? 0 : 1)
                }
                if self.quitting { NSApp.reply(toApplicationShouldTerminate: true) }
                else { self.unavailable(portBusy: process.terminationStatus == 3) }
            }
        }
        try service.run()
    }

    private func receive(_ data: Data) {
        buffer.append(data)
        while let end = buffer.firstIndex(of: 10) {
            let line = Data(buffer[..<end])
            buffer.removeSubrange(...end)
            guard !quitting, service.isRunning,
                  let event = try? JSONDecoder().decode([String: String].self, from: line),
                  let link = event["link"], let url = URL(string: link),
                  url.scheme == "http", url.host == "127.0.0.1", url.port != nil, url.path == "/",
                  url.query?.hasPrefix("launch=") == true else { continue }
            port = url.port
            workbench.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        }
    }

    private func unavailable(portBusy: Bool = false) {
        if verifying { finishVerification(false); return }
        workbench.isHidden = true
        status.stringValue = portBusy ? "本机端口被占用。请退出占用端口的应用，再重新打开 MonitorBot。" :
            "本机服务未能启动。请重新打开 MonitorBot，已有数据会保留。"
        status.isHidden = false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard service.isRunning else { return .terminateNow }
        quitting = true
        try? owner.fileHandleForWriting.close()
        return .terminateLater
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if url.scheme == "http", url.host == "127.0.0.1", url.port == port {
            if action.shouldPerformDownload { decisionHandler(.download) }
            else if action.targetFrame == nil {
                webView.load(action.request)
                decisionHandler(.cancel)
            } else { decisionHandler(.allow) }
            return
        }
        if url.scheme == "blob", action.shouldPerformDownload { decisionHandler(.download); return }
        if !verifying, action.navigationType == .linkActivated, ["https", "http"].contains(url.scheme ?? "") {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
        decisionHandler(!response.canShowMIMEType || disposition?.hasPrefix("attachment") == true ? .download : .allow)
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = (suggestedFilename as NSString).lastPathComponent
        panel.beginSheetModal(for: window) { result in completionHandler(result == .OK ? panel.url : nil) }
    }
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { result in completionHandler(result == .OK ? panel.urls : nil) }
    }
    @available(macOS 12.0, *)
    func webView(_ webView: WKWebView,
                 requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        if origin.protocol == "http", origin.host == "127.0.0.1", origin.port == port {
            decisionHandler(.prompt)
        } else {
            decisionHandler(.deny)
        }
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled { unavailable() }
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        status.isHidden = true
        workbench.isHidden = false
        if verifying { checkWorkbench() }
    }

    // Test the signed application with a disposable HOME, including WebKit's actual cookie and origin checks.
    private func checkWorkbench() {
        guard !quitting else { return }
        workbench.callAsyncJavaScript("""
            if (!document.querySelector('#chat-feed') || location.search.includes('launch=')) return false
            const session = await (await fetch('/api/monitor/session')).json()
            if (!session.confirmReady) return false
            const response = await fetch('/api/monitor/chats/bots')
            const bots = await response.json()
            return response.ok && !!bots.settings && bots.settings.endsWith('/?connect=ai')
            """, arguments: [:], in: nil, in: .page) { result in
            if case .success(let value) = result, value as? Bool == true { self.finishVerification(true) }
            else { DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.checkWorkbench() } }
        }
    }
    private func finishVerification(_ success: Bool) {
        guard !quitting else { return }
        verified = success
        quitting = true
        if !success { fputs("MonitorBot WebKit 验收失败\n", stderr) }
        if !service.isRunning { exit(1) }
        try? owner.fileHandleForWriting.close()
    }
}

let app = NSApplication.shared
app.setActivationPolicy(CommandLine.arguments.contains("--verify-installation") ? .accessory : .regular)
let delegate = Desktop()
app.delegate = delegate
app.run()
