// The macOS side of computer_use. It reads apps through the Accessibility API
// and acts on their elements directly, so an app can stay in the background
// and the user's pointer never moves. One JSON request per line on stdin, one
// JSON reply per line on stdout; it exits when stdin closes.

import AppKit
import ApplicationServices
import Carbon.HIToolbox
import Vision

struct Failure: Error { let message: String }

typealias Reply = [String: Any]

/// Waits while the pointers keep moving.
func pause(_ seconds: Double) { RunLoop.current.run(until: Date().addingTimeInterval(seconds)) }

let maxNodes = 8000
let walkSeconds = 6.0

// MARK: - Accessibility

func attribute(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(el, name as CFString, &value) == .success ? value : nil
}

func elementAttribute(_ el: AXUIElement, _ name: String) -> AXUIElement? {
    guard let v = attribute(el, name), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
}

func elements(_ el: AXUIElement, _ name: String) -> [AXUIElement] {
    attribute(el, name) as? [AXUIElement] ?? []
}

func text(_ value: Any?) -> String {
    if let s = value as? String { return s }
    if let s = value as? NSAttributedString { return s.string }
    if let u = value as? URL { return u.absoluteString }
    if let n = value as? NSNumber { return n.stringValue }
    return ""
}

func actions(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    return AXUIElementCopyActionNames(el, &names) == .success ? names as? [String] ?? [] : []
}

func settable(_ el: AXUIElement, _ name: String) -> Bool {
    var yes = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(el, name as CFString, &yes) == .success && yes.boolValue
}

func set(_ el: AXUIElement, _ name: String, _ value: CFTypeRef) -> Bool {
    AXUIElementSetAttributeValue(el, name as CFString, value) == .success
}

func frame(_ el: AXUIElement) -> CGRect? {
    guard let p = attribute(el, kAXPositionAttribute), let s = attribute(el, kAXSizeAttribute),
        CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID()
    else { return nil }
    var rect = CGRect.zero
    AXValueGetValue(p as! AXValue, .cgPoint, &rect.origin)
    AXValueGetValue(s as! AXValue, .cgSize, &rect.size)
    return rect
}

struct Info {
    var role = "", subrole = "", name = "", value = ""
    var enabled = true, focused = false, selected = false
    var children: [AXUIElement] = []
    var secure: Bool { subrole == "AXSecureTextField" }
}

let infoAttributes = [
    kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, "AXPlaceholderValue",
    kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute, kAXHelpAttribute,
]

/// One round trip for most attributes; each separate read costs another.
func info(_ el: AXUIElement, children: Bool = true) -> Info? {
    var raw: CFArray?
    guard AXUIElementCopyMultipleAttributeValues(el, infoAttributes as CFArray, [], &raw) == .success,
        let v = raw as? [Any], v.count == infoAttributes.count, let role = v[0] as? String
    else { return nil }
    var out = Info()
    out.role = role
    out.subrole = text(v[1])
    out.name = [v[2], v[3], v[4], v[8]].map(text).first { !$0.isEmpty } ?? ""
    out.enabled = v[5] as? Bool ?? true
    out.focused = v[6] as? Bool ?? false
    out.selected = v[7] as? Bool ?? false
    if !out.secure { out.value = text(attribute(el, kAXValueAttribute)) }
    if out.name.isEmpty, let title = elementAttribute(el, kAXTitleUIElementAttribute) {
        out.name = text(attribute(title, kAXValueAttribute))
    }
    if out.name.isEmpty, controlRoles.contains(role), !textRoles.contains(role) {
        // an icon button with no name: "close button" says more than nothing
        let kind = text(attribute(el, kAXRoleDescriptionAttribute))
        if out.subrole != "", kind != "" { out.name = kind }
    }
    if children {
        // Long tables answer with every row; the visible ones are enough.
        let rows = ["AXTable", "AXOutline", "AXList"].contains(role) ? elements(el, kAXVisibleRowsAttribute) : []
        out.children = rows.isEmpty ? elements(el, kAXChildrenAttribute) : rows
    }
    return out
}

let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"]
let controlRoles: Set<String> = textRoles.union([
    "AXButton", "AXCheckBox", "AXRadioButton", "AXMenuItem", "AXMenuButton", "AXPopUpButton", "AXLink",
    "AXDisclosureTriangle", "AXTab", "AXSlider", "AXIncrementor", "AXRow", "AXCell", "AXSwitch",
])

// MARK: - Element numbers

struct Key: Hashable {
    let el: AXUIElement
    static func == (a: Key, b: Key) -> Bool { CFEqual(a.el, b.el) }
    func hash(into h: inout Hasher) { h.combine(CFHash(el)) }
}

enum Target {
    case element(AXUIElement, web: Bool)
    /// text recognized in a picture of a window
    case spot(CGRect, window: CGWindowID, bounds: CGRect)
}

/// An element keeps its number for as long as the helper runs.
var numbers: [Key: Int] = [:]
var targets: [Int: (pid: pid_t, target: Target)] = [:]
var lastNumber = 0

func number(_ el: AXUIElement, pid: pid_t, web: Bool) -> Int {
    if let n = numbers[Key(el: el)] { return n }
    lastNumber += 1
    numbers[Key(el: el)] = lastNumber
    targets[lastNumber] = (pid, .element(el, web: web))
    return lastNumber
}

// MARK: - Apps

func visible(_ name: String) -> String {
    // WhatsApp's name starts with an invisible direction mark
    String(name.unicodeScalars.filter { $0.properties.generalCategory != .format }).lowercased()
}

func findApp(_ query: String) throws -> NSRunningApplication {
    let q = visible(query)
    let all = NSWorkspace.shared.runningApplications.filter { !$0.isTerminated }
    let regular = all.filter { $0.activationPolicy == .regular }
    let found = Int32(query).flatMap { pid in all.first { $0.processIdentifier == pid } }
        ?? all.first { $0.bundleIdentifier?.lowercased() == q }
        ?? regular.first { visible($0.localizedName ?? "") == q }
        ?? all.first { visible($0.localizedName ?? "") == q }
        ?? regular.first { visible($0.localizedName ?? "").contains(q) }
    guard let found else {
        let names = regular.compactMap(\.localizedName).joined(separator: ", ")
        throw Failure(message: "\(query) is not running; use open. Running: \(names)")
    }
    return found
}

func describe(_ app: NSRunningApplication) -> Reply {
    ["name": app.localizedName ?? app.bundleIdentifier ?? "?", "pid": Int(app.processIdentifier),
     "bundle": app.bundleIdentifier ?? "", "active": app.isActive, "host": hosts.contains(app.processIdentifier)]
}

/// The processes darts runs in: its terminal or editor is one of them.
let hosts: Set<pid_t> = {
    var found: Set<pid_t> = []
    var pid = getppid()
    while pid > 1, found.insert(pid).inserted {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var name = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
        guard sysctl(&name, 4, &info, &size, nil, 0) == 0, size > 0 else { break }
        pid = info.kp_eproc.e_ppid
    }
    return found
}()

