// MacRemote — pure-AppKit menu bar app hosting native OrbitCore and the isolated RemoteTerm helper.
import AppKit
import ApplicationServices
import CoreBluetooth
import CoreImage
import ServiceManagement

let homeDir = FileManager.default.homeDirectoryForCurrentUser
let supportDir = homeDir.appendingPathComponent("Library/Application Support/MacRemote")
let orbitConfig = supportDir.appendingPathComponent("agent.json")
let terminalConfig = homeDir.appendingPathComponent("Library/Application Support/RemoteTerm/agent.json")
let terminalHelper = supportDir.appendingPathComponent("RemoteTerm.app")
let logDir = homeDir.appendingPathComponent("Library/Logs/MacRemote")
let showWindowNotification = Notification.Name("dev.mac-remote.launcher.show-window")
let agentPath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

func readJSON(_ u: URL) -> [String: Any]? { (try? Data(contentsOf: u)).flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any] }
func nodePath() -> String { readJSON(supportDir.appendingPathComponent("launcher.json"))?["node"] as? String ?? "/opt/homebrew/bin/node" }
func relayHost(_ u: URL) -> String? { (readJSON(u)?["relayUrl"] as? String).flatMap { URLComponents(string: $0)?.host } }
func qrImage(_ text: String, points: CGFloat) -> NSImage? {
    guard let f = CIFilter(name: "CIQRCodeGenerator") else { return nil }
    f.setValue(Data(text.utf8), forKey: "inputMessage"); f.setValue("M", forKey: "inputCorrectionLevel")
    guard let out = f.outputImage else { return nil }
    let s = (points * 2) / out.extent.width
    let img = NSImage(size: NSSize(width: points, height: points))
    img.addRepresentation(NSCIImageRep(ciImage: out.transformed(by: CGAffineTransform(scaleX: s, y: s))))
    return img
}

final class AgentLog {
    private static let skip: Set<String> = ["reply", "pairing", "sessions", "links", "watch-input", "brightness"]
    private let path: String; private var file: Int32 = -1, offline = false, openTry = false, fails = 0
    init(_ name: String) { path = logDir.appendingPathComponent(name).path }
    func agentStarting() { offline = false; openTry = false; fails = 0; openFile() }

    func record(_ line: Data, _ ev: [String: Any]?) {
        guard let ev else { return append(line) }
        let kind = ev["event"] as? String ?? ""
        if Self.skip.contains(kind) { return }
        if kind == "started" { offline = false }
        guard kind == "status", let st = ev["status"] as? String else { return append(line) }
        switch st {
        case "connected":
            let f = fails; offline = false; openTry = false; fails = 0
            guard f > 0 else { return append(line) }
            var b = line; while let l = b.last, l == 0x20 || l == 0x0D { b.removeLast() }
            if b.last == UInt8(ascii: "}") { b.removeLast(); b.append(Data(",\"failedAttempts\":\(f)}".utf8)) }
            append(b)
        case "connecting": if openTry { fails += 1 }; openTry = true; if !offline { offline = true; append(line) }
        case "error", "disconnected": if openTry { fails += 1 }; openTry = false; if !offline { offline = true; append(line) }
        default: append(line)
        }
    }
    func launcherError(_ msg: String) {
        if let d = try? JSONSerialization.data(withJSONObject: ["event": "error", "source": "launcher", "message": msg, "ts": Int(Date().timeIntervalSince1970 * 1000)], options: .sortedKeys) { append(d) }
    }
    private func append(_ line: Data) {
        if file >= 0 {
            var st = stat()
            if fstat(file, &st) != 0 || st.st_nlink == 0 { Darwin.close(file); file = -1 }
            else if st.st_size > 2 << 20 { Darwin.close(file); file = -1; rename(path, path + ".1") }
        }
        openFile(); guard file >= 0 else { return }
        var b = line; b.append(0x0A); _ = b.withUnsafeBytes { Darwin.write(file, $0.baseAddress, $0.count) }
    }
    private func openFile() {
        guard file < 0 else { return }
        try? FileManager.default.createDirectory(at: logDir, withIntermediateDirectories: true)
        file = Darwin.open(path, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0o600); if file >= 0 { fchmod(file, 0o600) }
    }
}

// MARK: - Isolated RemoteTerm Helper (TCC Responsibility Disclaimed)

enum LaunchError: Error, CustomStringConvertible {
    case failed(String), unsafe(String)
    var description: String { switch self { case .failed(let r), .unsafe(let r): return r } }
}

