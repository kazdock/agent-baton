import AppKit
import CryptoKit

// Resolve the WindowServer ID of the exact accessibility window across helper invocations.
@_silgen_name("_AXUIElementGetWindow")
func axWindowID(_ window: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

struct CodexSnapshotChanged: Error {}
struct TargetWindowChanged: Error {}
struct PasteUnverified: Error { var evidence: HarnessMismatch? = nil }
struct ComposerOccupied: Error {}
struct ComposerNotReady: Error {}

// Only fixed phase names, elapsed milliseconds and counters leave the helper.
struct PasteTrace {
  var stage = "target"
  var since = ProcessInfo.processInfo.systemUptime
  var milliseconds = [String: Int]()
  var retries = 0
  var clicked = false
  var dispatched = false

  mutating func enter(_ next: String) {
    let now = ProcessInfo.processInfo.systemUptime
    milliseconds[stage, default: 0] += Int((now - since) * 1000)
    since = now
    stage = next
  }

  mutating func report() {
    enter(stage)
    let data: [String: Any] = ["stage": stage, "ms": milliseconds, "retries": retries,
                               "clicked": clicked, "dispatched": dispatched]
    if let json = try? JSONSerialization.data(withJSONObject: data) {
      try? FileHandle.standardError.write(contentsOf: Data("BATON_PASTE ".utf8) + json + Data([10]))
    }
  }
}

// Only program-owned labels and numeric/boolean observations cross the diagnostic boundary.
struct HarnessMismatch: Error {
  let stage: MismatchStage
  let message: String
  let expected: String
  let observed: [String: Any]
  var payload: [String: Any] {
    ["stage": stage.rawValue, "message": message, "expected": expected, "observed": observed]
  }
}

// Compare only the last AX sample or a copy that passed the non-break content check.
// Offsets are zero-based Character counts, even for byte-only differences in a copy.
func pasteDifference(expected: String, observed: String) -> [String: Any] {
  func kind(_ c: Character?) -> String {
    guard let c else { return "end" }
    if c.isNewline { return "newline" }
    if c == " " { return "space" }
    if c == "\u{00a0}" { return "nbsp" }
    if c.isWhitespace { return "other_whitespace" }
    return c.isASCII ? "ascii" : "non_ascii"
  }
  let lhs = expected.filter { !$0.isNewline }
  let rhs = observed.filter { !$0.isNewline }
  let length = expected.count
  let delta = observed.count - length
  var facts: [String: Any] = [
    "expectedLength": length, "lengthDifference": delta,
    "newlineDifference": delta - (rhs.count - lhs.count), "nonNewlineEqual": lhs == rhs,
  ]
  var a = expected.makeIterator(), b = observed.makeIterator()
  for offset in 0...length {
    let x = a.next(), y = b.next()
    if x == nil && y == nil { break }
    if let x, let y, String(x).utf8.elementsEqual(String(y).utf8) { continue }
    facts["firstMismatchIndex"] = offset
    facts["expectedKind"] = kind(x)
    facts["observedKind"] = kind(y)
    break
  }
  return facts
}

func structure(_ stage: MismatchStage, _ message: String, _ expected: String, _ node: AXUIElement?,
               facts: [String: Any] = [:], read: (AXUIElement, String) -> CFTypeRef? = attr) -> HarnessMismatch {
  var observed = facts
  observed["elementFound"] = node != nil
  if let node {
    let children = read(node, "AXChildren") as? [AXUIElement] ?? []
    let classes = read(node, "AXDOMClassList") as? [String] ?? []
    let knownClasses = [AntigravityUI.row, AntigravityUI.actions, AntigravityUI.status, AntigravityUI.sidebarClass, ClaudeUI.sidebar,
                        ClaudeUI.row, ClaudeUI.label, ClaudeUI.editor, CodexUI.userMessage, AntigravityUI.card]
    observed["knownClasses"] = knownClasses.filter(classes.contains)
    observed["classCount"] = classes.count
    observed["childCount"] = children.count
    observed["childRoles"] = children.prefix(16).map { child -> String in
      let role = read(child, "AXRole") as? String ?? ""
      return role.range(of: #"^AX[A-Za-z]{1,32}$"#, options: .regularExpression) != nil ? role : "unknown"
    }
  }
  return HarnessMismatch(stage: stage, message: message, expected: expected, observed: observed)
}

struct SavedDraft: Decodable {
  let body: String
  let previous: [String]
  let retry: Bool
}

struct BatonError: LocalizedError {
  let message: String
  init(_ message: String) { self.message = message }
  var errorDescription: String? { message }
}

func attr(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
  var value: CFTypeRef?
  AXUIElementCopyAttributeValue(element, key as CFString, &value)
  return value
}

func text(_ element: AXUIElement, _ key: String) -> String {
  attr(element, key) as? String ?? ""
}

func element(_ parent: AXUIElement, _ key: String) -> AXUIElement? {
  guard let v = attr(parent, key), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  return (v as! AXUIElement)
}

func find(_ root: AXUIElement, until deadline: TimeInterval? = nil, _ predicate: (AXUIElement, String) -> Bool) -> AXUIElement? {
  let localPage =
    text(root, "AXRole") == "AXWebArea" && (attr(root, "AXURL") as? URL).map(isAntigravityURL) == true
  var queue = [root]
  var index = 0
  while index < queue.count {
    if let deadline, ProcessInfo.processInfo.systemUptime >= deadline { return nil }
    let item = queue[index]
    index += 1
    let role = text(item, "AXRole")
    if localPage && role == "AXWebArea" && !CFEqual(item, root) { continue }
    if predicate(item, role) { return item }
    if ["AXStaticText", "AXTextArea", "AXMenuBar"].contains(role) { continue }
    queue.append(contentsOf: attr(item, "AXChildren") as? [AXUIElement] ?? [])
  }
  return nil
}

func unique(_ root: AXUIElement, _ predicate: (AXUIElement, String) -> Bool) -> AXUIElement? {
  var match: AXUIElement?
  let duplicate = find(root) { e, r in
    guard predicate(e, r) else { return false }
    if match != nil { return true }
    match = e
    return false
  }
  return duplicate == nil ? match : nil
}

// Each helper handles one command. Carry the same monotonic start across
// new, ready, guard and paste, excluding cold launch from the four seconds.
var launchEnd: TimeInterval = .infinity
var newChatStart: TimeInterval?
var verifiedFolder: String?
func printNewChatContext() {
  if let start = newChatStart { print("started=\(start)" + (verifiedFolder.map { "|" + $0 } ?? "")) }
}
var uptime: TimeInterval { ProcessInfo.processInfo.systemUptime }
var newChatEnd: TimeInterval { newChatStart.map { $0 + 4 } ?? launchEnd }

func checkNewChatTime(_ stage: MismatchStage) throws {
  if newChatStart == nil && uptime >= launchEnd {
    throw structure(.newChatLaunch, "新規会話の画面を開けませんでした。", "application window", nil,
                    facts: ["elapsedMs": Int((uptime - launchEnd + 6) * 1000)])
  }
  if uptime >= newChatEnd {
    throw structure(stage, "新規会話の確認が時間内に完了しませんでした。", "new chat ready", nil)
  }
}

func wait<T>(_ failure: String, _ timeout: Double = 5, onTimeout: (() throws -> Error)? = nil, _ probe: () throws -> T?) throws -> T {
  let deadline = min(uptime + timeout, newChatEnd)
  repeat {
    try checkNewChatTime(.newChatWait)
    if let v = try probe() { return v }
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.08))
  } while ProcessInfo.processInfo.systemUptime < deadline
  try checkNewChatTime(.newChatWait)
  if let onTimeout { throw try onTimeout() }
  throw BatonError(failure)
}

