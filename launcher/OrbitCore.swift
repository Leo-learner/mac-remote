// OrbitCore — native macOS Orbit agent, controls, policy, DDC, and direct WebSocket client.
import AppKit
import ApplicationServices
import AudioToolbox
import CoreAudio
import CoreBluetooth
import CoreWLAN
import CryptoKit
import Darwin
import Foundation
import IOKit
import IOKit.ps
import SystemConfiguration

struct OrbitError: Error {
    let code: String, message: String
    init(_ code: String, _ message: String? = nil) { self.code = code; self.message = message ?? code }
}

@discardableResult
func execBin(_ path: String, _ args: [String], timeout: Double = 8.0) -> (ok: Bool, code: Int32, out: String, err: String, timedOut: Bool) {
    guard FileManager.default.isExecutableFile(atPath: path) else { return (false, -1, "", "missing \(path)", false) }
    let p = Process(), outP = Pipe(), errP = Pipe(), done = DispatchSemaphore(value: 0), g = DispatchGroup()
    p.executableURL = URL(fileURLWithPath: path); p.arguments = args; p.standardOutput = outP; p.standardError = errP
    p.terminationHandler = { _ in done.signal() }
    do { try p.run() } catch { return (false, -1, "", error.localizedDescription, false) }
    var outD = Data(), errD = Data()
    g.enter(); DispatchQueue.global().async { outD = outP.fileHandleForReading.readDataToEndOfFile(); g.leave() }
    g.enter(); DispatchQueue.global().async { errD = errP.fileHandleForReading.readDataToEndOfFile(); g.leave() }
    let to = done.wait(timeout: .now() + timeout) == .timedOut
    if to { p.terminate(); _ = done.wait(timeout: .now() + 0.5) }
    _ = g.wait(timeout: .now() + 1.0)
    let out = (String(data: outD, encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let err = (String(data: errD, encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return (!to && p.terminationStatus == 0, p.terminationStatus, out, err, to)
}

func execOrThrow(_ path: String, _ args: [String], timeout: Double = 8.0) throws -> String {
    let r = execBin(path, args, timeout: timeout)
    guard r.ok else {
        throw OrbitError(r.timedOut ? "timeout" : "command-failed",
                         "\(URL(fileURLWithPath: path).lastPathComponent): \(r.err.isEmpty ? (r.out.isEmpty ? "exit \(r.code)" : r.out) : r.err)")
    }
    return r.out
}

func portOpen(_ host: String, _ port: Int, timeoutMs: Int32 = 1000) -> Bool {
    guard (1...65535).contains(port) else { return false }
    let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { return false }
    defer { Darwin.close(fd) }
    _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
    var a = sockaddr_in(sin_len: UInt8(MemoryLayout<sockaddr_in>.size), sin_family: sa_family_t(AF_INET), sin_port: UInt16(port).bigEndian, sin_addr: in_addr(), sin_zero: (0,0,0,0,0,0,0,0))
    guard inet_pton(AF_INET, host, &a.sin_addr) == 1 else { return false }
    let rc = withUnsafePointer(to: &a) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
    if rc == 0 { return true }
    guard errno == EINPROGRESS else { return false }
    var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
    guard Darwin.poll(&pfd, 1, timeoutMs) > 0 else { return false }
    var err: Int32 = 0, len = socklen_t(MemoryLayout<Int32>.size)
    return getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) == 0 && err == 0
}

let mediaKeyCodes = ["play": 16, "next": 17, "prev": 18]

enum NativeMac {
    private static let sysAudio = AudioObjectID(kAudioObjectSystemObject)
    private static let dispLib = dlopen("/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices", RTLD_LAZY)
    private static let ioLib = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_LAZY)
    private static let btLib = dlopen("/System/Library/Frameworks/IOBluetooth.framework/IOBluetooth", RTLD_LAZY)
    private static let blueLight: (client: NSObject, cls: AnyClass)? = {
        guard let b = Bundle(path: "/System/Library/PrivateFrameworks/CoreBrightness.framework"), b.load(),
              let c = NSClassFromString("CBBlueLightClient") as? NSObject.Type else { return nil }
        return (c.init(), c)
    }()

    static func runningApps() -> [[String: Any]] {
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        return NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.map {
            ["name": $0.localizedName ?? $0.bundleIdentifier ?? "?", "bundleId": $0.bundleIdentifier ?? "",
             "pid": Int($0.processIdentifier), "path": $0.bundleURL?.path ?? "",
             "active": $0.processIdentifier == front, "hidden": $0.isHidden]
        }
    }

    static func installedApps() -> [[String: Any]] {
        let fm = FileManager.default
        var seen = Set<String>(), out: [[String: Any]] = []
        func add(_ path: String) {
            guard let id = Bundle(path: path)?.bundleIdentifier, seen.insert(id).inserted else { return }
            var name = fm.displayName(atPath: path); if name.hasSuffix(".app") { name.removeLast(4) }
            out.append(["name": name, "bundleId": id, "path": path])
        }
        func scan(_ dir: String, _ depth: Int) {
            for item in (try? fm.contentsOfDirectory(atPath: dir)) ?? [] where !item.hasPrefix(".") {
                let p = (dir as NSString).appendingPathComponent(item)
                if item.hasSuffix(".app") { add(p) }
                else if depth > 0 { var d: ObjCBool = false; if fm.fileExists(atPath: p, isDirectory: &d), d.boolValue { scan(p, depth - 1) } }
            }
        }
        for root in ["/Applications", "/System/Applications", NSHomeDirectory() + "/Applications"] { scan(root, 1) }
        add("/System/Library/CoreServices/Finder.app")
        return out.sorted { ($0["name"] as? String ?? "").localizedStandardCompare($1["name"] as? String ?? "") == .orderedAscending }
    }

    static func iconPNG(path: String, size: Int = 128) -> Data? {
        var d: ObjCBool = false
        guard path.hasSuffix(".app"), (16...512).contains(size), FileManager.default.fileExists(atPath: path, isDirectory: &d), d.boolValue,
              let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
        rep.size = NSSize(width: size, height: size)
        NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        NSWorkspace.shared.icon(forFile: path).draw(in: NSRect(x: 0, y: 0, width: size, height: size), from: .zero, operation: .copy, fraction: 1)
        NSGraphicsContext.restoreGraphicsState()
        return rep.representation(using: .png, properties: [:])
    }

    private static func aAddr(_ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal, _ el: AudioObjectPropertyElement = kAudioObjectPropertyElementMain) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: sel, mScope: scope, mElement: el)
    }
    private static func aU32(_ id: AudioObjectID, _ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> UInt32? {
        var a = aAddr(sel, scope), v: UInt32 = 0, s = UInt32(MemoryLayout<UInt32>.size)
        return AudioObjectGetPropertyData(id, &a, 0, nil, &s, &v) == noErr ? v : nil
    }
    private static func aStr(_ id: AudioObjectID, _ sel: AudioObjectPropertySelector) -> String? {
        var a = aAddr(sel), v: Unmanaged<CFString>?, s = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        return AudioObjectGetPropertyData(id, &a, 0, nil, &s, &v) == noErr ? (v?.takeRetainedValue() as String?) : nil
    }
    static func defaultOutputID() -> AudioDeviceID? { aU32(sysAudio, kAudioHardwarePropertyDefaultOutputDevice) }

    static func outputDeviceIDs() -> [AudioDeviceID] {
        var a = aAddr(kAudioHardwarePropertyDevices), sz: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(sysAudio, &a, 0, nil, &sz) == noErr else { return [] }
        var ids = [AudioDeviceID](repeating: 0, count: Int(sz) / MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(sysAudio, &a, 0, nil, &sz, &ids) == noErr else { return [] }
        return ids.filter { id in
            var sa = aAddr(kAudioDevicePropertyStreams, kAudioDevicePropertyScopeOutput), ss: UInt32 = 0
            return AudioObjectGetPropertyDataSize(id, &sa, 0, nil, &ss) == noErr && ss > 0 && aU32(id, kAudioDevicePropertyIsHidden) != 1
        }
    }

    static func outputDevices() -> [[String: Any]] {
        let cur = defaultOutputID()
        return outputDeviceIDs().compactMap { id in
            guard let uid = aStr(id, kAudioDevicePropertyDeviceUID) else { return nil }
            let t: String = switch aU32(id, kAudioDevicePropertyTransportType) ?? 0 {
            case kAudioDeviceTransportTypeBuiltIn: "builtin"
            case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE: "bluetooth"
            case kAudioDeviceTransportTypeHDMI, kAudioDeviceTransportTypeDisplayPort: "display"
            case kAudioDeviceTransportTypeUSB: "usb"
            case kAudioDeviceTransportTypeAirPlay: "airplay"
            case kAudioDeviceTransportTypeVirtual, kAudioDeviceTransportTypeAggregate: "virtual"
            default: "other"
            }
            return ["id": uid, "name": aStr(id, kAudioObjectPropertyName) ?? uid, "transport": t, "current": id == cur]
        }
    }

    static func setDefaultOutput(uid: String) throws {
        guard let target = outputDeviceIDs().first(where: { aStr($0, kAudioDevicePropertyDeviceUID) == uid }) else { throw OrbitError("no-such-device") }
        var a = aAddr(kAudioHardwarePropertyDefaultOutputDevice), dev = target
        guard AudioObjectSetPropertyData(sysAudio, &a, 0, nil, UInt32(MemoryLayout<AudioDeviceID>.size), &dev) == noErr else { throw OrbitError("command-failed") }
    }

    static func getVolume() -> [String: Any] {
        guard let dev = defaultOutputID() else { return ["volume": NSNull(), "muted": false] }
        var vol: Float32 = 0, sz = UInt32(MemoryLayout<Float32>.size), volVal: Any = NSNull()
        for (sel, el) in [(kAudioHardwareServiceDeviceProperty_VirtualMainVolume, kAudioObjectPropertyElementMain), (kAudioDevicePropertyVolumeScalar, 1)] {
            var a = aAddr(sel, kAudioDevicePropertyScopeOutput, el)
            if AudioObjectHasProperty(dev, &a), AudioObjectGetPropertyData(dev, &a, 0, nil, &sz, &vol) == noErr { volVal = Int((vol * 100).rounded()); break }
        }
        var ma = aAddr(kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput), m: UInt32 = 0, ms = UInt32(MemoryLayout<UInt32>.size)
        let muted = AudioObjectHasProperty(dev, &ma) && AudioObjectGetPropertyData(dev, &ma, 0, nil, &ms, &m) == noErr && m != 0
        return ["volume": volVal, "muted": muted]
    }

    static func setVolume(_ pct: Int) throws {
        if let dev = defaultOutputID() {
            var s = Float32(max(0, min(100, pct))) / 100, a = aAddr(kAudioHardwareServiceDeviceProperty_VirtualMainVolume, kAudioDevicePropertyScopeOutput), ok: DarwinBoolean = false
            if AudioObjectHasProperty(dev, &a), AudioObjectIsPropertySettable(dev, &a, &ok) == noErr, ok.boolValue,
               AudioObjectSetPropertyData(dev, &a, 0, nil, UInt32(MemoryLayout<Float32>.size), &s) == noErr { return }
        }
        _ = try execOrThrow("/usr/bin/osascript", ["-e", "on run argv", "-e", "set volume output volume (item 1 of argv as integer)", "-e", "end run", String(pct)])
    }

    static func setMute(_ on: Bool) throws {
        if let dev = defaultOutputID() {
            var v: UInt32 = on ? 1 : 0, a = aAddr(kAudioDevicePropertyMute, kAudioDevicePropertyScopeOutput), ok: DarwinBoolean = false
            if AudioObjectHasProperty(dev, &a), AudioObjectIsPropertySettable(dev, &a, &ok) == noErr, ok.boolValue,
               AudioObjectSetPropertyData(dev, &a, 0, nil, UInt32(MemoryLayout<UInt32>.size), &v) == noErr { return }
        }
        _ = try execOrThrow("/usr/bin/osascript", ["-e", on ? "set volume with output muted" : "set volume without output muted"])
    }

    static func postMediaKey(_ key: String) throws {
        guard let code = mediaKeyCodes[key] else { throw OrbitError("unknown-media-key") }
        guard AXIsProcessTrusted() else { throw OrbitError("accessibility-not-granted") }
        for down in [true, false] {
            NSEvent.otherEvent(with: .systemDefined, location: .zero, modifierFlags: .init(rawValue: down ? 0xa00 : 0xb00),
                               timestamp: 0, windowNumber: 0, context: nil, subtype: 8, data1: (code << 16) | ((down ? 0xa : 0xb) << 8), data2: -1)?.cgEvent?.post(tap: .cghidEventTap)
        }
    }

    static func nightShiftStatus() -> [String: Any]? {
        guard let blc = blueLight, let m = class_getInstanceMethod(blc.cls, NSSelectorFromString("getBlueLightStatus:")) else { return nil }
        typealias Fn = @convention(c) (AnyObject, Selector, UnsafeMutableRawPointer) -> Bool
        let buf = UnsafeMutableRawPointer.allocate(byteCount: 256, alignment: 16); defer { buf.deallocate() }
        buf.initializeMemory(as: UInt8.self, repeating: 0, count: 256)
        guard unsafeBitCast(method_getImplementation(m), to: Fn.self)(blc.client, NSSelectorFromString("getBlueLightStatus:"), buf) else { return nil }
        return ["active": buf.load(fromByteOffset: 0, as: UInt8.self) != 0, "enabled": buf.load(fromByteOffset: 1, as: UInt8.self) != 0, "mode": Int(buf.load(fromByteOffset: 4, as: Int32.self))]
    }

    static func setNightShift(_ on: Bool) throws {
        guard let blc = blueLight, let m = class_getInstanceMethod(blc.cls, NSSelectorFromString("setEnabled:")) else { throw OrbitError("nightshift-unavailable") }
        typealias Fn = @convention(c) (AnyObject, Selector, Bool) -> Bool
        _ = unsafeBitCast(method_getImplementation(m), to: Fn.self)(blc.client, NSSelectorFromString("setEnabled:"), on)
    }

    static func builtinBrightness(_ id: CGDirectDisplayID) -> Int? {
        guard let h = dispLib, let sym = dlsym(h, "DisplayServicesGetBrightness") else { return nil }
        typealias Fn = @convention(c) (CGDirectDisplayID, UnsafeMutablePointer<Float>) -> Int32
        var v: Float = 0
        return unsafeBitCast(sym, to: Fn.self)(id, &v) == 0 ? Int((v * 100).rounded()) : nil
    }

    static func setBuiltinBrightness(_ id: CGDirectDisplayID, _ pct: Int) throws {
        guard CGDisplayIsBuiltin(id) != 0 else { throw OrbitError("no-such-display") }
        guard let h = dispLib, let sym = dlsym(h, "DisplayServicesSetBrightness") else { throw OrbitError("command-failed") }
        typealias Fn = @convention(c) (CGDirectDisplayID, Float) -> Int32
        guard unsafeBitCast(sym, to: Fn.self)(id, Float(pct) / 100) == 0 else { throw OrbitError("command-failed") }
    }

    static func onlineDisplays() -> [(id: CGDirectDisplayID, name: String, builtin: Bool)] {
        var ids = [CGDirectDisplayID](repeating: 0, count: 16), n: UInt32 = 0
        guard CGGetOnlineDisplayList(16, &ids, &n) == .success else { return [] }
        let names = Dictionary(NSScreen.screens.compactMap { s -> (CGDirectDisplayID, String)? in (s.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber).map { ($0.uint32Value, s.localizedName) } }, uniquingKeysWith: { a, _ in a })
        return ids.prefix(Int(n)).map { ($0, names[$0] ?? "Display \($0)", CGDisplayIsBuiltin($0) != 0) }
    }

    private static func avService() -> CFTypeRef? {
        guard let h = ioLib, let sym = dlsym(h, "IOAVServiceCreate") else { return nil }
        typealias Fn = @convention(c) (CFAllocator?) -> Unmanaged<CFTypeRef>?
        return unsafeBitCast(sym, to: Fn.self)(kCFAllocatorDefault)?.takeRetainedValue()
    }

    static func ddcSend(_ svc: CFTypeRef, _ payload: [UInt8]) -> Bool {
        guard let h = ioLib, let sym = dlsym(h, "IOAVServiceWriteI2C") else { return false }
        typealias Fn = @convention(c) (CFTypeRef, UInt32, UInt32, UnsafeMutableRawPointer, UInt32) -> Int32
        var pkt = [0x80 | UInt8(payload.count)] + payload; pkt.append(pkt.reduce(0x6E ^ 0x51, ^))
        return pkt.withUnsafeMutableBufferPointer { unsafeBitCast(sym, to: Fn.self)(svc, 0x37, 0x51, $0.baseAddress!, UInt32($0.count)) == 0 }
    }

    static func ddcWrite(feature: UInt8, value: UInt16, twice: Bool) -> Bool {
        guard let svc = avService() else { return false }
        let p: [UInt8] = [0x03, feature, UInt8(value >> 8), UInt8(value & 0xFF)]
        var ok = false
        for _ in 0..<(twice ? 2 : 1) { if twice { usleep(20_000) }; ok = ddcSend(svc, p) || ok }
        return ok
    }

    static func ddcRead(feature: UInt8) -> (current: Int, max: Int)? {
        guard let svc = avService(), let h = ioLib, let sym = dlsym(h, "IOAVServiceReadI2C") else { return nil }
        typealias Fn = @convention(c) (CFTypeRef, UInt32, UInt32, UnsafeMutableRawPointer, UInt32) -> Int32
        let rd = unsafeBitCast(sym, to: Fn.self)
        for i in 0..<3 {
            if i > 0 { usleep(50_000) }
            guard ddcSend(svc, [0x01, feature]) else { continue }
            usleep(40_000)
            var r = [UInt8](repeating: 0, count: 12)
            let ok = r.withUnsafeMutableBufferPointer { rd(svc, 0x37, 0x51, $0.baseAddress!, UInt32($0.count)) == 0 }
            if ok, r[0] == 0x6E, r[1] == 0x88, r[2] == 0x02, r[3] == 0x00, r[4] == feature, r[0..<10].reduce(UInt8(0x50), ^) == r[10] {
                return (Int(r[8]) << 8 | Int(r[9]), Int(r[6]) << 8 | Int(r[7]))
            }
        }
        return nil
    }

    static func computerName() -> String? { SCDynamicStoreCopyComputerName(nil, nil) as String? }
    static func getDark() -> Bool { UserDefaults.standard.string(forKey: "AppleInterfaceStyle") == "Dark" }
    static func getStageManager() -> Bool? {
        guard let v = CFPreferencesCopyAppValue("GloballyEnabled" as CFString, "com.apple.WindowManager" as CFString) else { return nil }
        return (v as? Bool) ?? (v as? NSNumber)?.boolValue
    }
    static func uplinkInterface() -> String? {
        guard let st = SCDynamicStoreCreate(nil, "MacRemote" as CFString, nil, nil),
              let d = SCDynamicStoreCopyValue(st, "State:/Network/Global/IPv4" as CFString) as? [String: Any] else { return nil }
        return d["PrimaryInterface"] as? String
    }
    static func getWifi() -> [String: Any]? {
        if let i = CWWiFiClient.shared().interface(), let d = i.interfaceName { return ["device": d, "on": i.powerOn()] }
        let r = execBin("/usr/sbin/networksetup", ["-getairportpower", "en0"])
        return r.ok ? ["device": "en0", "on": r.out.lowercased().hasSuffix("on")] : nil
    }
    static func getBluetooth() -> [String: Any]? {
        guard CBManager.authorization == .allowedAlways else { return nil }
        if let h = btLib, let sym = dlsym(h, "IOBluetoothPreferenceGetControllerPowerState") {
            let v = unsafeBitCast(sym, to: (@convention(c) () -> Int32).self)()
            if v == 0 || v == 1 { return ["on": v == 1] }
        }
        let r = execBin("/opt/homebrew/bin/blueutil", ["--power"], timeout: 4)
        return r.ok && (r.out == "0" || r.out == "1") ? ["on": r.out == "1"] : nil
    }
    static func setBluetooth(_ on: Bool) throws {
        guard CBManager.authorization == .allowedAlways else { throw OrbitError("command-failed", "Bluetooth not authorized") }
        if let h = btLib, let sym = dlsym(h, "IOBluetoothPreferenceSetControllerPowerState") {
            unsafeBitCast(sym, to: (@convention(c) (Int32) -> Void).self)(on ? 1 : 0); return
        }
        _ = try execOrThrow("/opt/homebrew/bin/blueutil", ["--power", on ? "1" : "0"])
    }
    static func battery() -> [String: Any]? {
        guard let snap = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let list = IOPSCopyPowerSourcesList(snap)?.takeRetainedValue() as? [CFTypeRef] else { return nil }
        for src in list {
            guard let d = IOPSGetPowerSourceDescription(snap, src)?.takeUnretainedValue() as? [String: Any],
                  let cur = d[kIOPSCurrentCapacityKey] as? Int, let mx = d[kIOPSMaxCapacityKey] as? Int, mx > 0 else { continue }
            let ac = (d[kIOPSPowerSourceStateKey] as? String) == kIOPSACPowerValue
            let st = (d[kIOPSIsChargedKey] as? Bool) == true ? "charged" : (d[kIOPSIsChargingKey] as? Bool) == true ? "charging" : (ac ? "AC attached" : "discharging")
            return ["percent": Int((Double(cur) / Double(mx) * 100).rounded()), "state": st, "onAC": ac]
        }
        return nil
    }
}

// MARK: - Pure Parsers & Policy

enum OrbitLogic {
    static let protectedApps: Set<String> = ["dev.mac-remote.launcher", "io.github.clash-verge-rev.clash-verge-rev", "io.github.zzzgydi.clash-verge"]
    static func cap(_ pat: String, _ text: String) -> String? {
        guard let re = try? NSRegularExpression(pattern: pat), let m = re.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let r = Range(m.range(at: 1), in: text) else { return nil }
        return String(text[r]).trimmingCharacters(in: .whitespaces)
    }
    static func match(_ pat: String, _ s: String) -> Bool {
        (try? NSRegularExpression(pattern: pat))?.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
    }
    static func parseClashSettings(_ yaml: String) -> (host: String, port: Int, pac: Bool)? {
        let f: (String) -> String? = { cap("(?m)^\($0):[ \\t]*['\"]?([^'\"\\s#]+)", yaml) }
        let host = f("proxy_host") ?? "127.0.0.1", port = Int(f("verge_mixed_port") ?? "7897") ?? -1
        return match("^[A-Za-z0-9.:-]+$", host) && (1...65535).contains(port) ? (host, port, f("proxy_auto_config") == "true") : nil
    }
    static func parseProxyDict(_ d: [String: Any], host: String, port: Int) -> (on: Bool, elsewhere: Bool) {
        var en = 0, hit = 0
        for (ek, hk, pk) in [("HTTPEnable", "HTTPProxy", "HTTPPort"), ("HTTPSEnable", "HTTPSProxy", "HTTPSPort"), ("SOCKSEnable", "SOCKSProxy", "SOCKSPort")] {
            if (d[ek] as? Int) == 1 { en += 1; if (d[hk] as? String) == host && (d[pk] as? Int) == port { hit += 1 } }
        }
        return (hit > 0, hit < en)
    }
    static func parseLaunchctlJob(_ t: String) -> (state: String, pid: Int?)? {
        cap("(?m)^\\tstate = (.+)$", t).map { ($0, cap("(?m)^\\tpid = (\\d+)$", t).flatMap(Int.init)) }
    }
    static func sandboxProfile(_ a: [String]?) -> String? { (a?.count ?? 0) >= 3 && a![0] == "/usr/bin/sandbox-exec" && a![1] == "-f" && !a![2].isEmpty ? a![2] : nil }
    static func gatewayPort(_ a: [String]?) -> Int { a.flatMap { x in x.firstIndex(of: "--port").flatMap { $0 + 1 < x.count ? Int(x[$0 + 1]) : nil } }.flatMap { (1...65535).contains($0) ? $0 : nil } ?? 18789 }
    static func egressPort(_ yaml: String?) -> Int { yaml.flatMap { cap("(?m)^mixed-port:[ \\t]*(\\d+)", $0).flatMap(Int.init) }.flatMap { (1...65535).contains($0) ? $0 : nil } ?? 7899 }
    static func confirmedReply(_ replies: [Int], limit: Int) -> Int? {
        var cnt: [Int: Int] = [:], best: Int? = nil, bc = 1
        for v in replies where v > 0 && v <= limit { let c = (cnt[v] ?? 0) + 1; cnt[v] = c; if c > bc { best = v; bc = c } }
        return best
    }
    static func settleReading(_ replies: [Int], limit: Int, known: Int?) -> Int? { confirmedReply(replies, limit: limit) ?? known ?? replies.last { $0 > 0 && $0 <= limit } }

    static func validate(_ action: String, _ raw: [String: Any]) throws -> [String: Any] {
        func reqB(_ k: String) throws -> Bool { guard let n = raw[k] as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { throw OrbitError("bad-params", "not-bool:\(k)") }; return n.boolValue }
        func reqI(_ k: String, _ lo: Int, _ hi: Int) throws -> Int { guard let n = raw[k] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), floor(n.doubleValue) == n.doubleValue, (lo...hi).contains(n.intValue) else { throw OrbitError("bad-params", "out-of-range:\(k)") }; return n.intValue }
        func reqS(_ k: String, _ mx: Int, _ ok: (String) -> Bool) throws -> String { guard let s = raw[k] as? String, !s.isEmpty, s.count <= mx, ok(s) else { throw OrbitError("bad-params", "bad-string:\(k)") }; return s }
        func only(_ ks: Set<String>) throws { for k in raw.keys where !ks.contains(k) { throw OrbitError("bad-params", "unexpected:\(k)") } }
        switch action {
        case "state.get", "apps.installed": try only([]); return [:]
        case "apps.icon", "apps.open", "apps.activate": try only(["bundleId"]); return ["bundleId": try reqS("bundleId", 255) { match("^[A-Za-z0-9][A-Za-z0-9._-]*$", $0) }]
        case "apps.hide", "apps.quit", "apps.forceQuit": try only(["pid"]); return ["pid": try reqI("pid", 1, 99_999_999)]
        case "wifi.set":
            try only(["on", "restoreAfterSec"]); var o: [String: Any] = ["on": try reqB("on")]
            if raw["restoreAfterSec"] != nil { o["restoreAfterSec"] = try reqI("restoreAfterSec", 1, 86_400) }; return o
        case "bluetooth.set", "proxy.set", "openclaw.set", "display.awake.set", "display.dark.set", "display.nightShift.set", "display.stageManager.set", "sound.mute.set":
            try only(["on"]); return ["on": try reqB("on")]
        case "display.brightness.set": try only(["display", "value"]); return ["display": try reqS("display", 24) { match("^(ddc|builtin):\\d{1,10}$", $0) }, "value": try reqI("value", 0, 100)]
        case "sound.volume.set": try only(["value"]); return ["value": try reqI("value", 0, 100)]
        case "sound.output.set": try only(["id"]); return ["id": try reqS("id", 256) { !$0.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7f } }]
        case "media.key": try only(["key"]); return ["key": try reqS("key", 16) { mediaKeyCodes[$0] != nil }]
        default: throw OrbitError("bad-params", "unknown-action")
        }
    }

    enum PolicyResult: Equatable { case allow, deny(String), confirm(String) }
    static func assessRisk(_ action: String, _ params: [String: Any], runningApps: [[String: Any]]) -> PolicyResult {
        if action == "wifi.set" { return (params["on"] as? Bool) == false ? .deny("Wi-Fi 不能远程关闭，关掉后这台 Mac 就失联了") : .allow }
        if action == "apps.quit" || action == "apps.forceQuit" {
            let app = runningApps.first { ($0["pid"] as? Int) == (params["pid"] as? Int) }
            if let bid = app?["bundleId"] as? String, protectedApps.contains(bid) { return .deny("「\(app?["name"] as? String ?? bid)」受保护，不能远程退出") }
            return action == "apps.forceQuit" ? .confirm("强制退出「\(app?["name"] as? String ?? "这个应用")」会丢失未保存的内容") : .allow
        }
        return .allow
    }
}

