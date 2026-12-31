# Privacy

## On your Mac

Agent Baton reads supported apps’ local conversation logs, databases and window information. Accessibility is used to identify conversations, navigate windows and paste drafts. Review the destination before sending. The receiving app handles the content under its own policies, including any draft sync.

The default folder is `~/Library/Application Support/Agent Baton/`. Treat its contents as private. SQLite records, drafts, transferred text, receipt data, cached analyses, diagnostics and paste logs may contain sensitive information.

## Optional connections

- OpenAI summaries and TypeSafe AI (Jev) analysis are **off by default**. An API key alone does not enable either service. Each service uses your account and may incur charges.
- With summaries enabled, viewing history or requesting a mobile summary can send conversation excerpts, handoff requests and earlier summaries to OpenAI.
- With analysis enabled, requesting dialogue observations can send excerpts of prompts, replies and related handoffs to TypeSafe AI. Disabling a service stops new requests but cannot recall data already sent.
- [Mobile access](docs/mobile.md) lets paired clients access conversations over your configured network. Optional notifications use a push service.
- External adapters are executable programs. They can read local files and make network requests. Only enable code you trust.

## Remove data

1. Disable mobile access and both AI features in Settings. Remove stored API keys there. If needed, use Keychain Access to remove the services `com.kazuhideoki.agentbaton.history` and `com.kazuhideoki.agentbaton.jev`. Remove any separate OPENAI_API_KEY and TYPESAFE_API_KEY from your environment.
2. Quit Agent Baton. Back up anything you need before deleting the folder above, including any custom adapters. Remove the app and revoke its Accessibility permission.
3. Clear mobile website data and any clipboard copies separately. This does not erase source apps’ histories, backups, exported files, registered skills or provider-side records.
