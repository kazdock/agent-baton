import AppKit

enum AntigravityUI {
  static let send = ["Send message"]
  static let editorHint = ["sr-only", "select-none"]
  static let sidebar = ["Sidebar", "サイドバー"]
  static let marker = ["relative", "flex", "items-center", "justify-center"]
  static let excluded = ["flex", "pointer-events-none"]
  static let newChat = ["New Conversation", "新しい会話"]
  static let search = ["Search Conversations", "会話を検索"]
  static let dismiss = ["Dismiss notification"]
  static let local = ["Where the agent runs, current: This Computer", "Where the agent runs, current: This computer", "エージェントの実行場所、現在: このパソコン"]
  static let branch = ["Branch,", "ブランチ、"]
  static let projectPicker = ["Select project, current:", "プロジェクトを選択、現在:"]
  static let execution = ["Where the agent runs,", "エージェントの実行場所、"]
  static let worktree = ["Work in a New Worktree Keeps your checkout untouched"]
  static let context = ["Add context", "Add Context", "コンテキストを追加"]
  static let voice = ["Start Voice mode", "音声モードを開始"]
  static let input = ["Message input", "メッセージ入力欄"]
  static let project = ["Select project,", "プロジェクトを選択、"]
  static let host = "127.0.0.1"
  static let conversationPath = "c"
  static let home = "/"
  static let sidecars = "/sidecars"
  static let projectKey = "project"
  static let sidebarClass = "bg-sidebar"
  static let absolute = "absolute"
  static let round = "rounded-full"
  static let animation = "animate-"
  static let row = "agy-sidebar-row"
  static let actions = "agy-row-actions"
  static let status = "agy-row-status"
  static let draft = "Unsent draft"
  static let searchTerm = "conversation"
  static let searchTermJA = "会話を検索"
  static let projectPrefix = "Select project, current: "
  static let projectPrefixJA = "プロジェクトを選択、現在: "
  static let branchPrefix = "Branch, current: "
  static let branchPrefixJA = "ブランチ、現在: "
  static let settingsSuffix = " Project Settings"
  static let worktreeSuffix = ", new worktree"
  static let card = "surface-composer-card"
  static let disabled = "pointer-events-none"
  static let sheet = "agy-sheet"
  static let mainPane = "group/pane"
  static let sidePane = "no-focus-ring"
}

let antigravityBundleID = "com.google.antigravity"

// Antigravity 2.40 serves its desktop UI over HTTP on the same loopback host.
func isAntigravityURL(_ url: URL) -> Bool {
  url.host == AntigravityUI.host && (url.scheme == "https" || url.scheme == "http")
}

func antigravityID(_ url: URL) -> String? {
  let parts = url.pathComponents
  guard parts.count == 3, parts[1] == AntigravityUI.conversationPath, let id = UUID(uuidString: parts[2]) else { return nil }
  return id.uuidString.lowercased()
}

func antigravitySidebar(_ page: AXUIElement, _ reader: SidebarAXReader) -> AXUIElement? {
  let sidebarNames = AntigravityUI.sidebar
  return reader.find(in: page, maxDepth: 14, maxNodes: 160, where: { e, role in
    role == "AXGroup" && reader.text(e, "AXSubrole") == "AXLandmarkNavigation"
      && (sidebarNames.contains(reader.text(e, "AXTitle")) || sidebarNames.contains(reader.text(e, "AXDescription"))
        || (reader.value(e, "AXDOMClassList") as? [String])?.contains(AntigravityUI.sidebarClass) == true)
  })
}

