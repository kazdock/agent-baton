# Agent Baton

Move a coding conversation between **Codex, Antigravity and Claude Code** on macOS. Ask a second agent to review a change, then bring its feedback back without quoting the original answer again.

複数のAIコーディングアプリの間で、会話の差分を引き継ぐmacOSアプリです。最後の送信は自分で確認して行います。[日本語サイト](https://agent-baton.kazdock.com/ja/) · [日本語ガイド](docs/usage.md)

[Website](https://agent-baton.kazdock.com/) · [Download for Apple silicon](https://github.com/kazdock/agent-baton/releases/latest) · [How it works](docs/architecture.md) · [Privacy](PRIVACY.md)

![A review round trip with synthetic conversations in the Agent Baton UI](docs/round-trip.gif)

*30-second walkthrough using sample sessions. The app prepares the draft. You send it in the destination app.*

## First handoff

1. On an Apple silicon Mac running macOS 13 or later, open the signed, notarized DMG. Drag Agent Baton to Applications. Open it there.
2. If prompted, run `xcode-select --install` in Terminal, finish installing Command Line Tools, then reopen Agent Baton.
3. Grant Agent Baton access in **System Settings → Privacy & Security → Accessibility** to let it focus the destination and paste. Open two supported desktop apps with local conversations. In Claude Desktop, use the Code tab.
4. In the source conversation, press **⌃⌥P**. Choose the destination, type a request and press **⌘Return**. Check the draft in the receiving app and send it yourself.
5. Once the reply appears, press **⌃⌥P** there and select the original conversation. Check the return draft. The earlier quote is omitted once the first handoff is confirmed.

No Agent Baton account or AI key is required. Each coding app has its own requirements. The interface supports English and Japanese.

## What happens to your data?

The board reads local session records and stores drafts and handoffs on your Mac. Optional OpenAI summaries and TypeSafe AI analysis have separate switches, both off by default. Review [data flows and deletion](PRIVACY.md) before enabling them. [Mobile access](docs/mobile.md) is optional.

## Add an app or investigate a failure

Run the diagnostic in Settings. From a source checkout, run `make doctor`. A provider can break when its app changes. See [session sources](docs/session-inventory.md) and [reporting safely](SECURITY.md).

Use the [adapter authoring skill](skills/agent-baton-adapter/SKILL.md) and [v1 protocol](docs/adapter-v1.md) to add another app. Inspect the code before running it. Adapters run with your local user permissions.

## Build and check

Use Command Line Tools, Node.js 24, Rust and Python 3 on macOS. The UI tests use Brave by default. Set `BATON_TEST_BROWSER` to another Chromium executable if needed.

```sh
npm --prefix app ci
make check
```

[Local installation](docs/usage.md) and [release builds](docs/release.md) require a Developer ID Application identity. [MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.txt)