func axApp(_ pid: pid_t) -> AXUIElement {
    let el = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(el, 3)
    return el
}

func windows(_ app: AXUIElement) -> [AXUIElement] {
    var out = elements(app, kAXWindowsAttribute)
    // AXWindows can be empty while the windows are on another Space
    for name in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
        if let w = elementAttribute(app, name), !out.contains(where: { CFEqual($0, w) }) { out.append(w) }
    }
    return out
}

func hasPage(_ root: AXUIElement) -> Bool { page(root).map { !elements($0, kAXChildrenAttribute).isEmpty } ?? false }

func isLoaded(_ window: AXUIElement) -> Bool {
    guard let page = page(window), !elements(page, kAXChildrenAttribute).isEmpty else { return false }
    return attribute(page, "AXLoaded") as? Bool ?? true
}

func page(_ root: AXUIElement, limit: Int = 400) -> AXUIElement? {
    var queue = [root]
    var i = 0
    while i < queue.count, i < limit {
        let el = queue[i]
        i += 1
        if text(attribute(el, kAXRoleAttribute)) == "AXWebArea" { return el }
        queue.append(contentsOf: elements(el, kAXChildrenAttribute))
    }
    return nil
}

func isChromium(_ app: URL?) -> Bool {
    let frameworks = app?.appendingPathComponent("Contents/Frameworks").path ?? ""
    return ((try? FileManager.default.contentsOfDirectory(atPath: frameworks)) ?? []).contains {
        // Spotify and others embed Chromium, with the helpers kept elsewhere
        $0 == "Chromium Embedded Framework.framework" || $0.hasSuffix("Framework.framework")
            && FileManager.default.fileExists(atPath: "\(frameworks)/\($0)/Versions/Current/Helpers")
    }
}

/// The window a request is limited to, if any.
func ownWindow(_ request: Reply) throws -> AXUIElement? {
    guard let n = request["window"] as? Int else { return nil }
    guard case .element(let el, _)? = targets[n]?.target, text(attribute(el, kAXRoleAttribute)) == kAXWindowRole else {
        throw Failure(message: "window-closed")
    }
    return el
}

/// Keys go to an app's main window, so make it `window`. The app stays where it is.
func makeMain(_ window: AXUIElement, _ pid: pid_t) throws {
    let app = axApp(pid)
    func isMain() -> Bool {
        (elementAttribute(app, kAXFocusedWindowAttribute) ?? elementAttribute(app, kAXMainWindowAttribute)).map { CFEqual($0, window) } ?? false
    }
    if isMain() { return }
    _ = set(window, kAXMainAttribute, kCFBooleanTrue)
    guard waitFor(1, isMain) else { throw Failure(message: "could not switch to that window") }
}

/// Chromium and Electron build their page tree only once asked to.
var woken: [pid_t: String] = [:]

func wake(_ app: NSRunningApplication, _ el: AXUIElement) {
    let pid = app.processIdentifier
    guard woken[pid] == nil else { return }
    let frameworks = app.bundleURL?.appendingPathComponent("Contents/Frameworks").path ?? ""
    let names = (try? FileManager.default.contentsOfDirectory(atPath: frameworks)) ?? []
    let electron = names.contains { $0.hasPrefix("Electron Framework") }
    let chromium = isChromium(app.bundleURL)
    guard electron || chromium else { woken[pid] = ""; return }
    let name = electron ? "AXManualAccessibility" : "AXEnhancedUserInterface"
    let already = attribute(el, name) as? Bool ?? false
    woken[pid] = already ? "" : name
    if !already { _ = set(el, name, kCFBooleanTrue) }
    let deadline = Date().addingTimeInterval(3)
    while Date() < deadline, !windows(el).contains(where: { hasPage($0) }) { pause(0.1) }
}

func sleepAgain() {
    for (pid, name) in woken where !name.isEmpty { _ = set(axApp(pid), name, kCFBooleanFalse) }
}

// MARK: - Reading

/// Password managers inside a browser. Extension pages count, since
/// many are one, except Chrome's own PDF viewer.
func isVault(_ url: String) -> Bool {
    url.range(of: "^(chrome|edge|brave|vivaldi|opera)://(password-manager|settings/passwords)|^(chrome|moz|safari-web)-extension://(?!mhjfbmdgcfjbbpaeojofohoefgiehjai)|^https://([a-z0-9-]+\\.)*(1password\\.(com|ca|eu)|bitwarden\\.(com|eu)|lastpass\\.com|dashlane\\.com|passwords\\.google\\.com|keepersecurity\\.(com|eu)|nordpass\\.com|pass\\.proton\\.me|roboform\\.com)([:/]|$)", options: [.regularExpression, .caseInsensitive]) != nil
}

func tree(_ app: NSRunningApplication, only: AXUIElement?) throws -> Reply {
    let pid = app.processIdentifier
    let root = axApp(pid)
    wake(app, root)
    let deadline = Date().addingTimeInterval(walkSeconds)
    var nodes: [Reply] = []
    var seen = 0
    var complete = true

    func walk(_ el: AXUIElement, depth: Int, parent: String, web: Bool) {
        guard seen < maxNodes, Date() < deadline else { complete = false; return }
        guard depth < 60, let i = info(el) else { return }
        seen += 1
        let web = web || i.role == "AXWebArea"
        if i.role == "AXWebArea", isVault(text(attribute(el, kAXURLAttribute))) {
            nodes.append(["role": "AXStaticText", "depth": depth, "name": "[a password manager page: not shown]"])
            return
        }
        if ["AXScrollBar", "AXSplitter", "AXMenuBar", "AXGrowArea"].contains(i.role) { return }
        let isText = i.role == "AXStaticText"
        let label = isText && i.name.isEmpty ? i.value : i.name
        // the text inside a button or link repeats its name
        let repeats = isText && (label.isEmpty || parent.contains(label))
        var act = controlRoles.contains(i.role)
        if !act, !isText, !label.isEmpty, i.role != "AXWindow", i.role != "AXWebArea" {
            act = actions(el).contains(kAXPressAction)
        }
        // unnamed boxes only shape the layout
        let box = !act && label.isEmpty && i.value.isEmpty
        var next = depth
        if !repeats && !box {
            var node: Reply = ["role": i.role, "depth": depth, "name": label]
            if act { node["n"] = number(el, pid: pid, web: web) }
            if !isText, i.value != label { node["value"] = i.value }
            if i.secure { node["secure"] = true }
            if !i.enabled { node["disabled"] = true }
            if i.focused, i.role != "AXWebArea" { node["focused"] = true }
            if i.selected { node["selected"] = true }
            nodes.append(node)
            next += 1
        }
        for child in i.children { walk(child, depth: next, parent: act || i.role == "AXHeading" ? label : "", web: web) }
    }

    let all = only.map { [$0] } ?? windows(root)
    for w in all { walk(w, depth: 0, parent: "", web: false) }
    var reply = describe(app)
    reply["windows"] = all.count
    reply["nodes"] = nodes
    reply["complete"] = complete
    return reply
}

