# What crosses the app boundary?

Suppose Codex proposes a cache. You ask Claude to review it, then return to Codex. The first draft includes the proposal. The return draft should include the review and any new instructions. Repeating the entire first draft on each trip would bury the latest change.

## Following one handoff

```mermaid
sequenceDiagram
    actor You
    participant A as Codex
    participant B as Agent Baton
    participant C as Claude Code
    You->>B: Pick a source, destination and request
    B->>A: Read local session through adapter
    B->>B: Record pending transfer and source boundary
    B->>C: Paste request + marked reference
    You->>C: Review, edit and send
    B->>C: Read user message from local history
    B->>B: Match receipt and confirm boundary
    C-->>You: Review is ready
    You->>B: Return to the original Codex conversation
    B->>B: Strip known quote and select new material
    B->>A: Paste return draft for review
```

The apps assign unrelated conversation IDs. A node represents a participant in a linked group. A send records its destination and source ranges. The reference block carries a handoff marker so a local user message can be matched to the pending transfer, even when a new destination initially has no session ID. The marker is a correlation hint, not proof of identity.

On the return trip, the [transfer logic](../assets/baton_transfer.py) uses the relationship between participants, recorded history boundaries and embedded references to avoid feeding the original answer back to its author. Newly typed instructions outside the quote can travel with the review. When a log is edited, the stored boundary and digest can disagree. The engine checks for a still-matching prefix before reusing history. See [receipt matching](../assets/baton_receipts.py) and the [storage schema](../assets/baton_store.py).

## Why pasting and receipt are separate

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Pending: Prepare a handoff
    Pending --> Pending: Retry or verify paste
    Pending --> Confirmed: Matching user message or manual confirmation
    Pending --> Draft: Undo pending transfer
    Confirmed --> [*]
```

A successful paste only changes a text field. The user can still edit it, cancel it or switch conversations. If focus or destination verification fails, the user can recover the draft. Undoing a pending transfer changes Baton's records and leaves the other app's editor alone. Manual confirmation is available when local logs cannot establish receipt.

## Failure boundaries

```mermaid
flowchart LR
    UI[React board] <--> R[Tauri / Rust]
    R <--> P[Python handoff engine]
    P <--> DB[(Local SQLite)]
    P <--> A[Adapter subprocesses]
    A --> L[App-specific logs and databases]
    A <--> S[Swift Accessibility helper]
    S --> W[Windows and composers]
```

- **Rust** owns the desktop lifecycle, shortcuts, Keychain access and optional mobile bridge. It checks the selected developer tools before starting Python.
- **Python** reconciles the session graph and drafts. The [adapter host](../assets/external.py) runs providers separately with timeouts, so an unavailable app can report a partial failure while other columns remain usable.
- **Swift** talks to macOS Accessibility. Reading a log, finding the right window and locating an editable field can fail independently. [Doctor](../assets/doctor.py) reports the stages separately. A successful read does not establish that pasting will succeed.

For executable examples, see the [handoff scenarios](../tests/test_requirements.py). The [adapter protocol](adapter-v1.md) describes the contract for additional providers.
