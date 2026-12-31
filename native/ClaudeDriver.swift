import AppKit
import CryptoKit

enum ClaudeUI {
  static let hosts = ["claude.ai", "claude.com"]
  static let routes = ["code", "epitaxy"]
  static let newRoutes = ["/epitaxy", "/code"]
  static let tabs = ["Side panel tabs"]
  static let unread = ["Unread response", "未読の返答"]
  static let prompt = ["Prompt", "プロンプト"]
  static let tools = ["Session tools", "セッションツール"]
  static let more = ["More options for "]
  static let options = ["その他のオプション"]
  static let archive = ["Archive", "アーカイブ"]
  static let environment = ["Environment:", "環境:"]
  static let selectedEnvironment = ["Environment: ", "環境: "]
  static let folder = ["Folder:", "フォルダ:"]
  static let recent = ["Recent environments", "最近の環境"]
  static let bundle = "com.anthropic.claudefordesktop"
  static let deepLink = "claude://code/continue?session=local_"
  static let sidebar = "dframe-sidebar"
  static let row = "hit-row-main"
  static let label = "dframe-fade-label"
  static let primary = "dframe-pane-primary"
  static let editor = "ProseMirror"
  static let folderPrefix = "Folder: "
  static let folderPrefixJA = "フォルダ: "
  static let code = "/code"
  static let epitaxy = "/epitaxy"
  static let codePrefix = "/code/"
  static let epitaxyPrefix = "/epitaxy/"
}

func readClaudeSidebar(_ page: AXUIElement, _ origin: URL, _ reader: SidebarAXReader,
                       _ app: NSRunningApplication, _ missingSidebar: () throws -> SidebarObservation) throws -> SidebarObservation {
  func classes(_ node: AXUIElement) -> Set<String> { Set(reader.value(node, "AXDOMClassList") as? [String] ?? []) }
  var result: SidebarObservation
  if let sidebar = reader.find(in: page, maxDepth: 14, maxNodes: 180, where: { e, role in
    role == "AXGroup" && reader.text(e, "AXSubrole") == "AXLandmarkComplementary"
      && classes(e).contains(ClaudeUI.sidebar)
  }) {
    // Only errors during the title scan can compromise row uniqueness.
    let rowReader = SidebarAXReader(deadline: reader.deadline, provider: reader.provider)
    result = try claudeSidebarRows(sidebar, reader: rowReader)
  } else {
    result = try missingSidebar()
  }
  let id = origin.lastPathComponent
  if app.isActive, id.hasPrefix("local_"), UUID(uuidString: String(id.dropFirst(6))) != nil {
    result.foregroundId = id
  }
  return result
}