final class TerminalProcess {
    private static let rtld = UnsafeMutableRawPointer(bitPattern: -2)
    private static let setDisclaim = dlsym(rtld, "responsibility_spawnattrs_setdisclaim").map { unsafeBitCast($0, to: (@convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>?, Int32) -> Int32).self) }
    private static let responsiblePID = dlsym(rtld, "responsibility_get_pid_responsible_for_pid").map { unsafeBitCast($0, to: (@convention(c) (pid_t) -> pid_t).self) }
    private var pid: pid_t = 0, input: Int32 = -1, reader: FileHandle?, exitWatch: DispatchSourceProcess?
    var isRunning: Bool { pid > 0 }

    func start(onLine: @escaping (Data) -> Void, onExit: @escaping (Int32) -> Void) throws {
        guard let disclaim = Self.setDisclaim, let respPID = Self.responsiblePID else { throw LaunchError.unsafe("responsibility APIs missing") }
        guard !terminalHelper.deletingLastPathComponent().pathComponents.contains(where: { $0.hasSuffix(".app") }) else { throw LaunchError.unsafe("helper inside app bundle") }
        let helper = terminalHelper.appendingPathComponent("Contents/MacOS/RemoteTerm").path
        let script = terminalHelper.appendingPathComponent("Contents/Resources/agent/index.js").path
        guard FileManager.default.isExecutableFile(atPath: helper) else { throw LaunchError.failed("missing \(helper)") }

        var inP: [Int32] = [-1, -1], outP: [Int32] = [-1, -1]
        guard pipe(&inP) == 0 else { throw LaunchError.failed("pipe failed") }
        guard pipe(&outP) == 0 else { inP.forEach { Darwin.close($0) }; throw LaunchError.failed("pipe failed") }
        for fd in inP + outP { _ = fcntl(fd, F_SETFD, FD_CLOEXEC) }

        var act: posix_spawn_file_actions_t?; posix_spawn_file_actions_init(&act); defer { posix_spawn_file_actions_destroy(&act) }
        posix_spawn_file_actions_adddup2(&act, inP[0], 0); posix_spawn_file_actions_adddup2(&act, outP[1], 1); posix_spawn_file_actions_adddup2(&act, outP[1], 2)
        if #available(macOS 26.0, *) { posix_spawn_file_actions_addchdir(&act, homeDir.path) } else { posix_spawn_file_actions_addchdir_np(&act, homeDir.path) }

        var attr: posix_spawnattr_t?; posix_spawnattr_init(&attr); defer { posix_spawnattr_destroy(&attr) }
        posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_START_SUSPENDED))
        var allS = sigset_t(), noS = sigset_t(); sigfillset(&allS); sigemptyset(&noS)
        posix_spawnattr_setsigdefault(&attr, &allS); posix_spawnattr_setsigmask(&attr, &noS)
        let dc = disclaim(&attr, 1)
        guard dc == 0 else { (inP + outP).forEach { Darwin.close($0) }; throw LaunchError.unsafe("setdisclaim failed: \(dc)") }

        var env = ProcessInfo.processInfo.environment.filter { !$0.key.hasPrefix("MAC_REMOTE_") && !$0.key.hasPrefix("REMOTE_TERM_") }
        env["PATH"] = agentPath; env["REMOTE_TERM_PARENT_PIPE"] = "1"
        let argv = [helper, nodePath(), script].map { strdup($0) } + [nil], envp = env.map { strdup("\($0.key)=\($0.value)") } + [nil]
        defer { (argv + envp).forEach { free($0) } }

        var child: pid_t = 0
        let rc = posix_spawn(&child, helper, &act, &attr, argv, envp)
        Darwin.close(inP[0]); Darwin.close(outP[1])
        guard rc == 0 else { Darwin.close(inP[1]); Darwin.close(outP[0]); throw LaunchError.failed("posix_spawn: \(String(cString: strerror(rc)))") }
        let owner = respPID(child)
        guard owner == child else {
            kill(child, SIGKILL); var st: Int32 = 0; _ = waitpid(child, &st, 0)
            Darwin.close(inP[1]); Darwin.close(outP[0]); throw LaunchError.unsafe("helper pid \(child) attributed to \(owner)")
        }

        self.pid = child; self.input = inP[1]; _ = fcntl(input, F_SETFL, fcntl(input, F_GETFL) | O_NONBLOCK)
        var pending = Data()
        let rh = FileHandle(fileDescriptor: outP[0], closeOnDealloc: true)
        reader?.readabilityHandler = nil; reader = rh
        rh.readabilityHandler = { [weak self] h in
            let data = h.availableData; if data.isEmpty { h.readabilityHandler = nil }
            DispatchQueue.main.async {
                if data.isEmpty { if !pending.isEmpty { onLine(pending); pending = Data() }; if self?.reader === h { self?.reader = nil }; return }
                pending.append(data)
                while let nl = pending.firstIndex(of: 0x0A) { onLine(pending.subdata(in: pending.startIndex..<nl)); pending.removeSubrange(pending.startIndex...nl) }
                if pending.count > 1 << 20 { onLine(pending); pending = Data() }
            }
        }
        let w = DispatchSource.makeProcessSource(identifier: child, eventMask: .exit, queue: .main)
        w.setEventHandler { [weak self] in
            w.cancel(); var st: Int32 = 0; while waitpid(child, &st, 0) == -1 && errno == EINTR {}
            let sig = st & 0x7f, code = sig == 0 ? (st >> 8) & 0xff : 128 + sig
            if self?.pid == child { self?.pid = 0; Darwin.close(self?.input ?? -1); self?.input = -1; self?.exitWatch = nil }
            onExit(code)
        }
        exitWatch = w; w.resume(); kill(child, SIGCONT)
    }

    func send(_ req: [String: Any]) {
        guard isRunning, input >= 0, var line = try? JSONSerialization.data(withJSONObject: req) else { return }
        line.append(0x0A)
        line.withUnsafeBytes { b in
            var off = 0; while off < b.count { let w = Darwin.write(input, b.baseAddress! + off, b.count - off); if w > 0 { off += w } else if w < 0 && errno == EINTR { continue } else { return } }
        }
    }
    func stop() { if pid > 0 { kill(pid, SIGTERM) } }
}

final class TerminalService {
    let log = AgentLog("terminal.log")
    var onEvent: ([String: Any]) -> Void = { _ in }, onExit: () -> Void = {}, onChange: () -> Void = {}
    private(set) var link = "starting", paused = false
    private let proc = TerminalProcess()
    private var quitting = false, delay = 1.0, retryWork: DispatchWorkItem?, restartReq = false, startedAt = Date(), gen = 0, seq = 0, lastErr: String?
    var isRunning: Bool { proc.isRunning }

    func send(_ cmd: String) { guard isRunning else { return }; seq += 1; proc.send(["id": "\(cmd)-\(seq)", "cmd": cmd]) }
    func start() {
        retryWork?.cancel(); retryWork = nil
        guard !paused, !quitting, !proc.isRunning else { return }
        defer { onChange() }
        guard FileManager.default.fileExists(atPath: terminalConfig.path) else { link = "unconfigured"; return }
        gen += 1; let g = gen; log.agentStarting()
        do {
            startedAt = Date()
            try proc.start(onLine: { [weak self] l in
                guard let self else { return }
                let ev = (try? JSONSerialization.jsonObject(with: l)) as? [String: Any]
                self.log.record(l, ev); guard g == self.gen, let ev else { return }
                if ev["event"] as? String == "status", let s = ev["status"] as? String { self.link = s; if s == "connected" { self.delay = 1 } }
                self.onEvent(ev)
            }, onExit: { [weak self] code in
                guard let self, g == self.gen else { return }
                self.onExit()
                if self.paused || self.quitting { self.restartReq = false; if self.paused { self.link = "paused" }; self.onChange(); return }
                if self.restartReq { self.restartReq = false; self.delay = 1; self.start(); return }
                if Date().timeIntervalSince(self.startedAt) > 60 { self.delay = 1 }
                self.link = (code == 64 || code == 70) ? "failed" : "restarting"; self.onChange(); self.scheduleRetry()
            })
            link = "connecting"; lastErr = nil
        } catch LaunchError.unsafe(let r) { note(r); link = "unsafe" }
        catch { note((error as? LaunchError)?.description ?? error.localizedDescription); link = "failed"; scheduleRetry() }
    }
    func setPaused(_ p: Bool) { paused = p; if p { retryWork?.cancel(); retryWork = nil; restartReq = false; proc.stop(); link = "paused" } else { delay = 1; link = "starting"; start() }; onChange() }
    func restart() { guard !paused, !quitting else { return }; if proc.isRunning { restartReq = true; proc.stop() } else { delay = 1; start() } }
    func quit() { guard !quitting else { return }; quitting = true; retryWork?.cancel(); retryWork = nil; proc.stop() }
    private func scheduleRetry() { let d = delay; delay = min(delay * 2, 30); let w = DispatchWorkItem { [weak self] in self?.start() }; retryWork = w; DispatchQueue.main.asyncAfter(deadline: .now() + d, execute: w) }
    private func note(_ r: String) { if r != lastErr { log.launcherError(r) }; lastErr = r }
}

