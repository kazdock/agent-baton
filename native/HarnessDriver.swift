import AppKit

struct DesktopContext {
  let provider: String
  let expectedWindow: String?
  let projectName: String?
  let app: NSRunningApplication
  let ax: AXUIElement

  init(
    _ provider: String, projectName: String? = nil, awaitLaunch: Bool = false,
    foregroundPID: pid_t? = nil, expectedWindow: String? = nil
  ) throws {
    self.expectedWindow = expectedWindow
    self.projectName = projectName
    let bundles = [
      "Antigravity": antigravityBundleID, "Codex": CodexUI.bundle,
      "Claude": ClaudeUI.bundle,
    ]
    guard let bundle = bundles[provider] else { throw BatonError("未対応のアプリです。") }
    func running() -> NSRunningApplication? {
      NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first
    }
    let app: NSRunningApplication
    if let foregroundPID {
      guard let active = NSWorkspace.shared.frontmostApplication,
        active.processIdentifier == foregroundPID,
        active.bundleIdentifier?.caseInsensitiveCompare(bundle) == .orderedSame
      else { throw BatonError("対象アプリが前面にありません。") }
      app = active
    } else if awaitLaunch {
      if provider == "Antigravity" {
        let runningApp = running()
        let focused = try runningApp.flatMap { app in
          element(try accessibilityApplication(app, timeout: 1), "AXFocusedWindow")
        }
        if runningApp?.isHidden == true || focused.map({ attr($0, "AXMinimized") as? Bool != true }) != true {
          try openAntigravity()
        }
      }
      app = try wait("\(provider) の起動を確認できません。", 20) {
        running().flatMap { $0.isFinishedLaunching ? $0 : nil }
      }
    } else {
      guard let active = running() else { throw BatonError("対象のデスクトップアプリが起動していません。") }
      app = active
    }
    self.provider = provider
    self.app = app
    ax = try accessibilityApplication(app, timeout: 1)
  }

}

protocol HarnessDriver {
  var context: DesktopContext { get }
  var pasteStage: MismatchStage { get }
  func diagnose(_ window: AXUIElement, into result: inout [String: Any])
  func current() throws -> String
  func checkExisting(_ expected: String, beforePaste: Bool) throws
  func relevantMismatch(_ expected: String) -> Bool
  func prepareNew(_ cwd: String, timeout: Double, afterLaunch: Bool) throws
  func composer(in root: AXUIElement) -> AXUIElement?
  func pasteDraft(_ expected: String, _ body: String, previous: [String], retry: Bool) throws -> String
}

func desktopDriver(_ provider: String, projectName: String? = nil, awaitLaunch: Bool = false,
                   foregroundPID: pid_t? = nil, expectedWindow: String? = nil) throws -> any HarnessDriver {
  let context = try DesktopContext(provider, projectName: projectName, awaitLaunch: awaitLaunch,
                                   foregroundPID: foregroundPID, expectedWindow: expectedWindow)
  switch provider {
  case "Claude": return ClaudeDriver(context: context)
  case "Codex": return CodexDriver(context: context)
  case "Antigravity": return AntigravityDriver(context: context)
  default: throw BatonError("未対応のアプリです。")
  }
}

extension HarnessDriver {
  var app: NSRunningApplication { context.app }
  var ax: AXUIElement { context.ax }
  var provider: String { context.provider }
  var expectedWindow: String? { context.expectedWindow }
  var projectName: String? { context.projectName }

  func checkExisting(_ expected: String, beforePaste: Bool) throws {}
  func relevantMismatch(_ expected: String) -> Bool { true }

  func window() throws -> AXUIElement {
    try wait("対象アプリのウィンドウを確認できません。") { element(ax, "AXFocusedWindow") }
  }

  func activate() throws {
    if NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier {
      app.activate(options: [])
    }
    _ = try wait("対象アプリを前面にできません。") {
      NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
        ? true : nil
    }
  }

  // The shell header and the main transcript are siblings. Side chats can
  // expose the same AX labels, and embedded pages may contain their own editors.
  func inPane(_ node: AXUIElement, markedBy marker: String) -> Bool {
    var parent = element(node, "AXParent")
    while let item = parent {
      let role = text(item, "AXRole")
      if role == "AXWebArea" || role == "AXWindow" { return false }
      if (attr(item, "AXDOMClassList") as? [String])?.contains(marker) == true { return true }
      parent = element(item, "AXParent")
    }
    return false
  }

  func windowToken(_ window: AXUIElement) throws -> String {
    var id = CGWindowID(0)
    guard axWindowID(window, &id) == .success, id != 0 else {
      throw BatonError(provider + " の対象ウィンドウを識別できません。")
    }
    return "\(app.processIdentifier):\(id)"
  }

  func workspaceTrustPrompt(in window: AXUIElement) -> Bool {
    find(window) { e, r in
      r == "AXButton" && named(e, ["Trust workspace", "Trust folder", "ワークスペースを信頼", "フォルダを信頼"])
    } != nil
  }

  func ready(_ expected: String, timeout: Double = 8, beforePaste: Bool = false, afterLaunch: Bool = false) throws {
    guard expected.hasPrefix("new:") else {
      var lastMismatch: Error?
      do {
        _ = try wait("対象の会話を確認できません。", timeout) {
          lastMismatch = nil
          do {
            if try current() == expected { return true }
            // Both paste checks precede clipboard writes and editor mutations.
            try checkExisting(expected, beforePaste: beforePaste)
            return nil
          } catch let error as HarnessMismatch {
            if relevantMismatch(expected) {
              lastMismatch = error
            }
            return nil
          } catch let error as BatonError {
            lastMismatch = error
            return nil
          }
        }
      } catch { throw lastMismatch ?? error }
      return
    }
    try prepareNew(String(expected.dropFirst(4)), timeout: timeout, afterLaunch: afterLaunch)
  }

  func waitForWorkspace(_ cwd: String, timeout: Double,
                        probe: (AXUIElement) throws -> Bool,
                        diagnose: (AXUIElement) throws -> Void) throws {
    let clock = ProcessInfo.processInfo
    let deadline = min(clock.systemUptime + timeout, newChatEnd)
    repeat {
      if clock.systemUptime >= newChatEnd { break }
      if let window = element(ax, "AXFocusedWindow") {
        if try probe(window) { return }
      }
      if clock.systemUptime >= deadline { break }
      RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.25))
    } while true
    try checkNewChatTime(.newChatWait)
    if timeout > 0, let w = element(ax, "AXFocusedWindow"), !workspaceTrustPrompt(in: w) {
      try diagnose(w)
    }
    throw BatonError(provider + " の新規会話で選択中のフォルダを照合できません（" + cwd + "）。")
  }

}