// Claude exposes a link without an AXURL. Match the full title only when it
// occurs once on each side. A complete sidebar scan is required for uniqueness.
func claudeSidebarRows(_ sidebar: AXUIElement, reader: SidebarAXReader) throws -> SidebarObservation {
  var states: [String: Bool?] = [:]
  var pending = [sidebar]
  var visited = 0
  var linkCount = 0
  var sampleLink: AXUIElement?
  var duplicateTitles = Set<String>()
  while let node = pending.popLast() {
    guard reader.hasTime, visited < 1800 else {
      throw BatonError("Claude のサイドバー全体を確認できませんでした。")
    }
    visited += 1
    let role = reader.text(node, "AXRole")
    if role == "AXGroup" || role == "AXScrollArea" {
      pending.append(contentsOf: reader.value(node, "AXChildren") as? [AXUIElement] ?? [])
      continue
    }
    if role == "AXLink" {
      linkCount += 1
      if sampleLink == nil { sampleLink = node }
    }
    guard role == "AXLink",
      (reader.value(node, "AXDOMClassList") as? [String])?.contains(ClaudeUI.row) == true,
      let label = (reader.value(node, "AXChildren") as? [AXUIElement])?.first,
      (reader.value(label, "AXDOMClassList") as? [String])?.contains(ClaudeUI.label) == true,
      let parts = reader.value(label, "AXChildren") as? [AXUIElement], let first = parts.first,
      reader.text(first, "AXRole") == "AXStaticText" else { continue }
    let title = reader.text(first, "AXValue")
    guard !title.isEmpty else { continue }
    let key = SHA256.hash(data: Data(title.utf8)).map { String(format: "%02x", $0) }.joined()
    let unread: Bool?
    if states.keys.contains(key) {
      duplicateTitles.insert(key)
      unread = nil
    } else if parts.dropFirst().contains(where: {
      reader.text($0, "AXRole") == "AXStaticText" && ClaudeUI.unread.contains(reader.text($0, "AXValue"))
    }) {
      unread = true
    } else if parts.count == 2, reader.text(parts[1], "AXRole") == "AXStaticText",
      reader.text(parts[1], "AXValue").range(of: #"^(Open|Merged|Closed|Draft) · [1-9][0-9]* pull requests?$"#,
                                            options: .regularExpression) != nil {
      // The sidebar adds a separate unread label before the PR summary.
      unread = false
    } else if parts.count == 1 && reader.text(node, "AXDescription") == title {
      unread = false
    } else {
      unread = nil
    }
    states.updateValue(unread, forKey: key)
  }
  _ = try reader.snapshot(states, requireComplete: true)
  let uniqueRows = states.filter { !duplicateTitles.contains($0.key) }
  if linkCount > 0 && (states.isEmpty || (!uniqueRows.isEmpty && uniqueRows.values.allSatisfy { $0 == nil })) {
    return SidebarObservation(observation: "unrecognized", states: states, diagnostic: structure(.claudeSidebarRow,
      "Claude のサイドバーで会話行を確認できず、未読状態を取得できませんでした。", "hit-row-main + dframe-fade-label", sampleLink,
      facts: ["linkCount": linkCount, "recognizedTitles": states.count], read: reader.value))
  }
  return SidebarObservation(observation: "ok", states: states)
}

extension ClaudeDriver {
  func diagnose(_ window: AXUIElement, into result: inout [String: Any]) {
    guard let (page, route) = try? claudePage(in: window) else { return }
    result["composer"] = composer(in: page) != nil
    if let id = route.split(separator: "/").last, id.hasPrefix("local_"),
      UUID(uuidString: String(id.dropFirst(6))) != nil,
      claudeFocusEvent().map({ $0 == String(id) }) ?? true {
      result["id"] = String(id)
    }
  }

  func boardCurrent() throws -> Data {
    let id = try current()
    var result = ["id": id]
    let (page, route) = try claudePage()
    if let tabs = find(page, until: ProcessInfo.processInfo.systemUptime + 0.4, { e, r in r == "AXTabGroup" && named(e, ClaudeUI.tabs) }),
      let selected = (attr(tabs, "AXChildren") as? [AXUIElement])?.filter({
        (attr($0, "AXValue") as? NSNumber)?.boolValue == true
      }), selected.count == 1 {
      let title = text(selected[0], "AXTitle")
      if !title.isEmpty {
        result["sideTabKey"] = SHA256.hash(data: Data(title.utf8)).map { String(format: "%02x", $0) }.joined()
      }
    }
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == self.app.processIdentifier,
      route.split(separator: "/").last == Substring(id), (try? claudePage().1) == route
    else { throw TargetWindowChanged() }
    return try JSONEncoder().encode(result)
  }

  func waitForLaunch() throws {
    _ = try wait("Claude の起動を確認できません。", 6) { () -> Bool? in
      guard let window = element(self.ax, "AXFocusedWindow") else { return nil }
      if self.workspaceTrustPrompt(in: window) { return true }
      guard let (page, route) = try? self.claudePage(in: window), ClaudeUI.newRoutes.contains(route),
        self.composer(in: page) != nil else { return nil }
      return true
    }
    newChatStart = uptime
  }

  var archivePrefix: String { ClaudeUI.deepLink }
  var archiveTimeout: Double { 5 }