func key(_ pid: pid_t, _ code: CGKeyCode, _ flags: CGEventFlags = []) {
  for down in [true, false] {
    let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
    event?.flags = flags
    event?.postToPid(pid)
  }
}

func named(_ e: AXUIElement, _ labels: [String]) -> Bool {
  labels.contains(text(e, "AXTitle")) || labels.contains(text(e, "AXDescription"))
}

func labelHasPrefix(_ node: AXUIElement, _ prefixes: [String]) -> Bool {
  [text(node, "AXTitle"), text(node, "AXDescription")].contains { label in
    prefixes.contains { label.hasPrefix($0) }
  }
}

func press(_ e: AXUIElement) throws {
  try checkNewChatTime(.newChatControl)
  guard AXUIElementPerformAction(e, kAXPressAction as CFString) == .success else {
    throw BatonError("画面のボタンを操作できません。")
  }
}

func accessibilityApplication(_ app: NSRunningApplication, timeout: Float) throws -> AXUIElement {
  guard AXIsProcessTrusted() else {
    throw BatonError("システム設定 → プライバシーとセキュリティ → アクセシビリティで、画面操作を開始したアプリ（Agent Baton またはターミナル）を許可してください。")
  }
  let ax = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetMessagingTimeout(ax, timeout)
  AXUIElementSetAttributeValue(ax, "AXManualAccessibility" as CFString, kCFBooleanTrue)
  return ax
}

