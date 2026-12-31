import AppKit

protocol FocusedDriver: HarnessDriver {
  var composerStage: MismatchStage { get }
  var composerLabel: String { get }
  func inputField(in page: AXUIElement, expected: String) throws -> AXUIElement
  func currentField(_ window: AXUIElement, root: AXUIElement, expected: String) throws -> AXUIElement?
  func checkLayout(_ field: AXUIElement) throws -> Bool
  func diagnoseLayout(_ field: () throws -> AXUIElement?) throws
}

extension FocusedDriver {
  func waitForInput(in page: AXUIElement) throws -> AXUIElement {
    let missing = "会話の入力欄が見つかりません。"
    return try wait(missing, 1.5, onTimeout: {
      structure(self.composerStage, self.provider + " の入力欄を確認できません。",
                self.composerLabel, page)
    }) {
      guard self.app.isActive else { throw TargetWindowChanged() }
      guard let field = self.composer(in: page) else {
        pasteTrace.retries += 1
        return nil
      }
      return field
    }
  }

  func focusedComposer(in root: AXUIElement, expected: String) throws -> AXUIElement {
    guard let window = element(ax, "AXFocusedWindow") else { throw ComposerNotReady() }
    func active() throws -> Bool {
      guard app.isActive else { throw TargetWindowChanged() }
      guard let current = element(ax, "AXFocusedWindow") else { return false }
      guard CFEqual(window, current) else { throw TargetWindowChanged() }
      return true
    }
    func currentField() throws -> AXUIElement? {
      guard try active() else { return nil }
      return try self.currentField(window, root: root, expected: expected)
    }
    func targetReady() throws -> Bool {
      do {
        try ready(expected, timeout: 0, beforePaste: true)
        return try active()
      } catch is BatonError, is HarnessMismatch { return false }
    }

    // Preserve a real user focus change during mounting, but retry a failed AX read.
    var original = try wait("フォーカスを確認できません。", 0.25) { () -> CFTypeRef? in
      guard try active() else { return nil }
      return self.focusState()
    }
    let initial = try inputField(in: root, expected: expected)
    let end = min(uptime + 1.5, newChatEnd)
    var candidate: AXUIElement? = initial
    let failure = BatonError("入力欄の準備を確認できません。")
    return try wait(failure.message, max(0, end - uptime), onTimeout: {
      try self.diagnoseLayout(currentField)
      return failure
    }) {
      defer { candidate = nil }
      guard try active() else { return nil }
      if candidate == nil { pasteTrace.retries += 1 }
      guard let field = try candidate ?? currentField() else { return nil }
      guard try self.checkLayout(field) else { return nil }
      pasteTrace.enter("focus")
      func focused() -> Bool {
        (try? active()) == true && element(self.ax, "AXFocusedUIElement").map { CFEqual($0, field) } == true
      }
      func focusUnchanged() throws -> Bool {
        guard try active(), let now = self.focusState(), !CFEqual(now, field) else { return false }
        if CFEqual(now, original) { return true }
        // Never accept a newly focused control as a baseline after a redraw.
        guard self.neutralFocus(now) else {
          if let current = try currentField(), CFEqual(now, current) { return false }
          throw TargetWindowChanged()
        }
        guard try targetReady(), let current = try currentField(), CFEqual(current, field),
          let confirmed = self.focusState(), CFEqual(now, confirmed) else { return false }
        original = confirmed
        return true
      }
      if !focused() {
        if pasteTrace.retries > 0, try !targetReady() { return nil }
        if try focusUnchanged(), uptime < end {
          AXUIElementSetAttributeValue(field, "AXFocused" as CFString, kCFBooleanTrue)
          _ = try? wait("", min(0.25, end - uptime)) { focused() ? true : nil }
        }
      }
      if !focused() && !pasteTrace.clicked && uptime < end {
        do {
          try self.clickComposer(field) {
            guard try focusUnchanged(), let current = try currentField(), CFEqual(current, field)
            else { return false }
            return try targetReady() && focusUnchanged() && uptime < end
          }
          pasteTrace.clicked = true
        } catch is ComposerNotReady {
          return nil
        }
        _ = try? wait("", min(1, end - uptime)) { focused() ? true : nil }
      }
      try checkNewChatTime(.newChatFocus)
      guard let current = try currentField(), CFEqual(current, field) else { return nil }
      guard focused() else {
        _ = try focusUnchanged()
        return nil
      }
      return field
    }
  }

}

