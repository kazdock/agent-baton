import AppKit
import CryptoKit

enum CodexUI {
  static let project = ["Project: ", "プロジェクト: ", "プロジェクト："]
  static let toolbar = ["Chat toolbar", "チャットツールバー"]
  static let conversation = ["Conversation", "会話"]
  static let mode = ["Switch mode, current mode: Codex", "モード切り替え、現在のモード: Codex"]
  static let switchMode = ["Switch mode,", "モード切り替え、"]
  static let location = ["Location", "場所"]
  static let permissions = ["Change permissions", "権限を変更"]
  static let archive = ["Archive chat", "チャットをアーカイブ"]
  static let changeProject = ["Change project:", "プロジェクトを変更:"]
  static let attachment = ["Remove pasted text attachment", "貼り付けたテキストの添付を削除"]
  static let bundle = "com.openai.codex"
  static let deepLink = "codex://threads/"
  static let title = "text-conversation-title"
  static let header = "shell-header-controls"
  static let mainPane = "@container/app-shell-main-content"
  static let userMessage = "bg-user-message"
  static let row = "sidebar-item"
  static let editor = "ProseMirror"
  static let projectPrefix = "Change project: "
  static let projectPrefixJA = "プロジェクトを変更: "
}

// Find both unique landmarks and the rendered messages in one traversal.
// Only read text within a user bubble. AX calls cross process boundaries.
struct CodexPage {
  var toolbar: AXUIElement?
  var conversation: AXUIElement?
  var newProject = false
  var userRows = [(depth: Int, chunks: [String])]()
  var firstText: AXUIElement?
}

extension CodexDriver {
  func diagnose(_ window: AXUIElement, into result: inout [String: Any]) {
    result["composer"] = composer(in: window) != nil
    do {
      let data = try diagnosticSnapshot(in: window)
      result["snapshot"] = String(decoding: data, as: UTF8.self)
    } catch let mismatch as HarnessMismatch where mismatch.stage == .codexConversationChrome {
      result["missingChrome"] = true
    } catch {
      // No conversation or user message in view. Do not scroll to find one.
    }
  }

  var archivePrefix: String { CodexUI.deepLink }
  var archiveTimeout: Double { 1.8 }

  private func codexChatTitle(_ bar: AXUIElement) -> String? {
    let children = attr(bar, "AXChildren") as? [AXUIElement] ?? []
    // Codex 26.1209 exposes the title as the name of a menu button.
    // Other toolbar menus can also have a nonempty AXTitle.
    let titleButtons = children.filter {
      text($0, "AXRole") == "AXPopUpButton"
        && (attr($0, "AXDOMClassList") as? [String])?.contains(CodexUI.title) == true
    }
    if let button = titleButtons.first {
      let title = text(button, "AXTitle")
      return titleButtons.count == 1 && !title.isEmpty ? title : nil
    }
    let labels = children
      .filter { text($0, "AXRole") == "AXStaticText" }
      .map { text($0, "AXValue") }.filter { !$0.isEmpty }
    func isProject(_ value: String) -> Bool {
      CodexUI.project.contains { value.hasPrefix($0) }
    }
    if labels.count == 2 && isProject(labels[0]) { return labels[1] }
    if labels.count == 1 && !isProject(labels[0]) { return labels[0] }
    return nil
  }

  func snapshot(revealHistory: Bool = false) throws -> Data {
    let w = try window()
    return try codexSnapshot(in: w, retryTitle: nil, delays: [0.15, 0.3, 0.45][...], revealHistory: revealHistory)
  }