func readAntigravitySidebar(_ page: AXUIElement, _ origin: URL, _ reader: SidebarAXReader,
                            _ missingSidebar: () throws -> SidebarObservation) throws -> SidebarObservation {
  func classes(_ node: AXUIElement) -> Set<String> { Set(reader.value(node, "AXDOMClassList") as? [String] ?? []) }
  guard let sidebar = antigravitySidebar(page, reader) else { return try missingSidebar() }

  func marker(_ status: AXUIElement) -> Bool? {
    if reader.text(status, "AXRole") == "AXStaticText" {
      let age = reader.text(status, "AXValue")
      return age.range(of: #"^(now|[0-9]+(mo|[mhdwy]))$"#, options: .regularExpression) != nil ? false : nil
    }
    // The unread mark has a centered stack of plain round layers. A permission
    // badge also has a round layer, but contains an icon and an offset corner badge.
    let layers = (reader.value(status, "AXChildren") as? [AXUIElement] ?? []).map(classes)
    if classes(status).isSuperset(of: AntigravityUI.marker),
      (1...2).contains(layers.count), layers.contains(where: { $0.contains(AntigravityUI.absolute) }),
      layers.allSatisfy({ layer in
        layer.contains(AntigravityUI.round) && layer.isDisjoint(with: AntigravityUI.excluded)
          && !layer.contains(where: { $0.hasPrefix(AntigravityUI.animation) })
      })
    { return true }
    return nil
  }

  enum RowState { case known(Bool), unavailable, unknown }
  func rowState(_ row: AXUIElement) -> RowState {
    // Chromium can flatten the status wrapper. The actions and the trailing
    // status still share a parent in the sidebar accessibility tree.
    guard classes(row).contains(AntigravityUI.row) else { return .unknown }
    guard let actions = reader.find(in: row, maxDepth: 6, maxNodes: 32, where: { e, role in
        role == "AXGroup" && classes(e).contains(AntigravityUI.actions)
      }) else { return reader.searchTruncated ? .unavailable : .unknown }
    guard let container = reader.element(actions, "AXParent"),
      var status = (reader.value(container, "AXChildren") as? [AXUIElement])?.last,
      !CFEqual(status, actions)
    else { return .unknown }
    if classes(status).contains(AntigravityUI.status),
      let last = (reader.value(status, "AXChildren") as? [AXUIElement])?.last { status = last }
    if let value = marker(status) { return .known(value) }

    // A draft hides the idle timestamp, but can coexist with an explicit unread mark.
    guard let draft = reader.find(in: container, maxDepth: 6, maxNodes: 32, where: { e, role in
      role == "AXImage" && (reader.text(e, "AXDescription") == AntigravityUI.draft || reader.text(e, "AXTitle") == AntigravityUI.draft)
    }) else { return reader.searchTruncated ? .unavailable : .unknown }
    if let wrapper = reader.element(draft, "AXParent"), let last = (reader.value(wrapper, "AXChildren") as? [AXUIElement])?.last,
      !CFEqual(last, draft), let value = marker(last) { return .known(value) }
    return .unavailable
  }

  var rows = [String: [String: Any]]()
  var observed: [String: Set<Bool?>] = [:]
  var pending = [sidebar]
  while reader.hasTime, let node = pending.popLast() {
    let role = reader.text(node, "AXRole")
    if role == "AXLink" {
      guard let url = reader.value(node, "AXURL") as? URL,
        url.scheme == origin.scheme, url.host == origin.host, url.port == origin.port,
        let id = antigravityID(url), let row = reader.element(node, "AXParent") else { continue }
      let state = rowState(row)
      guard reader.value(node, "AXURL") as? URL == url else { continue }
      switch state {
      case .known(let value): observed[id, default: []].insert(value)
      case .unknown:
        observed[id, default: []].insert(nil)
        if rows.count < 8 {
          rows[id] = structure(.antigravitySidebarRow, "Antigravity の待機中の会話で未読表示を識別できませんでした。",
                               "agy-sidebar-row / agy-row-actions / status marker", row, read: reader.value).payload
        }
      case .unavailable: continue
      }
    } else if isSidebarContainer(role) {
      pending.append(contentsOf: reader.value(node, "AXChildren") as? [AXUIElement] ?? [])
    }
  }
  // Absent keys were outside the tree or obscured by a draft. Null flags an unrecognized row.
  let states = try reader.snapshot(observed.mapValues { values in
    if values == [true] { return true }
    if values == [false] { return false }
    return nil
  })
  return SidebarObservation(observation: "ok", states: states, rowDiagnostics: rows, complete: pending.isEmpty && reader.complete)
}

func openAntigravity() throws {
  let launch = Process()
  launch.executableURL = URL(fileURLWithPath: "/usr/bin/open")
  launch.arguments = ["-b", antigravityBundleID]
  try launch.run()
  launch.waitUntilExit()
  guard launch.terminationStatus == 0 else { throw BatonError("Antigravity を起動できません。") }
}

extension AntigravityDriver {
  func diagnose(_ window: AXUIElement, into result: inout [String: Any]) {
    guard let (page, url) = try? antigravityPage(in: window) else { return }
    let id = antigravityID(url)
    result["id"] = id
    result["composer"] = (try? antigravityComposer(in: page, existingID: id)) != nil
  }

  func antigravityWindow() throws -> AXUIElement {
    guard !app.isHidden, let window = element(ax, "AXFocusedWindow"),
      attr(window, "AXMinimized") as? Bool != true else {
      throw BatonError("Antigravity の対象ウィンドウを確認できません。")
    }
    if let expectedWindow, try windowToken(window) != expectedWindow {
      throw TargetWindowChanged()
    }
    return window
  }

  func antigravityPage(in window: AXUIElement? = nil) throws -> (AXUIElement, URL) {
    let w = try window ?? antigravityWindow()
    guard let page = unique(
        w,
        { e, r in
          guard r == "AXWebArea", let url = attr(e, "AXURL") as? URL else { return false }
          return isAntigravityURL(url)
        }), let url = attr(page, "AXURL") as? URL
    else {
      throw BatonError("Antigravity のローカル会話を単独ペインで開いてください。")
    }
    return (page, url)
  }

  func isNewAntigravityControl(_ e: AXUIElement, _ role: String, on pageURL: URL) -> Bool {
    guard ["AXButton", "AXLink"].contains(role), named(e, AntigravityUI.newChat) else { return false }
    if role == "AXButton" { return true }
    guard role == "AXLink", let url = attr(e, "AXURL") as? URL else { return false }
    return url.scheme == pageURL.scheme && url.host == pageURL.host && url.port == pageURL.port && url.path == AntigravityUI.home
  }

  func mountedAntigravityPage() throws -> (AXUIElement, AXUIElement, URL) {
    return try wait("Antigravity のローカル画面の読み込みを確認できません。", 20, onTimeout: {
      let (page, url) = try antigravityPage()
      guard antigravityID(url) != nil || url.path == AntigravityUI.home, composer(in: page) != nil else {
        return BatonError("Antigravity のローカル画面の読み込みを確認できません。")
      }
      return structure(.antigravityNavigation, "Antigravity の会話操作ボタンを確認できません。", "Search Conversations or New Conversation", page)
    }) {
      guard let window = try? antigravityWindow(),
        let (page, url) = try? antigravityPage(in: window),
        find(
          page,
          { e, r in (r == "AXButton" && named(e, AntigravityUI.search)) || isNewAntigravityControl(e, r, on: url) })
          != nil || find(page, { e, _ in text(e, "AXSubrole") == "AXApplicationDialog" }) != nil
      else { return nil }
      return (window, page, url)
    }
  }

  func isAntigravityNotification(_ node: AXUIElement) -> Bool {
    guard text(node, "AXSubrole") == "AXApplicationDialog",
      (attr(node, "AXModal") as? Bool) != true else { return false }
    return find(node) { e, role in
      role == "AXButton" && named(e, AntigravityUI.dismiss)
    } != nil
  }

  private func reuseAntigravityWindow(_ id: String, input: [UInt32]) throws -> Bool {
    guard expectedWindow == nil, let original = element(ax, "AXFocusedWindow"),
      let windows = attr(ax, "AXWindows") as? [AXUIElement], windows.count > 1,
      let (_, initial) = try? antigravityPage(in: original), antigravityID(initial) != id,
      !initial.lastPathComponent.contains("+") else { return false }
    let candidates = windows.filter { window in
      guard !CFEqual(window, original), attr(window, "AXMinimized") as? Bool != true,
        let (page, url) = try? antigravityPage(in: window), antigravityID(url) == id,
        find(page, { e, _ in text(e, "AXSubrole") == "AXApplicationDialog" && !isAntigravityNotification(e) }) == nil
      else { return false }
      return true
    }
    guard candidates.count == 1 else { return false }
    let target = candidates[0]
    guard input == ArchiveContext.counts(), let focused = element(ax, "AXFocusedWindow"),
      CFEqual(focused, original), (try? antigravityPage(in: original).1) == initial,
      let (_, current) = try? antigravityPage(in: target), antigravityID(current) == id
    else { throw TargetWindowChanged() }
    guard AXUIElementPerformAction(target, kAXRaiseAction as CFString) == .success
    else { return false }
    try activate()
    _ = try wait("Antigravity の対象ウィンドウを前面にできません。", 1.2) { () -> Bool? in
      guard app.isActive, input == ArchiveContext.counts(), let focused = element(ax, "AXFocusedWindow"),
        CFEqual(focused, target) || CFEqual(focused, original) else { throw TargetWindowChanged() }
      guard CFEqual(focused, target) else { return nil }
      guard let (_, url) = try? antigravityPage(in: target), antigravityID(url) == id
      else { throw TargetWindowChanged() }
      return true
    }
    return true
  }

  func selectAntigravity(_ id: String, searchTitle: String) throws {
    let input = ArchiveContext.counts()
    if try reuseAntigravityWindow(id, input: input) { return }
    let (window, page, url) = try mountedAntigravityPage()
    let wasActive = app.isActive
    func checkWindow() throws {
      guard input == ArchiveContext.counts(), !wasActive || app.isActive,
        let current = element(ax, "AXFocusedWindow"), CFEqual(window, current) else { throw TargetWindowChanged() }
    }
    func finish() throws {
      try checkWindow()
      try ready(id)
      try checkWindow()
      if !app.isActive {
        try activate()
        try checkWindow()
        try ready(id)
        try checkWindow()
      }
    }
    try checkWindow()
    if url.lastPathComponent.contains("+") { throw BatonError("分割ペインを閉じてください。") }
    func searchField(in dialog: AXUIElement) -> AXUIElement? {
      unique(dialog) { e, r in
        ["AXTextField", "AXSearchField", "AXComboBox"].contains(r)
          && (text(e, "AXPlaceholderValue").localizedCaseInsensitiveContains(AntigravityUI.searchTerm)
            || text(e, "AXPlaceholderValue").hasPrefix(AntigravityUI.searchTermJA))
      }
    }
    func currentDialog() -> AXUIElement? {
      find(page) { e, _ in
        text(e, "AXSubrole") == "AXApplicationDialog" && searchField(in: e) != nil
      }
    }
    func unchangedPage() throws -> Bool {
      try checkWindow()
      guard let (current, location) = try? antigravityPage(in: window) else { return false }
      if antigravityID(location) == id { return false }
      guard CFEqual(current, page), location == url else { throw TargetWindowChanged() }
      return true
    }
    let dialog: AXUIElement
    if let existing = currentDialog() {
      dialog = existing
    } else {
      if antigravityID(url) == id { return try finish() }
      let reader = SidebarAXReader(deadline: ProcessInfo.processInfo.systemUptime + 1, provider: provider)
      if let sidebar = antigravitySidebar(page, reader),
        let link = reader.find(in: sidebar, maxDepth: 24, maxNodes: 1200, descend: isSidebarContainer, where: { e, role in
          guard role == "AXLink", let target = reader.value(e, "AXURL") as? URL else { return false }
          return target.scheme == url.scheme && target.host == url.host && target.port == url.port
            && antigravityID(target) == id
        })
      {
        guard try unchangedPage() else { return try finish() }
        try press(link)
        // Never open search over a transition, a different page or user input.
        let until = uptime + 1.2
        while uptime < until {
          RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.08))
          guard try unchangedPage() else { return try finish() }
        }
        if find(page, { e, _ in text(e, "AXSubrole") == "AXApplicationDialog" && !isAntigravityNotification(e) }) != nil {
          throw TargetWindowChanged()
        }
      }
      let search = try wait("Antigravity の会話検索を確認できません。", onTimeout: { try checkWindow(); return structure(.antigravitySearchTrigger, "Antigravity の会話検索ボタンを確認できません。", "Search Conversations", page) }) {
        unique(page) { e, r in r == "AXButton" && named(e, AntigravityUI.search) }
      }
      guard try unchangedPage() else { return try finish() }
      try press(search)
      dialog = try wait("会話検索欄を確認できません。", 5, onTimeout: {
        try checkWindow()
        if let dialog = find(page, { e, _ in text(e, "AXSubrole") == "AXApplicationDialog" && !isAntigravityNotification(e) }) {
          return structure(.antigravitySearchDialog, "Antigravity の会話検索欄を確認できません。", "conversation search field", dialog)
        }
        return BatonError("会話検索欄を確認できません。")
      }, currentDialog)
    }
    try checkWindow()
    guard
      let box = searchField(in: dialog), ["", id].contains(text(box, "AXValue")),
      AXUIElementSetAttributeValue(box, "AXValue" as CFString, id as CFString) == .success
    else { throw BatonError("Antigravity の検索欄に会話 ID を入力できません。") }
    let row = try wait("指定した会話 ID が検索結果にありません。", onTimeout: {
      try checkWindow()
      if currentDialog().map({ CFEqual($0, dialog) }) == true && find(dialog, { _, r in r == "AXList" }) == nil {
        return structure(.antigravitySearchDialog, "Antigravity の検索結果一覧を確認できません。", "AXList", dialog)
      }
      return BatonError("指定した会話 ID が検索結果にありません。")
    }) {
      try checkWindow()
      guard text(box, "AXValue") == id, let list = unique(dialog, { _, r in r == "AXList" })
      else { return nil as AXUIElement? }
      if let exact = unique(list, { e, _ in
        (attr(e, "AXChildren") as? [AXUIElement] ?? []).contains {
          text($0, "AXRole") == "AXStaticText" && text($0, "AXValue").lowercased() == id
        }
      }) { return exact }
      // 2.43 exposes a single grouped result with title, project and time,
      // without the UUID. The URL is still mandatory after pressing the row.
      guard !searchTitle.isEmpty, let rows = attr(list, "AXChildren") as? [AXUIElement], rows.count == 1,
        let row = rows.first, text(row, "AXRole") == "AXGroup",
        let labels = attr(row, "AXChildren") as? [AXUIElement], labels.count == 1,
        text(labels[0], "AXRole") == "AXStaticText",
        let parts = attr(labels[0], "AXChildren") as? [AXUIElement],
        let first = parts.first, text(first, "AXValue") == searchTitle,
        !parts.contains(where: { UUID(uuidString: text($0, "AXValue")) != nil }) else { return nil }
      // The group is a layout container. The labelled child owns AXPress.
      return labels[0]
    }
    try checkWindow()
    guard text(box, "AXValue") == id, currentDialog().map({ CFEqual($0, dialog) }) == true,
      (try? antigravityPage(in: window).1) == url else { throw TargetWindowChanged() }
    try press(row)
    try finish()
  }

  func antigravityProject() throws -> [String] {
    guard let data = projectName?.data(using: .utf8),
      let config = try? JSONDecoder().decode([String].self, from: data), config.count == 3
    else { throw BatonError("Antigravity プロジェクトを確認できません。") }
    return config
  }

  func antigravityProjectMatches(_ page: AXUIElement, _ url: URL, _ config: [String]) -> Bool {
    let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
    return url.path == AntigravityUI.home && query == [URLQueryItem(name: AntigravityUI.projectKey, value: config[0])]
      && unique(page) { e, r in
        r == "AXPopUpButton" && named(e, [AntigravityUI.projectPrefix + config[1], AntigravityUI.projectPrefixJA + config[1]])
      } != nil
  }

  func localExecution(_ e: AXUIElement, _ role: String) -> Bool {
    role == "AXPopUpButton" && named(e, AntigravityUI.local)
  }

  func newAntigravityReady() -> Bool {
    guard let (page, url) = try? antigravityPage(), let config = try? antigravityProject(),
      antigravityProjectMatches(page, url, config), composer(in: page) != nil,
      unique(page, localExecution) != nil
    else { return false }
    if config[2].isEmpty {
      return find(page) { e, r in
        r == "AXPopUpButton" && labelHasPrefix(e, AntigravityUI.branch)
      } == nil
    }
    return unique(page) { e, r in
      r == "AXPopUpButton" && named(e, [AntigravityUI.branchPrefix + config[2], AntigravityUI.branchPrefixJA + config[2]]) && attr(e, "AXExpanded") as? Bool != true
    } != nil
  }

  func newAntigravity() throws -> String {
    try activate()
    let (initialWindow, page, url) = try mountedAntigravityPage()
    newChatStart = uptime
    let token = try windowToken(initialWindow)
    func checkWindow() throws {
      guard app.isActive else { throw TargetWindowChanged() }
      guard let current = element(ax, "AXFocusedWindow") else { throw BatonError("ウィンドウを確認できません。") }
      guard CFEqual(current, initialWindow) else { throw TargetWindowChanged() }
    }
    if url.path != AntigravityUI.home {
      guard antigravityID(url) != nil || url.path == AntigravityUI.sidecars else { throw BatonError("単独ペインで Antigravity を開いてください。") }
      guard let button = unique(page, { e, r in isNewAntigravityControl(e, r, on: url) })
      else { throw structure(.antigravityNewControl, "Antigravity の新規会話ボタンを確認できません。", "New Conversation", page) }
      try checkWindow()
      try press(button)
    }
    let config = try antigravityProject()
    func newPage() throws -> (AXUIElement, URL)? {
      try checkWindow()
      guard let current = try? antigravityPage(), current.1.path == AntigravityUI.home else { return nil }
      return current
    }
    func newControlFailure(_ stage: MismatchStage, _ message: String, _ expected: String) throws -> Error {
      let page = try newPage()?.0
      return structure(stage, message, expected, page)
    }
    func requireEmpty(_ page: AXUIElement) throws {
      _ = try wait("Antigravity の空の入力欄を確認できません。", 1, onTimeout: {
        if let field = composer(in: page) { try requireCardLayout(field) }
        return structure(.antigravityNewComposer, "Antigravity の新規入力欄を確認できません。", "Message input", page)
      }) { () -> Bool? in
        guard let (current, _) = try newPage(), CFEqual(page, current) else { return nil }
        guard let field = composer(in: page), let value = attr(field, "AXValue") as? String else { return nil }
        guard value.isEmpty else { throw ComposerOccupied() }
        guard knownCardLayout(field) else { return nil }
        guard plainAntigravity(field) else { throw ComposerOccupied() }
        return antigravityEmpty(field) ? true : nil
      }
    }
    let (form, route) = try wait("Antigravity の新規入力欄を確認できません。", onTimeout: {
      try newControlFailure(.antigravityNewComposer, "Antigravity の新規入力欄を確認できません。", "Message input")
    }) {
      try newPage().flatMap { composer(in: $0.0) == nil ? nil : $0 }
    }
    if newAntigravityReady() { return token }
    if !antigravityProjectMatches(form, route, config) {
      try requireEmpty(form)
      guard let picker = unique(form, { e, r in
        r == "AXPopUpButton" && labelHasPrefix(e, AntigravityUI.projectPicker)
      }) else { throw structure(.antigravityProjectPicker, "Antigravity のプロジェクト選択ボタンを確認できません。", "Select project", form) }
      try press(picker)
      let item = try wait("登録済みプロジェクトを選択できません。", onTimeout: {
        guard attr(picker, "AXExpanded") as? Bool == true else { return BatonError("登録済みプロジェクトを選択できません。") }
        return try newControlFailure(.antigravityProjectMenu, "Antigravity のプロジェクト選択項目を確認できません。", "Project Settings")
      }) {
        guard let (page, url) = try newPage(), url == route, CFEqual(form, page) else { return nil as AXUIElement? }
        return unique(page) { e, r in r == "AXMenuItem" && named(e, [config[1] + AntigravityUI.settingsSuffix]) }
      }
      try requireEmpty(form)
      try press(item)
    }
    guard !config[2].isEmpty else { return token }
    func localProject() throws -> AXUIElement? {
      guard let (page, url) = try newPage(), antigravityProjectMatches(page, url, config),
        unique(page, localExecution) != nil else { return nil }
      return page
    }
    func branchPicker(existingWorktree: Bool = false) throws -> (AXUIElement, AXUIElement) {
      return try wait("Antigravity の対象プロジェクトでブランチ選択欄を確認できません。", 4, onTimeout: {
        if let page = try localProject(), find(page, { e, r in r == "AXPopUpButton" && labelHasPrefix(e, AntigravityUI.branch) }) == nil {
          return structure(.antigravityBranchPicker, "Antigravity のブランチ選択欄を確認できません。", "Branch popup", page)
        }
        if let (page, url) = try newPage(), antigravityProjectMatches(page, url, config),
          find(page, { e, r in r == "AXPopUpButton" && labelHasPrefix(e, AntigravityUI.execution) }) == nil {
          return structure(.antigravityExecutionTarget, "Antigravity の実行先選択欄を確認できません。", "Where the agent runs", page)
        }
        return structure(.antigravityBranchPicker, "Antigravity の対象プロジェクトでブランチ選択欄を確認できません。",
                         "local project and branch", nil, facts: ["localProject": try localProject() != nil])
      }) {
        () -> (AXUIElement, AXUIElement)? in
        guard let page = try localProject(), let picker = unique(page, { e, r in
          guard r == "AXPopUpButton" else { return false }
          let label = text(e, "AXDescription")
          return (label.hasPrefix(AntigravityUI.branchPrefix) || label.hasPrefix(AntigravityUI.branchPrefixJA))
            && !(existingWorktree && label.hasSuffix(AntigravityUI.worktreeSuffix))
        }) else { return nil }
        return (page, picker)
      }
    }
    var (target, picker) = try branchPicker()
    if text(picker, "AXDescription").hasSuffix(AntigravityUI.worktreeSuffix) {
      try requireEmpty(target)
      if attr(picker, "AXExpanded") as? Bool != true { try press(picker) }
      let toggle = try wait("新規 worktree の設定を確認できません。", onTimeout: {
        guard attr(picker, "AXExpanded") as? Bool == true else { return BatonError("新規 worktree の設定を確認できません。") }
        return try newControlFailure(.antigravityWorktreeMenu, "Antigravity の worktree 設定項目を確認できません。", "Work in a New Worktree")
      }) {
        guard let page = try localProject(), CFEqual(page, target) else { return nil as AXUIElement? }
        return unique(page) { e, r in
          r == "AXMenuItem" && named(e, AntigravityUI.worktree)
        }
      }
      try requireEmpty(target)
      try press(toggle)
      (target, picker) = try branchPicker(existingWorktree: true)
    }
    if named(picker, [AntigravityUI.branchPrefix + config[2], AntigravityUI.branchPrefixJA + config[2]]) {
      if attr(picker, "AXExpanded") as? Bool == true {
        try requireEmpty(target)
        try press(picker)
      }
      return token
    }
    try requireEmpty(target)
    if attr(picker, "AXExpanded") as? Bool != true { try press(picker) }
    let branch = try wait("Antigravity でブランチ「\(config[2])」を選択できません。") {
      guard let page = try localProject(), CFEqual(page, target) else { return nil as AXUIElement? }
      return unique(page) { e, r in
        ["AXMenuItem", "AXMenuItemRadio"].contains(r) && named(e, [config[2]])
      }
    }
    try requireEmpty(target)
    try press(branch)
    return token
  }

  func antigravityCard(_ field: AXUIElement) -> AXUIElement? {
    var parent = element(field, "AXParent")
    while let node = parent {
      if (attr(node, "AXDOMClassList") as? [String])?.contains(AntigravityUI.card) == true {
        return node
      }
      parent = element(node, "AXParent")
    }
    return nil
  }

  private func isAddContext(_ control: AXUIElement) -> Bool {
    named(control, AntigravityUI.context)
  }

  // Accept the observed plain editor, placeholder and toolbar. Unknown chips or
  // attachment controls anywhere on the editor path make this draft ineligible.
  func knownCardLayout(_ field: AXUIElement) -> Bool {
    guard let card = antigravityCard(field),
      let children = attr(card, "AXChildren") as? [AXUIElement],
      children.count == 6,
      children.prefix(5).map({ text($0, "AXRole") }) == [
        "AXGroup", "AXPopUpButton", "AXPopUpButton", "AXPopUpButton", "AXButton",
      ],
      text(children[5], "AXRole") == "AXGroup" || named(children[5], AntigravityUI.send),
      isAddContext(children[1])
    else { return false }
    return true
  }

  func requireCardLayout(_ field: AXUIElement) throws {
    guard (attr(field, "AXValue") as? String) == "" else { return }
    if knownCardLayout(field) {
      // Non-plain content (including an attachment) is an occupied composer.
      if plainAntigravity(field), let card = antigravityCard(field),
        find(card, { e, r in r == "AXButton" && named(e, AntigravityUI.voice) }) == nil {
        throw structure(.antigravityComposerEmptyControl, "Antigravity の空の入力欄を確認できません。", "Start Voice mode", card)
      }
      return
    }
    let card = antigravityCard(field)
    let children = card.flatMap { attr($0, "AXChildren") as? [AXUIElement] } ?? []
    throw structure(.antigravityComposerCardLayout, "Antigravity の入力欄の構造を確認できず、自動貼り付けを停止しました。",
                    "6 children: group, 3 popup buttons (Add context first), button, send control", card,
                    facts: ["addContextMatched": children.dropFirst().first.map(isAddContext) ?? false])
  }

  func plainAntigravity(_ field: AXUIElement) -> Bool {
    guard knownCardLayout(field), let card = antigravityCard(field),
      let editor = (attr(card, "AXChildren") as? [AXUIElement])?.first else { return false }
    // Antigravity exposes a screen-reader hint next to the editor. Only accept
    // the observed non-interactive group with one static text leaf.
    func editorHint(_ sibling: AXUIElement) -> Bool {
      guard text(sibling, "AXRole") == "AXGroup",
        (attr(sibling, "AXDOMClassList") as? [String]) == AntigravityUI.editorHint,
        let children = attr(sibling, "AXChildren") as? [AXUIElement], children.count == 1,
        text(children[0], "AXRole") == "AXStaticText",
        let leaves = attr(children[0], "AXChildren") as? [AXUIElement], leaves.isEmpty
      else { return false }
      return true
    }
    var node = field
    while !CFEqual(node, editor) {
      guard let parent = element(node, "AXParent"),
        let siblings = attr(parent, "AXChildren") as? [AXUIElement],
        siblings.allSatisfy({
          CFEqual($0, node)
            || (attr($0, "AXDOMClassList") as? [String])?.contains(AntigravityUI.disabled) == true
            || (CFEqual(node, field) && editorHint($0))
        })
      else { return false }
      node = parent
    }
    func plainContent(_ node: AXUIElement) -> Bool {
      guard ["AXTextArea", "AXGroup", "AXStaticText"].contains(text(node, "AXRole")),
        text(node, "AXDescription").isEmpty || CFEqual(node, field)
      else { return false }
      return (attr(node, "AXChildren") as? [AXUIElement] ?? []).allSatisfy(plainContent)
    }
    return plainContent(field)
  }

  func antigravityEmpty(_ field: AXUIElement) -> Bool {
    guard plainAntigravity(field), let card = antigravityCard(field),
      (attr(field, "AXValue") as? String) == "",
      find(card, { e, r in r == "AXButton" && named(e, AntigravityUI.voice) }) != nil
    else { return false }
    return true
  }

  func antigravityComposer(in page: AXUIElement, existingID: String? = nil) throws -> AXUIElement? {
    var fields = [AXUIElement]()
    _ = find(page) { e, role in
      guard role == "AXTextArea", named(e, AntigravityUI.input), antigravityCard(e) != nil
      else { return false }
      fields.append(e)
      return fields.count > 2
    }
    if fields.count < 2 { return fields.first }

    // Both editors share the same DOM id. Only the main pane belongs to /c/<id>.
    // Recognize the observed main + side layout without relying on focus or order.
    let ambiguous = BatonError("会話の入力欄が複数あるため操作先を特定できません。")
    guard fields.count == 2, let existingID, let url = attr(page, "AXURL") as? URL,
      antigravityID(url) == existingID else { throw ambiguous }

    func pane(_ field: AXUIElement) throws -> (main: Bool, sheet: AXUIElement) {
      var parent = element(field, "AXParent")
      var main = false, side = false
      while let node = parent, !CFEqual(node, page) {
        let classes = attr(node, "AXDOMClassList") as? [String] ?? []
        if classes.contains(AntigravityUI.sheet) {
          guard main != side else { throw ambiguous }
          return (main, node)
        }
        if classes.contains(AntigravityUI.mainPane) { main = true }
        if classes.contains(AntigravityUI.sidePane) { side = true }
        parent = element(node, "AXParent")
      }
      throw ambiguous
    }
    let first = try pane(fields[0])
    let second = try pane(fields[1])
    guard first.main != second.main, CFEqual(first.sheet, second.sheet) else { throw ambiguous }
    return first.main ? fields[0] : fields[1]
  }

}