extension HarnessDriver {
  // An explicit no-value is stable focus state. An AX read failure is not.
  func focusState() -> CFTypeRef? {
    var value: CFTypeRef?
    switch AXUIElementCopyAttributeValue(ax, "AXFocusedUIElement" as CFString, &value) {
    case .success: return value
    case .noValue: return kCFNull
    default: return nil
    }
  }

  // A renderer can drop focus to the page while replacing an editor. Only
  // positive evidence of a different destination should suppress manual copy.
  func neutralFocus(_ value: CFTypeRef) -> Bool {
    if CFEqual(value, kCFNull) { return true }
    guard CFGetTypeID(value) == AXUIElementGetTypeID() else { return false }
    return text(value as! AXUIElement, "AXRole") == "AXWebArea"
  }

  func requireEditorFocus(_ field: AXUIElement, currentField: () throws -> AXUIElement?) throws {
    guard app.isActive else { throw TargetWindowChanged() }
    guard let now = focusState() else { throw ComposerNotReady() }
    if CFEqual(now, field) { return }
    if neutralFocus(now) { throw ComposerNotReady() }
    // A renderer can focus a replacement editor between lookup and the focus read.
    if let current = try currentField(), CFEqual(now, current) { throw ComposerNotReady() }
    throw TargetWindowChanged()
  }

  // Reacquire only before any selection or clipboard mutation. Never follow a different window.
  func clickComposer(_ field: AXUIElement, sameTarget: () throws -> Bool) throws {
    // Electron sometimes acknowledges AXFocused without focusing the editor.
    guard app.isActive, let position = attr(field, "AXPosition"),
      let size = attr(field, "AXSize"),
      CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID()
    else { throw ComposerNotReady() }
    var xy = CGPoint.zero
    var wh = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &xy),
      AXValueGetValue(size as! AXValue, .cgSize, &wh)
    else { throw ComposerNotReady() }
    let point = CGPoint(x: xy.x + wh.width / 2, y: xy.y + wh.height / 2)
    var hit: AXUIElement?
    AXUIElementCopyElementAtPosition(ax, Float(point.x), Float(point.y), &hit)
    while let node = hit, !CFEqual(node, field) { hit = element(node, "AXParent") }
    guard hit != nil, try sameTarget() else { throw ComposerNotReady() }
    for type: CGEventType in [.leftMouseDown, .leftMouseUp] {
      CGEvent(
        mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?
        .postToPid(app.processIdentifier)
    }
  }

  func postPaste() throws {
    try checkNewChatTime(pasteStage)
    key(app.processIdentifier, 9, .maskCommand)
    pasteTrace.dispatched = true
    pasteTrace.enter("verify")
    // The deadline limits dispatch. Let the editor render and verify the entire draft.
    newChatStart = nil
  }

  func paste(_ expected: String, _ body: String, previous: [String] = [], retry: Bool = false)
    throws -> String
  {
    defer { pasteTrace.report() }
    do {
      if newChatStart != nil {
        guard app.isActive else { throw TargetWindowChanged() }
      } else {
        try activate()
      }
      try ready(expected, beforePaste: true)
      return try pasteDraft(expected, body, previous: previous, retry: retry)
    } catch is ComposerNotReady {
      try checkNewChatTime(.newChatWait)
      throw BatonError("入力欄の準備を確認できません。")
    } catch is ComposerOccupied {
      // Optional AX probes can return nil both for a draft and for an expired
      // budget. Classify once, after selection and clipboard cleanup.
      try checkNewChatTime(.newChatWait)
      throw ComposerOccupied()
    }
  }

  func withClipboard(_ expected: String, perform: (NSPasteboard, inout Int) throws -> String) throws -> String {
    let pb = NSPasteboard.general
    let old =
      pb.pasteboardItems?.map { item in
        item.types.compactMap { t in item.data(forType: t).map { (t, $0) } }
      } ?? []
    let initialVersion = pb.changeCount
    var version = initialVersion
    defer {
      if version != initialVersion && pb.changeCount == version {
        pb.clearContents()
        if !old.isEmpty {
          pb.writeObjects(
            old.map { types in
              let item = NSPasteboardItem()
              for (t, d) in types { item.setData(d, forType: t) }
              return item
            })
        }
      }
    }
    pasteTrace.enter("recheck")
    try ready(expected, beforePaste: true)
    return try perform(pb, &version)
  }
}