  private func codexPage(in window: AXUIElement) throws -> CodexPage {
    let keys = ["AXRole", "AXChildren", "AXTitle", "AXDescription", "AXDOMClassList"]
    let common = keys as CFArray
    let message = (keys + ["AXValue"]) as CFArray
    var page = CodexPage()
    var stack = [(window, 0, false, Optional<Int>.none)]
    while let (node, depth, inConversation, parentRow) = stack.popLast() {
      var values: CFArray?
      let names = parentRow == nil ? common : message
      let result = AXUIElementCopyMultipleAttributeValues(node, names, [], &values)
      let fields = values as? [Any]
      func read(_ index: Int) -> Any? {
        if result == .success, let fields, index < fields.count { return fields[index] }
        // A UI element may only support individual attributes.
        return attr(node, index < keys.count ? keys[index] : "AXValue")
      }
      let role = read(0) as? String ?? ""
      func matches(_ labels: [String]) -> Bool {
        labels.contains(read(2) as? String ?? "") || labels.contains(read(3) as? String ?? "")
      }
      let toolbar = role == "AXToolbar" && matches(CodexUI.toolbar)
        && inPane(node, markedBy: CodexUI.header)
      let transcript = role == "AXGroup" && matches(CodexUI.conversation)
        && inPane(node, markedBy: CodexUI.mainPane)
      if (toolbar && page.toolbar != nil) || (transcript && page.conversation != nil) {
        throw BatonError("Codex に複数の会話欄があります。対象の会話を単独で表示してください。")
      }
      if toolbar { page.toolbar = node }
      if transcript { page.conversation = node }
      if role == "AXPopUpButton" && [read(2), read(3)].contains(where: {
        guard let label = $0 as? String else { return false }
        return CodexUI.changeProject.contains { label.hasPrefix($0) }
      }) { page.newProject = true }
      var row = parentRow
      if inConversation || transcript {
        if (read(4) as? [String])?.contains(CodexUI.userMessage) == true {
          row = page.userRows.count
          page.userRows.append((depth, []))
        }
        if role == "AXStaticText" {
          if page.firstText == nil { page.firstText = node }
          if let row, let chunk = read(5) as? String, !chunk.isEmpty {
            page.userRows[row].chunks.append(chunk)
          }
        }
      }
      if ["AXStaticText", "AXTextArea", "AXMenuBar"].contains(role) { continue }
      // Depth-first order keeps each bubble's text in reading order.
      for child in (read(1) as? [AXUIElement] ?? []).reversed() {
        stack.append((child, depth + 1, inConversation || transcript, row))
      }
    }
    return page
  }