// MARK: - OrbitCore Runtime

final class OrbitCore: NSObject, URLSessionWebSocketDelegate {
    static let version = "0.2.0"
    static let readOnly: Set<String> = ["state.get", "apps.installed", "apps.icon"]
    static let clashPath = NSHomeDirectory() + "/Library/Application Support/io.github.clash-verge-rev.clash-verge-rev/verge.yaml"
    static let agentsDir = NSHomeDirectory() + "/Library/LaunchAgents"
    static let egressCfg = NSHomeDirectory() + "/Library/Application Support/openclaw-egress/config.yaml"
    static let iconDir = NSHomeDirectory() + "/Library/Caches/MacRemote/icons"

    let configURL: URL, log: AgentLog?
    var onStatus: ((String) -> Void)?, onWatchInput: ((Bool) -> Void)?, onDisplayAwake: ((Bool) -> Void)?
    var onBrightness: ((String, Int) -> Void)?, onOpenClaw: (([String: Any]?) -> Void)?

    private let q = DispatchQueue(label: "dev.mac-remote.orbit", qos: .userInitiated)
    private let ddcQ = DispatchQueue(label: "dev.mac-remote.ddc", qos: .userInitiated)
    private let lock = NSLock()
    private var cache: [String: (at: Date, val: Any?, fail: Bool)] = [:]
    private var installedCache: (at: Date, list: [[String: Any]]) = (.distantPast, []), icons: [String: String] = [:]
    private var ddcMax: [Int: Int] = [:], ddcLevel: [Int: (level: Int, at: Date, written: Bool)] = [:], ddcFail = 0, ddcWorks = false
    private var standby = false, viewers = 0, lastSent = "", stopped = true, linkStatus = "starting", retryDelay = 1.0
    private var pollTimer: DispatchSourceTimer?, pingTimer: DispatchSourceTimer?, debounceWork: DispatchWorkItem?, retryWork: DispatchWorkItem?
    private var wsSession: URLSession?, wsTask: URLSessionWebSocketTask?