struct AntigravityDriver: FocusedDriver {
  let context: DesktopContext
  let pasteStage = MismatchStage.antigravityPaste
  let composerStage = MismatchStage.antigravityComposer
  let composerLabel = "Message input"

  func current() throws -> String {
    let (_, url) = try antigravityPage()
    guard let id = antigravityID(url) else {
      throw BatonError("Antigravity の既存会話を単独ペインで開いてください。")
    }
    return id
  }

  func prepareNew(_ cwd: String, timeout: Double, afterLaunch: Bool) throws {
    let message = "Antigravity のローカルプロジェクトと作業先を照合できません。"
    _ = try wait(message, timeout, onTimeout: {
      guard timeout > 0, let (page, url) = try? antigravityPage(), url.path == AntigravityUI.home,
        let config = try? antigravityProject() else { return BatonError(message) }
      let controls = [AntigravityUI.project, AntigravityUI.execution]
        + (config[2].isEmpty ? [] : [AntigravityUI.branch])
      let missing = controls.filter { prefixes in
        find(page, { e, r in r == "AXPopUpButton" && labelHasPrefix(e, prefixes) }) == nil
      }.map { $0[0] }
      let hasInput = composer(in: page) != nil
      if !missing.isEmpty || !hasInput {
        return structure(.antigravityNewChatControls, "Antigravity の新規会話の操作欄を確認できません。",
                         "Message input, project, execution target and branch when applicable", page,
                         facts: ["missingControls": missing, "composerFound": hasInput])
      }
      return structure(.antigravityNewTarget, message, "requested project, local execution and branch", page,
                       facts: ["projectMatched": antigravityProjectMatches(page, url, config),
                               "localExecution": unique(page, localExecution) != nil])
    }) {
      _ = try antigravityWindow()
      return newAntigravityReady() ? true : nil
    }
  }

