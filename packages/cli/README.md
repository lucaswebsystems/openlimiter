# `openlimiter`

See your AI usage and reset times in the terminal. You can sync the same bars to your phone and other computers for free.

## Install

```bash
npm install --global openlimiter
```

## First run

```bash
npx openlimiter@latest
```

If PowerShell says that running scripts is disabled, type `npx.cmd openlimiter@latest` instead, or allow scripts for your account with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

After installation, `openlimiter` and `openlimiter setup` do the same thing. They show saved readings first, then each tool's bars as they arrive. You see usage and reset times before any questions. If Codex needs a login, you can sign in and see its bars right away.

Choose where to show bars. Press Enter for the recommended status lines, type numbers such as `1 3` to pick specific ones, or type `n` for none. A new status line saves and replaces your previous one. For example, `openlimiter terminal uninstall claude` restores your Claude Code line. The shell prompt changes every terminal you open, so you must select its number to add it.

In Claude Code and Antigravity, send a message or use `/usage` after installing the status line to see your first bar. Sign in to OpenLimiter last if you want to sync. In CI or with input or output piped, setup prints commands you can run later and asks no questions.

## Terminal bars

Claude Code, Grok Build and the Antigravity CLI draw bars through their own status line. Codex draws its own built in items instead. Gemini CLI, OpenCode, Kimi and any other terminal read a shell prompt segment.

```bash
openlimiter terminal
openlimiter terminal install claude
openlimiter terminal status
openlimiter terminal uninstall claude
openlimiter terminal show codex
openlimiter terminal hide codex
```

## Account and sync

```bash
openlimiter login       # device code sign in, approved at openlimiter.com/app/cli
openlimiter whoami
openlimiter sync        # uploads one round of cached bars to the hub
openlimiter sync off    # nothing is uploaded from this computer, openlimiter sync on turns it back on
openlimiter logout
```

Bars never require this. An account syncs the current percentage on every window, and the amount and currency of balance and API spend meters, between your devices.

## Agent context hooks

Install or remove a user scoped hook explicitly:

```bash
openlimiter hooks install codex
openlimiter hooks uninstall codex
openlimiter hooks status codex
openlimiter hooks repair codex
```

Installation preserves unrelated agent configuration, writes a recoverable backup, performs no network request, and refuses a version below the tested minimum or an unsafe configuration path. Hook execution reads only the short lived local snapshot and the protected desktop trust bridge, then fails open with no context on any invalid or missing input.

For Claude Code, Codex CLI, Cursor and Muse the same command also adds the hooks behind the agent activity in the desktop app. Each one writes a small file on this computer with the session id, the agent, its state, the time and a process number, never your prompt or the answer. Cursor and Muse get only these activity hooks, no context block and no version check.

Antigravity CLI injection is excluded because `agy 1.1.23` did not fire the IDE hook shapes in a real prompt fixture. Kimi Code CLI installation stays gated because `1.50.0` fired `UserPromptSubmit` but discarded successful hook stdout instead of adding it to model context.

Grok Build does not currently expose a documented dynamic context surface. Use the explicit command instead:

```bash
openlimiter status --agent-context
```

## How each provider connects

| Provider | Connects by | Reads |
|---|---|---|
| Claude | Its own status line, once you install it | The Claude Code status line; once you turn on the direct request, which is off until you do, every Claude bar comes from Anthropic's usage endpoint instead |
| Codex | Use the login already there, or sign in from inside OpenLimiter | The login the Codex CLI stored |
| Gemini CLI | Read only, from the login already there | The login the Gemini CLI stored |
| Antigravity | Its own status line | The Antigravity CLI status line |
| Grok | Use the login already there | The login the Grok CLI stored |
| Kimi | Use the login already there | The usage response the Kimi CLI defines |
| Cursor | Use the Cursor session already there | Cursor's own usage endpoint, experimental |
| OpenRouter | Real OAuth from the hub, or your own key | OpenRouter's documented key and usage report |
| OpenCode | Run the [OpenLimiter desktop app](https://openlimiter.com/download) on this computer | The terminal shows the readings the app saves |
| Manual | You write the numbers | `manual.json` in the OpenLimiter state directory, or `openlimiter ingest --provider manual` |

`openlimiter refresh` reads your tools' logins and asks each provider for usage at most once every fifteen minutes per provider, except the direct Claude usage request below. It leaves recent desktop readings alone. Setup waits for the readings. `statusline` and `snapshot --refresh` start a refresh in the background. OpenLimiter never asks for a vendor password, never impersonates a vendor tool, and never uploads a token.

The direct Claude request is off until you turn it on, and nothing asks you to. When it is on, OpenLimiter sends your own Claude Code login only to Anthropic, about every five minutes, and every Claude bar comes from that one source; while it is off, the Claude bars come from Claude Code's status line, with no weekly bars. One switch serves the desktop app and the terminal. In the desktop app, open Connect Tools, then the menu at the end of the Claude row, then turn Read my Claude usage from Anthropic on; turn the same switch off to stop it. In the terminal, run `openlimiter config set providers.claude.poll true`, and `openlimiter config set providers.claude.poll false` to stop it. Anthropic's policy for tools like this is unresolved.

Read the [documentation](https://openlimiter.com/docs) or browse the [repository](https://github.com/lucaswebsystems/openlimiter).