    var isRunning: Bool { !stopped }
    var status: String { linkStatus }
    var standbyMarker: String { configURL.deletingLastPathComponent().appendingPathComponent("display-standby").path }
    var auditPath: String { configURL.deletingLastPathComponent().appendingPathComponent("audit.jsonl").path }

    init(configURL: URL? = nil, log: AgentLog? = nil) {
        let env = ProcessInfo.processInfo.environment["MAC_REMOTE_CONFIG"]
        self.configURL = (env?.isEmpty == false ? URL(fileURLWithPath: env!) : nil) ?? configURL
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/MacRemote/agent.json")
        self.log = log
        super.init()
    }

    func loadConfig() -> (relayUrl: String, deviceToken: String)? {
        guard let d = try? Data(contentsOf: configURL), let j = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
              let u = j["relayUrl"] as? String, let t = j["deviceToken"] as? String, (u.hasPrefix("ws://") || u.hasPrefix("wss://")), !t.isEmpty else { return nil }
        return (u, t)
    }

    func start() {
        guard stopped else { return }
        guard let cfg = loadConfig() else { setStatus("unconfigured"); return }
        stopped = false; retryDelay = 1.0; log?.agentStarting()
        logEvent("started", ["version": Self.version, "relay": URL(string: cfg.relayUrl)?.host ?? "?"])
        let nc = NSWorkspace.shared.notificationCenter
        for n in [NSWorkspace.didLaunchApplicationNotification, NSWorkspace.didTerminateApplicationNotification,
                  NSWorkspace.didActivateApplicationNotification, NSWorkspace.didHideApplicationNotification, NSWorkspace.didUnhideApplicationNotification] {
            nc.addObserver(forName: n, object: nil, queue: nil) { [weak self] _ in
                guard let self, self.viewers > 0 else { return }; self.invalidate(["native"]); self.pushSoon()
            }
        }
        DistributedNotificationCenter.default().addObserver(forName: .init("AppleInterfaceThemeChangedNotification"), object: nil, queue: nil) { [weak self] _ in
            guard let self, self.viewers > 0 else { return }; self.invalidate(["dark"]); self.pushSoon()
        }
        if FileManager.default.fileExists(atPath: standbyMarker) { standby = true; DispatchQueue.main.async { self.onWatchInput?(true) } }
        connect(cfg)
    }