  func claudePage(in existing: AXUIElement? = nil) throws -> (AXUIElement, String) {
    let w = try existing ?? window()
    var route = ""
    guard
      let page = find(
        w,
        { e, r in
          guard r == "AXWebArea", let url = attr(e, "AXURL") as? URL,
            ClaudeUI.hosts.contains(url.host ?? "")
          else { return false }
          route = url.path
          return route == ClaudeUI.epitaxy || route.hasPrefix(ClaudeUI.epitaxyPrefix) || route == ClaudeUI.code
            || route.hasPrefix(ClaudeUI.codePrefix)
        })
    else { throw BatonError("Claude のローカル Code タブを開いてください。") }
    return (page, route)
  }

  // Claude can focus a deep-linked session while its accessibility tree still
  // points at the preceding editor. A recent focus event vetoes that stale ID.
  func claudeFocusEvent() -> String? {
    let url = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent("Library/Logs/Claude/main.log")
    guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
    defer { try? handle.close() }
    guard let end = try? handle.seekToEnd(),
      (try? handle.seek(toOffset: end > 131072 ? end - 131072 : 0)) != nil,
      let data = try? handle.readToEnd()
    else { return nil }
    let marker = "[CCD] LocalSessions.setFocusedSession: sessionId="
    let tail = String(decoding: data, as: UTF8.self)
    // Ignore an incomplete trailing log entry.
    for line in tail.split(separator: "\n", omittingEmptySubsequences: false).dropLast().reversed()
    {
      if let range = line.range(of: marker) {
        let id = String(line[range.upperBound...])
        return id == "null"
          || (id.hasPrefix("local_") && UUID(uuidString: String(id.dropFirst(6))) != nil) ? id : nil
      }
    }
    return nil
  }

  func selectClaude(_ id: String, title: String) throws {
    try activate()
    if (try? wait("会話を確認中です。", 0.6, { (try? current()) == id ? true : nil })) != nil { return }
    if !title.isEmpty, let (page, route) = try? claudePage(),
      route.split(separator: "/").last != Substring(id),
      let link = unique(page, { e, r in r == "AXLink" && named(e, [title]) })
    {
      try press(link)
    }
    try ready(id)
  }

  func isClaudePrompt(_ e: AXUIElement, _ role: String) -> Bool {
    role == "AXTextArea" && named(e, ClaudeUI.prompt)
      && inPane(e, markedBy: ClaudeUI.primary)
  }

  func prepareArchive(_ expected: String, _ context: ArchiveContext, _ changed: BatonError,
                            _ hasOverlay: (AXUIElement) -> Bool) throws {
    try activate()
    // Claude sometimes activates the last tab without following the deep link.
    if (try? wait("Claude の会話を確認中です。", 0.8, { (try? current()) == expected ? true : nil })) == nil,
      !context.title.isEmpty, let (page, route) = try? claudePage(),
      route.split(separator: "/").last != Substring(expected),
      let link = unique(page, { e, r in
        r == "AXLink" && named(e, [context.title])
          && (attr(e, "AXDOMClassList") as? [String])?.contains(ClaudeUI.row) == true
      }) {
      guard let window = element(ax, "AXFocusedWindow"), !hasOverlay(window),
        context.unchanged(app), element(ax, "AXFocusedWindow").map({ CFEqual($0, window) }) == true
      else { throw changed }
      try press(link)
    }
  }

  func performArchive(_ expected: String, _ context: ArchiveContext, _ w: AXUIElement, _ changed: BatonError,
                      _ sameWindow: () -> Bool, _ hasOverlay: (AXUIElement) -> Bool) throws {
    let page = try claudePage().0
    func controls() -> Error {
      structure(.claudeArchiveControls, "Claude のアーカイブ操作を確認できません。",
                "Session tools / More options / Archive", page)
    }
    guard let bar = unique(page, { e, r in
      r == "AXToolbar" && named(e, ClaudeUI.tools) && inPane(e, markedBy: ClaudeUI.primary)
    }), let menu = unique(bar, { e, r in
      r == "AXPopUpButton" && (labelHasPrefix(e, ClaudeUI.more) || named(e, ClaudeUI.options))
    }), attr(menu, "AXExpanded") as? Bool == false else { throw controls() }
    guard try current() == expected, sameWindow() else { throw changed }
    try press(menu)
    let item = try wait("アーカイブ項目が見つかりません。", 1, onTimeout: controls) {
      unique(page, { e, r in r == "AXMenuItem" && named(e, ClaudeUI.archive) })
    }
    guard try current() == expected, sameWindow(), attr(menu, "AXExpanded") as? Bool == true,
      attr(item, "AXEnabled") as? Bool == true else { throw changed }
    try press(item)
  }
}