// MARK: - Bluetooth Prompt, Brightness Keys, OSD HUD & Status Window

final class BluetoothPrompt: NSObject, CBCentralManagerDelegate {
    private var mgr: CBCentralManager?; private let done: () -> Void
    init(_ done: @escaping () -> Void) { self.done = done; super.init(); mgr = CBCentralManager(delegate: self, queue: nil) }
    func centralManagerDidUpdateState(_ c: CBCentralManager) { if CBManager.authorization != .notDetermined { DispatchQueue.main.async { self.done() } } }
}

final class BrightnessKeys {
    var handle: (_ up: Bool, _ fine: Bool) -> Bool = { _, _ in false }
    private var tap: CFMachPort?, src: CFRunLoopSource?, taken: Set<Int> = []
    @discardableResult func start() -> Bool {
        if tap != nil { return true }
        guard let t = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap, eventsOfInterest: CGEventMask(1) << 14,
            callback: { _, type, ev, ref in Unmanaged<BrightnessKeys>.fromOpaque(ref!).takeUnretainedValue().filter(type, ev) },
            userInfo: Unmanaged.passUnretained(self).toOpaque()) else { return false }
        tap = t; src = CFMachPortCreateRunLoopSource(nil, t, 0); CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes); return true
    }
    func stop() {
        guard let t = tap else { return }
        CGEvent.tapEnable(tap: t, enable: false); if let s = src { CFRunLoopRemoveSource(CFRunLoopGetMain(), s, .commonModes) }
        CFMachPortInvalidate(t); tap = nil; src = nil; taken.removeAll()
    }
    private func filter(_ type: CGEventType, _ ev: CGEvent) -> Unmanaged<CGEvent>? {
        let pass = Unmanaged.passUnretained(ev)
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput { if let t = tap { CGEvent.tapEnable(tap: t, enable: true) }; return pass }
        guard type.rawValue == 14, let key = NSEvent(cgEvent: ev), key.subtype.rawValue == 8 else { return pass }
        let code = (key.data1 & 0xFFFF_0000) >> 16; guard code == 2 || code == 3 else { return pass }
        guard (key.data1 & 0xFF00) >> 8 == 0x0A else { return taken.remove(code) != nil ? nil : pass }
        guard handle(code == 2, key.modifierFlags.contains([.option, .shift])) else { taken.remove(code); return pass }
        taken.insert(code); return nil
    }
}

enum BrightnessHUD {
    private typealias Show = @convention(c) (AnyObject, Selector, Int64, UInt32, UInt32, UInt32, UInt32, UInt32, Bool) -> Void
    private static let sel = NSSelectorFromString("showImage:onDisplayID:priority:msecUntilFade:filledChiclets:totalChiclets:locked:")
    private static let target: (AnyObject, Show)? = {
        guard Bundle(path: "/System/Library/PrivateFrameworks/OSD.framework")?.load() == true, let cls = NSClassFromString("OSDManager"),
              let m = class_getInstanceMethod(cls, sel), let enc = method_getTypeEncoding(m), String(cString: enc) == "v48@0:8q16I24I28I32I36I40B44",
              let mgr = (cls as AnyObject).perform(NSSelectorFromString("sharedManager"))?.takeUnretainedValue() else { return nil }
        return (mgr, unsafeBitCast(method_getImplementation(m), to: Show.self))
    }()
    static func show(_ pct: Int, on d: CGDirectDisplayID) { target?.1(target!.0, sel, 1, d, 0x1F4, 1000, UInt32(max(0, min(100, pct))), 100, false) }
}

final class StatusWindowController {
    let window: NSWindow
    private let headerIcon = NSImageView(), orbitSt = NSTextField(labelWithString: ""), orbitDet = NSTextField(wrappingLabelWithString: "")
    private let termSt = NSTextField(labelWithString: ""), termDet = NSTextField(wrappingLabelWithString: ""), countsLb = NSTextField(labelWithString: "")
    private let pairBox = NSBox(), qrView = NSImageView(), pairExp = NSTextField(wrappingLabelWithString: "")
    private let rows: [(ic: NSImageView, st: NSTextField, bt: NSButton)]
    private let orbitPause: NSButton, panelBtn: NSButton, termPause: NSButton, termRestart: NSButton, pairBtn: NSButton, loginChk: NSButton