struct WindowPicture { let id: CGWindowID; let bounds: CGRect }

func onScreenWindow(_ pid: pid_t, at point: CGPoint? = nil) -> WindowPicture? {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    let mine = list.compactMap { w -> WindowPicture? in
        guard w[kCGWindowOwnerPID as String] as? pid_t == pid, w[kCGWindowLayer as String] as? Int == 0,
            let id = w[kCGWindowNumber as String] as? CGWindowID, let b = w[kCGWindowBounds as String] as? NSDictionary,
            let bounds = CGRect(dictionaryRepresentation: b), bounds.width > 60, bounds.height > 60
        else { return nil }
        return WindowPicture(id: id, bounds: bounds)
    }
    if let point { return mine.first { $0.bounds.contains(point) } }
    return mine.first
}

/// Text recognized in a picture of the app's front window, for apps that draw
/// their own interface. The picture stays on this Mac and is deleted at once.
func readPicture(_ window: WindowPicture) throws -> [(text: String, rect: CGRect)] {
    guard CGPreflightScreenCaptureAccess() else { throw Failure(message: "no-screen-permission") }
    let file = NSTemporaryDirectory() + "darts-\(UUID().uuidString).png"
    defer { try? FileManager.default.removeItem(atPath: file) }
    let shot = Process()
    shot.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    shot.arguments = ["-x", "-o", "-l", String(window.id), file]
    try shot.run()
    shot.waitUntilExit()
    let data = try? Data(contentsOf: URL(fileURLWithPath: file))
    try? FileManager.default.removeItem(atPath: file)
    guard let data, let source = CGImageSourceCreateWithData(data as CFData, nil),
        let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
    else { throw Failure(message: "could not take a picture of the window") }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    try VNImageRequestHandler(cgImage: image).perform([request])
    return (request.results ?? []).compactMap { found in
        guard let best = found.topCandidates(1).first else { return nil }
        let b = found.boundingBox
        let rect = CGRect(x: window.bounds.minX + b.minX * window.bounds.width,
                          y: window.bounds.minY + (1 - b.maxY) * window.bounds.height,
                          width: b.width * window.bounds.width, height: b.height * window.bounds.height)
        return (best.string, rect)
    }
}

func recognize(_ app: NSRunningApplication) throws -> Reply {
    let pid = app.processIdentifier
    guard let window = onScreenWindow(pid) else {
        throw Failure(message: "no window of this app is on the current desktop")
    }
    wake(app, axApp(pid)) // or a browser may not list its pages yet
    if windows(axApp(pid)).compactMap({ page($0) }).contains(where: { isVault(text(attribute($0, kAXURLAttribute))) }) {
        throw Failure(message: "a password manager page is open there, so it is not read")
    }
    let nodes = try readPicture(window).map { found -> Reply in
        lastNumber += 1
        targets[lastNumber] = (pid, .spot(found.rect, window: window.id, bounds: window.bounds))
        return ["n": lastNumber, "role": "text on screen", "name": found.text, "depth": 0]
    }
    var reply = describe(app)
    reply["nodes"] = nodes
    reply["complete"] = true
    return reply
}

// MARK: - Input, sent to one app only

let source = CGEventSource(stateID: .privateState)

func mouse(_ pid: pid_t, at p: CGPoint, right: Bool = false, clicks: Int = 1) throws {
    guard let window = onScreenWindow(pid, at: p) else {
        throw Failure(message: "that element is not on screen; scroll to it, or its window is hidden")
    }
    let down: CGEventType = right ? .rightMouseDown : .leftMouseDown
    let up: CGEventType = right ? .rightMouseUp : .leftMouseUp
    for click in 1...clicks {
        for type in [down, up] {
            guard let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: right ? .right : .left)
            else { throw Failure(message: "could not create a mouse event") }
            e.setIntegerValueField(.mouseEventClickState, value: Int64(click))
            // An event posted to a process skips the window server's hit test:
            // name the window (fields 91 and 92) or AppKit cannot route it.
            for field in [91, 92] { e.setIntegerValueField(CGEventField(rawValue: UInt32(field))!, value: Int64(window.id)) }
            e.postToPid(pid)
            pause(0.03)
        }
    }
}

let keyCodes: [String: Int] = [
    "return": kVK_Return, "enter": kVK_Return, "tab": kVK_Tab, "space": kVK_Space, "backspace": kVK_Delete,
    "delete": kVK_Delete, "del": kVK_ForwardDelete, "escape": kVK_Escape, "esc": kVK_Escape, "up": kVK_UpArrow,
    "down": kVK_DownArrow, "left": kVK_LeftArrow, "right": kVK_RightArrow, "home": kVK_Home, "end": kVK_End,
    "pageup": kVK_PageUp, "pagedown": kVK_PageDown, "f1": kVK_F1, "f2": kVK_F2, "f3": kVK_F3, "f4": kVK_F4,
    "f5": kVK_F5, "f6": kVK_F6, "f7": kVK_F7, "f8": kVK_F8, "f9": kVK_F9, "f10": kVK_F10, "f11": kVK_F11, "f12": kVK_F12,
]

let modifierFlags: [String: CGEventFlags] = [
    "cmd": .maskCommand, "shift": .maskShift, "alt": .maskAlternate, "ctrl": .maskControl,
]

/// The key that types `character` on the user's keyboard layout.
func layoutKey(_ character: String, command: Bool) -> Int? {
    guard let layout = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
        let raw = TISGetInputSourceProperty(layout, kTISPropertyUnicodeKeyLayoutData)
    else { return nil }
    let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
    // some layouts switch while Command is held
    let state = UInt32(command ? (cmdKey >> 8) & 0xFF : 0)
    return data.withUnsafeBytes { bytes in
        let table = bytes.bindMemory(to: UCKeyboardLayout.self).baseAddress!
        return (0..<128).first { code in
            var dead: UInt32 = 0
            var length = 0
            var chars = [UniChar](repeating: 0, count: 4)
            UCKeyTranslate(table, UInt16(code), UInt16(kUCKeyActionDown), state, UInt32(LMGetKbdType()),
                           OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, 4, &length, &chars)
            return String(utf16CodeUnits: chars, count: length) == character
        }
    }
}

func press(_ pid: pid_t, _ key: String, _ modifiers: [String]) throws {
    guard let code = keyCodes[key] ?? layoutKey(key, command: modifiers.contains("cmd")) else {
        throw Failure(message: "unknown key \(key)")
    }
    var flags = CGEventFlags()
    for m in modifiers { if let f = modifierFlags[m] { flags.insert(f) } }
    for down in [true, false] {
        guard let e = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: down) else {
            throw Failure(message: "could not create a key event")
        }
        e.flags = flags
        e.postToPid(pid)
        pause(0.02)
    }
}