final class SidebarAXReader {
  private var failure: AXError?
  private(set) var searchTruncated = false
  let deadline: TimeInterval

  let provider: String
  init(deadline: TimeInterval, provider: String) {
    self.deadline = deadline
    self.provider = provider
  }
  var complete: Bool { hasTime && failure == nil }
  var hasTime: Bool { ProcessInfo.processInfo.systemUptime < deadline }

  private func record(_ error: AXError) {
    switch error {
    case .success, .attributeUnsupported, .noValue: return
    default: failure = error
    }
  }

  func value(_ node: AXUIElement, _ key: String) -> CFTypeRef? {
    guard hasTime else { return nil }
    var value: CFTypeRef?
    record(AXUIElementCopyAttributeValue(node, key as CFString, &value))
    return value
  }

  func text(_ node: AXUIElement, _ key: String) -> String {
    value(node, key) as? String ?? ""
  }

  func element(_ node: AXUIElement, _ key: String) -> AXUIElement? {
    guard let v = value(node, key), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
  }

  func snapshot(_ states: [String: Bool?] = [:], requireComplete: Bool = false) throws -> [String: Bool?] {
    if requireComplete || !states.values.contains(where: { $0 != nil }) {
      if let failure { throw BatonError("\(provider) のサイドバーを読み取れません（AX \(failure.rawValue)）。") }
      if !hasTime { throw BatonError("\(provider) のサイドバーの読み取りがタイムアウトしました。") }
    }
    return states
  }

  // Bound both IPC traversal and the number of children copied from any one node.
  // An embedded document or the main conversation cannot own the app's sidebar.
  func find(
    in root: AXUIElement, maxDepth: Int, maxNodes: Int,
    descend: (String) -> Bool = { ["AXWindow", "AXWebArea", "AXGroup", "AXScrollArea", "AXSplitGroup", "AXTabGroup"].contains($0) },
    where matches: (AXUIElement, String) -> Bool
  ) -> AXUIElement? {
    searchTruncated = false
    var queue = [(root, 0)]
    var index = 0
    while index < queue.count && hasTime {
      let (node, depth) = queue[index]
      index += 1
      let role = text(node, "AXRole")
      if matches(node, role) { return node }
      guard depth < maxDepth, queue.count < maxNodes,
        (depth == 0 || role != "AXWebArea"),
        descend(role),
        !["AXLandmarkMain", "AXApplicationDialog"].contains(text(node, "AXSubrole")), hasTime
      else { continue }
      var values: CFArray?
      let error = AXUIElementCopyAttributeValues(node, kAXChildrenAttribute as CFString, 0, maxNodes - queue.count, &values)
      if error == .illegalArgument && hasTime {
        // Index zero is out of range on a group with no children.
        var count = 0
        if AXUIElementGetAttributeValueCount(node, kAXChildrenAttribute as CFString, &count) == .success, count == 0 { continue }
      }
      record(error)
      if error == .success, let children = values as? [AXUIElement] {
        queue.append(contentsOf: children.map { ($0, depth + 1) })
      }
    }
    searchTruncated = queue.count >= maxNodes
    return nil
  }
}