    init(target: AnyObject) {
        func stack(_ o: NSUserInterfaceLayoutOrientation, _ sp: CGFloat, _ vs: [NSView]) -> NSStackView {
            let s = NSStackView(views: vs); s.orientation = o; s.spacing = sp; if o == .vertical { s.alignment = .leading }; return s
        }
        func pin(_ child: NSView, in parent: NSView, h: CGFloat, v: CGFloat) {
            child.translatesAutoresizingMaskIntoConstraints = false; parent.addSubview(child)
            NSLayoutConstraint.activate([child.topAnchor.constraint(equalTo: parent.topAnchor, constant: v), child.bottomAnchor.constraint(equalTo: parent.bottomAnchor, constant: -v),
                                         child.leadingAnchor.constraint(equalTo: parent.leadingAnchor, constant: h), child.trailingAnchor.constraint(equalTo: parent.trailingAnchor, constant: -h)])
        }
        func box(_ title: String, _ vs: [NSView]) -> NSBox { let b = NSBox(); b.title = title; if let cv = b.contentView { pin(stack(.vertical, 8, vs), in: cv, h: 10, v: 8) }; return b }
        func perm(_ title: String, _ btTitle: String, _ sel: Selector) -> (NSStackView, (NSImageView, NSTextField, NSButton)) {
            let ic = NSImageView(), st = NSTextField(labelWithString: ""), bt = NSButton(title: btTitle, target: target, action: sel), sp = NSView()
            st.textColor = .secondaryLabelColor; bt.controlSize = .small; sp.setContentHuggingPriority(.defaultLow, for: .horizontal)
            return (stack(.horizontal, 6, [ic, NSTextField(labelWithString: title), sp, st, bt]), (ic, st, bt))
        }
        let p0 = perm("辅助功能（媒体键）", "授权…", #selector(AppDelegate.requestAccessibility)), p1 = perm("蓝牙（开关蓝牙）", "授权…", #selector(AppDelegate.requestBluetooth))
        let p2 = perm("自动化（深色模式）", "授权…", #selector(AppDelegate.requestAutomation)), p3 = perm("完全磁盘访问", "去授权…", #selector(AppDelegate.openFullDiskAccess))
        rows = [p0.1, p1.1, p2.1, p3.1]
        orbitPause = NSButton(title: "暂停远程控制", target: target, action: #selector(AppDelegate.toggleOrbitPause))
        panelBtn = NSButton(title: "打开控制面板", target: target, action: #selector(AppDelegate.openPanel))
        termPause = NSButton(title: "暂停终端", target: target, action: #selector(AppDelegate.toggleTerminalPause))
        termRestart = NSButton(title: "重启终端", target: target, action: #selector(AppDelegate.restartTerminal))
        pairBtn = NSButton(title: "配对新设备…", target: target, action: #selector(AppDelegate.pair)); pairBtn.keyEquivalent = "\r"
        loginChk = NSButton(checkboxWithTitle: "登录时自动启动", target: target, action: #selector(AppDelegate.toggleLoginItem))
        for l in [orbitDet, termDet, pairExp] { l.textColor = .secondaryLabelColor; l.font = .systemFont(ofSize: 12); l.isSelectable = true }
        headerIcon.symbolConfiguration = .init(pointSize: 24, weight: .medium); headerIcon.contentTintColor = .systemOrange
        let ht = NSTextField(labelWithString: "MacRemote"); ht.font = .boldSystemFont(ofSize: 15)
        let hs = NSTextField(labelWithString: "用手机控制这台 Mac，也在手机上用它的终端"); hs.textColor = .secondaryLabelColor
        qrView.wantsLayer = true; qrView.layer?.backgroundColor = NSColor.white.cgColor; qrView.layer?.cornerRadius = 8
        NSLayoutConstraint.activate([qrView.widthAnchor.constraint(equalToConstant: 180), qrView.heightAnchor.constraint(equalToConstant: 180)])
        pairBox.title = "配对新设备"; pairBox.isHidden = true
        if let cv = pairBox.contentView { pin(stack(.horizontal, 12, [qrView, stack(.vertical, 6, [NSTextField(wrappingLabelWithString: "用手机相机扫描，按提示创建通行密钥"), pairExp])]), in: cv, h: 10, v: 8) }
        let oBox = box("手机控制", [orbitSt, orbitDet, p0.0, p1.0, p2.0, stack(.horizontal, 8, [orbitPause, NSView(), panelBtn])])
        let tBox = box("手机终端", [termSt, termDet, countsLb, p3.0, stack(.horizontal, 8, [termPause, termRestart, NSView(), pairBtn])])
        let foot = stack(.horizontal, 8, [loginChk, NSView(), NSButton(title: "查看日志", target: target, action: #selector(AppDelegate.openLogs))])
        let note = NSTextField(wrappingLabelWithString: "菜单栏含外接屏亮度滑块与键盘亮度键调节；完全磁盘访问在系统设置中记在 RemoteTerm 名下，授权后点「重启终端」生效。")
        note.font = .systemFont(ofSize: 11); note.textColor = .secondaryLabelColor
        let root = stack(.vertical, 12, [stack(.horizontal, 12, [headerIcon, stack(.vertical, 2, [ht, hs])]), pairBox, oBox, tBox, foot, note])
        let content = NSView(); pin(root, in: content, h: 18, v: 18)
        NSLayoutConstraint.activate([root.widthAnchor.constraint(equalToConstant: 420), oBox.widthAnchor.constraint(equalTo: root.widthAnchor),
                                     tBox.widthAnchor.constraint(equalTo: root.widthAnchor), pairBox.widthAnchor.constraint(equalTo: root.widthAnchor), foot.widthAnchor.constraint(equalTo: root.widthAnchor)])
        window = NSWindow(contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "MacRemote"; window.contentView = content; window.isReleasedWhenClosed = false; window.layoutIfNeeded(); window.center()
    }

    func update(icon: String, oText: String, oDet: String, oPaused: Bool, oCfg: Bool, tText: String, tDet: String, tPaused: Bool,
                canRestart: Bool, canPair: Bool, counts: String, perms: [(String, Bool)], login: Bool, pairImg: NSImage?, pairDate: Date?) {
        headerIcon.image = NSImage(systemSymbolName: icon, accessibilityDescription: nil)
        orbitSt.stringValue = oText; orbitDet.stringValue = oDet; orbitPause.title = oPaused ? "恢复远程控制" : "暂停远程控制"; panelBtn.isEnabled = oCfg
        termSt.stringValue = tText; termDet.stringValue = tDet; countsLb.stringValue = counts
        termPause.title = tPaused ? "恢复终端" : "暂停终端"; termRestart.isEnabled = canRestart; pairBtn.isEnabled = canPair; loginChk.state = login ? .on : .off
        for (row, (st, ok)) in zip(rows, perms) {
            row.ic.image = NSImage(systemSymbolName: ok ? "checkmark.circle.fill" : "circle.dashed", accessibilityDescription: nil)
            row.ic.contentTintColor = ok ? .systemGreen : .secondaryLabelColor; row.st.stringValue = st; row.bt.isHidden = ok
        }
        pairBox.isHidden = pairImg == nil || pairDate == nil
        if let img = pairImg, let exp = pairDate { qrView.image = img; pairExp.stringValue = "\(exp.formatted(date: .omitted, time: .shortened)) 前有效，只能用一次" }
    }
}

// MARK: - AppDelegate & Entry Point

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate {
    private var statusItem: NSStatusItem!, brightItem: NSMenuItem!, powerItem: NSMenuItem!, keysItem: NSMenuItem!, ocItem: NSMenuItem!
    private var pairItem: NSMenuItem!, oPauseItem: NSMenuItem!, tPauseItem: NSMenuItem!, loginItem: NSMenuItem!
    private let oLine = NSMenuItem(title: "远程控制：正在启动…", action: nil, keyEquivalent: ""), tLine = NSMenuItem(title: "终端：正在启动…", action: nil, keyEquivalent: "")
    private let cntLine = NSMenuItem(title: "", action: nil, keyEquivalent: ""), dispSep = NSMenuItem.separator()
    private let slider = NSSlider(value: 50, minValue: 0, maxValue: 100, target: nil, action: nil), readout = NSTextField(labelWithString: "—")
    private lazy var orbit = OrbitCore(configURL: orbitConfig, log: AgentLog("agent.log"))
    private let terminal = TerminalService(), brightKeys = BrightnessKeys(), uiQ = DispatchQueue(label: "dev.mac-remote.ui", qos: .userInitiated)
    private var statusWin: StatusWindowController?, pollTimer: Timer?, btPrompt: BluetoothPrompt?, brightTimer: Timer?, wakeTimer: Timer?
    private var orbitPaused = false, quitting = false, shownIcon = "", shownTip = "", loginOn = false, oRelay: String?, tRelay: String?
    private var axOk = false, btSt = "未询问", autoSt = "未检查", sessions = 0, phones = 0, devices = 0, fda: Bool?
    private var pairURL: String?, pairImg: NSImage?, pairDate: Date?, pairWork: DispatchWorkItem?
    private var screenId: String?, dispAsleep = false, pendingBright: Int?, lastBright = Date.distantPast, keyTarget: Double?, sawQuiet = false
    private var ocState: [String: Any]?, ocBusy = false, ocErr: String?

    func applicationDidFinishLaunching(_ n: Notification) {
        let me = ProcessInfo.processInfo.processIdentifier
        if NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "").contains(where: { $0.processIdentifier != me }) {
            DistributedNotificationCenter.default().postNotificationName(showWindowNotification, object: nil, userInfo: nil, deliverImmediately: true)
            NSApp.terminate(nil); return
        }
        _ = DistributedNotificationCenter.default().addObserver(forName: showWindowNotification, object: nil, queue: .main) { [weak self] _ in self?.showWindow() }
        signal(SIGPIPE, SIG_IGN); buildMenu()
        brightKeys.handle = { [weak self] u, f in self?.brightnessKey(up: u, fine: f) ?? false }
        if keysEnabled { brightKeys.start() }
        orbit.onStatus = { [weak self] s in if s == "connected" { self?.refreshOrbitMenu() }; self?.render() }
        orbit.onWatchInput = { [weak self] on in self?.setAsleep(on); self?.watchInput(on) }
        orbit.onDisplayAwake = { [weak self] on in self?.setAsleep(!on) }
        orbit.onBrightness = { [weak self] d, v in
            guard let self, d == self.screenId, Date().timeIntervalSince(self.lastBright) > 1.5, self.pendingBright == nil else { return }
            self.keyTarget = nil; self.slider.doubleValue = Double(v); self.readout.stringValue = "\(v)%"
        }
        orbit.onOpenClaw = { [weak self] oc in self?.applyOC(oc) }
        terminal.onEvent = { [weak self] e in self?.handleTerminal(e) }
        terminal.onExit = { [weak self] in self?.sessions = 0; self?.phones = 0; self?.clearPair(); if self?.quitting == true { NSApp.terminate(nil) } }
        terminal.onChange = { [weak self] in self?.render() }
        refreshCaches(perms: false); orbit.start(); terminal.start()
        let ev = NSAppleEventManager.shared().currentAppleEvent
        let asLogin = ev?.eventID == AEEventID(kAEOpenApplication) && ev?.paramDescriptor(forKeyword: AEKeyword(keyAEPropData))?.enumCodeValue == OSType(keyAELaunchedAsLogInItem)
        if !asLogin { showWindow() }
    }

    func applicationShouldHandleReopen(_ s: NSApplication, hasVisibleWindows f: Bool) -> Bool { showWindow(); return true }
    func applicationWillTerminate(_ n: Notification) { orbit.stop(); terminal.quit() }
    func menuWillOpen(_ m: NSMenu) { if keysEnabled { brightKeys.start() }; refreshCaches(perms: false); refreshOrbitMenu(); terminal.send("status"); render() }
    func windowWillClose(_ n: Notification) { pollTimer?.invalidate(); pollTimer = nil; statusWin?.window.delegate = nil; statusWin = nil }
    func windowDidChangeOcclusionState(_ n: Notification) {
        guard let w = statusWin?.window else { return }
        if !w.occlusionState.contains(.visible) { pollTimer?.invalidate(); pollTimer = nil }
        else if pollTimer == nil { tick(); startPolling() }
    }

    private func buildMenu() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        let menu = NSMenu(); menu.delegate = self; menu.autoenablesItems = false
        for l in [oLine, tLine, cntLine] { l.isEnabled = false }
        func mi(_ t: String, _ sel: Selector, _ k: String = "") -> NSMenuItem { let i = NSMenuItem(title: t, action: sel, keyEquivalent: k); i.target = self; return i }
        let lb = NSTextField(labelWithString: "亮度"); lb.font = .menuFont(ofSize: 13)
        readout.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular); readout.textColor = .secondaryLabelColor; readout.alignment = .right
        slider.isContinuous = true; slider.controlSize = .small; slider.target = self; slider.action = #selector(sliderChanged(_:))
        let st = NSStackView(views: [lb, slider, readout]); st.orientation = .horizontal; st.spacing = 10; st.translatesAutoresizingMaskIntoConstraints = false
        let c = NSView(frame: NSRect(x: 0, y: 0, width: 260, height: 32)); c.addSubview(st)
        NSLayoutConstraint.activate([st.leadingAnchor.constraint(equalTo: c.leadingAnchor, constant: 14), st.trailingAnchor.constraint(equalTo: c.trailingAnchor, constant: -14),
                                     st.centerYAnchor.constraint(equalTo: c.centerYAnchor), readout.widthAnchor.constraint(equalToConstant: 40), slider.widthAnchor.constraint(greaterThanOrEqualToConstant: 120)])
        brightItem = NSMenuItem(); brightItem.view = c
        powerItem = mi("关闭显示器", #selector(toggleDisplayPower)); keysItem = mi("用键盘亮度键调节", #selector(toggleBrightnessKeys))
        ocItem = mi("OpenClaw", #selector(toggleOpenClaw)); ocItem.isHidden = true
        pairItem = mi("配对新设备…", #selector(pair)); oPauseItem = mi("暂停远程控制", #selector(toggleOrbitPause))
        tPauseItem = mi("暂停终端", #selector(toggleTerminalPause)); loginItem = mi("登录时自动启动", #selector(toggleLoginItem))
        for m in [oLine, tLine, cntLine, dispSep, brightItem!, powerItem!, keysItem!, .separator(), ocItem!, mi("显示状态窗口…", #selector(showWindow)),
                  mi("打开控制面板", #selector(openPanel)), pairItem!, oPauseItem!, tPauseItem!, .separator(), mi("授权辅助功能（媒体键）…", #selector(requestAccessibility)),
                  loginItem!, mi("查看日志", #selector(openLogs)), .separator(), mi("退出 MacRemote", #selector(quit), "q")] { menu.addItem(m) }
        statusItem.menu = menu; showDisp(false)
    }

    private func showDisp(_ v: Bool) { dispSep.isHidden = !v; brightItem.isHidden = !v; keysItem.isHidden = !v; powerItem.isHidden = !v }
    private func refreshOrbitMenu() {
        uiQ.async {
            let sc = self.orbit.cachedDdcScreens(), oc = self.orbit.cachedOpenClaw()
            DispatchQueue.main.async {
                let s = sc.first { ($0["kind"] as? String) == "ddc" }; self.screenId = s?["id"] as? String; self.showDisp(self.screenId != nil)
                if let b = s?["brightness"] as? Int, Date().timeIntervalSince(self.lastBright) > 2, self.pendingBright == nil { self.slider.doubleValue = Double(b); self.readout.stringValue = "\(b)%" }
                self.applyOC(oc)
            }
        }
    }
    @objc private func sliderChanged(_ s: NSSlider) { keyTarget = nil; queueBright(Int(s.doubleValue.rounded())) }
    private func queueBright(_ v: Int) {
        readout.stringValue = "\(v)%"; pendingBright = v; let dt = Date().timeIntervalSince(lastBright)
        if dt >= 0.1 { flushBright() } else if brightTimer == nil { brightTimer = Timer.scheduledTimer(withTimeInterval: 0.1 - dt, repeats: false) { [weak self] _ in self?.flushBright() } }
    }
    private func flushBright() {
        brightTimer?.invalidate(); brightTimer = nil; guard let id = screenId, let v = pendingBright else { return }
        pendingBright = nil; lastBright = Date(); uiQ.async { _ = try? self.orbit.dispatch("display.brightness.set", ["display": id, "value": v], via: "menu") }
    }
    private var keysEnabled: Bool { UserDefaults.standard.object(forKey: "brightnessKeys") as? Bool ?? true }
    @objc private func toggleBrightnessKeys() { let on = !keysEnabled; UserDefaults.standard.set(on, forKey: "brightnessKeys"); if on { brightKeys.start() } else { brightKeys.stop() }; render() }

    private func brightnessKey(up: Bool, fine: Bool) -> Bool {
        guard keysEnabled, screenId != nil, !dispAsleep else { return false }
        let sc = NSScreen.screens.compactMap { s in (s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber).map { (s.frame, $0.uint32Value) } }
        let ext = sc.filter { CGDisplayIsBuiltin($0.1) == 0 }
        guard ext.count == 1, let mon = ext.first, sc.count == 1 || NSMouseInRect(NSEvent.mouseLocation, mon.0, false) else { return false }
        let step = 100.0 / (fine ? 64 : 16), shown = slider.doubleValue, cur = keyTarget.flatMap { abs($0 - shown) < 1 ? $0 : nil } ?? shown
        let tgt = min(100, max(0, (up ? (cur / step + 1e-6).rounded(.down) + 1 : (cur / step - 1e-6).rounded(.up) - 1) * step))
        keyTarget = tgt; slider.doubleValue = tgt; let v = Int(tgt.rounded()); queueBright(v); BrightnessHUD.show(v, on: mon.1); return true
    }

    @objc private func toggleDisplayPower() {
        let was = dispAsleep; setAsleep(!was)
        uiQ.async { if (try? self.orbit.dispatch("display.awake.set", ["on": was], via: "menu")) == nil { DispatchQueue.main.async { self.setAsleep(was) } } }
    }
    private func setAsleep(_ a: Bool) { dispAsleep = a; powerItem.title = a ? "唤醒显示器" : "关闭显示器" }
    private func watchInput(_ on: Bool) {
        wakeTimer?.invalidate(); wakeTimer = nil; guard on else { return }; sawQuiet = false
        let t = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in
            guard let self else { return }
            let idle = [CGEventType.keyDown, .leftMouseDown, .rightMouseDown, .scrollWheel].map { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) }.min() ?? .greatestFiniteMagnitude
            if idle > 2 { self.sawQuiet = true }; if self.sawQuiet && idle < 1 { self.watchInput(false); self.orbit.wakeOnInput() }
        }
        t.tolerance = 0.1; RunLoop.main.add(t, forMode: .common); wakeTimer = t
    }

    private func applyOC(_ s: [String: Any]?) { ocState = s; ocItem.isHidden = s == nil; renderOC() }
    @objc private func toggleOpenClaw() {
        guard !ocBusy else { return }; let on = ocState?["on"] as? Bool != true; ocBusy = true; ocErr = nil; renderOC()
        uiQ.async {
            var err: String?
            do { _ = try self.orbit.dispatch("openclaw.set", ["on": on], via: "menu") }
            catch let e as OrbitError { err = ["openclaw-unsandboxed": "出网沙箱缺失，没有启动", "openclaw-egress-down": "专用出口没能启动", "openclaw-busy": "还在关闭，过几秒再开"][e.code] ?? (on ? "没能开启" : "没能关闭") }
            catch { err = on ? "没能开启" : "没能关闭" }
            let f = self.orbit.cachedOpenClaw(); DispatchQueue.main.async { self.ocBusy = false; self.ocErr = err; self.applyOC(f) }
        }
    }
    private func renderOC() {
        let on = ocState?["on"] as? Bool == true
        let s = ocBusy ? (on ? "正在关闭…" : "正在开启…") : ocErr ?? (ocState?["sandboxed"] as? Bool == false ? (on ? "运行中，出网沙箱缺失" : "出网沙箱缺失，不会启动") : !on ? "已关闭" : ocState?["egress"] as? Bool != true ? "专用出口没在运行" : ocState?["ready"] as? Bool == true ? "运行中" : "正在启动…")
        ocItem.title = "OpenClaw：\(s)"; ocItem.state = on ? .on : .off; ocItem.isEnabled = !ocBusy
    }

    private func handleTerminal(_ ev: [String: Any]) {
        switch ev["event"] as? String {
        case "status": if ev["status"] as? String == "connected" { terminal.send("status") }
        case "sessions": sessions = ev["count"] as? Int ?? sessions
        case "links": phones = ev["count"] as? Int ?? phones
        case "pairing": showPair(ev)
        case "auth": if ev["method"] as? String == "pair-finish", ev["ok"] as? Bool == true { clearPair(); terminal.send("status") }
        case "reply":
            if let u = ev["url"] as? String, !u.isEmpty { showPair(ev) }
            else if let c = ev["sessions"] as? Int {
                sessions = c; phones = ev["links"] as? Int ?? 0; devices = ev["devices"] as? Int ?? 0
                if let g = ev["fullDiskAccess"] as? Bool { fda = g }; if ev["pairing"] is NSNull { clearPair() }
            }
        default: return
        }
        render()
    }
    private func showPair(_ ev: [String: Any]) {
        guard let u = ev["url"] as? String, let exp = ev["expiresAt"] as? Double else { return }
        let fresh = u != pairURL; pairURL = u; pairDate = Date(timeIntervalSince1970: exp / 1000)
        if fresh { pairImg = qrImage(u, points: 180) }
        pairWork?.cancel(); let w = DispatchWorkItem { [weak self] in self?.clearPair(); self?.render() }; pairWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + max(1, exp / 1000 - Date().timeIntervalSince1970), execute: w)
        if fresh { showWindow() }
    }
    private func clearPair() { pairWork?.cancel(); pairWork = nil; pairURL = nil; pairImg = nil; pairDate = nil }

    private func render() {
        let oText = orbitPaused ? "已暂停，手机暂时无法控制这台 Mac" : (["connected": "已连接，可以用手机控制", "starting": "正在连接中转服务器…", "connecting": "正在连接中转服务器…", "unconfigured": "还没有配对"][orbit.status] ?? "未连接，正在重试…")
        let tText = terminal.paused ? "已暂停，手机暂时连不上终端" : (["connected": "已连接，可以在手机上使用", "starting": "正在连接中转服务器…", "connecting": "正在连接中转服务器…", "restarting": "正在连接中转服务器…", "unconfigured": "还没有连接中转服务器", "failed": "无法启动，请检查 node 路径", "unsafe": "为安全起见没有启动（权限隔离失败）"][terminal.link] ?? "未连接，正在重试…")
        let links = (orbitPaused ? [] : [orbit.status]) + (terminal.paused ? [] : [terminal.link]), busy: Set<String> = ["starting", "connecting", "restarting"]
        let icon = links.isEmpty ? "pause.circle" : links.contains { $0 != "connected" && !busy.contains($0) } ? "exclamationmark.triangle" : links.contains { busy.contains($0) } ? "ellipsis.circle" : "dot.radiowaves.left.and.right"
        let tip = "远程控制：\(oText)\n终端：\(tText)"
        if icon != shownIcon || tip != shownTip {
            let img = NSImage(systemSymbolName: icon, accessibilityDescription: tip); img?.isTemplate = true
            statusItem.button?.image = img; statusItem.button?.toolTip = tip; shownIcon = icon; shownTip = tip
        }
        let tUp = terminal.link == "connected" && !terminal.paused
        oLine.title = "远程控制：\(oText)"; tLine.title = "终端：\(tText)"; cntLine.title = "\(sessions) 个会话 · \(phones) 个手机连接"; cntLine.isHidden = !tUp
        pairItem.isEnabled = tUp; oPauseItem.title = orbitPaused ? "恢复远程控制" : "暂停远程控制"; tPauseItem.title = terminal.paused ? "恢复终端" : "暂停终端"
        loginItem.state = loginOn ? .on : .off; keysItem.state = keysEnabled ? .on : .off
        let oDet = orbit.status == "unconfigured" ? "运行 MacRemote --setup wss://<中转域名>/agent/orbit 完成配对。" : "中转服务器：\(oRelay ?? "?")"
        let tDet = terminal.link == "unconfigured" ? "在 remote-term 目录运行 node agent/setup.js。" : terminal.link == "unsafe" ? "权限隔离失败，点「重启终端」重试。" : "中转服务器：\(tRelay ?? "?")。暂停或退出会结束所有会话。"
        statusWin?.update(icon: icon, oText: oText, oDet: oDet, oPaused: orbitPaused, oCfg: orbit.status != "unconfigured",
                          tText: tText, tDet: tDet, tPaused: terminal.paused, canRestart: !terminal.paused && terminal.link != "unconfigured", canPair: tUp,
                          counts: "\(sessions) 个会话 · \(phones) 个手机连接 · \(devices) 个已配对的通行密钥",
                          perms: [(axOk ? "已授权" : "未授权", axOk), (btSt, btSt == "已授权"), (autoSt, autoSt == "已授权"), (fda == nil ? "未检查" : fda! ? "已授权" : "未授权", fda == true)],
                          login: loginOn, pairImg: pairImg, pairDate: pairDate)
    }

    private func refreshCaches(perms: Bool) {
        loginOn = SMAppService.mainApp.status == .enabled; oRelay = relayHost(orbitConfig); tRelay = relayHost(terminalConfig)
        if perms {
            axOk = AXIsProcessTrusted()
            btSt = [CBManagerAuthorization.allowedAlways: "已授权", .denied: "已拒绝", .restricted: "受限制", .notDetermined: "未询问"][CBManager.authorization] ?? "未知"
            let t = NSAppleEventDescriptor(bundleIdentifier: "com.apple.systemevents")
            let st = Int(AEDeterminePermissionToAutomateTarget(t.aeDesc, AEEventClass(typeWildCard), AEEventID(typeWildCard), false))
            autoSt = st == Int(noErr) ? "已授权" : st == Int(errAEEventNotPermitted) ? "已拒绝" : st == Int(errAEEventWouldRequireUserConsent) ? "未询问" : "未检查"
        }
        if !orbitPaused && orbit.status == "unconfigured" && FileManager.default.fileExists(atPath: orbitConfig.path) { orbit.start() }
        if terminal.link == "unconfigured" { terminal.start() }
    }

    private func openPrivacy(_ a: String) { if let u = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(a)") { NSWorkspace.shared.open(u) } }
    @objc func requestAccessibility() { if !AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary) { openPrivacy("Privacy_Accessibility") }; refreshCaches(perms: true); render() }
    @objc func requestBluetooth() { if CBManager.authorization == .notDetermined { btPrompt = BluetoothPrompt { [weak self] in self?.btPrompt = nil; self?.refreshCaches(perms: true); self?.render() } } else { openPrivacy("Privacy_Bluetooth") } }
    @objc func requestAutomation() { uiQ.async { let r = execBin("/usr/bin/osascript", ["-e", "tell application \"System Events\" to get dark mode of appearance preferences"]); DispatchQueue.main.async { if !r.ok { self.openPrivacy("Privacy_Automation") }; self.refreshCaches(perms: true); self.render() } } }
    @objc func openFullDiskAccess() { openPrivacy("Privacy_AllFiles") }

    @objc func showWindow() {
        if statusWin == nil { statusWin = StatusWindowController(target: self); statusWin?.window.delegate = self }
        refreshCaches(perms: true); render(); terminal.send("status"); startPolling()
        if #available(macOS 14.0, *) { NSApp.activate() } else { NSApp.activate(ignoringOtherApps: true) }
        statusWin?.window.makeKeyAndOrderFront(nil)
    }
    private func startPolling() { pollTimer?.invalidate(); pollTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in self?.tick() }; pollTimer?.tolerance = 0.5 }
    private func tick() { refreshCaches(perms: true); terminal.send("status"); render() }

    @objc func openPanel() { guard let r = readJSON(orbitConfig)?["relayUrl"] as? String, var c = URLComponents(string: r) else { return }; c.scheme = c.scheme == "wss" ? "https" : "http"; c.path = "/"; if let u = c.url { NSWorkspace.shared.open(u) } }
    @objc func pair() { if terminal.link == "connected" && !terminal.paused { terminal.send("pair") } }
    @objc func toggleOrbitPause() { orbitPaused.toggle(); if orbitPaused { orbit.stop(); watchInput(false) } else { orbit.start() }; render() }
    @objc func toggleTerminalPause() { if !terminal.paused { guard confirmEnd("暂停") else { return }; clearPair() }; terminal.setPaused(!terminal.paused) }
    @objc func restartTerminal() { if confirmEnd("重启") { terminal.restart() } }
    private func confirmEnd(_ act: String) -> Bool {
        guard sessions > 0 else { return true }
        let a = NSAlert(); a.messageText = "\(act)会结束 \(sessions) 个会话"; a.informativeText = "会话里正在运行的程序会收到挂断信号并退出。"
        a.addButton(withTitle: act); a.addButton(withTitle: "取消"); a.alertStyle = .warning
        if #available(macOS 14.0, *) { NSApp.activate() } else { NSApp.activate(ignoringOtherApps: true) }
        return a.runModal() == .alertFirstButtonReturn
    }
    @objc func toggleLoginItem() {
        do { if !loginOn { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() } } catch { NSAlert(error: error).runModal() }
        loginOn = SMAppService.mainApp.status == .enabled; render()
    }
    @objc func openLogs() { try? FileManager.default.createDirectory(at: logDir, withIntermediateDirectories: true); NSWorkspace.shared.open(logDir) }
    @objc func quit() {
        guard confirmEnd("退出") else { return }
        quitting = true; watchInput(false); orbit.stop(); terminal.quit()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { NSApp.terminate(nil) }
        if !terminal.isRunning { NSApp.terminate(nil) }
    }
}

@main
enum MacRemoteMain {
    static func main() {
        let args = Array(CommandLine.arguments.dropFirst())
        if args.first == "--cli" { OrbitCore.runCLI(Array(args.dropFirst())) }
        if args.first == "--setup" { OrbitCore.runSetup(Array(args.dropFirst())) }
        if args.first == "--selftest" { OrbitCore.runSelftest() }
        if args.first == "--bench" {
            NSApplication.shared.setActivationPolicy(.prohibited)
            let core = OrbitCore(), t0 = CFAbsoluteTimeGetCurrent(), s0 = core.snapshot(), cold = (CFAbsoluteTimeGetCurrent() - t0) * 1000
            let runs = (0..<5).map { _ -> Double in core.invalidate(["native", "volume", "wifi", "dark", "stageManager", "proxy"]); let s = CFAbsoluteTimeGetCurrent(); _ = core.snapshot(); return (CFAbsoluteTimeGetCurrent() - s) * 1000 }
            print(String(format: "AFTER Orbit snapshot: cold=%.1fms, active-refresh avg=%.1fms (runs: %@), apps=%d",
                         cold, runs.reduce(0, +) / 5, runs.map { String(format: "%.1f", $0) }.joined(separator: ","), (s0["apps"] as? [[String: Any]])?.count ?? 0))
            exit(0)
        }
        let app = NSApplication.shared, del = AppDelegate(); app.delegate = del; app.setActivationPolicy(.accessory); app.run()
    }
}
