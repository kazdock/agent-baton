# Security

## Reporting a vulnerability

Please use [private vulnerability reporting](https://github.com/kazdock/agent-baton/security/advisories/new) for security issues. Avoid posting exploits, conversation data or credentials in public issues.

Include the affected version, macOS version, expected behavior, impact and a minimal reproduction using synthetic sessions. Redact file paths, session IDs, user names, device names, tokens and screenshots.

## Local trust

- Download signed, notarized builds from [Releases](https://github.com/kazdock/agent-baton/releases). Compare the SHA-256 file with the downloaded image. If macOS rejects a build, keep Gatekeeper enabled and report the failure.
- Accessibility grants broad control of the desktop. Review the destination and contents before sending. Keep sensitive sessions out of demonstrations.
- Treat conversation text as untrusted input. A quoted instruction may influence the receiving agent.
- Adapters are **not sandboxed**. Installing, verifying or enabling third-party code requires trust. Review the command, dependencies and source first. The adapter host strips OPENAI_API_KEY and TYPESAFE_API_KEY from child environments. This does not isolate other credentials, files or network access.
- Restrict mobile pairing and network access to trusted devices. Never publish a pairing code or expose the local service on the public internet.
- For integration failures use the issue form. Inspect diagnostic output before sharing it.