func isSidebarContainer(_ role: String) -> Bool {
  !["AXWebArea", "AXLink", "AXStaticText", "AXTextArea", "AXButton", "AXPopUpButton", "AXImage", "AXMenu"].contains(role)
}

struct SidebarObservation {
  var observation: String
  var foregroundId: String?
  var states: [String: Bool?] = [:]
  var diagnostic: HarnessMismatch? = nil
  var rowDiagnostics: [String: [String: Any]] = [:]
  var complete = true
  var payload: [String: Any] {
    var result: [String: Any] = ["observation": observation, "states": states, "rowDiagnostics": rowDiagnostics, "complete": complete]
    if let foregroundId { result["foregroundId"] = foregroundId }
    if let diagnostic { result["diagnostic"] = diagnostic.payload }
    return result
  }
}

func sidebarReadStates(_ provider: String, until deadline: Date) throws -> SidebarObservation {
  let bundle = provider == "Claude" ? ClaudeUI.bundle : antigravityBundleID
  guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first,
    !app.isHidden else { return SidebarObservation(observation: "inactive") }
  let ipcTimeout: Float = 0.2
  // Reserve time for the last in-flight AX request and for writing the partial snapshot.
  let remaining = deadline.timeIntervalSinceNow - Double(ipcTimeout) - 0.1
  let reader = SidebarAXReader(deadline: ProcessInfo.processInfo.systemUptime + remaining, provider: provider)
  func inactive() throws -> SidebarObservation {
    _ = try reader.snapshot()
    return SidebarObservation(observation: "inactive")
  }
  guard reader.hasTime else { return try inactive() }
  AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), ipcTimeout)
  let ax = try accessibilityApplication(app, timeout: ipcTimeout)
  func visible(_ window: AXUIElement) -> Bool {
    reader.text(window, "AXSubrole") == "AXStandardWindow" && reader.value(window, "AXMinimized") as? Bool == false
  }
  let window: AXUIElement
  if let focused = reader.element(ax, "AXFocusedWindow"), visible(focused) {
    window = focused
  } else {
    let windows = (reader.value(ax, "AXWindows") as? [AXUIElement] ?? []).filter(visible)
    guard windows.count == 1, let only = windows.first else { return try inactive() }
    window = only
  }
  guard let page = reader.find(in: window, maxDepth: 14, maxNodes: 96, where: { e, role in
    guard role == "AXWebArea", let url = reader.value(e, "AXURL") as? URL else { return false }
    if provider == "Claude" {
      return url.scheme == "https" && ClaudeUI.hosts.contains(url.host ?? "")
        && ClaudeUI.routes.contains(url.pathComponents.dropFirst().first ?? "")
    }
    return isAntigravityURL(url)
  }), let origin = reader.value(page, "AXURL") as? URL else { return try inactive() }

  func missingSidebar() throws -> SidebarObservation {
    let containerSearchTruncated = reader.searchTruncated
    let landmark = reader.find(in: page, maxDepth: 14, maxNodes: 180, where: { node, _ in
      guard ["AXLandmarkNavigation", "AXLandmarkComplementary"].contains(reader.text(node, "AXSubrole")),
        let raw = reader.value(node, "AXSize"), CFGetTypeID(raw) == AXValueGetTypeID() else { return false }
      var size = CGSize.zero
      guard AXValueGetValue(raw as! AXValue, .cgSize, &size), size.width > 40 else { return false }
      return true
    })
    _ = try reader.snapshot(requireComplete: true)
    guard let landmark else { return SidebarObservation(observation: "sidebar_absent", complete: !reader.searchTruncated && !containerSearchTruncated) }
    if containerSearchTruncated {
      // Another navigation landmark alone cannot identify a sidebar after a partial scan.
      let rowClass = provider == "Claude" ? ClaudeUI.row : AntigravityUI.row
      guard reader.find(in: landmark, maxDepth: 14, maxNodes: 180, where: { node, _ in
        classes(node).contains(rowClass)
      }) != nil else { return SidebarObservation(observation: "sidebar_absent", complete: false) }
      _ = try reader.snapshot(requireComplete: true)
    }
    return SidebarObservation(observation: "unrecognized", diagnostic: structure(provider == "Claude" ? .claudeSidebarContainer : .antigravitySidebarContainer,
      provider + " のサイドバーを識別できず、未読状態を取得できませんでした。",
      provider == "Claude" ? ClaudeUI.sidebar : "Sidebar navigation", landmark, read: reader.value))
  }
  func classes(_ node: AXUIElement) -> Set<String> { Set(reader.value(node, "AXDOMClassList") as? [String] ?? []) }
  if provider == "Claude" {
    return try readClaudeSidebar(page, origin, reader, app, missingSidebar)
  }
  return try readAntigravitySidebar(page, origin, reader, missingSidebar)
}