    func stop() {
        guard !stopped else { return }
        stopped = true; viewers = 0
        retryWork?.cancel(); pingTimer?.cancel(); pollTimer?.cancel(); debounceWork?.cancel()
        wsTask?.cancel(with: .normalClosure, reason: nil); wsTask = nil; wsSession?.invalidateAndCancel(); wsSession = nil
    }

    private func pushSoon() {
        q.async { [weak self] in
            guard let self else { return }
            self.debounceWork?.cancel()
            let w = DispatchWorkItem { [weak self] in _ = self?.pushState(force: false) }
            self.debounceWork = w; self.q.asyncAfter(deadline: .now() + 0.08, execute: w)
        }
    }

    private func setStatus(_ s: String, details: [String: Any] = [:]) {
        linkStatus = s; var ev = details; ev["status"] = s; logEvent("status", ev)
        DispatchQueue.main.async { self.onStatus?(s) }
    }
    private func logEvent(_ name: String, _ details: [String: Any] = [:]) {
        guard let log else { return }
        var obj = details; obj["event"] = name; obj["ts"] = Int(Date().timeIntervalSince1970 * 1000)
        if let d = try? JSONSerialization.data(withJSONObject: obj) { log.record(d, obj) }
    }

    private func connect(_ cfg: (relayUrl: String, deviceToken: String)) {
        guard !stopped, let url = URL(string: cfg.relayUrl) else { return }
        setStatus("connecting")
        let sc = URLSessionConfiguration.ephemeral; sc.connectionProxyDictionary = [:]; sc.timeoutIntervalForRequest = 10
        wsSession?.invalidateAndCancel()
        let sess = URLSession(configuration: sc, delegate: self, delegateQueue: nil); wsSession = sess
        var req = URLRequest(url: url, timeoutInterval: 10); req.setValue("Bearer \(cfg.deviceToken)", forHTTPHeaderField: "Authorization")
        let task = sess.webSocketTask(with: req); task.maximumMessageSize = 8 << 20; wsTask = task; task.resume()
        recvLoop(task, cfg)
    }