  private func codexSnapshot(in w: AXUIElement, retryTitle: String?, delays: ArraySlice<TimeInterval>,
                             revealHistory: Bool) throws -> Data {
    let page = try codexPage(in: w)
    let toolbar = page.toolbar
    let transcript = page.conversation
    guard let bar = toolbar, let conversation = transcript, let title = codexChatTitle(bar)
    else {
      if transcript == nil && (toolbar == nil || page.newProject) {
        throw BatonError("Codex の既存会話を開いてください。")
      }
      throw structure(.codexConversationChrome, "Codex の会話ヘッダーと発言欄を確認できません。",
                      "Chat toolbar + Conversation", toolbar ?? transcript ?? w, facts: ["toolbarFound": toolbar != nil, "conversationFound": transcript != nil])
    }
    if let retryTitle, title != retryTitle { throw CodexSnapshotChanged() }
    // Retain the original breadth-first order of user bubbles for signatures.
    let messages = page.userRows.sorted { $0.depth < $1.depth }
      .map(\.chunks).filter { !$0.isEmpty }.suffix(3)
    guard !messages.isEmpty else {
      if let delay = delays.first {
        guard CFEqual(w, try window()) else { throw TargetWindowChanged() }
        // A virtualized transcript may expose only the assistant response.
        // Reveal earlier content once, scoped to this transcript, never via global input.
        var canReveal = revealHistory
        if canReveal, retryTitle != nil, page.userRows.isEmpty, let first = page.firstText,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier {
          canReveal = false
          AXUIElementPerformAction(first, "AXScrollToVisible" as CFString)
        }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: delay))
        guard CFEqual(w, try window()) else { throw TargetWindowChanged() }
        return try codexSnapshot(in: w, retryTitle: title, delays: delays.dropFirst(), revealHistory: canReveal)
      }
      if page.firstText != nil {
        let message = page.userRows.isEmpty
          ? "Codex のユーザー発言欄を確認できません。ユーザー発言が見える位置までスクロールして再試行してください。"
          : "Codex のユーザー発言欄から本文を取得できません。"
        throw structure(.codexUserMessageRow, message, "bg-user-message + AXStaticText", conversation,
                        facts: ["userRowCount": page.userRows.count])
      }
      throw BatonError("Codex に照合できるユーザー発言がありません。")
    }
    return try JSONSerialization.data(
      withJSONObject: ["title": title, "messages": Array(messages)],
      options: [.sortedKeys])
  }

  func diagnosticSnapshot(in window: AXUIElement) throws -> Data {
    try codexSnapshot(in: window, retryTitle: nil, delays: [], revealHistory: false)
  }

  func signature() throws -> String {
    SHA256.hash(data: try snapshot()).map { String(format: "%02x", $0) }.joined()
  }

  func codexModeSelected(_ control: AXUIElement) -> Bool {
    named(control, CodexUI.mode)
  }

  func hasMainConversation(in window: AXUIElement) -> Bool {
    find(window) { e, role in
      role == "AXGroup" && named(e, CodexUI.conversation)
        && inPane(e, markedBy: CodexUI.mainPane)
    } != nil
  }

  func codexModePicker(in window: AXUIElement) -> AXUIElement? {
    find(window) { e, role in
      ["AXButton", "AXPopUpButton"].contains(role)
        && labelHasPrefix(e, CodexUI.switchMode)
    }
  }

  func codexModeControl(in window: AXUIElement) -> AXUIElement? {
    if let picker = codexModePicker(in: window) {
      return codexModeSelected(picker) ? picker : nil
    }
    // ChatGPT also has a project picker. Require both Codex task controls
    // when the sidebar mode picker is absent from the accessibility tree.
    guard find(window, { e, role in
      role == "AXPopUpButton" && named(e, CodexUI.location)
    }) != nil else { return nil }
    return find(window) { e, role in
      role == "AXPopUpButton" && named(e, CodexUI.permissions)
    }
  }

  func performArchive(
    _ expected: String, _ context: ArchiveContext, _ w: AXUIElement, _ changed: BatonError,
    _ sameWindow: () -> Bool, _ hasOverlay: (AXUIElement) -> Bool
  ) throws {
    let title = context.title
    let labels = CodexUI.archive
    guard !title.isEmpty, let bar = unique(w, { e, r in
      r == "AXToolbar" && named(e, CodexUI.toolbar) && inPane(e, markedBy: CodexUI.header)
    }), codexChatTitle(bar) == title else { throw changed }
    func focused(_ button: AXUIElement) -> Bool {
      element(ax, "AXFocusedUIElement").map { CFEqual($0, button) } == true
    }
    func sidebarRow() -> AXUIElement? {
      unique(w, { e, r in
        r == "AXGroup" && text(e, "AXTitle") == title
          && (attr(e, "AXDOMClassList") as? [String])?.contains(CodexUI.row) == true
      })
    }
    func archiveButton(in row: AXUIElement) -> AXUIElement? {
      unique(row, { e, r in r == "AXButton" && named(e, labels) })
    }
    // A newly opened thread can rebuild its sidebar or refocus the editor.
    // Retry only focus acquisition, never the archive keystroke.
    _ = try wait("Codex のアーカイブボタンを選択できません。", 2.5, onTimeout: {
      guard let row = sidebarRow() else {
        return BatonError("Codex のサイドバーに対象の会話を表示して再試行してください。")
      }
      if archiveButton(in: row) != nil {
        return BatonError("Codex のアーカイブボタンを選択できません。")
      }
      return structure(.codexArchiveControls, "Codex の対象行にアーカイブボタンが見つかりません。",
                       "sidebar-item / Archive chat", row)
    }) { () -> Bool? in
      guard sameWindow(), try signature() == expected, !hasOverlay(w) else { throw changed }
      guard let row = sidebarRow(), let button = archiveButton(in: row),
        attr(button, "AXEnabled") as? Bool == true else { return nil }
      guard sameWindow() else { throw changed }
      AXUIElementSetAttributeValue(button, "AXFocused" as CFString, kCFBooleanTrue)
      let stableUntil = ProcessInfo.processInfo.systemUptime + 0.4
      repeat {
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.08))
        guard sameWindow() else { throw changed }
        if !focused(button) { return nil }
      } while ProcessInfo.processInfo.systemUptime < stableUntil
      guard try signature() == expected, !hasOverlay(w), sameWindow() else { throw changed }
      guard text(row, "AXTitle") == title, named(button, labels),
        attr(button, "AXEnabled") as? Bool == true, focused(button) else { return nil }
      return true
    }
    key(app.processIdentifier, 49)
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.35))
  }
}