struct ClaudeDriver: RichTextDriver, ArchiveDriver {
  let context: DesktopContext
  let pasteStage = MismatchStage.claudePaste
  let selectionTimeout: Double = 1
  let includePlainText = true

  func current() throws -> String {
    let (page, route) = try claudePage()
    let id = String(route.split(separator: "/").last ?? "")
    guard id.hasPrefix("local_"), UUID(uuidString: String(id.dropFirst(6))) != nil else {
      throw BatonError("Claude の既存のローカル会話を開いてください。")
    }
    guard composer(in: page) != nil else {
      if find(page, isClaudePrompt) != nil { throw BatonError("Claude の対象会話を単独のペインで開いてください。") }
      throw structure(.claudePromptComposer, "Claude の会話入力欄を確認できません。", "Prompt AXTextArea", page)
    }
    if let event = claudeFocusEvent(), event != id {
      throw BatonError("Claude が選択した会話と表示中の入力欄が一致しません。")
    }
    return id
  }
  func relevantMismatch(_ expected: String) -> Bool {
    (try? claudePage().1.split(separator: "/").last) == Substring(expected)
  }

  // Recent Claude versions show just the basename. The checked menu item's
  // tooltip contains the absolute path, with a space between path components.
  private func verifyClaudeFolder(_ page: AXUIElement, picker: AXUIElement, cwd: String) throws -> Bool {
    let name = URL(fileURLWithPath: cwd).lastPathComponent
    let identifier = text(picker, "AXDOMIdentifier")
    guard app.isActive, !identifier.isEmpty, let window = element(ax, "AXFocusedWindow") else { return false }
    guard attr(picker, "AXExpanded") as? Bool == false else {
      if newChatStart == nil { return false }
      throw structure(.claudeFolderMenu, "Claude のフォルダ選択を完了してください。",
                      "closed folder menu", nil, facts: ["expanded": attr(picker, "AXExpanded") as? Bool == true])
    }
    let input = ArchiveContext.counts()
    // Only reuse this observation for the same picker, path and window without intervening input.
    let context = try windowToken(window) + ":" + identifier + ":" + input.map(String.init).joined(separator: ",") + ":" + cwd
    let identity = Data(SHA256.hash(data: Data(context.utf8))).base64EncodedString()
    if let verifiedFolder {
      guard verifiedFolder == identity else { throw TargetWindowChanged() }
      return true
    }
    guard newChatStart != nil else { return false } // A background probe must never open a menu.
    func unchanged() -> Bool {
      app.isActive && ArchiveContext.counts() == input &&
        element(ax, "AXFocusedWindow").map { CFEqual($0, window) } == true
    }
    let failure = structure(.claudeFolderTooltip, "Claude の選択中のフォルダを確認できません。",
                            "checked folder and exact path tooltip", nil)
    try press(picker)
    defer {
      if unchanged(), attr(picker, "AXExpanded") as? Bool == true {
        AXUIElementPerformAction(picker, kAXPressAction as CFString)
      }
    }
    let item = try wait(failure.message, 0.7, onTimeout: { failure }) { () -> AXUIElement? in
      guard unchanged() else { throw TargetWindowChanged() }
      guard let menu = unique(page, { e, r in r == "AXGroup" && named(e, [ClaudeUI.folderPrefix + name, ClaudeUI.folderPrefixJA + name]) })
      else { return nil }
      return unique(menu) { e, r in
        r == "AXMenuItem" && named(e, [name]) && text(e, "AXMenuItemMarkChar") == "✓"
      }
    }
    if named(item, [cwd, (cwd as NSString).abbreviatingWithTildeInPath]) || text(item, "AXHelp") == cwd {
      guard unchanged() else { throw TargetWindowChanged() }
      verifiedFolder = identity
      return true
    }
    func tooltip() -> AXUIElement? {
      find(page) { e, r in r == "AXGroup" && text(e, "AXSubrole") == "AXUserInterfaceTooltip" }
    }
    let point = try wait(failure.message, 0.5, onTimeout: {
      structure(.claudeFolderPosition, failure.message, "visible selected menu item", nil)
    }) { () -> CGPoint? in
      var point = CGPoint.zero
      guard let position = attr(item, "AXPosition"), CFGetTypeID(position) == AXValueGetTypeID(),
        AXValueGetValue(position as! AXValue, .cgPoint, &point) else { return nil }
      point.x += 15
      point.y += 10
      var hit: AXUIElement?
      AXUIElementCopyElementAtPosition(ax, Float(point.x), Float(point.y), &hit)
      return hit.map { CFEqual($0, item) } == true ? point : nil
    }
    // Claude can leave the previous tooltip mounted after closing the menu.
    // Never use it as evidence for the newly selected entry.
    _ = try wait(failure.message, 0.5, onTimeout: {
      structure(.claudeFolderHover, failure.message, "no existing tooltip", nil)
    }) { () -> Bool? in
      guard unchanged() else { throw TargetWindowChanged() }
      return tooltip() == nil ? true : nil
    }
    // Electron does not consistently show this tooltip for process-only
    // events. Restore the pointer only if the user hasn't moved it.
    try checkNewChatTime(.claudeFolderTooltip)
    guard let original = CGEvent(source: nil)?.location, CGEventSource.buttonState(.combinedSessionState, button: .left) == false,
      let event = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)
    else { throw failure }
    event.post(tap: .cghidEventTap)
    defer {
      // A warp alone leaves Electron hovering over the previous row when
      // the menu reopens immediately. Send the matching move-away event too.
      if CGEvent(source: nil)?.location == point {
        if unchanged(), !CGEventSource.buttonState(.combinedSessionState, button: .left),
          let back = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: original, mouseButton: .left) {
          back.post(tap: .cghidEventTap)
        } else {
          CGWarpMouseCursorPosition(original)
        }
      }
    }
    let tip = try wait(failure.message, 1.2, onTimeout: { failure }) { () -> AXUIElement? in
      guard unchanged() else { throw TargetWindowChanged() }
      return tooltip()
    }
    let title = text(tip, "AXTitle")
    guard title == cwd || title == cwd.replacingOccurrences(of: "/", with: "/ "),
      text(item, "AXMenuItemMarkChar") == "✓", unchanged() else {
      throw structure(.claudeFolderPath, failure.message, "exact selected folder path", nil)
    }
    verifiedFolder = identity
    return true
  }

  private func checkClaudeTrust(_ window: AXUIElement) throws {
    if workspaceTrustPrompt(in: window) {
      throw structure(.claudeWorkspaceTrust, "Claude でフォルダの信頼確認が必要です。", "trusted folder", nil,
                      facts: ["trustPrompt": true])
    }
  }

  // A Folder label is not an Environment name. Only resolve an expressly
  // selected environment, and never choose between accounts or duplicate names.
  private enum ClaudePreset { case local, worktree }

  private func claudePreset(_ name: String, cwd: String) -> ClaudePreset? {
    let file = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent("Library/Application Support/Claude/ccd-session-presets.json")
    guard let data = try? Data(contentsOf: file),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let accounts = root["byAccount"] as? [String: [String: Any]], accounts.count == 1,
      let presets = accounts.values.first?["presets"] as? [[String: Any]]
    else { return nil }
    let matches = presets.filter { $0["name"] as? String == name }
    guard matches.count == 1, let target = matches[0]["target"] as? [String: Any],
      target["kind"] as? String == "local", target["cwd"] as? String == cwd
    else { return nil }
    return (matches[0]["settings"] as? [String: Any])?["worktree"] as? Bool == true ? .worktree : .local
  }

  // Only accept a direct Claude checkout whose Git registration points back
  // to this exact folder. A common remote or sibling checkout is insufficient.
  private func claudeWorktree(_ path: String, origin: String) -> Bool {
    let folder = URL(fileURLWithPath: path)
    guard folder.deletingLastPathComponent().path == origin + "/.claude/worktrees",
      folder.resolvingSymlinksInPath().path == path else { return false }
    func line(_ file: URL) -> String? {
      guard let values = try? file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
        values.isRegularFile == true, let size = values.fileSize, size < 4096 else { return nil }
      return (try? String(contentsOf: file, encoding: .utf8))?.trimmingCharacters(in: .newlines)
    }
    let git = folder.appendingPathComponent(".git")
    guard let link = line(git), link.hasPrefix("gitdir: /") else { return false }
    let registration = URL(fileURLWithPath: String(link.dropFirst("gitdir: ".count)))
    return registration.resolvingSymlinksInPath().deletingLastPathComponent().path == origin + "/.git/worktrees"
      && line(registration.appendingPathComponent("commondir")) == "../.."
      && line(registration.appendingPathComponent("gitdir")) == git.path
  }

  private func claudeEnvironmentReady(_ page: AXUIElement, cwd: String) -> Bool {
    guard let picker = unique(page, { e, r in
      r == "AXPopUpButton" && labelHasPrefix(e, ClaudeUI.selectedEnvironment)
    }), attr(picker, "AXExpanded") as? Bool != true else { return false }
    var names = Set<String>()
    for label in [text(picker, "AXTitle"), text(picker, "AXDescription")] {
      for prefix in ClaudeUI.selectedEnvironment where label.hasPrefix(prefix) {
        names.insert(String(label.dropFirst(prefix.count)))
      }
    }
    guard names.count == 1, let name = names.first, !name.isEmpty else { return false }
    let preset = claudePreset(name, cwd: cwd)
    var lists = [AXUIElement]()
    _ = find(page) { e, r in
      if r == "AXList" && named(e, ClaudeUI.recent) { lists.append(e) }
      return lists.count > 1
    }
    guard !lists.isEmpty else { return preset != nil }
    guard lists.count == 1, let rows = attr(lists[0], "AXChildren") as? [AXUIElement] else { return false }
    let selected = rows.filter { row in
      find(row, { _, role in ["AXButton", "AXPopUpButton"].contains(role) }) == nil
        && find(row, { e, r in r == "AXStaticText" && text(e, "AXValue") == name }) != nil
    }
    guard selected.count == 1 else { return false }
    var paths = Set<String>()
    _ = find(selected[0]) { e, r in
      if r == "AXStaticText" {
        let value = text(e, "AXValue")
        if value.hasPrefix("/") || value.hasPrefix("~/") {
          paths.insert((value as NSString).expandingTildeInPath)
        }
      }
      return false
    }
    guard !paths.isEmpty else { return preset != nil }
    guard paths.count == 1, let path = paths.first else { return false }
    return path == cwd || (preset == .worktree && claudeWorktree(path, origin: cwd))
  }

  private func newClaudeReady(_ page: AXUIElement, cwd: String, afterLaunch: Bool = false,
                              retryGuard: (() throws -> Void)? = nil) throws -> Bool {
    let paths = [cwd, (cwd as NSString).abbreviatingWithTildeInPath]
    guard composer(in: page) != nil
    else { return false }
    if find(
      page,
      { e, r in
        r == "AXPopUpButton" && named(e, paths.flatMap { [ClaudeUI.folderPrefix + $0, ClaudeUI.folderPrefixJA + $0] })
      }) != nil
    {
      return true
    }

    let name = URL(fileURLWithPath: cwd).lastPathComponent
    if let picker = unique(page, { e, r in
      r == "AXPopUpButton" && named(e, [ClaudeUI.folderPrefix + name, ClaudeUI.folderPrefixJA + name])
    }) {
      if verifiedFolder == nil, paths.contains(text(picker, "AXHelp")),
        attr(picker, "AXExpanded") as? Bool == false { return true }
      if verifiedFolder != nil || newChatStart == nil {
        return try verifyClaudeFolder(page, picker: picker, cwd: cwd)
      }
      guard let window = element(ax, "AXFocusedWindow") else { throw TargetWindowChanged() }
      let input = ArchiveContext.counts()
      func checkTarget() throws {
        try checkNewChatTime(.claudeFolderWait)
        guard app.isActive, input == ArchiveContext.counts(),
          let current = element(ax, "AXFocusedWindow"), CFEqual(current, window)
        else { throw TargetWindowChanged() }
        try checkClaudeTrust(window)
      }
      func waitForClose() throws {
        // AXPress returns before the menu finishes closing. Never press it twice.
        let failure = structure(.claudeFolderClose, "Claude のフォルダ選択欄を閉じられません。", "closed menu", nil)
        _ = try wait(failure.message, 0.4, onTimeout: { failure }) {
          try checkTarget()
          return attr(picker, "AXExpanded") as? Bool == false ? true : nil
        }
      }
      try retryGuard?()
      do {
        guard try verifyClaudeFolder(page, picker: picker, cwd: cwd) else { return false }
      } catch let mismatch as HarnessMismatch where afterLaunch &&
        [.claudeFolderPath, .claudeFolderTooltip, .claudeFolderPosition].contains(mismatch.stage) {
        // A deep link can briefly leave the previous checkout with the same basename visible.
        try waitForClose()
        let retryAt = uptime + 0.45
        guard retryAt < newChatEnd else { throw mismatch }
        while uptime < retryAt {
          try checkTarget()
          RunLoop.current.run(until: Date(timeIntervalSinceNow: min(0.05, retryAt - uptime)))
        }
        try checkTarget()
        guard let (fresh, route) = try? claudePage(in: window), ClaudeUI.newRoutes.contains(route) else {
          throw mismatch
        }
        guard try newClaudeReady(fresh, cwd: cwd, retryGuard: checkTarget) else { throw mismatch }
        try checkTarget()
        return true
      }
      try waitForClose()
      return true
    }

    // Never substitute a saved environment for an unrelated visible folder.
    guard find(page, { e, r in
      r == "AXPopUpButton" && labelHasPrefix(e, ClaudeUI.folder)
    }) == nil else { return false }
    return claudeEnvironmentReady(page, cwd: cwd)
  }

  func prepareNew(_ cwd: String, timeout: Double, afterLaunch: Bool) throws {
    try waitForWorkspace(cwd, timeout: timeout) { window in
      if newChatStart != nil { try checkClaudeTrust(window) }
      guard newChatStart != nil || !workspaceTrustPrompt(in: window),
            let (page, route) = try? claudePage(in: window), ClaudeUI.newRoutes.contains(route) else { return false }
      return try newClaudeReady(page, cwd: cwd, afterLaunch: afterLaunch)
    } diagnose: { w in
      // A normal conversation during ready-existing is a probe miss, not a broken folder picker.
      if let (page, route) = try? claudePage(in: w), ClaudeUI.newRoutes.contains(route) {
        let folder = find(page, { e, r in r == "AXPopUpButton" && labelHasPrefix(e, ClaudeUI.folder) })
        let environment = find(page, { e, r in r == "AXPopUpButton" && labelHasPrefix(e, ClaudeUI.environment) })
        let list = find(page, { e, r in r == "AXList" && named(e, ClaudeUI.recent) })
        if folder == nil && (environment == nil || list == nil) {
          throw structure(.claudeNewChatEnvironment, "Claude のフォルダ選択欄を確認できません。",
                          "Folder or Environment + Recent environments", page, facts: ["environmentFound": environment != nil, "listFound": list != nil])
        }
        throw structure(.claudeNewFolder, "Claude の新規会話でフォルダのフルパスを確認できません。",
                        "new Code page and exact folder", nil, facts: [
                          "folderFound": folder != nil, "composerFound": composer(in: page) != nil])
      }
    }
  }

  func composer(in root: AXUIElement) -> AXUIElement? { unique(root, isClaudePrompt) }

  func inputField(in page: AXUIElement, expected: String) throws -> AXUIElement {
    guard let field = composer(in: page) else {
      throw structure(.claudeComposer, "Claude の入力欄を確認できません。", "Prompt", page)
    }
    return field
  }

  func pasteDraft(_ expected: String, _ body: String, previous: [String], retry: Bool) throws -> String {
    let root = try claudePage().0
    pasteTrace.enter("field")
    let field = try inputField(in: root, expected: expected)
    pasteTrace.enter("draft")
    // Keep multiline Claude drafts in one paragraph with explicit hard breaks.
    // Plain paste lets the editor reinterpret lines as separate blocks.
    let claudeProseMirror = (attr(field, "AXDOMClassList") as? [String])?.contains(ClaudeUI.editor) == true
    let claudeSlice = claudeProseMirror && body.contains(where: { $0.isNewline })
    let originalFocus = focusState()
    pasteTrace.enter("focus")
    AXUIElementSetAttributeValue(field, "AXFocused" as CFString, kCFBooleanTrue)
    func hasFocus() -> Bool {
      app.isActive && element(ax, "AXFocusedUIElement").map { CFEqual($0, field) } == true
    }
    if (try? wait("入力欄を確認中です。", 0.25, { hasFocus() ? true : nil })) == nil {
      try checkNewChatTime(.claudeFocus)
      // Never steal focus back from a user who moved to a different editor.
      do {
        try clickComposer(field) {
          guard app.isActive, let originalFocus, let focus = focusState(), CFEqual(focus, originalFocus),
            let page = try? claudePage().0, CFEqual(page, root),
            let current = composer(in: page), CFEqual(current, field) else { return false }
          return (try? ready(expected, timeout: 0, beforePaste: true)) != nil
        }
      } catch is ComposerNotReady {
        try checkNewChatTime(.claudeFocus)
        throw BatonError("主ペインの入力欄を選択できません。")
      }
      _ = try wait("主ペインの入力欄を選択できません。", 1) { hasFocus() ? true : nil }
    }
    return try pasteRichText(expected, body, previous: previous, retry: retry, root: root, field: field,
                             useSlice: claudeSlice, verifyBreaks: claudeProseMirror) { true }
  }

  func matches(_ visible: String, _ value: String, slice: Bool) -> Bool {
      if slice {
        let plain = normalizedNewlines(value)
        return visible == plain || (plain.hasSuffix("\n") && visible == plain + "\n")
      }
      let compact = value.replacingOccurrences(
        of: "\n{2,}", with: "\n", options: .regularExpression)
      return [value, compact].contains(where: {
        visible == $0 || visible == "\n" + $0 || visible == $0 + "\n" || visible == $0 + "\n\n"
      })
    }

  func receiptRoot() throws -> AXUIElement { try claudePage().0 }
  func addIdentity(to result: inout [String: String]) {
    if let id = try? current() { result["session"] = id }
  }

  func savedDraft(_ visible: String, _ candidate: String, verifyBreaks: Bool) -> Bool {
    // The saved draft may be multiline even when the replacement is not.
    return exactDraft(visible, candidate) || (verifyBreaks && exactDraft(visible, normalizedNewlines(candidate)))
  }

  func verificationFailure(_ field: AXUIElement, root: AXUIElement, body: String, slice: Bool,
                           timedOut: Bool, copyStatus: String, mismatchedCopy: String?, lastSample: String?) -> PasteUnverified {
    var facts: [String: Any] = [
      "failure": timedOut ? "wait_timeout" : copyStatus,
      "copyAttempted": copyStatus != "not_attempted", "useSlice": slice,
    ]
    if let sample = mismatchedCopy ?? lastSample {
      facts["comparisonSource"] = mismatchedCopy == nil ? "ax_value" : "copy"
      facts.merge(pasteDifference(expected: slice ? normalizedNewlines(body) : body, observed: sample)) { _, new in new }
    }
    return PasteUnverified(evidence: structure(.claudePasteVerification,
      "Claude の貼り付け結果を照合できません。", "verified text", field, facts: facts))
  }
}
