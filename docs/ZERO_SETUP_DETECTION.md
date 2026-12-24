# Zero setup detection contract

The desktop performs this scan when the native process starts. No window must
be open and no click is required. The scan reads bounded local files without
following symbolic links. It never starts a provider CLI.

## API

`list_detected_providers` returns the launch report.

`rescan_detected_providers` repeats the scan after a person signs in or changes
profiles.

Every provider has one of three states.

1. `present` means at least one supported local credential file was decoded.
2. `installed_logged_out` means an executable or configuration marker exists,
   but no supported credential could be decoded.
3. `absent` means neither evidence exists.

Every account carries an opaque local identifier, a masked label, credential
freshness, collection state, recovery action and an optional fixed message.
Tokens, provider account identifiers and file paths are never serialized.

## Candidate path families

The default home paths are always checked. Bounded sibling profiles named with
`.claude_`, `.claude-`, `.codex_` or `.codex-` are checked too. This is how two
accounts of the same provider remain separate.

Every system checks these places in the home folder:

```text
~/.claude
~/.codex
~/.gemini/oauth_creds.json
~/.gemini/antigravity-cli/settings.json
~/.openrouter/config.json
~/.grok/auth.json
~/.kimi-code/credentials
~/.kimi/credentials
```

Every system also checks `$XDG_CONFIG_HOME` and `$XDG_DATA_HOME`, or `~/.config`
and `~/.local/share` when they are not set, for folders named `claude`,
`claude-code`, `codex`, `opencode` and `openrouter`. OpenCode's own `opencode.db`
in its data folder comes first.

Windows adds these roots:

```text
%APPDATA%\Claude
%APPDATA%\OpenAI\Codex
%APPDATA%\Codex
%APPDATA%\Antigravity
%APPDATA%\Cursor
%APPDATA%\opencode
%APPDATA%\OpenRouter
%LOCALAPPDATA%\Claude
%LOCALAPPDATA%\OpenAI\Codex
%LOCALAPPDATA%\Codex
%LOCALAPPDATA%\opencode
%LOCALAPPDATA%\OpenRouter
```

macOS adds these roots:

```text
~/Library/Application Support/Claude
~/Library/Application Support/Claude Code
~/Library/Application Support/Codex
~/Library/Application Support/Antigravity
~/Library/Application Support/Cursor
~/Library/Application Support/opencode
~/Library/Application Support/OpenRouter
```

On Linux, Cursor is read from its folder under `$XDG_CONFIG_HOME`.

An explicit `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `GROK_HOME`, `KIMI_CODE_HOME` or
`KIMI_SHARE_DIR` is checked too, and `OPENCODE_DB` replaces every other OpenCode
path.

Six tools are new and not yet confirmed with a real account. Their logins are
looked for here:

| Tool | Place |
| --- | --- |
| Hermes | `%LOCALAPPDATA%\hermes` on Windows, `~/.hermes` elsewhere |
| Command Code | `~/.commandcode` |
| GitHub Copilot | `%LOCALAPPDATA%\github-copilot` on Windows, the XDG config folder elsewhere |
| Amp | `~/.local/share/amp` on Windows and macOS, the XDG data folder on Linux |
| Kiro | `kiro-cli` in Application Support on macOS or the XDG data folder on Linux, not read on Windows |
| Crush | `%LOCALAPPDATA%\crush` on Windows, the XDG data folder elsewhere |

The executable scan checks `claude`, `codex`, `antigravity`, `gemini`,
`opencode`, `openrouter`, `grok`, `kimi` and `cursor` in the inherited
executable path. Windows also checks the ordinary `.exe`, `.cmd` and `.bat`
forms.

macOS Keychain is intentionally not read. If Claude Code keeps a login only in
Keychain, the provider is reported as installed without a readable login and
manual entry remains available. OpenLimiter never asks for a Keychain prompt.

## Identity and secrets

Account identity uses a provider account identifier when the local document
supplies one. A JWT subject is the next choice. If neither exists, a digest of
the credential keeps different accounts apart without exposing the credential.
The public identifier is a provider scoped SHA 256 digest.

Claude account metadata in `.claude.json` supplies a stable identity and masked
email when available. Codex account identifiers and JWT claims remain private
inputs to the digest. A token is read again from its original file immediately
before a request, then its owned buffer is cleared on drop.

OpenLimiter does not copy a detected token into Windows Credential Manager,
macOS Keychain or Linux Secret Service. It never mints a token, refreshes one or
sends telemetry.

## Claude collection policy

The documented Claude Code status line is automatic. The separate direct usage
request uses the Claude Code bearer token, an honest OpenLimiter user agent,
JSON acceptance and the fixed OAuth beta contract header. Redirects remain
disabled and the transport can reach only compile time addresses.

There is one switch, and it is off until you turn it on. `claude-poll.json` in
the state directory is its one store of truth: the desktop app reads it at
every pass and the command line tool at every run, and both setters write it
and mirror the legacy `providers.claude` keys for an older version still
installed. Nothing asks: setup, init and the first run never put the question.
Missing state is off, and invalid, unreadable, unsafe, oversized or unknown
version state stays off.

To turn it on in the desktop app, open Connect Tools, then the menu at the end
of the Claude row, and turn Read my Claude usage from Anthropic on. In a
terminal, run `openlimiter config set providers.claude.poll true`. Turn the
same switch off, or run `openlimiter config set providers.claude.poll false`,
to stop it.

When it is on, OpenLimiter sends your own Claude Code login only to Anthropic,
about every five minutes, and every Claude bar comes from that one source: a
status line payload neither writes nor draws anything. When it is off, the
Claude bars come from the status line and manual entry, with no weekly bars.
Anthropic's policy for tools like this is unresolved.

Each bucket in a response is read on its own, and a bucket that does not hold
together is dropped alone. After a successful read the next one is due at the
earlier of five minutes and the next reset still ahead. A rate limit doubles
from sixty seconds to a fifteen minute cap and honours Retry-After up to seven
days. Status 401, 403, 404 or 410 waits one day whatever Retry-After says, and
401 produces the fixed message telling the person to reopen Claude Code; a new
credential revision ends that wait at once. A failed read, including one this
build cannot parse, never hands the bars to the status line: the last readings
stay and age, and the failure shows as a flag on the account.