    func urlSession(_ s: URLSession, webSocketTask t: URLSessionWebSocketTask, didOpenWithProtocol p: String?) {
        guard t === wsTask else { return }
        retryDelay = 1.0; lastSent = ""; sendWS(["type": "hello", "version": Self.version]); setStatus("connected")
        pingTimer?.cancel()
        let pt = DispatchSource.makeTimerSource(queue: q); pt.schedule(deadline: .now() + 20, repeating: 20)
        pt.setEventHandler { [weak self, weak t] in
            guard let self, let t, t === self.wsTask else { return }
            t.sendPing { if $0 != nil { t.cancel(with: .goingAway, reason: nil); self.disconnected(1006) } }
        }
        pingTimer = pt; pt.resume()
        q.async { _ = self.pushState(force: true) }
    }
    func urlSession(_ s: URLSession, webSocketTask t: URLSessionWebSocketTask, didCloseWith c: URLSessionWebSocketTask.CloseCode, reason: Data?) { if t === wsTask { disconnected(c.rawValue) } }
    func urlSession(_ s: URLSession, task t: URLSessionTask, didCompleteWithError err: Error?) {
        if t === wsTask, let err { logEvent("status", ["status": "error", "message": err.localizedDescription]); disconnected(1006) }
    }

    private func disconnected(_ code: Int) {
        q.async { [weak self] in
            guard let self, self.wsTask != nil else { return }
            self.pingTimer?.cancel(); self.pingTimer = nil; self.wsTask = nil
            self.setStatus("disconnected", details: ["code": code])
            guard !self.stopped, let cfg = self.loadConfig() else { return }
            let delay = self.retryDelay * Double.random(in: 0.8...1.2); self.retryDelay = min(self.retryDelay * 2, 30)
            let w = DispatchWorkItem { [weak self] in self?.connect(cfg) }
            self.retryWork = w; self.q.asyncAfter(deadline: .now() + delay, execute: w)
        }
    }

    private func recvLoop(_ task: URLSessionWebSocketTask, _ cfg: (relayUrl: String, deviceToken: String)) {
        task.receive { [weak self] res in
            guard let self, task === self.wsTask else { return }
            switch res {
            case .success(.string(let txt)): self.onMessage(txt); self.recvLoop(task, cfg)
            case .success(.data(let d)): if let txt = String(data: d, encoding: .utf8) { self.onMessage(txt) }; self.recvLoop(task, cfg)
            default: self.disconnected(1006)
            }
        }
    }