/// The menu item with this shortcut.
func shortcutItem(_ pid: pid_t, _ key: String, _ modifiers: [String]) -> AXUIElement? {
    guard let bar = elementAttribute(axApp(pid), kAXMenuBarAttribute) else { return nil }
    let wanted = (modifiers.contains("shift") ? 1 : 0) + (modifiers.contains("alt") ? 2 : 0) + (modifiers.contains("ctrl") ? 4 : 0)
    // not the Apple menu, whose items belong to the system
    var queue = Array(elements(bar, kAXChildrenAttribute).dropFirst())
    var i = 0
    while i < queue.count, i < 2000 {
        let el = queue[i]
        i += 1
        if text(attribute(el, kAXMenuItemCmdCharAttribute)).lowercased() == key,
            attribute(el, kAXMenuItemCmdModifiersAttribute) as? Int == wanted { return el }
        queue.append(contentsOf: elements(el, kAXChildrenAttribute))
    }
    return nil
}

func refusePasswordFocus(_ pid: pid_t) throws {
    if let focused = elementAttribute(axApp(pid), kAXFocusedUIElementAttribute), info(focused, children: false)?.secure == true {
        throw Failure(message: "the focus is in a password field; ask the user to type it")
    }
}

/// A native app in the background ignores Command shortcuts, so choose the
/// menu item they stand for.
func shortcut(_ app: NSRunningApplication, _ key: String, _ modifiers: [String]) throws {
    let pid = app.processIdentifier
    // a password field takes keys like any other: type and fill refuse it, so must this
    if key.count == 1 || key == "space", modifiers.allSatisfy({ $0 == "shift" || $0 == "alt" }) || key == "v" { try refusePasswordFocus(pid) }
    guard !app.isActive, modifiers.contains("cmd"), let item = shortcutItem(pid, key, modifiers) else {
        return try press(pid, key, modifiers)
    }
    guard attribute(item, kAXEnabledAttribute) as? Bool ?? true else {
        throw Failure(message: "that shortcut (\(text(attribute(item, kAXTitleAttribute)))) is disabled while the app is in the background. Use open with front: true, then try again")
    }
    let err = AXUIElementPerformAction(item, kAXPressAction as CFString)
    guard err == .success || err == .cannotComplete else { throw Failure(message: "the shortcut did nothing") }
}

/// Only for text without new lines, unless Return was approved: here each one is a Return.
func typeKeys(_ pid: pid_t, _ string: String) throws {
    for character in string {
        if character.isNewline { try press(pid, "return", []); continue }
        let units = Array(String(character).utf16)
        for down in [true, false] {
            guard let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else {
                throw Failure(message: "could not create a key event")
            }
            e.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
            e.flags = []
            e.postToPid(pid)
        }
        pause(0.004)
    }
}

// MARK: - Acting

/// The element a number stands for, if it is still what the user approved.
func resolve(_ request: Reply) throws -> (pid: pid_t, target: Target) {
    guard let n = request["n"] as? Int, let found = targets[n] else {
        throw Failure(message: "no such element; look again")
    }
    guard request["pid"] as? Int == Int(found.pid) else { throw Failure(message: "that element belongs to another app; look again") }
    switch found.target {
    case .element(let el, _):
        guard let now = info(el, children: false) else { throw Failure(message: "that element is gone; look again") }
        let label = now.role == "AXStaticText" && now.name.isEmpty ? now.value : now.name
        guard now.role == request["role"] as? String, label == request["name"] as? String else {
            throw Failure(message: "that element changed; look again")
        }
        if !now.enabled { throw Failure(message: "that element is disabled") }
    case .spot(_, let window, let bounds):
        guard let now = onScreenWindow(found.pid), now.id == window, now.bounds == bounds else {
            throw Failure(message: "the window moved; look again")
        }
    }
    return found
}

func center(_ r: CGRect) -> CGPoint { CGPoint(x: r.midX, y: r.midY) }

func click(_ request: Reply) throws -> Reply {
    let (pid, target) = try resolve(request)
    let right = request["button"] as? String == "right"
    let clicks = request["double"] as? Bool == true ? 2 : 1
    switch target {
    case .spot(let rect, _, _):
        // the picture is old by now: the same words must still be there
        guard let window = onScreenWindow(pid), try readPicture(window).contains(where: {
            $0.text == request["name"] as? String && $0.rect.contains(center(rect))
        }) else { throw Failure(message: "the text there changed; look again") }
        try mouse(pid, at: center(rect), right: right, clicks: clicks)
        return ["via": "pointer event"]
    case .element(let el, _):
        let can = actions(el)
        let wanted = right ? kAXShowMenuAction : clicks == 2 ? "AXOpen" : kAXPressAction
        if can.contains(wanted) {
            let err = AXUIElementPerformAction(el, wanted as CFString)
            // an action that opens a menu or dialog can outlast the timeout
            if err == .success || err == .cannotComplete { return ["via": "accessibility"] }
        }
        if !right, clicks == 1 {
            let role = text(attribute(el, kAXRoleAttribute))
            if textRoles.contains(role), set(el, kAXFocusedAttribute, kCFBooleanTrue) { return ["via": "accessibility"] }
            if settable(el, kAXSelectedAttribute), set(el, kAXSelectedAttribute, kCFBooleanTrue) { return ["via": "accessibility"] }
        }
        if can.contains("AXScrollToVisible") { AXUIElementPerformAction(el, "AXScrollToVisible" as CFString); pause(0.15) }
        guard let f = frame(el), f.width > 0 else { throw Failure(message: "that element has no place on screen") }
        try mouse(pid, at: center(f), right: right, clicks: clicks)
        return ["via": "pointer event"]
    }
}

func waitFor(_ seconds: Double, _ test: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    repeat {
        if test() { return true }
        pause(0.04)
    } while Date() < deadline
    return false
}

func focus(_ el: AXUIElement, _ app: AXUIElement) -> Bool {
    _ = set(el, kAXFocusedAttribute, kCFBooleanTrue)
    return waitFor(0.6) {
        if attribute(el, kAXFocusedAttribute) as? Bool == true { return true }
        return elementAttribute(app, kAXFocusedUIElementAttribute).map { CFEqual($0, el) } ?? false
    }
}

func type(_ request: Reply) throws -> Reply {
    let verified = try insert(request)
    var submitted = false
    // Return goes wherever the focus is, so only press it in this field.
    if verified, request["submit"] as? Bool == true, case .element(let el, _)? = targets[request["n"] as? Int ?? 0]?.target {
        let pid = targets[request["n"] as! Int]!.pid
        if focus(el, axApp(pid)) {
            try press(pid, "return", [])
            submitted = true
        }
    }
    return ["verified": verified, "submitted": submitted]
}