protocol RichTextDriver: HarnessDriver {
  var selectionTimeout: Double { get }
  var includePlainText: Bool { get }
  func hasAttachment(_ root: AXUIElement) -> Bool
  func matches(_ visible: String, _ value: String, slice: Bool) -> Bool
  func placeholder(_ field: AXUIElement, _ initial: String) -> Bool
  func receiptRoot() throws -> AXUIElement
  func addIdentity(to result: inout [String: String])
  func savedDraft(_ visible: String, _ candidate: String, verifyBreaks: Bool) -> Bool
  func partialDraft(_ visible: String, body: String) -> Bool
  func confirmExisting(_ expected: String, root: AXUIElement, field: AXUIElement, containsBody: () -> Bool) throws
  func verificationFailure(_ field: AXUIElement, root: AXUIElement, body: String, slice: Bool,
                           timedOut: Bool, copyStatus: String, mismatchedCopy: String?, lastSample: String?) -> PasteUnverified
}

extension RichTextDriver {
  func hasAttachment(_ root: AXUIElement) -> Bool { false }
  func partialDraft(_ visible: String, body: String) -> Bool { false }
  func placeholder(_ field: AXUIElement, _ initial: String) -> Bool { false }
  func confirmExisting(_ expected: String, root: AXUIElement, field: AXUIElement, containsBody: () -> Bool) throws {}

  func emptyComposer(_ field: AXUIElement) -> Bool {
    guard let initial = attr(field, "AXValue") as? String else { return false }
    return emptyComposer(field, value: initial)
  }

  func emptyComposer(_ field: AXUIElement, value initial: String) -> Bool {
    if initial.allSatisfy({ $0.isNewline }) { return true }
    return placeholder(field, initial)
  }

  func normalizedNewlines(_ value: String) -> String {
    value.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
  }
  func exactDraft(_ visible: String, _ candidate: String) -> Bool {
    visible == candidate || visible == candidate + "\n"
  }