    private func onMessage(_ text: String) {
        guard let d = text.data(using: .utf8), let msg = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any], let type = msg["type"] as? String else { return }
        if type == "viewers" {
            q.async { [weak self] in
                guard let self else { return }
                let n = msg["count"] as? Int ?? 0, wasIdle = self.viewers == 0; self.viewers = n
                if wasIdle && n > 0 { _ = self.pushState(force: false) }
                self.pollTimer?.cancel(); self.pollTimer = nil
                guard n > 0, !self.stopped else { return }
                let t = DispatchSource.makeTimerSource(queue: self.q); t.schedule(deadline: .now() + 3, repeating: 3)
                t.setEventHandler { [weak self] in _ = self?.pushState(force: false) }
                self.pollTimer = t; t.resume()
            }
        } else if type == "rpc", let id = msg["id"] as? String, let act = msg["action"] as? String {
            q.async {
                do {
                    let res = try self.dispatch(act, msg["params"] as? [String: Any] ?? [:], confirmed: msg["confirmed"] as? Bool == true, via: msg["meta"])
                    var rep: [String: Any] = ["type": "result", "id": id, "ok": true, "result": res]
                    if !Self.readOnly.contains(act) && ((res as? [String: Any])?["needsConfirm"] as? Bool != true) { rep["state"] = self.pushState(force: true) }
                    self.sendWS(rep)
                } catch let e as OrbitError { self.sendWS(["type": "result", "id": id, "ok": false, "error": e.code, "message": e.message]) }
                catch { self.logEvent("error", ["action": act, "message": error.localizedDescription]); self.sendWS(["type": "result", "id": id, "ok": false, "error": "internal", "message": error.localizedDescription]) }
            }
        }
    }

    private func sendWS(_ obj: [String: Any]) {
        guard let t = wsTask, let d = try? JSONSerialization.data(withJSONObject: obj), let s = String(data: d, encoding: .utf8) else { return }
        t.send(.string(s)) { _ in }
    }

    @discardableResult
    private func pushState(force: Bool) -> [String: Any] {
        let snap = snapshot(); var kObj = snap; kObj["ts"] = 0
        let key = (try? JSONSerialization.data(withJSONObject: kObj, options: .sortedKeys)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
        if force || key != lastSent { lastSent = key; sendWS(["type": "state", "state": snap]) }
        return snap
    }

    private func cached(_ name: String, ttl: Double, retryFail: Double? = nil, bg: Bool = false, _ read: @escaping () -> Any?) -> Any? {
        lock.lock(); let entry = cache[name]; lock.unlock()
        if let e = entry {
            if Date().timeIntervalSince(e.at) < (e.fail ? (retryFail ?? ttl) : ttl) { return e.val }
            if bg { DispatchQueue.global(qos: .utility).async { let v = read(); self.lock.lock(); self.cache[name] = (Date(), v, v == nil); self.lock.unlock() }; return e.val }
        }
        let v = read(); lock.lock(); cache[name] = (Date(), v, v == nil); lock.unlock(); return v
    }

    func invalidate(_ names: [String]) { lock.lock(); names.forEach { cache.removeValue(forKey: $0) }; lock.unlock() }
    func cachedDdcScreens() -> [[String: Any]] { (cached("ddc", ttl: 30, bg: true) { self.readDdcScreens() } as? [[String: Any]]) ?? [] }
    func cachedOpenClaw() -> [String: Any]? { cached("openclaw", ttl: 3) { self.getOpenClaw() } as? [String: Any] }

    func snapshot() -> [String: Any] {
        let nat = (cached("native", ttl: 1) {
            var d: [String: Any] = ["apps": NativeMac.runningApps(), "audioOutputs": NativeMac.outputDevices(),
                                    "displays": NativeMac.onlineDisplays(), "axTrusted": AXIsProcessTrusted()]
            if let ns = NativeMac.nightShiftStatus() { d["nightShift"] = ns }; return d
        } as? [String: Any]) ?? [:]
        let vol = (cached("volume", ttl: 1) { NativeMac.getVolume() } as? [String: Any]) ?? ["volume": NSNull(), "muted": false]
        let wifi = cached("wifi", ttl: 1) { NativeMac.getWifi() } as? [String: Any]
        let up = cached("uplink", ttl: 15) { NativeMac.uplinkInterface() } as? String
        let bt = cached("bluetooth", ttl: 10, retryFail: 300) { NativeMac.getBluetooth() } as? [String: Any]
        let px = cached("proxy", ttl: 5) { self.getSystemProxy() } as? [String: Any]
        let oc = cachedOpenClaw()
        let dark = (cached("dark", ttl: 5) { NativeMac.getDark() } as? Bool) ?? false
        let stage = cached("stageManager", ttl: 5) { NativeMac.getStageManager() } as? Bool
        let ddc = cachedDdcScreens()
        let batt = cached("battery", ttl: 60) { NativeMac.battery() } as? [String: Any]
        let host = cached("host", ttl: 3600) { NativeMac.computerName() } as? String
        let screens = ((nat["displays"] as? [(id: CGDirectDisplayID, name: String, builtin: Bool)]) ?? []).compactMap { d -> [String: Any]? in
            guard d.builtin, let b = NativeMac.builtinBrightness(d.id) else { return nil }
            return ["id": "builtin:\(d.id)", "name": d.name, "brightness": b, "kind": "builtin"]
        } + ddc
        var wOut: Any = NSNull(); if var w = wifi { w["isUplink"] = (w["device"] as? String) == up; wOut = w }
        var sOut = vol; sOut["outputs"] = nat["audioOutputs"] ?? []
        let jn: (Any?) -> Any = { $0 ?? NSNull() }
        return [
            "ts": Int(Date().timeIntervalSince1970 * 1000), "host": ["name": jn(host)],
            "capabilities": ["bluetooth": bt != nil, "systemProxy": px != nil, "openclaw": oc != nil, "brightness": !screens.isEmpty,
                             "nightShift": nat["nightShift"] != nil, "stageManager": stage != nil, "mediaKeys": (nat["axTrusted"] as? Bool) == true],
            "network": ["wifi": wOut, "uplink": jn(up), "bluetooth": jn(bt), "proxy": jn(px)],
            "display": ["dark": dark, "nightShift": jn(nat["nightShift"]), "stageManager": jn(stage), "screens": screens],
            "services": ["openclaw": jn(oc)], "sound": sOut, "apps": nat["apps"] ?? [], "battery": jn(batt),
        ]
    }

    private func readDdcScreens() -> [[String: Any]] {
        let ext = NativeMac.onlineDisplays().filter { !$0.builtin }
        guard !ext.isEmpty else { return [] }
        if ext.count == 1 && (ddcWorks || ddcFail < 3) {
            let last = ddcLevel[1]
            if let l = last, l.written, Date().timeIntervalSince(l.at) <= 10 {
                return [["id": "ddc:1", "name": ext[0].name, "brightness": min(100, Int((Double(l.level) / Double(ddcMax[1] ?? 100) * 100).rounded())), "kind": "ddc"]]
            }
            if let r: (current: Int, max: Int) = ddcQ.sync(execute: { let x = NativeMac.ddcRead(feature: 0x10); usleep(60_000); return x }), r.max > 0 {
                ddcWorks = true; ddcFail = 0; ddcMax[1] = r.max; ddcLevel[1] = (r.current, Date(), false)
                return [["id": "ddc:1", "name": ext[0].name, "brightness": min(100, Int((Double(r.current) / Double(r.max) * 100).rounded())), "kind": "ddc"]]
            }
            ddcFail += 1
            if let l = last { return [["id": "ddc:1", "name": ext[0].name, "brightness": min(100, Int((Double(l.level) / Double(ddcMax[1] ?? 100) * 100).rounded())), "kind": "ddc"]] }
        }
        let res = execBin("/opt/homebrew/bin/m1ddc", ["display", "list"], timeout: 4)
        guard res.ok else { return [] }
        return res.out.split(separator: "\n").compactMap { line -> [String: Any]? in
            let s = String(line)
            guard let iStr = OrbitLogic.cap("^\\[(\\d+)\\]", s), let idx = Int(iStr),
                  let name = OrbitLogic.cap("^\\[\\d+\\]\\s+(.+?)\\s+\\(", s) else { return nil }
            let mx = ddcMax[idx] ?? 100
            let lvl = ddcLevel[idx]?.level ?? {
                var rep: [Int] = []
                for _ in 0..<4 where OrbitLogic.confirmedReply(rep, limit: mx) == nil {
                    let r = execBin("/opt/homebrew/bin/m1ddc", ["display", String(idx), "get", "luminance"], timeout: 4)
                    if r.ok, let v = Int(r.out) { rep.append(v) }; usleep(400_000)
                }
                return OrbitLogic.settleReading(rep, limit: mx, known: ddcLevel[idx]?.level)
            }()
            guard let lvl else { return nil }
            ddcLevel[idx] = (lvl, Date(), false)
            return ["id": "ddc:\(idx)", "name": name == "(null)" ? "外接显示器" : name, "brightness": min(100, Int((Double(lvl) / Double(mx) * 100).rounded())), "kind": "ddc"]
        }
    }

    func setBrightness(display: String, value: Int) throws -> [String: Any] {
        let p = display.split(separator: ":")
        guard p.count == 2, let id = Int(p[1]) else { throw OrbitError("no-such-display") }
        if p[0] == "builtin" { try NativeMac.setBuiltinBrightness(CGDirectDisplayID(id), value) }
        else {
            let direct = NativeMac.onlineDisplays().filter { !$0.builtin }.count == 1 && (ddcWorks || ddcFail < 3)
            let lvl = Int((Double(value) / 100 * Double(ddcMax[id] ?? 100)).rounded())
            let ok = ddcQ.sync { () -> Bool in
                let r = direct ? NativeMac.ddcWrite(feature: 0x10, value: UInt16(max(0, min(65535, lvl))), twice: false)
                    : execBin("/opt/homebrew/bin/m1ddc", ["display", String(id), "set", "luminance", String(lvl)], timeout: 4).ok
                usleep(direct ? 60_000 : 400_000); return r
            }
            guard ok else { throw OrbitError("ddc-write-failed") }
            ddcLevel[id] = (lvl, Date(), true)
            DispatchQueue.main.async { self.onBrightness?(display, value) }
        }
        return ["display": display, "value": value]
    }

    func setDisplayAwake(_ on: Bool) throws -> [String: Any] {
        guard ddcQ.sync(execute: { let r = NativeMac.ddcWrite(feature: 0xD6, value: on ? 0x01 : 0x04, twice: true); usleep(60_000); return r }) else { throw OrbitError("ddc-write-failed") }
        standby = !on
        if on { try? FileManager.default.removeItem(atPath: standbyMarker) }
        else { try? "\(ISO8601DateFormatter().string(from: Date()))\n".write(toFile: standbyMarker, atomically: true, encoding: .utf8) }
        DispatchQueue.main.async { self.onWatchInput?(!on); self.onDisplayAwake?(on) }
        return ["on": on]
    }

    func wakeOnInput() {
        guard standby else { return }
        q.async {
            do { _ = try self.setDisplayAwake(true); self.logEvent("display", ["awake": true, "via": "input"]) }
            catch { self.q.asyncAfter(deadline: .now() + 2) { if self.standby { DispatchQueue.main.async { self.onWatchInput?(true) } } } }
        }
    }

    private func getSystemProxy() -> [String: Any]? {
        guard let y = try? String(contentsOfFile: Self.clashPath, encoding: .utf8), let c = OrbitLogic.parseClashSettings(y),
              let d = SCDynamicStoreCopyProxies(nil) as? [String: Any] else { return nil }
        let s = OrbitLogic.parseProxyDict(d, host: c.host, port: c.port)
        return ["on": s.on, "elsewhere": s.elsewhere, "host": c.host, "port": c.port, "pac": c.pac]
    }

    private func setSystemProxy(_ on: Bool) throws -> [String: Any] {
        guard let y = try? String(contentsOfFile: Self.clashPath, encoding: .utf8), let c = OrbitLogic.parseClashSettings(y) else { throw OrbitError("clash-not-installed") }
        if c.pac { throw OrbitError("clash-pac-mode") }
        if on && !portOpen(c.host, c.port, timeoutMs: 1500) { throw OrbitError("clash-not-running") }
        let ord = try execOrThrow("/usr/sbin/networksetup", ["-listnetworkserviceorder"])
        let re = try! NSRegularExpression(pattern: "(?m)^\\(\\d+\\)\\s+(.+)\\n\\(Hardware Port: [^,]*, Device: ([^)]*)\\)")
        let svcs: [(String, String)] = re.matches(in: ord, range: NSRange(ord.startIndex..., in: ord)).compactMap { m in
            guard let r1 = Range(m.range(at: 1), in: ord), let r2 = Range(m.range(at: 2), in: ord) else { return nil }
            return (ord[r1].trimmingCharacters(in: .whitespaces), ord[r2].trimmingCharacters(in: .whitespaces))
        }
        guard let svc = [NativeMac.uplinkInterface(), NativeMac.getWifi()?["device"] as? String].compactMap({ d in svcs.first { $0.1 == d }?.0 }).first else { throw OrbitError("no-network-service") }
        for (sf, tf) in [("-setwebproxy", "-setwebproxystate"), ("-setsecurewebproxy", "-setsecurewebproxystate"), ("-setsocksfirewallproxy", "-setsocksfirewallproxystate")] {
            _ = try execOrThrow("/usr/sbin/networksetup", on ? [sf, svc, c.host, String(c.port)] : [tf, svc, "off"])
        }
        return ["on": on, "service": svc]
    }

    private func plistPath(_ l: String) -> String { "\(Self.agentsDir)/\(l).plist" }
    private func lJob(_ l: String) -> (state: String, pid: Int?)? { let r = execBin("/bin/launchctl", ["print", "gui/\(getuid())/\(l)"]); return r.ok ? OrbitLogic.parseLaunchctlJob(r.out) : nil }
    private func gwArgs() -> [String]? { (try? Data(contentsOf: URL(fileURLWithPath: plistPath("ai.openclaw.gateway")))).flatMap { (try? PropertyListSerialization.propertyList(from: $0, format: nil) as? [String: Any])?["ProgramArguments"] as? [String] } }
    private func ocInstalled() -> Bool { FileManager.default.fileExists(atPath: plistPath("ai.openclaw.gateway")) && FileManager.default.fileExists(atPath: plistPath("ai.openclaw.egress")) }
    private func waitUntil(_ sec: Double, _ fn: () -> Bool) -> Bool { let e = Date().addingTimeInterval(sec); while Date() < e { if fn() { return true }; usleep(250_000) }; return fn() }

    private func getOpenClaw() -> [String: Any]? {
        guard ocInstalled() else { return nil }
        let gw = lJob("ai.openclaw.gateway")?.state == "running", eg = lJob("ai.openclaw.egress")?.state == "running", args = gwArgs()
        return ["on": gw, "ready": gw && portOpen("127.0.0.1", OrbitLogic.gatewayPort(args)),
                "sandboxed": OrbitLogic.sandboxProfile(args).map { FileManager.default.fileExists(atPath: $0) } ?? false,
                "egress": eg && portOpen("127.0.0.1", OrbitLogic.egressPort(try? String(contentsOfFile: Self.egressCfg, encoding: .utf8)))]
    }

    private func setOpenClaw(_ on: Bool) throws -> [String: Any] {
        guard ocInstalled() else { throw OrbitError("openclaw-not-installed") }
        let dom = "gui/\(getuid())"
        func stop(_ l: String) throws { _ = try execOrThrow("/bin/launchctl", ["disable", "\(dom)/\(l)"]); if lJob(l) != nil { _ = try execOrThrow("/bin/launchctl", ["bootout", "\(dom)/\(l)"]) } }
        func start(_ l: String) throws {
            _ = try execOrThrow("/bin/launchctl", ["enable", "\(dom)/\(l)"])
            if let cur = lJob(l) {
                if cur.state == "running" { return }
                if cur.state == "not running" { _ = try execOrThrow("/bin/launchctl", ["kickstart", "\(dom)/\(l)"]); return }
                guard waitUntil(8, { self.lJob(l) == nil }) else { throw OrbitError("openclaw-busy") }
            }
            _ = try execOrThrow("/bin/launchctl", ["bootstrap", dom, plistPath(l)])
        }
        if !on { try stop("ai.openclaw.gateway"); _ = waitUntil(8, { self.lJob("ai.openclaw.gateway") == nil }); try stop("ai.openclaw.egress"); return ["on": false] }
        guard let prof = OrbitLogic.sandboxProfile(gwArgs()), FileManager.default.fileExists(atPath: prof) else { throw OrbitError("openclaw-unsandboxed") }
        try start("ai.openclaw.egress")
        let port = OrbitLogic.egressPort(try? String(contentsOfFile: Self.egressCfg, encoding: .utf8))
        guard waitUntil(5, { portOpen("127.0.0.1", port) }) else { throw OrbitError("openclaw-egress-down") }
        try start("ai.openclaw.gateway"); return ["on": true]
    }

    private func getInstalledApps() -> [[String: Any]] {
        if Date().timeIntervalSince(installedCache.at) < 600 && !installedCache.list.isEmpty { return installedCache.list }
        let list = NativeMac.installedApps(); installedCache = (Date(), list); return list
    }

    private func appIcon(_ bid: String) throws -> [String: Any] {
        if let hit = icons[bid] { return ["png": hit] }
        let file = "\(Self.iconDir)/\(bid).png"
        if let d = try? Data(contentsOf: URL(fileURLWithPath: file)), !d.isEmpty { let s = d.base64EncodedString(); icons[bid] = s; return ["png": s] }
        let app = getInstalledApps().first { ($0["bundleId"] as? String) == bid } ?? NativeMac.runningApps().first { ($0["bundleId"] as? String) == bid }
        guard let path = app?["path"] as? String, let png = NativeMac.iconPNG(path: path) else { throw OrbitError("no-such-app") }
        try? FileManager.default.createDirectory(atPath: Self.iconDir, withIntermediateDirectories: true); try? png.write(to: URL(fileURLWithPath: file))
        let s = png.base64EncodedString(); icons[bid] = s; return ["png": s]
    }

    private func audit(_ entry: [String: Any]) {
        var o = entry; o["ts"] = ISO8601DateFormatter().string(from: Date())
        guard let d = try? JSONSerialization.data(withJSONObject: o) else { return }
        try? FileManager.default.createDirectory(at: configURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let fd = Darwin.open(auditPath, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0o600)
        guard fd >= 0 else { return }; defer { Darwin.close(fd) }
        var line = d; line.append(0x0A); _ = line.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
    }

    func dispatch(_ action: String, _ raw: [String: Any] = [:], confirmed: Bool = false, via: Any? = nil) throws -> Any {
        let p = try OrbitLogic.validate(action, raw), running = NativeMac.runningApps()
        switch OrbitLogic.assessRisk(action, p, runningApps: running) {
        case .deny(let r): audit(["action": action, "params": p, "ok": false, "error": "denied", "reason": r, "via": via ?? "local"]); throw OrbitError("denied", r)
        case .confirm(let r) where !confirmed: return ["needsConfirm": true, "reason": r]
        default: break
        }
        if action == "state.get" { return snapshot() }
        if action == "apps.installed" { return getInstalledApps() }
        if action == "apps.icon" { return try appIcon(p["bundleId"] as! String) }
        let invMap: [String: [String]] = [
            "wifi.set": ["wifi", "uplink"], "bluetooth.set": ["bluetooth"], "proxy.set": ["proxy"], "openclaw.set": ["openclaw"],
            "display.dark.set": ["dark"], "display.nightShift.set": ["native"], "display.stageManager.set": ["stageManager"],
            "sound.volume.set": ["volume"], "sound.mute.set": ["volume"], "sound.output.set": ["native", "volume"],
            "apps.open": ["native"], "apps.activate": ["native"], "apps.hide": ["native"], "apps.quit": ["native"], "apps.forceQuit": ["native"],
        ]
        defer { invalidate(action == "display.brightness.set" ? [(p["display"] as! String).hasPrefix("ddc:") ? "ddc" : "native"] : (invMap[action] ?? [])) }
        func regApp(_ pid: Int) throws -> NSRunningApplication {
            guard let a = NSRunningApplication(processIdentifier: pid_t(pid)), a.activationPolicy == .regular else { throw OrbitError("no-such-app") }; return a
        }
        do {
            let res: Any
            switch action {
            case "apps.open", "apps.activate":
                let bid = p["bundleId"] as! String
                guard let app = getInstalledApps().first(where: { ($0["bundleId"] as? String) == bid }) ?? running.first(where: { ($0["bundleId"] as? String) == bid }) else { throw OrbitError("no-such-app") }
                _ = try execOrThrow("/usr/bin/open", ["-b", bid]); res = ["bundleId": bid, "name": app["name"] ?? bid]
            case "apps.hide": let pid = p["pid"] as! Int; let a = try regApp(pid); _ = a.hide(); res = ["pid": pid, "name": a.localizedName ?? ""]
            case "apps.quit": let pid = p["pid"] as! Int; let a = try regApp(pid); _ = a.terminate(); res = ["pid": pid, "name": a.localizedName ?? "", "stillRunning": !waitUntil(2.5, { kill(pid_t(pid), 0) != 0 && errno != EPERM })]
            case "apps.forceQuit": let pid = p["pid"] as! Int; let a = try regApp(pid); _ = a.forceTerminate(); res = ["pid": pid, "name": a.localizedName ?? "", "stillRunning": !waitUntil(1.5, { kill(pid_t(pid), 0) != 0 && errno != EPERM })]
            case "wifi.set": _ = try execOrThrow("/usr/sbin/networksetup", ["-setairportpower", (NativeMac.getWifi()?["device"] as? String) ?? "en0", "on"]); res = ["on": true]
            case "bluetooth.set": let on = p["on"] as! Bool; try NativeMac.setBluetooth(on); res = ["on": on]
            case "proxy.set": res = try setSystemProxy(p["on"] as! Bool)
            case "openclaw.set": res = try setOpenClaw(p["on"] as! Bool); let f = getOpenClaw(); DispatchQueue.main.async { self.onOpenClaw?(f) }
            case "display.brightness.set": res = try setBrightness(display: p["display"] as! String, value: p["value"] as! Int)
            case "display.awake.set": res = try setDisplayAwake(p["on"] as! Bool)
            case "display.dark.set": let on = p["on"] as! Bool; _ = try execOrThrow("/usr/bin/osascript", ["-e", "tell application \"System Events\" to tell appearance preferences to set dark mode to \(on ? "true" : "false")"]); res = ["on": on]
            case "display.nightShift.set": let on = p["on"] as! Bool; try NativeMac.setNightShift(on); res = ["on": on]
            case "display.stageManager.set": let on = p["on"] as! Bool; _ = try execOrThrow("/usr/bin/defaults", ["write", "com.apple.WindowManager", "GloballyEnabled", "-bool", on ? "true" : "false"]); res = ["on": on]
            case "sound.volume.set": let v = p["value"] as! Int; try NativeMac.setVolume(v); res = ["value": v]
            case "sound.mute.set": let on = p["on"] as! Bool; try NativeMac.setMute(on); res = ["on": on]
            case "sound.output.set": let id = p["id"] as! String; try NativeMac.setDefaultOutput(uid: id); res = ["id": id]
            case "media.key": let k = p["key"] as! String; try NativeMac.postMediaKey(k); res = ["key": k]
            default: throw OrbitError("bad-params", "unknown-action")
            }
            audit(["action": action, "params": p, "ok": true, "via": via ?? "local"]); return res
        } catch let e as OrbitError { audit(["action": action, "params": p, "ok": false, "error": e.code, "message": e.message, "via": via ?? "local"]); throw e }
    }

    static func runCLI(_ args: [String]) -> Never {
        guard let act = args.first else { fputs("usage: MacRemote --cli <action> [json]\n", stderr); exit(1) }
        let params = (args.count > 1 ? args[1].data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } : nil) ?? [:]
        do {
            let res = try OrbitCore().dispatch(act, params, confirmed: args.contains("--yes"), via: "cli")
            let d = try JSONSerialization.data(withJSONObject: res, options: [.prettyPrinted, .sortedKeys])
            FileHandle.standardOutput.write(d + Data("\n".utf8)); exit(0)
        } catch let e as OrbitError { fputs("[\(e.code)] \(e.message)\n", stderr); exit(1) }
        catch { fputs("\(error.localizedDescription)\n", stderr); exit(1) }
    }

    static func runSetup(_ args: [String]) -> Never {
        guard let u = args.first, u.hasPrefix("ws://") || u.hasPrefix("wss://") else { fputs("usage: MacRemote --setup <wss://host/agent/orbit> [--force]\n", stderr); exit(1) }
        let core = OrbitCore()
        if !args.contains("--force"), FileManager.default.fileExists(atPath: core.configURL.path) { fputs("\(core.configURL.path) exists (--force to replace)\n", stderr); exit(1) }
        var raw = [UInt8](repeating: 0, count: 32); _ = SecRandomCopyBytes(kSecRandomDefault, 32, &raw)
        let tok = Data(raw).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        try? FileManager.default.createDirectory(at: core.configURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let json = (try? JSONSerialization.data(withJSONObject: ["relayUrl": u, "deviceToken": tok], options: [.prettyPrinted, .sortedKeys])) ?? Data()
        FileManager.default.createFile(atPath: core.configURL.path, contents: json + Data("\n".utf8), attributes: [.posixPermissions: 0o600])
        print("wrote \(core.configURL.path)\nORBIT_TOKEN_SHA256=\(SHA256.hash(data: Data(tok.utf8)).map { String(format: "%02x", $0) }.joined())")
        exit(0)
    }

    static func runSelftest() -> Never {
        var ok = 0
        func ck(_ c: Bool, _ m: String) { guard c else { fputs("FAIL: \(m)\n", stderr); exit(1) }; ok += 1 }
        let apps: [[String: Any]] = [["pid": 1, "bundleId": "dev.mac-remote.launcher", "name": "MacRemote"], ["pid": 2, "bundleId": "io.github.clash-verge-rev.clash-verge-rev", "name": "Clash Verge"], ["pid": 3, "bundleId": "com.apple.Safari", "name": "Safari"]]
        ck(OrbitLogic.assessRisk("wifi.set", ["on": false], runningApps: apps) != .allow, "wifi off denied")
        ck(OrbitLogic.assessRisk("wifi.set", ["on": true], runningApps: apps) == .allow, "wifi on allowed")
        if case .deny = OrbitLogic.assessRisk("apps.quit", ["pid": 1], runningApps: apps) { ok += 1 } else { ck(false, "self quit denied") }
        if case .deny = OrbitLogic.assessRisk("apps.forceQuit", ["pid": 2], runningApps: apps) { ok += 1 } else { ck(false, "clash quit denied") }
        if case .confirm = OrbitLogic.assessRisk("apps.forceQuit", ["pid": 3], runningApps: apps) { ok += 1 } else { ck(false, "forceQuit confirms") }
        ck(OrbitLogic.assessRisk("apps.quit", ["pid": 3], runningApps: apps) == .allow, "normal quit")
        ck((try? OrbitLogic.validate("sound.volume.set", ["value": 50])) != nil, "valid vol")
        ck((try? OrbitLogic.validate("sound.volume.set", ["value": 101])) == nil, "invalid vol")
        ck((try? OrbitLogic.validate("shell.exec", [:])) == nil, "unknown action")
        let c = OrbitLogic.parseClashSettings("verge_mixed_port: 7897\nproxy_host: 127.0.0.1\nproxy_auto_config: false\n")
        ck(c?.host == "127.0.0.1" && c?.port == 7897 && c?.pac == false, "clash yaml")
        let px = OrbitLogic.parseProxyDict(["HTTPEnable": 1, "HTTPProxy": "127.0.0.1", "HTTPPort": 7897], host: "127.0.0.1", port: 7897)
        ck(px.on && !px.elsewhere, "proxy dict")
        let job = OrbitLogic.parseLaunchctlJob("gui/501/ai.openclaw.gateway = {\n\tstate = running\n\tpid = 4321\n}")
        ck(job?.state == "running" && job?.pid == 4321, "launchctl job")
        ck(OrbitLogic.sandboxProfile(["/usr/bin/sandbox-exec", "-f", "/tmp/p.sb", "node"]) == "/tmp/p.sb", "sandbox ok")
        ck(OrbitLogic.sandboxProfile(["/usr/bin/node", "gw.js"]) == nil, "unsandboxed rejected")
        ck(OrbitLogic.gatewayPort(["node", "--port", "19000"]) == 19000 && OrbitLogic.gatewayPort([]) == 18789, "gw port")
        ck(OrbitLogic.egressPort("mixed-port: 7899\n") == 7899, "egress port")
        ck(OrbitLogic.confirmedReply([0, 42, 42], limit: 100) == 42, "ddc confirmed")
        ck(OrbitLogic.settleReading([0, 77], limit: 100, known: 50) == 50 && OrbitLogic.settleReading([0, 77], limit: 100, known: nil) == 77, "ddc settle")
        print("OK (\(ok) checks passed)"); exit(0)
    }
}