  func composer(in root: AXUIElement) -> AXUIElement? { try? antigravityComposer(in: root) }

  func inputField(in page: AXUIElement, expected: String) throws -> AXUIElement {
    let missing = "会話の入力欄が見つかりません。"
    if !expected.hasPrefix("new:") {
      return try wait(missing, 8, onTimeout: {
        guard app.isActive else { return TargetWindowChanged() }
        guard let (current, url) = try? antigravityPage(), CFEqual(current, page) else { return BatonError(missing) }
        if let id = antigravityID(url), id != expected { return TargetWindowChanged() }
        return structure(.antigravityComposerCardLayout, "Antigravity の入力欄の構造を確認できず、自動貼り付けを停止しました。", "surface-composer-card + Message input", page)
      }) {
        guard app.isActive else { throw TargetWindowChanged() }
        let window = try antigravityWindow()
        guard let (currentPage, url) = try? antigravityPage(in: window), let id = antigravityID(url) else { return nil }
        guard id == expected else { throw TargetWindowChanged() }
        let field = try antigravityComposer(in: currentPage, existingID: expected)
        if field == nil { pasteTrace.retries += 1 }
        return field
      }
    }
    return try waitForInput(in: page)
  }

  func currentField(_ window: AXUIElement, root: AXUIElement, expected: String) throws -> AXUIElement? {
    guard let (page, url) = try? antigravityPage(in: window) else { return nil }
    if expected.hasPrefix("new:") {
      guard url.path == AntigravityUI.home else { throw TargetWindowChanged() }
    } else {
      guard let id = antigravityID(url) else { return nil }
      guard id == expected else { throw TargetWindowChanged() }
    }
    return try antigravityComposer(in: page, existingID: expected)
  }

