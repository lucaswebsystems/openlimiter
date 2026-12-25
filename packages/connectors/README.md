# `@openlimiter/connectors`

Provider connectors that collect quota and usage data for OpenLimiter.

Most users should install the [`openlimiter`](https://www.npmjs.com/package/openlimiter) CLI.

## Inputs

Connectors are bounded payload parsers. They fetch nothing themselves: the CLI and the desktop app hand them a reply, and `openlimiter ingest --provider <id>` hands them a document you already have.

| Provider | What the parser is given |
|---|---|
| Claude | The Claude Code statusline JSON, or the reply to the direct usage request once it is on |
| OpenRouter | The documented key and credits replies |
| Codex | The reply of the local Codex app server |
| Antigravity | The Antigravity CLI statusline JSON |
| Gemini CLI, Grok, Kimi, Cursor | The provider's own usage reply |
| OpenCode | The OpenCode Go usage reply, which the desktop reads with OpenCode's own sign in or an API key |
| Manual | `manual.json` in the OpenLimiter state directory, or a document passed through `ingest` |

Parsers for Hermes, Command Code, GitHub Copilot, Amp, Kiro and Crush are new and not yet confirmed with a real account.

Codex and Cursor pass their recorded fixtures. Every other connector is UNVERIFIED. Unknown, missing, stale, or malformed input never becomes available quota.

See the [repository](https://github.com/lucaswebsystems/openlimiter) and [OpenLimiter site](https://openlimiter.com).