struct ArchiveContext: Codable {
  let pid: pid_t
  let baton: pid_t?
  let title: String
  let input: [UInt32]

  static func counts() -> [UInt32] {
    [CGEventType.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel].map {
      CGEventSource.counterForEventType(.hidSystemState, eventType: $0)
    }
  }

  func unchanged(_ app: NSRunningApplication) -> Bool {
    app.processIdentifier == pid && app.isActive && input == Self.counts()
  }
}

protocol ArchiveDriver: HarnessDriver {
  var archivePrefix: String { get }
  var archiveTimeout: Double { get }
  func prepareArchive(_ expected: String, _ context: ArchiveContext, _ changed: BatonError,
                      _ hasOverlay: (AXUIElement) -> Bool) throws
  func performArchive(_ expected: String, _ context: ArchiveContext, _ window: AXUIElement, _ changed: BatonError,
                      _ sameWindow: () -> Bool, _ hasOverlay: (AXUIElement) -> Bool) throws
}

extension ArchiveDriver {
  func prepareArchive(_ expected: String, _ context: ArchiveContext, _ changed: BatonError,
                      _ hasOverlay: (AXUIElement) -> Bool) throws {}

  func openForArchive(_ link: String) throws {
    let prefix = archivePrefix
    guard link.hasPrefix(prefix), UUID(uuidString: String(link.dropFirst(prefix.count))) != nil,
      let bundle = app.bundleIdentifier else { throw BatonError("会話 URL が不正です。") }
    let front = NSWorkspace.shared.frontmostApplication
    let baton = front?.bundleIdentifier == "com.kazuhideoki.agentbaton" ? front?.processIdentifier : nil
    let title = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
    let context = ArchiveContext(pid: app.processIdentifier, baton: baton, title: title, input: ArchiveContext.counts())
    let launch = Process()
    launch.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    launch.arguments = ["-b", bundle, link]
    try launch.run()
    launch.waitUntilExit()
    guard launch.terminationStatus == 0 else { throw BatonError("会話を開けません。") }
    FileHandle.standardOutput.write(try JSONEncoder().encode(context))
  }

  func archive(_ expected: String, _ context: ArchiveContext) throws {
    let changed = BatonError("入力または表示の変更を検出したため、アーカイブを中止しました。")
    guard app.processIdentifier == context.pid, context.input == ArchiveContext.counts() else { throw changed }
    func hasOverlay(_ w: AXUIElement) -> Bool {
      find(w, { e, r in
        ["AXSheet", "AXDialog", "AXMenu", "AXMenuItem"].contains(r)
          || attr(e, "AXModal") as? Bool == true
          || ["AXApplicationDialog", "AXApplicationAlertDialog"].contains(text(e, "AXSubrole"))
      }) != nil
    }
    try prepareArchive(expected, context, changed, hasOverlay)
    let w = try wait("対象の会話を前面に表示できません。", archiveTimeout) { () -> AXUIElement? in
      guard context.input == ArchiveContext.counts() else { throw changed }
      guard app.isActive, let w = element(ax, "AXFocusedWindow"), (try? current()) == expected else { return nil }
      return w
    }
    func sameWindow() -> Bool {
      context.unchanged(app) && element(ax, "AXFocusedWindow").map { CFEqual(w, $0) } == true
    }
    guard !hasOverlay(w), sameWindow() else { throw changed }
    try performArchive(expected, context, w, changed, sameWindow, hasOverlay)
  }
}