struct CodexDriver: FocusedDriver, RichTextDriver, ArchiveDriver {
  let context: DesktopContext
  let pasteStage = MismatchStage.codexPaste
  let composerStage = MismatchStage.codexComposer
  let composerLabel = CodexUI.editor
  let selectionTimeout: Double = 5
  let includePlainText = false

  func current() throws -> String { try signature() }
  func checkExisting(_ expected: String, beforePaste: Bool) throws {
    if beforePaste { throw CodexSnapshotChanged() }
  }

  func prepareNew(_ cwd: String, timeout: Double, afterLaunch: Bool) throws {
    try waitForWorkspace(cwd, timeout: timeout) { window in
      guard newChatStart != nil || !workspaceTrustPrompt(in: window) else { return false }
      let project = projectName ?? URL(fileURLWithPath: cwd).lastPathComponent
      if codexModeControl(in: window) != nil,
        find(
        window,
        { e, r in
          r == "AXPopUpButton"
            && named(e, [CodexUI.projectPrefix + project, CodexUI.projectPrefixJA + project])
        }) != nil,
        composer(in: window) != nil,
        !hasMainConversation(in: window)
      {
        return true
      }
      return false
    } diagnose: { w in
      if !hasMainConversation(in: w) {
        let mode = codexModeControl(in: w)
        let project = find(w, { e, r in r == "AXPopUpButton" && labelHasPrefix(e, CodexUI.changeProject) })
        let field = composer(in: w)
        if (mode != nil && (field == nil || project == nil))
          || (mode == nil && project != nil && codexModePicker(in: w) == nil) {
          throw structure(.codexNewChatControls, "Codex の新規会話の操作欄を確認できません。", "(Codex mode or Location + Change permissions) + Change project + ProseMirror", w,
                          facts: ["modeFound": mode != nil, "projectFound": project != nil, "composerFound": field != nil])
        }
      }
    }
  }

  func composer(in root: AXUIElement) -> AXUIElement? {
    return unique(root) { e, r in
      r == "AXTextArea" && (attr(e, "AXDOMClassList") as? [String])?.contains(CodexUI.editor) == true
        && inPane(e, markedBy: CodexUI.mainPane)
    }
  }

  func currentField(_ window: AXUIElement, root: AXUIElement, expected: String) throws -> AXUIElement? {
    guard CFEqual(window, root) else { throw TargetWindowChanged() }
    return composer(in: root)
  }

  func inputField(in page: AXUIElement, expected: String) throws -> AXUIElement {
    try waitForInput(in: page)
  }

  func checkLayout(_ field: AXUIElement) throws -> Bool { true }
  func diagnoseLayout(_ field: () throws -> AXUIElement?) throws {}