/// Whether the text is known to have arrived.
func insert(_ request: Reply) throws -> Bool {
    let string = request["text"] as? String ?? ""
    let replace = request["replace"] as? Bool ?? false
    let (pid, target) = try resolve(request)
    guard case .element(let el, let web) = target else {
        throw Failure(message: "click that spot first, then use press; text can only be typed into a text field")
    }
    let before = info(el, children: false)
    if before?.secure == true { throw Failure(message: "that is a password field; ask the user to type it") }
    let old = before?.value ?? ""
    // whitespace differs between what was typed and what a web page reports
    func squash(_ s: String) -> String { s.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ") }
    func landed() -> Bool {
        let now = squash(text(attribute(el, kAXValueAttribute)))
        return replace || old.isEmpty ? now == squash(string) : now != squash(old) && now.contains(squash(string))
    }

    func toEnd() {
        var end = CFRange(location: old.utf16.count, length: 0)
        if let range = AXValueCreate(.cfRange, &end) { _ = set(el, kAXSelectedTextRangeAttribute, range) }
    }

    // Native fields take text directly. A web page can show a value set this
    // way without its scripts hearing about it, so there keys come first.
    if !web {
        if replace, settable(el, kAXValueAttribute), set(el, kAXValueAttribute, string as CFString), waitFor(0.5, landed) {
            return true
        }
        if !replace, settable(el, kAXSelectedTextAttribute) {
            _ = set(el, kAXFocusedAttribute, kCFBooleanTrue)
            toEnd()
            if set(el, kAXSelectedTextAttribute, string as CFString), waitFor(0.5, landed) { return true }
            if squash(text(attribute(el, kAXValueAttribute))) != squash(old) {
                throw Failure(message: "the field changed, but not to the expected text; look before typing again")
            }
        }
    }
    let keysAllowed = !string.contains("\t") && (request["submit"] as? Bool == true || !string.contains(where: \.isNewline))
    if !keysAllowed {
        // typing would press Return, which can send a message half written, or
        // Tab, which moves the focus so the rest lands elsewhere
        if web, set(el, kAXValueAttribute, (replace ? string : old + string) as CFString), waitFor(0.5, landed) { return true }
        throw Failure(message: "in this field a new line would press Return and a tab would leave it, so nothing was typed. Type one line without tabs")
    }
    let app = axApp(pid)
    if let window = elementAttribute(el, kAXWindowAttribute) { try makeMain(window, pid) }
    guard focus(el, app) else { throw Failure(message: "could not focus that field, so nothing was typed; click it first") }
    if replace, !old.isEmpty {
        // Cmd+A does nothing in an app that is not in front; select directly.
        var all = CFRange(location: 0, length: old.utf16.count)
        guard let range = AXValueCreate(.cfRange, &all), set(el, kAXSelectedTextRangeAttribute, range),
            waitFor(0.6, { text(attribute(el, kAXSelectedTextAttribute)).utf16.count >= old.utf16.count })
        else { throw Failure(message: "could not select the old text, so nothing was typed; click the field, clear it with press, then type") }
        if string.isEmpty { try press(pid, "backspace", []) }
    }
    if !replace, !old.isEmpty { toEnd() }
    try typeKeys(pid, string)
    if waitFor(1.5, landed) { return true }
    let now = text(attribute(el, kAXValueAttribute))
    if web, now == old, set(el, kAXValueAttribute, (replace ? string : old + string) as CFString), waitFor(0.5, landed) {
        return true
    }
    return false
}

/// Sets every field in one go, then reads each back. Chrome passes a value set
/// this way to the page as a real input event, so none needs the focus.
func fill(_ request: Reply) throws -> Reply {
    let fields = request["fields"] as? [Reply] ?? []
    // all must still be what the user approved, before any is touched
    let found = try fields.map { field -> AXUIElement in
        guard case .element(let el, _) = try resolve(field).target else { throw Failure(message: "fill needs text fields") }
        if info(el, children: false)?.secure == true { throw Failure(message: "that is a password field; ask the user to type it") }
        return el
    }
    func holds(_ i: Int) -> Bool {
        text(attribute(found[i], kAXValueAttribute)).trimmingCharacters(in: .whitespacesAndNewlines)
            == (fields[i]["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }
    for i in fields.indices {
        _ = set(found[i], kAXValueAttribute, (fields[i]["text"] as? String ?? "") as CFString)
        pointers[fields[i]["cursor"] as? String ?? ""]?.ripple()
    }
    _ = waitFor(0.6) { fields.indices.allSatisfy(holds) }
    // some editors take only real typing: one at a time for those
    for i in fields.indices where !holds(i) {
        var one = fields[i]
        one["replace"] = true
        _ = try? insert(one)
    }
    pause(0.1) // a page can still change or reject what it was given
    return ["failed": fields.indices.filter { !holds($0) }.compactMap { fields[$0]["n"] as? Int }]
}

func scrollArea(in root: AXUIElement) -> AXUIElement? {
    var queue = [root]
    var best: (AXUIElement, CGFloat)?
    var i = 0
    while i < queue.count, i < 600 {
        let el = queue[i]
        i += 1
        if elementAttribute(el, kAXVerticalScrollBarAttribute) != nil, let f = frame(el), f.width * f.height > best?.1 ?? 0 {
            best = (el, f.width * f.height)
        }
        queue.append(contentsOf: elements(el, kAXChildrenAttribute))
    }
    return best?.0
}

/// Background apps ignore wheel events, so work the scroll bar; a web page has
/// none and gets the page keys.
func scroll(_ request: Reply) throws -> Reply {
    let app = try findApp(request["app"] as? String ?? "")
    let pid = app.processIdentifier
    let pages = request["pages"] as? Double ?? 1
    let own = try ownWindow(request)
    guard let window = own ?? windows(axApp(pid)).first else { throw Failure(message: "this app has no open windows") }
    if let own { try makeMain(own, pid) }
    var area: AXUIElement?
    var web = hasPage(window)
    if request["n"] != nil {
        let (owner, target) = try resolve(request)
        guard owner == pid else { throw Failure(message: "that element belongs to another app") }
        if case .element(let el, let inPage) = target {
            web = inPage
            var up: AXUIElement? = el
            while let at = up, area == nil {
                if elementAttribute(at, kAXVerticalScrollBarAttribute) != nil { area = at }
                up = elementAttribute(at, kAXParentAttribute)
            }
        }
    }
    let times = max(1, Int(min(50, abs(pages)).rounded()))
    if !web, let area = area ?? scrollArea(in: window), let bar = elementAttribute(area, kAXVerticalScrollBarAttribute) {
        let before = attribute(bar, kAXValueAttribute) as? Double ?? 0
        // The bar's own page buttons: the area's AXScrollDownByPage goes up
        // on some setups.
        let part = pages < 0 ? kAXDecrementPageSubrole : kAXIncrementPageSubrole
        if let button = elements(bar, kAXChildrenAttribute).first(where: { text(attribute($0, kAXSubroleAttribute)) == part }) {
            for _ in 0..<times {
                AXUIElementPerformAction(button, kAXPressAction as CFString)
                pause(0.06)
            }
        } else {
            let content = elements(area, kAXChildrenAttribute).compactMap { frame($0)?.height }.max() ?? 0
            let view = frame(area)?.height ?? 0
            let page = content > view ? view / (content - view) : 1
            _ = set(bar, kAXValueAttribute, min(1, max(0, before + pages * page * 0.9)) as CFNumber)
        }
        // scrolling is animated: wait until it has come to rest
        var after = before
        var still = 0
        _ = waitFor(2) {
            let now = attribute(bar, kAXValueAttribute) as? Double ?? after
            still = now == after ? still + 1 : 0
            after = now
            return still >= 8
        }
        return ["moved": after != before, "position": Int((after * 100).rounded())]
    }
    for _ in 0..<times {
        try press(pid, pages < 0 ? "pageup" : "pagedown", [])
        pause(0.12)
    }
    return [:]
}

/// Walks the menu bar. Without `press`, says what the path leads to.
/// The shortcut shown next to a menu item, written the way press takes it.
func shortcutOf(_ item: AXUIElement) -> String {
    let flags = attribute(item, kAXMenuItemCmdModifiersAttribute) as? Int ?? 0
    var key = text(attribute(item, kAXMenuItemCmdCharAttribute)).lowercased()
    if key.isEmpty || key.unicodeScalars.contains(where: { $0.value < 33 || $0.value == 127 || (0xE000...0xF8FF).contains($0.value) }) {
        guard let code = attribute(item, kAXMenuItemCmdVirtualKeyAttribute) as? Int,
            let name = keyCodes.filter({ $0.value == code }).keys.sorted(by: { ($0.count, $0) > ($1.count, $1) }).first else { return "" }
        key = name
    }
    // Apple's flags: 1 shift, 2 option, 4 control, 8 without command, 16 with fn
    guard flags & 16 == 0 else { return "" }
    return ((flags & 8 == 0 ? ["cmd"] : []) + (flags & 1 != 0 ? ["shift"] : []) + (flags & 2 != 0 ? ["alt"] : []) + (flags & 4 != 0 ? ["ctrl"] : []) + [key]).joined(separator: "+")
}

func menu(_ request: Reply) throws -> Reply {
    let app = try findApp(request["app"] as? String ?? "")
    guard let bar = elementAttribute(axApp(app.processIdentifier), kAXMenuBarAttribute) else {
        throw Failure(message: "this app has no menu bar")
    }
    func plain(_ s: String) -> String { s.replacingOccurrences(of: "…", with: "").replacingOccurrences(of: "...", with: "").lowercased().trimmingCharacters(in: .whitespaces) }
    func items(_ el: AXUIElement) -> [AXUIElement] {
        let c = elements(el, kAXChildrenAttribute)
        if c.count == 1, text(attribute(c[0], kAXRoleAttribute)) == kAXMenuRole { return elements(c[0], kAXChildrenAttribute) }
        return c
    }
    func title(_ el: AXUIElement) -> String { text(attribute(el, kAXTitleAttribute)) }
    var at = bar
    for part in request["path"] as? [String] ?? [] {
        guard let next = items(at).first(where: { plain(title($0)) == plain(part) }) else {
            throw Failure(message: "no \"\(part)\" here. Items: \(items(at).map(title).filter { !$0.isEmpty }.joined(separator: ", "))")
        }
        at = next
    }
    var reply = describe(app)
    let below = items(at)
    if !below.isEmpty {
        if !(request["path"] as? [String] ?? []).isEmpty { reply["title"] = title(at) }
        reply["items"] = below.map { ["name": title($0), "keys": shortcutOf($0), "disabled": !(attribute($0, kAXEnabledAttribute) as? Bool ?? true)] as Reply }
            .filter { !($0["name"] as! String).isEmpty }
        return reply
    }
    reply["leaf"] = title(at)
    if request["press"] as? Bool == true {
        if let own = try ownWindow(request) { try makeMain(own, app.processIdentifier) }
        guard attribute(at, kAXEnabledAttribute) as? Bool ?? true else { throw Failure(message: "\"\(title(at))\" is disabled right now. Some items work only while the app is in front: use open with front: true, then try again") }
        if shortcutOf(at).lowercased().hasSuffix("+v") { try refusePasswordFocus(app.processIdentifier) } // Paste
        let err = AXUIElementPerformAction(at, kAXPressAction as CFString)
        guard err == .success || err == .cannotComplete else { throw Failure(message: "the menu item did not respond") }
    }
    return reply
}

func open(_ request: Reply) throws -> Reply {
    let config = NSWorkspace.OpenConfiguration()
    config.activates = request["front"] as? Bool ?? false
    var done = false
    var opened: NSRunningApplication?
    var problem: String?
    let finish: (NSRunningApplication?, Error?) -> Void = { app, err in
        DispatchQueue.global().async {
            CFRunLoopPerformBlock(CFRunLoopGetMain(), CFRunLoopMode.commonModes.rawValue) {
                opened = app
                problem = err?.localizedDescription
                done = true
            }
            CFRunLoopWakeUp(CFRunLoopGetMain())
        }
    }
    let name = request["app"] as? String ?? ""
    let link = (request["url"] as? String).flatMap(URL.init(string:))
    var place: URL?
    if !name.isEmpty {
        place = (try? findApp(name))?.bundleURL ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: name)
        for dir in ["/Applications", "/System/Applications", "/System/Applications/Utilities", "/Applications/Utilities",
                    NSHomeDirectory() + "/Applications", "/System/Library/CoreServices"] where place == nil {
            let hit = (try? FileManager.default.contentsOfDirectory(atPath: dir))?.first { visible($0) == visible(name) + ".app" }
            place = hit.map { URL(fileURLWithPath: "\(dir)/\($0)") }
        }
        guard place != nil else { throw Failure(message: "no app called \(name) is installed") }
    }
    // A task gets a browser window of its own, so several can work in one browser.
    if request["window"] as? Bool == true, let link, AXIsProcessTrusted(),
        let browser = place ?? NSWorkspace.shared.urlForApplication(toOpen: link), isChromium(browser),
        let running = NSWorkspace.shared.runningApplications.first(where: { $0.bundleURL == browser && $0.activationPolicy == .regular }) {
        let el = axApp(running.processIdentifier)
        wake(running, el)
        let before = windows(el)
        let front = NSWorkspace.shared.frontmostApplication
        config.createsNewApplicationInstance = true // it hands the link to the running one and quits
        config.arguments = ["--new-window", link.absoluteString]
        NSWorkspace.shared.openApplication(at: browser, configuration: config) { _, _ in }
        var fresh: AXUIElement?
        _ = waitFor(8) {
            fresh = windows(el).first { w in !before.contains { CFEqual($0, w) } }
            return fresh != nil
        }
        // the browser comes forward for a new window: hand the front back
        if let front, front.processIdentifier != running.processIdentifier {
            _ = waitFor(0.4) { running.isActive }
            _ = set(axApp(front.processIdentifier), kAXFrontmostAttribute, kCFBooleanTrue)
        }
        guard let fresh else { throw Failure(message: "the browser did not open a new window") }
        var reply = describe(running)
        reply["window"] = number(fresh, pid: running.processIdentifier, web: false)
        return reply
    }
    if let link, let place {
        NSWorkspace.shared.open([link], withApplicationAt: place, configuration: config, completionHandler: finish)
    } else if let link {
        NSWorkspace.shared.open(link, configuration: config, completionHandler: finish)
    } else if let place {
        NSWorkspace.shared.openApplication(at: place, configuration: config, completionHandler: finish)
    } else {
        throw Failure(message: "open needs an app or a url")
    }
    if !waitFor(20, { done }) { throw Failure(message: "the app did not open in 20 seconds") }
    guard let opened else { throw Failure(message: problem ?? "it did not open") }
    let el = axApp(opened.processIdentifier)
    _ = waitFor(5) { !windows(el).isEmpty }
    return describe(opened)
}

// MARK: - The pointer the user sees

/// The agent's own pointer. Drawn over everything and never in the way:
/// clicks pass through it, and the user's pointer is left alone.
final class PointerView: NSView {
    static let size = CGSize(width: 860, height: 110)
    static let tip = CGPoint(x: 430, y: 80)
    /// lit from the top left
    var color = NSColor.systemBlue
    /// the task it belongs to; empty for the main agent
    var who = ""
    var app = ""
    var label = ""
    /// 0 to 1 while a click ripples out, nil otherwise
    var ripple: CGFloat?

    /// An arrow with soft corners, its point at `tip`.
    private var arrow: NSBezierPath {
        let t = Self.tip
        let corners = [(0, 0), (7.4, -27), (12.9, -16.4), (24.4, -12)].map { CGPoint(x: t.x + $0.0, y: t.y + $0.1) }
        let path = NSBezierPath()
        path.move(to: CGPoint(x: (corners[3].x + corners[0].x) / 2, y: (corners[3].y + corners[0].y) / 2))
        for i in 0..<4 { path.appendArc(from: corners[i], to: corners[(i + 1) % 4], radius: i == 1 ? 2 : 2.8) }
        path.close()
        return path
    }

    private func shadow(_ alpha: CGFloat, blur: CGFloat, y: CGFloat) {
        let s = NSShadow()
        s.shadowColor = NSColor.black.withAlphaComponent(alpha)
        s.shadowBlurRadius = blur
        s.shadowOffset = CGSize(width: 0, height: y)
        s.set()
    }

    override func draw(_ dirty: NSRect) {
        let t = Self.tip
        if let ripple {
            let r = 5 + 21 * ripple
            let ring = NSBezierPath(ovalIn: CGRect(x: t.x - r, y: t.y - r, width: r * 2, height: r * 2))
            color.withAlphaComponent(0.28 * (1 - ripple)).setFill()
            ring.fill()
            color.withAlphaComponent(0.9 * (1 - ripple)).setStroke()
            ring.lineWidth = 2
            ring.stroke()
            // a white rim keeps the ring visible on blue
            let rim = NSBezierPath(ovalIn: CGRect(x: t.x - r - 1.5, y: t.y - r - 1.5, width: r * 2 + 3, height: r * 2 + 3))
            NSColor.white.withAlphaComponent(0.6 * (1 - ripple)).setStroke()
            rim.lineWidth = 1
            rim.stroke()
        }

        let shape = arrow
        shape.lineJoinStyle = .round
        shape.lineWidth = 4.5
        NSGraphicsContext.saveGraphicsState()
        shadow(0.38, blur: 9, y: -3)
        NSColor.white.setStroke()
        shape.stroke()
        NSGraphicsContext.restoreGraphicsState()
        NSGradient(colorsAndLocations: (color.blended(withFraction: 0.32, of: .white)!, 0), (color, 0.45), (color.blended(withFraction: 0.3, of: .black)!, 1))!.draw(in: shape, angle: -60)

        guard !(who + app + label).isEmpty else { return }
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        let words = NSMutableAttributedString(string: who.isEmpty || (app + label).isEmpty ? who : who + "   ", attributes: [
            .font: NSFont.systemFont(ofSize: 12, weight: .bold),
            .foregroundColor: color.blended(withFraction: 0.25, of: .white)!])
        words.append(NSAttributedString(string: app, attributes: [
            .font: NSFont.systemFont(ofSize: 12, weight: .semibold), .foregroundColor: NSColor.white]))
        words.append(NSAttributedString(string: label.isEmpty ? "" : "   " + label, attributes: [
            .font: NSFont.systemFont(ofSize: 12), .foregroundColor: NSColor.white.withAlphaComponent(0.78)]))
        words.addAttribute(.paragraphStyle, value: style, range: NSRange(location: 0, length: words.length))
        let width = min(ceil(words.size().width) + 1, 360)
        // the label goes on the side that has room
        let edge = NSScreen.screens.first { $0.frame.contains(CGPoint(x: (window?.frame.minX ?? 0) + t.x, y: (window?.frame.minY ?? 0) + t.y)) }?.frame.maxX
        let left = edge.map { (window?.frame.minX ?? 0) + t.x + width + 52 > $0 } ?? false
        let pill = CGRect(x: left ? t.x - width - 30 : t.x + 20, y: t.y - 52, width: width + 24, height: 26)
        let body = NSBezierPath(roundedRect: pill, xRadius: 13, yRadius: 13)
        NSGraphicsContext.saveGraphicsState()
        shadow(0.3, blur: 9, y: -3)
        NSColor(white: 0.09, alpha: 0.94).setFill()
        body.fill()
        NSGraphicsContext.restoreGraphicsState()
        // a hairline keeps the edge visible on a dark window
        NSColor.white.withAlphaComponent(0.16).setStroke()
        let edgeLine = NSBezierPath(roundedRect: pill.insetBy(dx: 0.5, dy: 0.5), xRadius: 12.5, yRadius: 12.5)
        edgeLine.lineWidth = 1
        edgeLine.stroke()
        words.draw(with: CGRect(x: pill.minX + 12, y: pill.minY + 5.5, width: width, height: 16), options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
    }
}

func color(_ hex: String) -> NSColor {
    let n = Int(hex.dropFirst(), radix: 16) ?? 0x4169E1
    return NSColor(srgbRed: CGFloat(n >> 16 & 255) / 255, green: CGFloat(n >> 8 & 255) / 255, blue: CGFloat(n & 255) / 255, alpha: 1)
}

/// One per task. Everything moves on timers, so several can move at once.
final class Pointer {
    private let panel: NSPanel
    private let view = PointerView(frame: CGRect(origin: .zero, size: PointerView.size))
    private var motion: Timer?
    private var ring: Timer?
    private var hiding: Timer?
    private var stay = 1.6

    init(who: String) {
        view.who = who
        panel = NSPanel(contentRect: view.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.contentView = view
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    }

    func rename(_ who: String) { view.who = who }

    /// Runs `step` with 0...1 over `seconds`, then `done`.
    private func animate(_ seconds: Double, _ step: @escaping (CGFloat) -> Void, done: @escaping () -> Void = {}) -> Timer {
        let start = Date()
        let timer = Timer(timeInterval: 1.0 / 120, repeats: true) { timer in
            let t = min(1, Date().timeIntervalSince(start) / seconds)
            step(CGFloat(t))
            if t >= 1 { timer.invalidate(); done() }
        }
        RunLoop.main.add(timer, forMode: .common)
        return timer
    }

    /// Glides to `point` (from the top left of the main screen, as elsewhere
    /// here); returns how long that takes.
    func show(at point: CGPoint, app: String, label: String, color: NSColor, stay: Double) -> Double {
        hiding?.invalidate()
        motion?.invalidate()
        self.stay = stay
        let height = NSScreen.screens.first?.frame.height ?? 0
        let end = CGPoint(x: point.x - PointerView.tip.x, y: height - point.y - PointerView.tip.y)
        let appearing = !panel.isVisible
        // it starts a little way off, never from the user's own pointer
        let start = appearing ? CGPoint(x: end.x + 90, y: end.y - 70) : panel.frame.origin
        view.app = app
        view.label = label
        view.color = color
        view.needsDisplay = true
        panel.alphaValue = appearing ? 0 : 1
        panel.setFrameOrigin(start)
        panel.orderFrontRegardless()
        let dx = end.x - start.x, dy = end.y - start.y
        let distance = hypot(dx, dy)
        let bend = min(60, distance * 0.12)
        let still = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let seconds = still || distance < 1 ? 0.02 : min(0.55, 0.28 + distance / 4000)
        motion = animate(seconds, { [panel] t in
            let eased = t < 0.5 ? 4 * t * t * t : 1 - pow(-2 * t + 2, 3) / 2
            // a slight arc, the way a hand moves
            let arc = sin(eased * .pi) * bend / max(distance, 1)
            panel.setFrameOrigin(CGPoint(x: start.x + dx * eased - dy * arc, y: start.y + dy * eased + dx * arc))
            if appearing { panel.alphaValue = min(1, t * 2.5) }
        }, done: { [panel, view] in
            panel.alphaValue = 1
            view.needsDisplay = true // the label may now fit on the other side
        })
        return seconds
    }

    func ripple() {
        guard panel.isVisible else { return }
        ring?.invalidate()
        ring = animate(0.32, { [view] t in
            view.ripple = 1 - pow(1 - t, 2)
            view.needsDisplay = true
        }, done: { [view] in
            view.ripple = nil
            view.needsDisplay = true
        })
    }

    /// A task's pointer rests where it last acted until its next step.
    func hideSoon() {
        hiding?.invalidate()
        let timer = Timer(timeInterval: stay, repeats: false) { [weak self] _ in
            guard let self else { return }
            self.motion?.invalidate()
            self.motion = self.animate(0.2, { [panel = self.panel] t in panel.alphaValue = 1 - t },
                                       done: { [panel = self.panel] in panel.orderOut(nil) })
        }
        RunLoop.main.add(timer, forMode: .common)
        hiding = timer
    }
}

var pointers: [String: Pointer] = [:]

func point(_ request: Reply) throws -> Reply {
    let app = try findApp(request["app"] as? String ?? "")
    let own = try? ownWindow(request)
    var bounds = own.flatMap(frame) ?? onScreenWindow(app.processIdentifier)?.bounds
    var spot = bounds.map(center)
    if request["n"] != nil {
        switch try resolve(request).target {
        case .spot(let rect, _, _): spot = center(rect)
        case .element(let el, _):
            // out of view: the middle of the window stands in for it
            bounds = elementAttribute(el, kAXWindowAttribute).flatMap(frame) ?? bounds
            if let f = frame(el), let bounds { spot = center(bounds.contains(center(f)) ? f : bounds) }
        }
    }
    guard let spot else { return ["shown": false] }
    let who = request["cursor"] as? String ?? ""
    let pointer = pointers[who] ?? Pointer(who: request["who"] as? String ?? who)
    pointers[who] = pointer
    if let name = request["who"] as? String { pointer.rename(name) }
    let seconds = pointer.show(at: spot, app: request["who"] == nil ? app.localizedName ?? "" : "", label: request["label"] as? String ?? "",
                               color: color(request["color"] as? String ?? ""), stay: request["stay"] as? Double ?? 1.6)
    return ["shown": true, "x": spot.x, "y": spot.y, "ms": Int(seconds * 1000)]
}

func handle(_ request: Reply) throws -> Reply {
    let op = request["op"] as? String ?? ""
    if op == "apps" {
        let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
        return ["apps": apps.map(describe)]
    }
    if op == "open" { return try open(request) }
    if op == "unpoint" { pointers[request["cursor"] as? String ?? ""]?.hideSoon(); return [:] }
    guard AXIsProcessTrusted() else {
        let ask = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        _ = AXIsProcessTrustedWithOptions([ask: true] as CFDictionary)
        throw Failure(message: "no-accessibility-permission")
    }
    switch op {
    case "find": return describe(try findApp(request["app"] as? String ?? ""))
    case "tree": return try tree(findApp(request["app"] as? String ?? ""), only: ownWindow(request))
    case "ocr": return try recognize(findApp(request["app"] as? String ?? ""))
    case "value":
        guard let n = request["n"] as? Int, case .element(let el, _)? = targets[n]?.target, let i = info(el, children: false) else {
            throw Failure(message: "no such element; look again")
        }
        guard request["pid"] as? Int == Int(targets[n]!.pid) else { throw Failure(message: "that element belongs to another app; look again") }
        return ["value": i.secure ? "" : i.value]
    case "point": return try point(request)
    case "click":
        let reply = try click(request)
        pointers[request["cursor"] as? String ?? ""]?.ripple()
        return reply
    case "type": return try type(request)
    case "fill": return try fill(request)
    case "ready": return ["ready": try ownWindow(request).map(isLoaded) ?? true]
    case "press":
        let app = try findApp(request["app"] as? String ?? "")
        if let own = try ownWindow(request) { try makeMain(own, app.processIdentifier) }
        try shortcut(app, request["key"] as? String ?? "", request["modifiers"] as? [String] ?? [])
        return [:]
    case "scroll": return try scroll(request)
    case "menu": return try menu(request)
    default: throw Failure(message: "unknown request \(op)")
    }
}

// NSWorkspace needs a running main loop to notice apps starting and quitting,
// so requests are read on another thread and handled on this one.
Thread.detachNewThread {
    while let line = readLine() {
        DispatchQueue.main.sync {
            var reply: Reply
            var id: Any = 0
            do {
                guard let request = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? Reply else { return }
                id = request["id"] ?? 0
                reply = try handle(request)
            } catch let e as Failure {
                reply = ["error": e.message]
            } catch {
                reply = ["error": error.localizedDescription]
            }
            reply["id"] = id
            let data = JSONSerialization.isValidJSONObject(reply) ? try? JSONSerialization.data(withJSONObject: reply) : nil
            let answer = data ?? (try? JSONSerialization.data(withJSONObject: ["id": id, "error": "that answer could not be passed on"]))
            if let answer { FileHandle.standardOutput.write(answer + Data("\n".utf8)) }
        }
    }
    DispatchQueue.main.sync { sleepAgain() }
    exit(0)
}
NSApplication.shared.setActivationPolicy(.accessory)
NSApplication.shared.run()