// Generic adapter primitives. Only the adapter knows which conversation is selected.
struct AXDraft: Decodable {
  let body: String
  let previous: [String]?
  let format: String?
}

func adapterAX(_ args: [String]) throws {
  let inspect = args[0] == "ax-inspect"
  var options: [String: String] = [:]
  var index = 1
  while index < args.count {
    let name = args[index]
    guard options[name] == nil else { throw BatonError("duplicate option") }
    if name == "--redact" && inspect {
      options[name] = "true"
      index += 1
    } else {
      guard (["--bundle-id", "--pid"] + (inspect ? ["--max-depth"] : ["--window-id", "--path"])).contains(name),
        index + 1 < args.count else { throw BatonError("invalid AX option") }
      options[name] = args[index + 1]
      index += 2
    }
  }
  guard let bundle = options["--bundle-id"], !bundle.isEmpty,
    let depth = Int(options["--max-depth"] ?? "8"), (0...32).contains(depth)
  else { throw BatonError("specify --bundle-id and depth 0...32") }
  let trusted = AXIsProcessTrusted()
  let apps = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).filter {
    options["--pid"] == nil || options["--pid"] == String($0.processIdentifier)
  }
  func windowID(_ window: AXUIElement) -> CGWindowID? {
    var id: CGWindowID = 0
    return axWindowID(window, &id) == .success && id != 0 ? id : nil
  }
  func editable(_ node: AXUIElement) -> Bool {
    let role = text(node, "AXRole")
    guard ["AXTextArea", "AXTextField"].contains(role), text(node, "AXSubrole") != "AXSecureTextField",
      // Some focused native editors omit AXEnabled but expose a writable AXValue.
      (attr(node, "AXEnabled") as? Bool ?? (role == "AXTextArea" && attr(node, "AXFocused") as? Bool == true))
    else { return false }
    var settable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(node, kAXValueAttribute as CFString, &settable) == .success
      && settable.boolValue
  }
  if inspect {
    var left = 800
    var truncated = false
    let redact = options["--redact"] != nil
    let until = ProcessInfo.processInfo.systemUptime + 6
    func tree(_ node: AXUIElement, _ path: String, _ level: Int) -> [String: Any] {
      left -= 1
      var data: [String: Any] = ["role": text(node, "AXRole"), "path": path]
      data["AXEditable"] = editable(node)
      for key in ["AXSelected", "AXFocused", "AXEnabled"] {
        data[key] = attr(node, key) as? Bool
      }
      if redact {
        let identifier = text(node, "AXIdentifier")
        data["hasIdentifier"] = !identifier.isEmpty
        if !identifier.isEmpty {
          data["identifierSHA256"] = SHA256.hash(data: Data(identifier.utf8)).map { String(format: "%02x", $0) }.joined()
        }
      } else if text(node, "AXSubrole") != "AXSecureTextField" {
        for key in ["AXIdentifier", "AXTitle", "AXDescription", "AXValue"] {
          let value = text(node, key)
          if !value.isEmpty { data[key] = String(value.prefix(512)) }
        }
        data["AXURL"] = (attr(node, "AXURL") as? URL)?.absoluteString
      }
      let children = attr(node, "AXChildren") as? [AXUIElement] ?? []
      var rows: [[String: Any]] = []
      for (n, child) in children.enumerated() {
        guard level < depth, left > 0, ProcessInfo.processInfo.systemUptime < until else {
          truncated = true
          break
        }
        rows.append(tree(child, path.isEmpty ? String(n) : "\(path).\(n)", level+1))
      }
      if !rows.isEmpty { data["children"] = rows }
      return data
    }
    var processes: [[String: Any]] = []
    for app in apps {
      let root = AXUIElementCreateApplication(app.processIdentifier)
      var windows: [[String: Any]] = []
      if trusted {
        AXUIElementSetMessagingTimeout(root, 0.5)
        for window in attr(root, "AXWindows") as? [AXUIElement] ?? [] {
          guard left > 0, ProcessInfo.processInfo.systemUptime < until else { truncated = true; break }
          var item = tree(window, "", 0)
          item["windowId"] = windowID(window)
          windows.append(item)
        }
      }
      processes.append(["pid": app.processIdentifier, "active": app.isActive, "windows": windows])
    }
    let result: [String: Any] = ["trusted": trusted, "bundleId": bundle, "processes": processes, "truncated": truncated]
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: result))
    return
  }
  guard trusted else { throw BatonError("permission_denied") }
  guard apps.count == 1, let app = apps.first, options["--pid"] != nil, app.isActive,
    let expected = options["--window-id"], let path = options["--path"], !path.isEmpty
  else { throw TargetWindowChanged() }
  let pid = app.processIdentifier
  let root = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(root, 0.5)
  func resolve() throws -> AXUIElement {
    guard app.isActive, let window = element(root, "AXFocusedWindow"),
      let id = windowID(window), String(id) == expected else { throw TargetWindowChanged() }
    var node = window
    for part in path.components(separatedBy: ".") {
      guard let n = Int(part), let children = attr(node, "AXChildren") as? [AXUIElement],
        children.indices.contains(n) else { throw TargetWindowChanged() }
      node = children[n]
    }
    return node
  }
  let draft = try JSONDecoder().decode(AXDraft.self, from: FileHandle.standardInput.readDataToEndOfFile())
  guard !draft.body.isEmpty, (draft.format ?? "plain") == "plain" else { throw BatonError("expected plain text") }
  let field = try resolve()
  guard editable(field), attr(field, "AXValue") is String else {
    throw structure(.axPaste, "入力欄を確認できません。", "editable text", field)
  }
  func current() throws -> String {
    guard CFEqual(try resolve(), field), let focused = element(root, "AXFocusedUIElement"),
      CFEqual(focused, field), let value = attr(field, "AXValue") as? String else { throw TargetWindowChanged() }
    return value
  }
  if attr(field, "AXFocused") as? Bool != true {
    guard AXUIElementSetAttributeValue(field, "AXFocused" as CFString, kCFBooleanTrue) == .success
    else { throw TargetWindowChanged() }
  }
  let before = try current()
  if before.utf8.elementsEqual(draft.body.utf8) { return }
  if !before.isEmpty {
    guard draft.previous?.contains(where: { before.utf8.elementsEqual($0.utf8) }) == true else { throw ComposerOccupied() }
    key(pid, 0, .maskCommand)
    Thread.sleep(forTimeInterval: 0.08)
  }
  let pb = NSPasteboard.general
  let initial = pb.changeCount
  let saved = try (pb.pasteboardItems ?? []).map { original -> NSPasteboardItem in
    let copy = NSPasteboardItem()
    guard !original.types.isEmpty else { throw PasteUnverified() }
    for type in original.types {
      guard let data = original.data(forType: type), copy.setData(data, forType: type) else { throw PasteUnverified() }
    }
    return copy
  }
  func check() throws {
    guard try current().utf8.elementsEqual(before.utf8),
      before.isEmpty || text(field, "AXSelectedText").utf8.elementsEqual(before.utf8)
    else { throw ComposerOccupied() }
  }
  try check()
  guard pb.changeCount == initial else { throw PasteUnverified() }
  var version = pb.clearContents()
  // A newer copy belongs to the user. Restoration never changes the verified paste result.
  defer {
    if pb.changeCount == version {
      pb.clearContents()
      if !saved.isEmpty && !pb.writeObjects(saved) {
        fputs("clipboard restore failed\n", stderr)
      }
    }
  }
  guard pb.setString(draft.body, forType: .string) else { throw PasteUnverified() }
  version = pb.changeCount
  try check()
  guard pb.changeCount == version else { throw PasteUnverified() }
  key(pid, 9, .maskCommand)
  let deadline = ProcessInfo.processInfo.systemUptime + 2
  while !(try current()).utf8.elementsEqual(draft.body.utf8) {
    guard ProcessInfo.processInfo.systemUptime < deadline else { throw PasteUnverified() }
    Thread.sleep(forTimeInterval: 0.05)
  }
}