  func pasteDraft(_ expected: String, _ body: String, previous: [String], retry: Bool) throws -> String {
    let root = try window()
    pasteTrace.enter("field")
    let field = try focusedComposer(in: root, expected: expected)
    pasteTrace.enter("draft")
    let modeControl: AXUIElement?
    if expected.hasPrefix("new:") {
      guard let control = codexModeControl(in: root) else {
        throw BatonError("Codex モードを確認できません。")
      }
      modeControl = control
    } else {
      modeControl = nil
    }
    return try pasteRichText(expected, body, previous: previous, retry: retry, root: root, field: field,
                             useSlice: true, verifyBreaks: false) {
      if let modeControl, !codexModeSelected(modeControl) {
        guard let current = codexModeControl(in: root), CFEqual(modeControl, current) else {
          return false
        }
      }
      return true
    }
  }

  func hasAttachment(_ root: AXUIElement) -> Bool {
      find(root) { e, r in
        r == "AXButton" && named(e, CodexUI.attachment)
          && inPane(e, markedBy: CodexUI.mainPane)
      } != nil
    }

  func matches(_ visible: String, _ value: String, slice: Bool) -> Bool {
    // ProseMirror adds a display-only break after a final hard break.
    // AX includes it, while copying the document returns the original text.
    let plain = normalizedNewlines(value)
    let expected = plain.hasSuffix("\n") ? plain + "\n" : plain
    return visible.utf8.elementsEqual(expected.utf8)
  }

  func placeholder(_ field: AXUIElement, _ initial: String) -> Bool {
    guard initial.hasPrefix("\n") || initial.hasSuffix("\n") else { return false }
    let placeholder = text(field, "AXDescription")
    return !placeholder.isEmpty && (initial == placeholder + "\n" || initial == "\n" + placeholder)
  }

  func receiptRoot() throws -> AXUIElement { try window() }
  func addIdentity(to result: inout [String: String]) {
    if let data = try? snapshot() {
        result["snapshot"] = String(decoding: data, as: UTF8.self)
      }
  }

  func savedDraft(_ visible: String, _ candidate: String, verifyBreaks: Bool) -> Bool {
    matches(visible, candidate, slice: true)
  }

  func partialDraft(_ visible: String, body: String) -> Bool {
    var rest = body[...]
    while !rest.isEmpty {
      let end = legacyCodexChunkEnd(in: rest)
      if end < body.endIndex && exactDraft(visible, String(body[..<end])) { return true }
      rest = body[end...]
    }
    return false
  }

  // Older versions could leave a draft at one of these boundaries on interruption.
  func legacyCodexChunkEnd(in remaining: Substring) -> String.Index {
    let end =
      remaining.index(remaining.startIndex, offsetBy: 700, limitedBy: remaining.endIndex)
      ?? remaining.endIndex
    var lines = 0
    for i in remaining[..<end].indices where remaining[i].isNewline {
      lines += 1
      if lines == 10 { return remaining.index(after: i) }
    }
    return end
  }

  func confirmExisting(_ expected: String, root: AXUIElement, field: AXUIElement, containsBody: () -> Bool) throws {
    try ready(expected, timeout: 0, beforePaste: true)
    guard app.isActive else { throw TargetWindowChanged() }
    guard let current = composer(in: root), CFEqual(current, field) else { throw ComposerNotReady() }
    try requireEditorFocus(field) { composer(in: root) }
    guard containsBody() else { throw ComposerOccupied() }
  }

  func verificationFailure(_ field: AXUIElement, root: AXUIElement, body: String, slice: Bool,
                           timedOut: Bool, copyStatus: String, mismatchedCopy: String?, lastSample: String?) -> PasteUnverified {
    return PasteUnverified(evidence: structure(.codexPasteVerification, provider + " の貼り付け結果を照合できません。", "verified text without attachment", field,
      facts: ["attachmentFound": hasAttachment(root), "lengthDifference": text(field, "AXValue").count - body.count]))
  }
}