  func checkLayout(_ field: AXUIElement) throws -> Bool {
    pasteTrace.enter("layout")
    guard self.knownCardLayout(field), let value = attr(field, "AXValue") as? String else { return false }
    guard self.plainAntigravity(field) else { throw ComposerOccupied() }
    if value.isEmpty && !self.antigravityEmpty(field) { return false }
    return true
  }

  func diagnoseLayout(_ field: () throws -> AXUIElement?) throws {
    if let current = try field() { try requireCardLayout(current) }
  }

  func pasteDraft(_ expected: String, _ body: String, previous: [String], retry: Bool) throws -> String {
    let root = try antigravityPage().0
    pasteTrace.enter("field")
    let field = try focusedComposer(in: root, expected: expected)
    pasteTrace.enter("draft")
    return try withClipboard(expected) { pb, version in
      return try pasteAntigravity(expected, field: field, body: body, previous: previous) {
        guard pb.changeCount == version else { throw PasteUnverified() }
        pb.clearContents()
        guard pb.setString(body, forType: .string) else { throw PasteUnverified() }
        version = pb.changeCount
      }
    }
  }

  func pasteAntigravity(
    _ expected: String, field: AXUIElement, body: String,
    previous: [String], writeClipboard: () throws -> Void
  ) throws -> String {
    func requireTarget() throws {
      guard app.isActive else { throw TargetWindowChanged() }
      let (page, url) = try antigravityPage()
      if expected.hasPrefix("new:") {
        guard url.path == AntigravityUI.home else { throw TargetWindowChanged() }
        guard newAntigravityReady() else { throw ComposerNotReady() }
      } else {
        guard let id = antigravityID(url) else { throw ComposerNotReady() }
        guard id == expected else { throw TargetWindowChanged() }
      }
      guard let current = try antigravityComposer(in: page, existingID: expected), CFEqual(current, field)
      else { throw ComposerNotReady() }
      try requireEditorFocus(field) { try antigravityComposer(in: page, existingID: expected) }
    }
    func focused() -> Bool { (try? requireTarget()) != nil }
    try requireTarget()
    pasteTrace.enter("draft")
    try requireCardLayout(field)
    guard plainAntigravity(field) else { throw ComposerOccupied() }
    func selected() -> String? { attr(field, "AXSelectedText") as? String }
    func equals(_ a: String?, _ b: String) -> Bool { a?.utf8.elementsEqual(b.utf8) == true }
    func collapse() { if focused() { key(app.processIdentifier, 124) } }
    var saved: String?
    guard let before = attr(field, "AXValue") as? String else { throw ComposerNotReady() }
    if !before.isEmpty {
      key(app.processIdentifier, 0, .maskCommand)
      let known = [body] + previous
      let match = try? wait("保存済み下書きを照合できません。", 1) {
        known.first { equals(selected(), $0) }
      }
      try requireTarget()
      guard let match else {
        collapse()
        throw ComposerOccupied()
      }
      if equals(match, body) {
        collapse()
        return "unchanged"
      }
      saved = match
    }
    try requireTarget()
    if let saved {
      guard plainAntigravity(field), equals(selected(), saved) else {
        collapse()
        throw ComposerOccupied()
      }
    } else if !antigravityEmpty(field) {
      throw ComposerNotReady()
    }
    try checkNewChatTime(.antigravityPaste)
    try writeClipboard()
    try postPaste()
    // Cmd-V is asynchronous. Keep the clipboard available through transient
    // AX failures, and never send a key unless the original target is focused.
    let end = uptime + 3
    let settle = uptime + 0.35
    var selectedOnce = false
    defer {
      if selectedOnce, let selection = selected(), !selection.isEmpty { collapse() }
    }
    while uptime < end {
      if focused() {
        let value = attr(field, "AXValue") as? String
        if equals(value, body) || (selectedOnce && equals(selected(), body)) { return "pasted" }
        // A replacement can share the old truncated prefix. In that case wait
        // until the known selection has collapsed before selecting again.
        if !selectedOnce, uptime >= settle, let value, !value.isEmpty,
          !equals(value, before) || (saved != nil && selected() == ""), focused(), uptime < end {
          key(app.processIdentifier, 0, .maskCommand)
          selectedOnce = true
        }
      }
      RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.08))
    }
    guard focused() else { throw PasteUnverified() }
    throw PasteUnverified(evidence: structure(.antigravityPasteVerification, "Antigravity の貼り付け結果を照合できません。", "exact input or selected text", field,
      facts: ["lengthDifference": text(field, "AXValue").count - body.count]))
  }

}