  func pasteRichText(_ expected: String, _ body: String, previous: [String], retry: Bool,
                     root: AXUIElement, field: AXUIElement, useSlice: Bool, verifyBreaks: Bool,
                     modeUnchanged: () -> Bool) throws -> String {
    func matches(_ visible: String, _ value: String) -> Bool {
      self.matches(visible, value, slice: useSlice)
    }
    func contains(_ value: String) -> Bool { matches(text(field, "AXValue"), value) }
    // Claude can omit blank lines in AXValue and truncate AXSelectedText.
    // A difference confined to line breaks warrants a copy, never success by itself.
    let plainBody = verifyBreaks && useSlice ? normalizedNewlines(body) : ""
    let withoutBreaks = plainBody.filter { $0 != "\n" }
    let savedBodies = verifyBreaks ? previous.map(normalizedNewlines) : []
    func needsCopy(_ visible: String, includeSaved: Bool = false) -> Bool {
      guard verifyBreaks else { return false }
      let compact = visible.filter { $0 != "\n" }
      guard !compact.isEmpty else { return false }
      return compact == withoutBreaks || (includeSaved && savedBodies.contains {
        $0.contains("\n") && $0.filter { $0 != "\n" } == compact
      })
    }
    func receipt(_ status: String, verifiedValue: String? = nil) -> String {
      // Capture an ID only from the window and editor in which this paste was
      // verified. Some new-chat screens acquire an ID only on manual submission.
      guard expected.hasPrefix("new:"), contains(body) || verifiedValue == text(field, "AXValue"),
        let currentRoot = try? receiptRoot(),
        let sameField = composer(in: currentRoot), CFEqual(sameField, field)
      else { return status }
      var result = ["status": status]
      addIdentity(to: &result)
      guard let data = try? JSONEncoder().encode(result) else { return status }
      return String(decoding: data, as: UTF8.self)
    }
    pasteTrace.enter("draft")
    if hasAttachment(root) {
      throw ComposerOccupied()
    }
    // A deep link can change the header before the restored draft is displayed.
    // Only replace a complete saved draft or an exact chunk boundary from this operation.
    func recoverableText() -> String? {
      guard let visible = attr(field, "AXValue") as? String, !visible.isEmpty else { return nil }
      if previous.contains(where: { savedDraft(visible, $0, verifyBreaks: verifyBreaks) }) {
        return visible
      }
      if retry && partialDraft(visible, body: body) { return visible }
      return nil
    }
    guard
      (try? wait("入力欄を確認中です。", 2) {
        contains(body) || emptyComposer(field) || recoverableText() != nil
          || needsCopy(text(field, "AXValue"), includeSaved: true) ? true : nil
      }) != nil
    else { throw ComposerOccupied() }
    if contains(body) && withoutBreaks.isEmpty {
      try confirmExisting(expected, root: root, field: field) { contains(body) }
      return receipt("unchanged")
    }
    let existing = recoverableText()
    return try withClipboard(expected) { pb, version in
      func focused() -> Bool {
        guard modeUnchanged() else { return false }
        guard let item = element(ax, "AXFocusedUIElement") else { return false }
        return CFEqual(item, field)
          && NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
      }
      var copyStatus = "not_attempted"
      var mismatchedCopy: String?
      func copyOnce(_ visible: String, compact: String) -> (body: String, selection: String)? {
        func unchanged() -> Bool {
          guard text(field, "AXValue") == visible else {
            copyStatus = "copy_value_changed"
            return false
          }
          return true
        }
        copyStatus = "copy_select_failed"
        guard focused(), pb.changeCount == version, unchanged() else { return nil }
        // Rendering a large paste can reset the selection. Repeat only Select All.
        guard (try? wait("全文選択を確認できません。", 2) { () -> Bool? in
          copyStatus = "copy_select_failed"
          guard focused(), pb.changeCount == version, unchanged() else { return false }
          key(app.processIdentifier, 0, .maskCommand)
          RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.08))
          guard focused(), unchanged() else { return false }
          return !text(field, "AXSelectedText").isEmpty ? true : nil
        }) == true, pb.changeCount == version, unchanged() else { return nil }
        let selected = text(field, "AXSelectedText")
        guard !selected.isEmpty, focused() else { return nil }
        key(app.processIdentifier, 8, .maskCommand)
        // Never accept the paste payload still on the clipboard as evidence.
        guard let copied = try? wait("コピー結果を確認できません。", 2, { () -> String? in
          copyStatus = "copy_clipboard_failed"
          let current = pb.changeCount
          guard current != version, let value = pb.string(forType: .string),
            pb.changeCount == current else { return nil }
          guard value.filter({ $0 != "\n" }) == compact else {
            copyStatus = "copy_content_rejected"
            return nil
          }
          version = current
          return value
        }) else { return nil }
        copyStatus = "copy_focus_lost"
        guard focused(), unchanged() else { return nil }
        copyStatus = "copied"
        return (copied, selected)
      }
      // Selection may reflow a long Claude draft. Retry only the read, and
      // only while the same editor still contains the same non-break text.
      func copiedText(_ sample: inout String) -> (body: String, selection: String)? {
        let compact = sample.filter { $0 != "\n" }
        for attempt in 0..<3 {
          if let copy = copyOnce(sample, compact: compact) { return copy }
          guard copyStatus == "copy_value_changed", focused(), pb.changeCount == version else { break }
          sample = text(field, "AXValue")
          guard attempt < 2, sample.filter({ $0 != "\n" }) == compact else { break }
        }
        return nil
      }
      var before = text(field, "AXValue")
      let copyingDraft = needsCopy(before, includeSaved: true)
      defer { if copyingDraft && !pasteTrace.dispatched && focused() && !text(field, "AXSelectedText").isEmpty { key(app.processIdentifier, 124) } }
      var selection = existing
      if copyingDraft {
        guard let copied = copiedText(&before) else { throw ComposerOccupied() }
        if copied.body.utf8.elementsEqual(normalizedNewlines(body).utf8) {
          return receipt("unchanged", verifiedValue: before)
        }
        // Only an exact saved draft may proceed to the selection checks below.
        guard previous.contains(where: {
          copied.body.utf8.elementsEqual(normalizedNewlines($0).utf8)
        }) else { throw ComposerOccupied() }
        // AXSelectedText can itself omit breaks. Keep this verified selection
        // and check for changes before pasting, without selecting again.
        selection = copied.selection
      } else if !emptyComposer(field) {
        guard let existing, focused(), text(field, "AXValue") == existing else {
          throw ComposerOccupied()
        }
        key(app.processIdentifier, 0, .maskCommand)  // Select the saved handoff text in this field.
        guard
          (try? wait("選択範囲を確認中です。", selectionTimeout) {
            text(field, "AXSelectedText").utf8.elementsEqual(existing.utf8) ? true : nil
          }) != nil
        else { throw ComposerOccupied() }
      }
      // Build one editor transaction. A plain-text Codex paste can become an
      // attachment. Its ProseMirror HTML clipboard slice preserves whitespace
      // and explicit hard breaks without exposing a sendable partial draft.
      let item = NSPasteboardItem()
      if useSlice {
        let escaped = normalizedNewlines(body).replacingOccurrences(of: "&", with: "&amp;")
          .replacingOccurrences(of: "<", with: "&lt;")
          .replacingOccurrences(of: ">", with: "&gt;")
          .replacingOccurrences(of: "\n", with: "<br>")
        // HTML paste parsers may discard a paragraph's final <br> as a placeholder.
        let html = "<p data-pm-slice='0 0 []'>" + escaped + "<span></span></p>"
        guard item.setData(Data(html.utf8), forType: .html) else { throw PasteUnverified() }
      }
      if includePlainText {
        guard item.setString(body, forType: .string) else { throw PasteUnverified() }
      }
      guard !hasAttachment(root) else { throw ComposerOccupied() }
      try requireEditorFocus(field) { composer(in: root) }
      guard focused() else { throw ComposerNotReady() }
      guard pb.changeCount == version else {
        throw BatonError("貼り付ける前に入力欄またはクリップボードが変わりました。")
      }
      if copyingDraft || !emptyComposer(field) {
        guard let selection, !selection.isEmpty, text(field, "AXValue") == (copyingDraft ? before : existing),
          text(field, "AXSelectedText").utf8.elementsEqual(selection.utf8)
        else { throw ComposerOccupied() }
      }
      try checkNewChatTime(pasteStage)
      version = pb.clearContents()
      guard pb.writeObjects([item]) else { throw PasteUnverified() }
      version = pb.changeCount
      try postPaste()
      copyStatus = "not_attempted" // Discard any pre-paste draft check.
      var lastSample: String?
      // A submission can clear or unmount the field before AX exposes the full
      // draft. Allow transient redraws, then leave verification to the receipt log.
      var interruptedSince: TimeInterval?
      let visible: String?
      do {
        visible = try wait("貼り付けた全文を照合できません。", useSlice ? 10 : 3) { () -> String? in
          if focused() {
            guard let value = attr(field, "AXValue") as? String else {
              interruptedSince = nil
              return nil
            }
            if matches(value, body) || needsCopy(value) { return value }
            if !emptyComposer(field, value: value) {
              lastSample = value
              interruptedSince = nil
              return nil
            }
            guard lastSample != nil else {
              interruptedSince = nil
              return nil
            }
          }
          if let since = interruptedSince {
            if uptime - since >= 0.32 { throw PasteUnverified() }
          } else {
            interruptedSince = uptime
          }
          return nil
        }
      } catch is BatonError {
        visible = nil
      }
      func verified(_ value: String) -> String? {
        if matches(value, body) { return value }
        defer { if focused() { key(app.processIdentifier, 124) } }
        var sample = value
        defer { lastSample = sample }
        guard let copy = copiedText(&sample) else { return nil }
        guard copy.body.utf8.elementsEqual(plainBody.utf8) else {
          copyStatus = "copy_mismatch"
          mismatchedCopy = copy.body
          return nil
        }
        return sample
      }
      guard let verifiedValue = visible.flatMap(verified), !hasAttachment(root) else {
        guard focused() else { throw PasteUnverified() }
        throw verificationFailure(field, root: root, body: body, slice: useSlice, timedOut: visible == nil,
                                  copyStatus: copyStatus, mismatchedCopy: mismatchedCopy, lastSample: lastSample)
      }
      return receipt("pasted", verifiedValue: verifiedValue)
    }
  }
}
