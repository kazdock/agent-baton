import AppKit

// Start before target acquisition. A global outside main.swift is initialized on first use.
var pasteTrace = PasteTrace()

do {
  var a = Array(CommandLine.arguments.dropFirst())
  if a.count >= 4, ["Claude", "Antigravity"].contains(a[1]), a[2].hasPrefix("new:"),
    a.last!.hasPrefix("started="), let start = Double(a.last!.dropFirst(8).prefix { $0 != "|" }), start.isFinite, start <= uptime, start >= 0 {
    verifiedFolder = a.last!.split(separator: "|").dropFirst().first.map(String.init)
    newChatStart = start
    a.removeLast()
    try checkNewChatTime(.newChatPrepare)
  }
  if a.first == "ax-inspect" || a.first == "ax-paste" {
    try adapterAX(a)
    exit(0)
  }
  guard a.count >= 2 else {
    throw BatonError("Usage: desktop <command> <Antigravity|Codex|Claude> [id]")
  }
  if a == ["board-snapshot", "Codex"], !AXIsProcessTrusted() { exit(0) }
  if a[0] == "diagnose" {
    // Never launch, activate, scroll or focus the application.
    var result: [String: Any] = ["state": "inactive"]
    if a[1] == "Antigravity" {
      result["running"] = !NSRunningApplication.runningApplications(withBundleIdentifier: antigravityBundleID).isEmpty
    }
    if !AXIsProcessTrusted() {
      result["state"] = "permission"
    } else if let desktop = try? desktopDriver(a[1]), !desktop.app.isHidden,
      let window = element(desktop.ax, "AXFocusedWindow"),
      attr(window, "AXMinimized") as? Bool != true {
      result["state"] = "window"
      desktop.diagnose(window, into: &result)
    }
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: result))
    exit(0)
  }
  if a[0] == "sidebar-read-states", ["Antigravity", "Claude"].contains(a[1]), a.count <= 3 {
    var deadline = Date(timeIntervalSinceNow: 2)
    if a.count == 3 {
      guard let epoch = Double(a[2]), epoch.isFinite else { throw BatonError("未読取得の期限が不正です。") }
      deadline = Date(timeIntervalSince1970: epoch)
    }
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: sidebarReadStates(a[1], until: deadline).payload))
    exit(0)
  }
  if a == ["bundle-path", "Codex"] {
    let id = CodexUI.bundle
    let running = NSRunningApplication.runningApplications(withBundleIdentifier: id)
    guard let url = running.first?.bundleURL ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: id)
    else { throw BatonError("Codex Desktop が見つかりません。") }
    print(url.path)
    exit(0)
  }
  var foregroundPID: pid_t?
  if ["current", "snapshot", "board-current"].contains(a[0]), a.count == 3 {
    guard let pid = pid_t(a[2]), pid > 0 else { throw BatonError("プロセス ID が不正です。") }
    foregroundPID = pid
  }
  let launchingNew = a.count >= 3 && a[2].hasPrefix("new:") &&
    ((a[0] == "ready" && a[1] == "Claude") || (a[0] == "new" && a[1] == "Antigravity"))
  if launchingNew { launchEnd = uptime + 6 }
  let app = try desktopDriver(
    a[1], projectName: a.count >= 4 ? a[3] : nil,
    awaitLaunch: a[0] == "select" || launchingNew,
    foregroundPID: foregroundPID, expectedWindow: a.count == 5 ? a[4] : nil)
  switch (a[0], a.count, app) {
  case ("board-snapshot", 2, let app as CodexDriver):
    guard app.app.isActive, let window = element(app.ax, "AXFocusedWindow"),
      attr(window, "AXMinimized") as? Bool != true else { throw TargetWindowChanged() }
    let data = try app.diagnosticSnapshot(in: window)
    guard app.app.isActive, let current = element(app.ax, "AXFocusedWindow"), CFEqual(current, window)
    else { throw TargetWindowChanged() }
    FileHandle.standardOutput.write(data)
  case ("focus-snapshot", 2, let app as CodexDriver):
    try app.activate()
    FileHandle.standardOutput.write(try app.snapshot(revealHistory: true))
  case ("snapshot", 2, let app as CodexDriver), ("snapshot", 3, let app as CodexDriver):
    FileHandle.standardOutput.write(try app.snapshot(revealHistory: true))
  case ("current", 2, _), ("current", 3, _): print(try app.current())
  case ("board-current", 3, let app as ClaudeDriver):
    FileHandle.standardOutput.write(try app.boardCurrent())

  case ("ready", 3, _), ("ready", 4, _), ("ready", 5, _):
    if launchingNew, let claude = app as? ClaudeDriver { try claude.waitForLaunch() }
    let timeout: Double = a[2].hasPrefix("new:") ? (a[1] == "Codex" ? 45 : 4) : 8
    try app.ready(a[2], timeout: timeout, afterLaunch: launchingNew)
    if a[1] == "Claude" { printNewChatContext() }
  case ("ready-existing", 3, _), ("ready-existing", 4, _), ("ready-now", 3, _), ("ready-now", 4, _):
    let preparing = newChatStart == nil && a[2].hasPrefix("new:") && ["Claude", "Antigravity"].contains(a[1])
    if a[0] == "ready-existing" {
      try app.activate()
      if preparing { newChatStart = uptime }
    }
    let target = app as? AntigravityDriver
    let token = try target.map { try $0.windowToken($0.antigravityWindow()) }
    func verifyWindow() throws {
      if let token, let target, (try? target.windowToken(target.antigravityWindow())) != token {
        throw TargetWindowChanged()
      }
    }
    do {
      try app.ready(a[2], timeout: a[0] == "ready-existing" ? 2 : 0)
    } catch {
      try verifyWindow()
      throw error
    }
    try verifyWindow()
    if let token { print(token) }
    if preparing {
      // The initial probe is read-only until we know we can reuse this window.
      if newChatStart == nil {
        newChatStart = uptime
        try app.activate()
      }
      printNewChatContext()
    }
  case ("select", 3, let app as AntigravityDriver),
       ("select", 4, let app as AntigravityDriver) where a[3] == "search-title":
    let title = a.count == 4 ? String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self) : ""
    try app.selectAntigravity(a[2], searchTitle: title)
  case ("new", 4, let app as AntigravityDriver):
    print(try app.newAntigravity())
    printNewChatContext()
  case ("select", 3, let app as ClaudeDriver):
    let title = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
    try app.selectClaude(a[2], title: title)
  case ("archive-open", 3, let app as any ArchiveDriver):
    try app.openForArchive(a[2])
  case ("archive", 3, let app as any ArchiveDriver):
    try app.archive(a[2], JSONDecoder().decode(ArchiveContext.self, from: FileHandle.standardInput.readDataToEndOfFile()))
  case ("archive-return", 2, _):
    let context = try JSONDecoder().decode(ArchiveContext.self, from: FileHandle.standardInput.readDataToEndOfFile())
    if let pid = context.baton, let baton = NSRunningApplication(processIdentifier: pid),
      baton.bundleIdentifier == "com.kazuhideoki.agentbaton", context.unchanged(app.app) {
      baton.activate(options: [])
    }
  case ("paste", 3, _), ("paste", 4, _), ("paste", 5, _):
    guard let body = String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8),
      !body.isEmpty
    else { throw BatonError("本文が空です。") }
    print(try app.paste(a[2], body))
  case ("resume", 3, _), ("resume", 4, _), ("resume", 5, _):
    let draft = try JSONDecoder().decode(
      SavedDraft.self, from: FileHandle.standardInput.readDataToEndOfFile())
    guard !draft.body.isEmpty else { throw BatonError("本文が空です。") }
    print(try app.paste(a[2], draft.body, previous: draft.previous, retry: draft.retry))
  default: throw BatonError("デスクトップ操作が不正です。")
  }
} catch is CodexSnapshotChanged {
  fputs("Codex の会話表示が変わりました。再試行してください。\n", stderr)
  exit(6)
} catch is TargetWindowChanged {
  exit(4)
} catch is ComposerOccupied {
  exit(3)
} catch let error as HarnessMismatch {
  var payload = error.payload
  if let start = newChatStart {
    payload["observed"] = error.observed.merging(["elapsedMs": Int((uptime - start) * 1000)]) { _, elapsed in elapsed }
  }
  FileHandle.standardError.write(try JSONSerialization.data(withJSONObject: ["message": error.message, "diagnostic": payload]))
  exit(5)
} catch let error as PasteUnverified {
  if let info = error.evidence {
    FileHandle.standardError.write(try JSONSerialization.data(withJSONObject: ["message": info.message, "diagnostic": info.payload]))
  }
  exit(2)
} catch {
  FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
  exit(1)
}
