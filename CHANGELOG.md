# Changelog

All notable project changes appear in this file.

## [3.0.0]

Adding a tool is one dialog. OpenLimiter lists the tools it finds on this computer first, each one says what it needs, and the reading that proves the connection is the first bar you see.

The terminal shows bars before it asks anything. npx openlimiter prints what it already knows, reads each tool and shows its bars as they arrive, and then asks once where the bars should appear.

One login is one account, on the desktop, in the terminal and online. Pausing or removing it holds everywhere, and two saved copies of the same login no longer count twice.

The desktop app opens on your bars every time. Before, it opened on the page you last looked at, even after a restart.

Your bars also appear sooner after the app starts, on a Mac most of all.

Alerts and the tray no longer depend on the window. They keep working while it is closed or asleep, and each window that crosses 60, 80 or 90 percent alerts once.

Alerts on your phone can be switched on from the phone itself: open the bell in the web app, signed in to Pro. On an iPhone, add the app to the Home Screen first; the bell shows how.

The phone opens on your last bars and refreshes them, shows how old every reading is, and says so when it cannot reach the service instead of showing an old number as new.

Signing in by email uses a six digit code, on the site and in the desktop app, which no longer asks for a password. The code works inside the installed app on an iPhone, where a link never could.

Pro shows History: ninety days, one bar a day with that day's highest percentage, the same numbers as a table, and whether the running window lasts at the present pace.

Your account page has Your data: download everything the service holds about you as one file, or delete the account.

Signing out signs out this device alone.

Six more tools can be read: Hermes, Command Code, GitHub Copilot, Amp, Kiro and Crush. They are new and not yet confirmed with a real account.

Every tool wears its own logo. Cursor and the six new tools had letters, Grok had the logo of X, and OpenRouter and Kimi an old or one coloured one.

The web app and the phone page speak English, German, Spanish, Japanese and Portuguese, and every documentation page now does too.

Percentages round the same way everywhere, to the nearest whole percent.

The terminal starts faster. The command is now one file instead of about eighty, so the status line and every agent hook begin in roughly two thirds of the time on Windows.

The app checks what an update says it is. It installs a new version only when the signed file carries that version and is meant for your system, so an old installer can never pass as a new one.

If you start OpenLimiter through npx, it ends with a command that works for you, instead of one you have not installed.

## [2.1.15]

Signing in from the terminal works. openlimiter login opens the approval page, says plainly that this terminal will upload its readings, and signs in once you approve it. A sign in that the server did not confirm is reported and leaves your earlier one in place.

Pairing a phone works from start to finish. The desktop shows the code, and a connection that drops on the way is picked up again by the same phone without using up a second place for a device.

OpenLimiter now sends the Pro trial, Checkout, Manage billing, Get key and Docs links to your browser. Before, a press did nothing, and Checkout even said it was open.

On the website, buying Pro during the trial now shows Manage billing. Before, the page offered the purchase again.

Signing in to a Codex account from the desktop works. OpenLimiter now recognizes the page and the code the codex command prints.

Sync off means off. The choice now holds on the desktop and in the terminal, down to a single tool you switched off. When the setting cannot be read, nothing is uploaded, and an upload that was still waiting is dropped. The terminal has its own switch: openlimiter sync off and openlimiter sync on. Turning sync off also signs out terminals from 2.1.14 or earlier, because they do not know this switch. Switching off the usage check for Claude stops one that is already under way, too.

The bar above your PowerShell prompt is no longer added when Windows blocks PowerShell profile files, which is how a new computer comes. It could not run there, and every new window opened with a red error. OpenLimiter now says how to allow it, and takes the lines back out when you run openlimiter again.

On a Mac the bar above your prompt works in zsh, the shell every new Mac opens. Before, most people got an error in each new window and no bar. Run openlimiter once and it is repaired.

On Windows OpenLimiter gives you npx.cmd openlimiter@latest to copy, because PowerShell on a new computer refuses plain npx.

The desktop window no longer scrolls when everything fits, and its scrollbars are slim and match the theme.

On Windows the status line draws about three times faster, and it appears in Claude Code on computers without Git for Windows, where it never did. Run openlimiter once, or use Set up in the desktop app, and a line you already have switches over.

On Windows OpenLimiter finds the tools you installed with npm. Before, the command listed them as not installed and could not add its hooks to them.

The status line and the shell prompt install on a Mac that has Node from nodejs.org. OpenLimiter now keeps its own copy of Node instead of a link to the one the system owns.

A reading you typed by hand keeps the date you typed it, so an old number no longer looks new or steers advice.

The saved readings look after themselves: a damaged file is repaired by the next reading, two programs saving at the same moment no longer lose each other's numbers or give up on the save, and an older version of OpenLimiter can no longer erase readings from tools it does not know.

Taking OpenLimiter out of your shell prompt or out of the status line of Claude Code removes only what OpenLimiter wrote. Lines you added to your profile and options you changed since the install stay. If the lines OpenLimiter wrote were edited, it leaves the file alone and tells you which lines to remove.

Spending on OpenRouter keeps your key and your account balance apart. Mixed up, the two could upload spending that never happened.

A reading that could not be saved is reported and read again after a minute.

The phone page loads about 40 percent less code, the web app about 15 percent less, and both work offline after the first visit.

## [2.1.14]

Signing in works on Windows again. A sign in session, a Google one especially, is longer than the 1,280 characters Windows lets one saved credential hold, so saving it failed with a storage error. Long values are now saved in parts, and the phone receives your bars once you sign in.

Updates are easy to see: OpenLimiter checks at start, every two hours and when you come back to it, an Update button appears in the header on every tab, the tray menu gets Install update, and one desktop notification says a new version is ready. One click installs it and restarts.

The "usage window reset" alert no longer repeats every few minutes. An unused OpenCode 5 hour window reports its end as five hours from now, so every check moved the end a little and counted as a new window. When a provider reports when its window ends, a reset now needs that end to jump further than what was left of the old window, and a window you never used turns over without an alert. After a window turns over, a first reading already past 60, 80 or 90 percent raises that alert, and two windows of one account that end at the same moment each raise their own.

## [2.1.13]

OpenCode connects by itself from the sign in the opencode command already saved on your computer, with nothing to paste. OpenLimiter reads it and never changes it. Without a sign in, connect with an OpenCode API key. OpenCode Go's 5 hour, weekly and monthly limits now refresh on their own every few minutes. The session cookie field is gone, and a cookie saved by an earlier version is removed.

The setup panels for Claude Code, Antigravity and OpenCode span the whole card, say what they do, and walk through numbered steps. Claude Code and Antigravity set up with one click, and the terminal commands are still there if you prefer them.

## [2.1.12]

On Windows the status line uses the width you set (statusline.width), so it fills the line instead of breaking at 120 columns. Windows runs status lines in a hidden console that always reports 120 columns, so that reading is no longer used there, and a new desktop configuration starts at the default 140 instead of 120.

The bars are solid blocks again, and wrapped rows have a blank line between them instead of shorter blocks.

## [2.1.11]

The PowerShell prompt bar draws cleanly on every Windows language setting: it reads the status line as UTF-8 instead of the console code page, so bars and dots no longer turn into stray characters, and each of its lines stays on its own line. Running npx openlimiter@latest again updates a prompt hook you have not edited since OpenLimiter installed it.

An older cached copy of npx openlimiter no longer replaces a newer status line runtime, and every install instruction now says npx openlimiter@latest, because plain npx can keep running an old cached version.

## [2.1.10]

The status line wraps onto more lines at your terminal's real width instead of hiding bars behind a count. It measures the terminal, so each line fills before it breaks, and stacked bars keep a small gap between lines; statusline.wrap false restores the single row.

The web app's account menu and alerts fit their panel again.

## [2.1.9]

New Antigravity quota buckets each get their own bar, and a status line OpenLimiter cannot read now shows in openlimiter doctor instead of passing silently.

Alerts fire again when Cursor is connected: a Cursor reading no longer blocks the alert batch for every provider.

The terminal status line shows your OpenRouter credit left, read with the OPENROUTER_API_KEY you already have, and no longer prints No key cap for a key without a limit.

The time to a reset reads as a quiet dot instead of an arrow, and statusline.wrap in the configuration lets the bars wrap onto up to three lines instead of hiding some behind a count.

Pairing a phone works from any browser: the code field shows on every phone, not only inside the installed app, so a scanned page that lost its code can still pair by typing it.

Signing in from the desktop app now ends on openlimiter.com instead of leaving the browser on a local 127.0.0.1 page.

## [2.1.8]

The reorder grip now sits beside each provider's logo instead of replacing it.

The edge panel has a refresh button.

## [2.1.7]

Every Claude bar comes from one source. The direct request to Anthropic is off unless you turn on Read my Claude usage from Anthropic in Connect Tools, and nothing asks you to; if an earlier version turned it on, it stays on until you turn it off there. While it is off, Claude bars come from Claude Code's status line; while it is on, every Claude bar comes from that request, about every five minutes, and a failed request says so beside the bars it leaves.

The first run connects your tools first, asks nothing about Claude and keeps Show my bars on screen. A tool that is set up says Waiting for first reading until it reads, a tool that needs its sign in keeps its row on Usage, and the Codex sign in counts down with Try again.

Drag a provider by its grip, or use its move menu, to reorder providers in the window and the edge panel; the tray menu follows, and Settings, Order switches between Most used first and My order. The edge panel grows to fit its rows when the screen has room.

Theme presets work in light and dark: Graphite, Meadow and terminal captions are free, and Ember is the one Pro preset. The status line keeps to its width on one row and ends with +N more when the readings do not fit.

On the macOS preview, the app reads the login shell's PATH and looks in the Homebrew, Volta, Bun and pnpm folders, and a newer version links to its download page instead of saying Update check unavailable. On Linux without a tray, closing the window quits the app.

The site lists what Pro adds in one place, offers both plans, shows the paired phone its real plan and leads the Linux download with the deb.

## [2.1.6] (2026-10-20)

Something keeps your bars current. The desktop app starts when you sign in and stays in the tray, so your bars keep refreshing after a restart; Settings turns it off. Opening the app again shows the running window instead of a second copy.

The macOS app is now ad hoc signed, and every release checks that signature before it publishes. It is not notarised yet, so a new macOS version is still a new download.

The site now says what the app sends and where: GitHub for the update check, each provider for its own usage with the login you already stored, and OpenLimiter only when you sign in. Earlier pages said nothing leaves your computer, which was wrong.

## [2.1.5] (2026-10-13)

Fresher Claude bars. Claude weekly bars are read every five minutes while the desktop app runs, and while Claude Code draws its status line with the command line poll on. Nothing is read while neither runs.

A reading from before its weekly reset is never shown, on any surface, the paired phone included. In the status line, a reading older than its refresh window turns grey, and keeps its tilde when colours are off; otherwise the tilde marks estimates.

The command line recovers from a rotated Claude login. A weekly Anthropic stops reporting disappears after a complete read.

## [2.1.4] (2026-10-10)

Bars no longer vanish. A Claude usage poll refused right after Claude Code rotated its login no longer blocks polling for a day: a refusal applies only to the login it refused, and a 401 re reads the login and retries once.

Every provider you set up keeps its last reading as a grey stale bar for up to seven days, in the window, the hover panel, the status line and the phone, instead of disappearing when its source goes quiet. Alerts, the tray colour and agent advice use fresh readings only.

The status line says why the Claude weekly is missing: 7d off, 7d refused or 7d waiting.

## [2.1.3] (2026-10-08)

Antigravity shows its bars on Windows. Its CLI runs the status line command through cmd with escaped quotes, so the quoted command the installer wrote was never found; the installer now writes a quote free command, using a short path when a folder name has a space, and setup repairs an existing Antigravity setup.

## [2.1.2] (2026-10-08)

The desktop no longer repeats the "usage window reset" alert every second. Two sources of the same Claude session window could report its end a few seconds apart, and each difference counted as a new window; a reset now needs the window end to move forward by at least a minute, and a source still reporting an earlier window end is ignored.

## [2.1.1] (2026-10-07)

Desktop sign in works again. The app no longer refuses the twelve character refresh tokens Supabase issues, so Google, GitHub and email sign in finish in the app, and a refused sign in now shows its error code.

Weekly limits stay visible when an older terminal status line runtime is installed: the Usage tab shows the one command that updates it.

Every command the desktop shows is pinned to the app version, so an old global install can no longer answer it, and the Antigravity setup panel lays out its command and Copy button cleanly.

Stuck background refresh processes no longer pile up on Windows. A new one starts at most every two minutes, and the desktop ends any that stay stuck.

DeepSeek shows its official mark in Connect Tools.

## [2.1.0] (2026-10-07)

Claude now shows one number per bar on the desktop, in the terminal and on the phone. The Claude bucket allowlist keeps only supported windows, including Current session, Weekly all models and Weekly Fable.

Unknown Claude buckets no longer draw a bar.

Status line captions now have the short preset and the Pro tagged preset. Setup upgrades an older terminal runtime when the release needs it.

The desktop paints its first screen faster. Its buttons now work.

Connect repairs a Codex connection that stopped reading.

Usage, Connect Tools and Settings are three responsive desktop tabs. The layout adapts as you resize the window.

The phone app installs to a Home Screen, follows the phone light or dark theme, keeps the last readings offline and includes a Pro tab.

OpenRouter management keys can now be added from Connect Tools.

## [2.0.4] (2026-10-06)

### Providers

* Codex limits now come from OpenAI's documented `codex app-server`, and your Codex sign in is never sent anywhere.
* Claude's bars now match Claude: Current session; Weekly, all models; Weekly, Fable; and extra usage. The Fable and extra usage bars are on by default after a one time notice, with switches in Settings and in the terminal.
* Antigravity reads quota from the documented Antigravity CLI status line. Run `openlimiter terminal install antigravity`, and `/usage` in Antigravity CLI refreshes it.
* OpenRouter shows the key limit separately from the account balance. Codex shows credits and its monthly limit. Kimi is labelled used. OpenCode bars say they are read from its page.
* OpenRouter limits use the remaining allowance. Grok shows its weekly pool across Grok products. Moonshot shows its balance. Gemini consumer plans retired by Google show a note.

### Sync

* Sync never uploads unreadable or placeholder readings. Stale bars are flat grey instead of striped.

## [2.0.3] (2026-10-01)

### Desktop

* One screen now holds every tool, meter, action and API key. Settings moved into the menu, and the edge tab mark is larger.
* Tools that report only while running keep an aged reading until reset. Closed tools now offer the right open or retry action.
* Every saved API key shows its own amount. A new balance source is included, and long reading histories keep saving.

### Terminal

* Reinstall, upgrade and uninstall recover after a host edits its settings, with messages that match the result.
* The status line can show `oa`, `an`, `xa`, `ms`, `ds` and `or` money cells.

### Phone

* Pairing opens the app only. Android always shows install help, iOS has one Add to Home Screen row, and the installed app accepts a code.

### Pro

* Desktop sign in works again.
* Trials, the last days of a period and comps unlock correctly.
* Device management works, hosted features keep the token, and stale devices offer Reconnect.
### Security

* On Windows, every helper OpenLimiter starts now runs from the Windows system folder in a trusted working folder, never from the project you are working in.
* The terminal sign in link opens without passing through the command shell.

## [2.0.2] (2026-09-29)

### Desktop

- One small tab with the OpenLimiter logo replaces the Rail, on the left edge of the screen about 70% down. Hovering it opens a panel with the limits that can be measured now, tightest first, and the agents that need you, are busy or are done. It works the same on Windows, macOS and Linux X11; Linux Wayland falls back to the tray.
- Home shows only the account signed in now, one card per tool. Anything that cannot be measured is hidden from Home and listed on Connections under Needs attention, with one fix each: Sign in, Reconnect or Check again.
- Connections lists Needs attention, then Connected, then an Add a tool button.

### CLI

- The terminal status line goes from the model and effort straight to the context window. The folder is opt in with `openlimiter terminal show dir`, and a provider that cannot be measured right now is left out of the line.

## [2.0.1] (2026-09-29)

### Fixed

Fixes a freeze at startup on Windows.

## [2.0.0] (2026-09-29)

Release preparation, not yet published. The entries below describe the intended release and remain subject to the final platform, provider and session checks.

### Desktop

- A left edge Rail keeps usage readings in view on Windows 10 and 11. The macOS and Linux Rail remains a preview, with the tray as the fallback.
- Agent activity shows busy, waiting and done states for supported agents. Local activity and usage alerts are free. Locate an agent from OpenLimiter's own surfaces; desktop toast activation is not promised.
- The local monthly spend cap is removed. Free still permits one active account per provider.

### CLI

- Status lines use the meter band colours, with controls to show or hide providers.
- The desktop and CLI share acquisition ownership and retry deadlines. Refresh follows the same retry policy as scheduled collection, and failed reads retain the original observation time.
- Published workspace packages, desktop manifests and client version identifiers move together to 2.0.0.

### Web and phone

- Browser and phone session handling improves renewal, pairing, reconnects and logout cleanup. Long session reliability still requires the physical device soak checks before publication.
- Signed in devices show the latest synchronized readings with their source and freshness. An offline computer does not become a live reading on a phone.

### Providers

- Cursor is Experimental pending live account verification. Provider and platform claims remain limited to recorded evidence.
- Missing quotas stay unavailable, failed reads never become zero, and cached readings keep their original age.

### Pro

- Local meters, local alerts and current reading sync to the browser and phone stay free after trial expiry.
- Pro adds history, remote alerts, multiple active accounts per provider and opt in cloud metering for API spend keys. Local subscription credentials remain on the device.

## [1.3.5] (2026-09-08)

Packages 1.3.5 on npm, desktop v1.3.3, and the site.

### Changed

- The Home tab shows one bar per provider window and no featured card, so no number appears twice. The observed clock keeps its place with an icon and a Refresh button that reads every connected provider on demand.
- A provider whose vendor CLI already holds a login is connected and shown without a separate step. Removing one is a switch on its row, and a provider switched off is neither shown nor read again.
- A provider that cannot be read right now shows its last reading hatched with its age and one sentence naming the action that refreshes it, instead of an empty card.
- Installing a status line takes over the host and stores the previous command verbatim, with wrapping available for a line that shows unrelated things. Uninstalling restores the original byte for byte and refuses when the file changed underneath. The launcher runs the stored original whenever OpenLimiter cannot, so removing the package without uninstalling leaves a person with their own bars rather than an empty prompt.
- The trial is offered as Start Pro free for 30 days with No credit card needed beside it, and starting it turns on alerts at 60, 80 and 90 and on reset, history, the phone, multiple accounts and hosted context, with nothing left to configure. Push stays one optional ask, and cloud metering still needs a key only its owner has. When a trial ends the preferences are kept, so the lock card names what stopped in real numbers and subscribing restores it.
- The empty hub leads with a download for the system the browser reports and keeps the terminal command underneath with the steps to run it on each system.
- Header popovers float above the cards and close on an outside click or Escape. The trademark notice moved from the Home tab into Settings under About.

### Fixed

- The launcher takes its deadline from the timeout utility where one exists, so a status line that cannot be killed can no longer hold a prompt open, and one leading byte order mark is removed on every shell and both paths.

## [1.3.4] (2026-09-08)

### Fixed

- Terminal installers on macOS and Linux: a home directory reached through a symbolic link (the usual shape on macOS) made the installer refuse its own paths, so Claude and Codex could be left unwired and a backup could not be restored. Paths are canonicalised before the escape check, which still refuses a path outside the state directory.
- Desktop on Linux: vendor root, managed home and package launcher checks now use native semantics, and a launcher reached through a symbolic link resolves to its trusted target.

## [1.3.3] (2026-09-08)

Packages 1.3.3 on npm, desktop v1.3.2, and the site with the matching web fixes.

### Fixed

- Sign in: the device code login proves and acknowledges its grant delivery (a proof kept in memory, its hash sent at start, the proof on every poll and on the acknowledgement), stores the session first, retries the acknowledgement while the code lives, and keeps working against servers that do not know the proof.
- Sign in on Windows: the session directory receives a verified owner only ACL through a verify then repair helper; the previous helper failed on every renewal.
- Sync: the hub cursor is validated (a safe integer, equal to the envelope, never below the stored one); explicit and background renewals, login and logout share one bounded lock; OpenRouter spend uploads a monthly delta over a persisted baseline instead of the lifetime total.
- Terminal installers: Grok and Codex configuration files are edited through a TOML parser with validation, backups are owned and restored under a lock, the launcher is trusted by its bytes and survives an empty PATH, an older OpenLimiter status command is migrated instead of wrapped, byte order marks survive, shell hooks use guarded names, fish and nushell are reported as skipped with the manual snippet.
- Readings: the Antigravity probe trusts only the vendor executable resolved through its real path on every platform; Antigravity pools stay distinct; Claude status line ingestion no longer makes every provider look fresh; OpenRouter renders real amounts; terminal login stops on every non pending status; streamed responses are bounded and cancelled.
- Setup prints each section once and acquires readings before the host prompts; an empty terminal selection is explicit.
- Desktop: provider discovery trusts only canonical vendor install roots with the exact package identity; the managed Codex home refuses symlinked components; the Codex device login runs off the dispatcher thread, shows only the vendor sign in link, reports quota pending or failed, and rescans commit only their latest result; account requests carry the OpenLimiter User-Agent; the Claude refresh command is gone and Claude polling requires a recorded choice; the loopback listener checks its destination; macOS first run explains Gatekeeper.
- Web hub: same origin sign in redirects, account bound pending intents, serial visibility aware pairing polls, phone renewal that distinguishes a lost pairing from a transient failure, an OpenRouter callback that scrubs its parameters and verifier, cloud spend with observation age, provider prefixed currencies, half open periods, an i18n gate that refuses dashes in translated prose, accessible stale state.

## [1.3.1] (2026-09-07)

### Added

- Account first flow on the web hub: create your account with GitHub, Google or Microsoft (or a magic link), connect your AI accounts, see your bars. Bars stay free with no account; an account syncs them between devices and unlocks Pro.
- Free sync of current percentages for every signed in device, and a hub that reads them through dedicated functions. History, alerts, the phone and multiple accounts per provider stay Pro.
- Start free trial everywhere it matters (the hub header, the lock card, the alerts popover, the Pro page and a deep link), a three step wizard that turns alerts and push on, and an expiry lock card with a five day countdown and an annual offer of USD 40 for the first year when a trial ends with no purchase.
- Phone: pair from the hub with a QR, keep the pairing alive through a rotating refresh credential held in secure cookies, and install the hub as an app (Android prompt, iOS instructions).
- Terminal: bars inside Claude Code, Grok Build and the Antigravity CLI, Codex's own windows through its built in items, and a shell prompt segment for everything else, all wired by `openlimiter terminal`. The bar reads the way a status line should: short tag, window, ten blocks, percent, reset, and a freshness mark that never hides a bar. Choose which configured providers show with `openlimiter terminal show` and `hide`.
- The CLI acquires quotas itself, so a terminal without the desktop app gets fresh bars: Codex, Gemini CLI, Antigravity, Grok, Kimi and OpenRouter read the login their own tool stored, Claude reads what Claude Code reports, with a separate recorded choice for the poll when Claude Code is closed.
- `openlimiter login` signs a terminal into your account by device code (approve it at openlimiter.com/app/cli), `openlimiter logout` and `openlimiter whoami` end and report that session, `openlimiter sync` uploads its bars, and `openlimiter refresh` acquires fresh readings and syncs them in the same pass when a session is signed in. The CLI ships pointed at the hub with its own publishable key already built in, overridable by `OPENLIMITER_SUPABASE_URL` and `OPENLIMITER_SUPABASE_ANON_KEY`, with `OPENLIMITER_SUPABASE_ANON_KEY=off` switching the hub off entirely for a build that should never reach it.
- Meter from the cloud (Pro): store an API spend key once, encrypted on the server, and the hub and the phone show spend with no device running; connect OpenRouter from the hub with its own sign in.
- Desktop: first run is account, connect, bars; Codex signs in through its device code flow inside the window; every window a provider exposes is drawn, model scoped ones included, with a pace tick on each bar.

### Changed

- Every request to a provider now carries the OpenLimiter identity. The desktop no longer presents itself as the Antigravity CLI or as the Grok client; Antigravity's quota is read from the running Antigravity CLI on this machine, and when none runs the row says so instead of pretending.
- The web hub loads only the strings a route needs and polls on a cadence tied to how fresh the newest reading is.

### Removed

- `openlimiter serve`, the CLI's own local web server, and the LAN QR view it drew a phone pairing code onto. The hub now pairs a phone directly and syncs bars from any signed in device, so a terminal never needs to open a port of its own on the local network.

### Fixed

- Sync never worked end to end: the desktop sent an old envelope the server refused, and the hub read a table that no longer existed. Both sides now share one fixture and one contract, with a per device sequence cursor and stable device ids.
- A phone closed for a day could never renew its pairing.
- A trial could start implicitly from two places; it now starts only from the wizard, once, and a cancelled or refunded subscription never restarts it.
- A discounted checkout could reuse an older full price session; offers now carry their identity through the reservation and are redeemed in the same transaction as the entitlement.

## [1.2.2] (2026-09-06)

### Fixed

- Desktop sign in with GitHub or Google never returned to the window. The window sent an OAuth state of its own, the auth service forwarded that value to the provider unchanged and could not resolve it on the way back, so the browser landed on the website with "OAuth state not found or expired" while the window waited for a callback that never came. The service now mints and resolves its own state, and custody stays proven by the PKCE verifier, which never leaves the machine.
- The web dashboard at /app reloaded itself about once a second. Its service worker registration URL was built from a hash of the page scripts, which Next extends as it prefetches routes, so every load looked like a new worker and each controller change reloaded the page. The key is now one constant per deploy, with a guard that refuses a second reload within thirty seconds.
- Checkout no longer asks Stripe to calculate tax automatically, a setting Stripe does not offer for the seller's country, and the site no longer claims it does.
- The Pro pricing card lists five features with one footnote linking to the full conditions, and the hosted routing context claim is gone from the site until a release pins its verification key.

## [1.2.1] (2026-09-05)

The first public release of the 1.2 line. 1.2.0 was built as a draft and never published.

### Changed

- Sign in on the desktop and on the web is redrawn: official GitHub and Google marks, one centred composition, email as the quiet secondary path, an honest Not now because the free product needs no account, designed working, error and success states, and a plain sentence when a provider is not switched on yet.
- A control boundary token gives secondary buttons a legible edge in both themes; the paying page keeps its chrome quiet so nothing covers the sign in card at phone width.
- The workspace test suite passes on every CI runner, the updater manifest check accepts this repository's release asset host, and the npm publish steps read the registry credential from the repository configuration.

## [1.2.0] (2026-09-04)

The single public launch: every provider bar in one place, a free product that needs no account, and a Pro layer that can be paid for.

### Added

- Claude weekly bars now follow the usage screen allowlist, covering Fable, Opus, Sonnet and Haiku families plus the shared weekly pools. Unknown buckets are ignored, while extra usage remains available as its own reading.
- Phone access by QR: the desktop shows a pairing code, the phone claims it, the desktop approves, and the phone receives a read only device token that can be revoked from the device list.
- Pro checkout and billing management from the desktop and the web portal, with GitHub and Google sign in and a magic link fallback; the trial starts on the server at first sign in.
- API spend meters for OpenAI, Anthropic and xAI plus a Moonshot balance, free up to USD 100 per calendar month per source and capped with a hatched "100 plus" state above that without Pro; the real figure never leaks into a capped payload.
- Contract suites for Gemini CLI, Grok Build and Kimi, a connection lifecycle on every reader (detected, connected, stale with an instruction, error), and a live smoke harness that only runs on request and writes sanitized evidence.
- A macOS universal build in the release workflow, unsigned, with the documented open anyway steps.

- A privacy policy at `/privacy`, in all five published languages, written from the real data map rather than from a template: what local mode collects, which fields sync carries, every retention window, the processors involved, and the deletion path.
- Subscription terms: billing through Stripe with automatic tax, cancellation at period end through the Stripe Customer Portal, a full refund on request within 14 days of any charge, and one fixed 72 hour grace after a first failed payment that retries never extend.
- The agent context documentation now lists every agent the hook installer knows, with the state a live fixture recorded on a real machine rather than the state a roadmap hoped for, plus the OpenCode kill switch and the reason Grok Build cannot be injected into.
- A public macOS download, unsigned, with the exact first run steps: open it once, then System Settings, Privacy and Security, Open Anyway.

### Changed

- First run shows the detected providers and real bars first; the account is optional and offered afterwards for phone access, sync and Pro, and sync is on once signed in.
- Every notification is Pro: desktop toasts, email and phone push at 60, 80, 90 percent and on reset; a free machine never raises a toast and the bell says so.
- Free keeps one active account per provider; existing multi account setups are grandfathered; a second account without Pro is refused and stores nothing.
- Grok Build is named correctly everywhere and its requests carry the client version and mode headers only when the installed client's version is known.
- Kimi Code detection no longer accepts any executable called kimi.
- The OpenCode reader tolerates renamed headings and fails soft to a reconnect state instead of dropping every bar.
- Overspent amounts survive normalisation on both the desktop and the web path beside a capped percent.
- Node 24.13 or any newer 24.x release is accepted instead of one pinned patch version.
- Release workflows pass inputs through the environment, every action is pinned to a commit, dependabot has a seven day cooldown, and the dependency audit is clean.

- The documentation lists all nine connectors. Gemini CLI, Grok and Kimi join the table with the labels their parsers declare.
- The pricing page states the six Pro lines honestly, labels the API spend meters a beta, names the organisation admin or management key they need, says a project key will not work, and shows Moonshot as balance rather than spend.
- The free plan states its cap of one active account per provider, which Pro raises.
- The website counts page views without cookies through Vercel Web Analytics. The application still sends nothing, and the two claims are now stated separately instead of as one.
- Claims that no OpenLimiter server and no account exist are scoped to local mode, which is where they are true, now that a free account, sync and Pro exist.
- `llms.txt` rewritten for 1.2.0: nine connectors, the account, the six Pro features, checkout through Stripe, and the agent adapter states.
- The site promise is now that everything you can see is free, and that alerts, history, phone access, extra accounts and spend tracking above 100 US dollars a calendar month for each source are Pro. Pro is six features, four hosted and two local, rather than six hosted services.
- Sync is on from the moment you sign in, because moving your own percentages between your own devices is what signing in is for. Every public statement about the default now says so.
- Moonshot is described as a balance with three components in the provider's own currency, never as spend, a forecast or a budget alert.
- Hosted routing context is described as a signed envelope the release build verifies, which is the path that ships, rather than as the same advice on every device.
- The privacy page names seven services rather than four, adding GitHub and Google for sign in and the browser and operating system push services that deliver an alert, and the retention introduction names its local, backup and legal billing exceptions.

### Distribution

- Desktop builds for Windows, macOS and Linux. Windows and macOS are unsigned and each states its one time allow step.
- macOS ships as one unsigned universal disk image, `OpenLimiter_1.2.0_universal.dmg`, which runs on Apple silicon and on Intel. The site used to advertise a separate Apple silicon image and an Intel image, and neither has ever been attached to a release.
- macOS is excluded from the update manifest until signed and notarised builds exist, so until then a new version is a new download.

## [1.1.0] (2026-08-24)

### Added

The desktop now begins with a free OpenLimiter account sign in. Google, GitHub,
and email are available when their Supabase providers are configured. A cached
session keeps local meters usable while the backend is unreachable, and local
collection never waits for the network.

Free native desktop notifications cover the 60, 75, and 90 percent transitions.
The Home bell lists recent events. Reset notices stay off by default. The signed
release channel now has the official Tauri updater, including launch checks,
manual checks, an install banner, signed artifacts, and `latest.json`.

The public repository now includes an evidence led README, contribution rules,
and focused issue forms for bugs, provider requests, and features.

### Changed

Home and the tray show only providers the user configured. Each configured
provider renders every trusted window as a separate line. Subscription windows
use semantic percentage bars. API providers use spend against a known ceiling,
or a neutral spent and remaining credit line when the service exposes no cap.

Configuration contains providers only. Account details, sync, update checks,
about, and sign out live in the menu. Sync starts on after sign in, sends only
bounded usage display data, and has a clear off switch.

The canonical pre redesign lockup is frozen across 87 generated web, PWA,
desktop, installer, package, and tray outputs. Shared tokens now control spacing,
type, radius, color, motion, and bar styling across shipped surfaces.

### Pro status

Email, phone push, custom thresholds, quiet hours, and a daily digest are
implemented locally behind the existing entitlement boundary. Hosted activation
and end to end delivery proof remain required before checkout can open. Pro
themes, multiple subscription gating, heavy API usage features, and the history
and forecast view do not ship in this release.

### Distribution

Windows and Linux remain the supported desktop targets. They are unsigned.
macOS remains excluded. The planned Pro price now matches the executable Stripe
contract at 5 dollars per month or 50 dollars per year.

## [1.0.2] (2026-08-23)

### Added

The web dashboard can show bounded quota snapshots from the optional hosted sync
service after sign in. Web and desktop account surfaces now make sign in and
account creation explicit, while every local feature still works without an
account.

### Changed

Desktop and web now render one compact line per quota window under each provider
heading. Every line contains only its window name, continuous bar, percentage,
and reset time. The visible provider catalogue is limited to the eight sources
that have collectors.

Antigravity now reads the authenticated quota summary directly with the same
request contract used by the installed client. The site keeps the video hero,
uses restrained motion with a reduced motion fallback, and updates returning
web application clients when a new build is deployed.

The download page now selects the current operating system automatically and
keeps other platforms behind one quiet link. Pricing states that local use and
sync are free, and lists the planned Pro service boundaries without claiming
those features ship today.

### Distribution

This patch ships unsigned Windows and Linux desktop packages. Both packages are
installed and launch tested by the release workflow. macOS remains excluded.
The npm command line package remains unpublished.

## [1.0.1] (2026-08-21)

### Changed

Codex and Antigravity detection is proven against live authenticated accounts on
Windows. OpenCode now preserves its rolling, weekly, and monthly values instead
of collapsing them into one row. Claude emits optional Opus and Sonnet weekly
family windows when its usage response supplies them.

Gemini CLI now has a frozen official source fixture and the same fail closed
payload contract as the native collector. Grok and Kimi now reach the tray along
with every other supported provider.

### Distribution

This patch ships unsigned Windows and Linux desktop packages. macOS remains
absent until signing exists. The npm command line package remains unpublished.

## [1.0.0] (2026-08-20)

### Added

The desktop application now discovers Claude Code, Codex, Antigravity, Grok,
Kimi, Gemini CLI, OpenCode and OpenRouter from the tools and logins already
present on Windows, macOS and Linux. Every provider is shown as present,
installed but logged out, or absent. Separate local profiles stay separate
accounts, so two accounts no longer collapse into one.

Claude Code usage can now be read from the existing local OAuth login. It reports
the five hour session and seven day windows, caches provider responses, respects
rate limits, and tells the user to reopen Claude Code when that login is stale.
The Claude Code statusline remains available as a fallback.

The public site now states the hosted service price as 5 dollars per month or 50
dollars per year, with the first 30 days free. It also states the permanent
boundary clearly: the local meter and every local feature remain free and open
source. Payment buys only hosted threshold alerts, history and forecasts, and
agent routing.

The downloads page now lists Windows, macOS and Linux artifacts with direct
installation instructions. It explains the unsigned Windows and macOS warnings
before download and gives the exact safe recovery steps instead of hiding them.

The documentation now explains automatic discovery, multiple accounts, every
supported provider reading, the local privacy boundary and the recovery path for
an unknown reading.

### Changed

An unexpected provider response now becomes a visible unknown reading. It never
becomes zero and never keeps a plausible number from a contract the provider has
changed.

Codex keeps a quota percentage when the provider omits the reset time. OpenCode
remains explicitly unverified until a capture proves its current page layout.

### Distribution

The desktop release produces unsigned AppImage, deb and rpm packages for Linux,
plus unsigned NSIS and MSI installers for Windows. macOS and automatic updates
remain unavailable until signing is in place. The npm CLI package is not part
of this release.

## [0.4.0] (2026-08-11)

Connect and See. This release turns OpenLimiter from a technical ingestion tool
into what it was always trying to be: connect your AI tools, see your limits
instantly. Nothing you could do before has been removed; the technical surfaces
moved to an Advanced area where developers expect them.

### Changed

- **First launch opens Connections; a returning launch opens Home.** With
  nothing connected the app shows detected local tools first and the provider
  catalogue beneath, one truthful status and one obvious action per row, and no
  JSON, terminal command, or ingestion surface anywhere on that path. With
  connections present the app opens on Home, most constrained meter first, exact
  continuous bar, reset countdown, then the other windows that source actually
  reports, then freshness and provenance. The web dashboard follows the same
  shape. Paste, import, agent context and diagnostics live under Advanced.
- **The snapshot table grew a source column and sharper bars.** Every row now
  names how its numbers reached this machine, rows sort most constrained first,
  and on terminals that can draw them the table bar gains eighth block
  resolution so 91 and 97 no longer share a picture. NO_COLOR and plain
  terminals keep the exact ASCII rendering of before. Scripts should parse
  `openlimiter export`, not the table; the table is for people.
- **The docs read in the order a person arrives**: why, connections, providers
  first; configuration, cli, ingestion and agent context grouped as the
  advanced area. No page changed its address.
- The site and README stop describing the product this release replaced, in all
  five languages. Local mode keeps its zero telemetry sentence, scoped
  honestly; a live connection is described as talking only to that provider's
  own endpoint; and the announce bar now says plainly that Pro is a founding
  price, coming soon, instead of dressing that up as a discount.

### Added

- **One click Claude Code connect, under a strict protocol.** The card first
  proves the CLI actually runs (an absolute path is resolved and executed
  before anything else), reads your settings without following symlinks, and
  refuses outright when a statusline or hook it did not write is present,
  offering the guided manual path instead. With your explicit consent it then
  writes exactly two entries, after a timestamped backup, atomically. Disconnect
  proves the file still matches what was installed and restores it byte for
  byte, or removes only its own entries and says so. Provider authentication
  files are never touched, in any flow, ever.
- **A seventeen provider catalogue with honest states.** Five providers are
  connectable today and say exactly how (Antigravity: Windows experimental,
  macOS and Linux manual; OpenCode: manual everywhere). Twelve more are
  Planned, and a planned row is structurally incapable of claiming Connected.
- **Trusted per reader refresh cadences.** Every connection carries its
  reader's own base cadence (OpenRouter and Codex five minutes, Antigravity ten,
  OpenCode manual refresh only, Claude event driven), the UI can never lower
  one, and a record without a cadence gets its reader's default rather than a
  runaway poll.
- The Codex connection reads the local Codex login, sends the account header
  the API actually requires, and stores only the access token in the operating
  system credential store, with the account identifier on the connection record
  where an identifier belongs.

### Fixed

- Three Windows defects that would have made one click connect fail on every
  Windows machine: the resolved CLI path arrived in a form cmd.exe cannot
  execute, the probe's quoting never survived the spawn, and the detection
  answer used a word the window did not accept.
- The Codex credential no longer exceeds what the Windows credential store can
  hold.
- The web app's file import button now works from the Advanced tab, not only
  from Connections.
- next 15.5.21 plus forced postcss and sharp patches close every advisory the
  dependency audit reported, and the audit now reports none.

### Changed

- The desktop application's OpenAI Codex tile draws the official OpenAI mark, matching the website, instead of an initials tile.

## [0.3.0] (2026-08-10)

### Fixed

- **The Claude connector could not parse a real Claude Code payload.** The previous release read a field named `utilization` and reset instants as ISO date strings. Anthropic's statusline documentation states `used_percentage` and reset instants as Unix epoch seconds, and no Claude Code release is known to have ever emitted the old shape; only this project's own fixture ever agreed with it. The parser now reads the documented shape. Each of the two windows, five hour and seven day, is independently optional, absent entirely for a free account or before the first API response of a session, and a window with an implausible reset for its own length is dropped on its own rather than trusted, leaving the other window to still count.

### Changed

- Every meter bar, on the web dashboard and the desktop application alike, is now continuous rather than stepped. The previous bar drew ten blocks with a half step every five percent, which rendered a 91 and a 97 identically; the bar now draws the exact reading, decimals included, as its own width.
- Sample data moved behind Settings, then Demo mode, and became its own isolated store rather than a flag on the real one. Entering demo mode cannot merge with or overwrite a real reading, and leaving it cannot touch what was real either. A persistent watermark marks every synthetic surface while demo mode is on, and pasting a document is refused outright while it is active rather than silently mixed in.
- `openlimiter serve` now carries its token in the URL fragment rather than the query string, moves it into the tab's own session storage and cleans the address bar on first load, and sends it as an `Authorization: Bearer` header on every refetch after that. An address printed by the previous release, with the token as a query parameter, still answers for this one release. The startup banner now says plainly that anyone who can see the screen, or a photograph of it, can read the quota for as long as the command keeps running, and that the port must never be forwarded or opened on a firewall.

### Added

- **The desktop application gains a Connections tab.** A live OpenRouter connection can be connected, tested, refreshed and disconnected from the application itself, and the key lives in the operating system's credential store under a masked label, never in a file. Every endpoint the connection can call is named in a closed allowlist, and a Claude card explains the statusline wiring with a copy block and a verify step. When the Rust backend is absent, the tab says so honestly instead of pretending.
- The connection subsystem underneath that tab, written in Rust: `connections.json` owned and fully validated by the Rust side behind a document version gate, cache writes holding the lock from begin through commit, and a sixty second refresh metronome whose policy stays entirely in TypeScript. Seventy two tests cover it, plus fifteen regression tests from the security review.
- A connection state vocabulary and the source chips built on it. `packages/core/src/connection-state.ts` names thirteen connection states with one honest sentence each, so a connection's state is a value the whole product agrees on rather than a sentence each surface invents. The dashboard now shows a source chip on every provider drawn from it: Local CLI for Claude's statusline data, Import only for OpenRouter, Codex, Antigravity and OpenCode, Manual for manual entries.
- A scheduling module, `packages/core/src/schedule.ts`: exponential backoff with jitter for when a connection may next ask its provider a question, honouring a provider's own `Retry-After` as a floor under our own backoff, never a reduction of it.
- `provider_specs/`, a YAML capability registry, one file per provider and product, naming what its payload can state, where each meter and its reset are read from, and when its documentation was last checked against it. `scripts/validate-provider-specs.mjs` validates every entry with a small YAML reader of its own and is wired into `pnpm test`, so a malformed or disagreeing spec fails the build rather than shipping.
- `accountId` and `provenance` fields on the snapshot schema, for a future reading that names its own account and states how it was observed. Both are added unpopulated: no connector sets either field yet, so their absence today means exactly what it always meant, one unnamed account, provenance unknown.

## [0.2.0] (2026-08-10)

### Changed

- **Breaking, statusline format.** `openlimiter statusline` now renders one compact cell per provider, `NAME bar percent`, with a five block bar, led by the overall reason code and the routing recommendation. The previous release printed one plain line of names and percentages with no bars. Anything parsing that line should either read the new shape or set `openlimiter config set statusline.bars false`, which returns the 0.1.0 line byte for byte and is covered by a test that pins the exact string.
- Subscription providers now come first in the statusline and credit or API providers last, so a window that refills on a clock is never read next to a balance that does not. Within a provider the meters order session, daily, weekly, monthly, credits, and the statusline shows the meter closest to its cap. The full set stays in `openlimiter snapshot`.
- A line wider than its budget stacks onto a second row instead of being truncated. Rows break between cells, never inside one. Past two rows the worst providers that fit are kept and the last row ends with a `+N more` cell.
- Every meter bar, in the snapshot table and in the statusline alike, is now drawn on a four band colour scale instead of three: green below 60, yellow from 60, orange from 80, red from 90. Orange opens at the reading the engine already calls `NEAR_CAP`, so the colour a person sees and the point an agent stops routing to a provider are the same number, while red stays deliberately later. Orange uses the 256 colour palette where `TERM` or `COLORTERM` says there is one and falls back to the yellow of the band below where there is not, so a plain terminal loses the distinction rather than the reading. `NO_COLOR` and output that is not a terminal print the same plain bars as before.

### Added

- A statusline section in the state directory configuration file, written by `openlimiter init`: `order`, `meters`, `width`, `rows`, `bars`, and `color`. Re running init keeps whatever is configured there.
- `openlimiter config get statusline[.<key>]` and `openlimiter config set statusline.<key> <value>`. Statusline keys are the only thing this command mutates; every other key, and every value a key cannot use, exits 2 and names what was expected.
- `statusline.color always`, for a host that captures the command's output rather than handing it a terminal, which is where colour would otherwise never appear. `NO_COLOR` still beats it.
- `scripts/capture-cli.mjs`, which reseeds a scratch state directory from the synthetic fixtures and reprints every capture the documentation pastes in.

### Notes

- The Claude Code hook and the agent context block are untouched. The snapshot and demo table keeps its eight columns and its ten block bar; the only thing that changed there is the band colour those blocks are painted in.
- A statusline configuration this version cannot read falls back to the defaults key by key rather than refusing to draw. The statusline runs inside another tool and never breaks its host.
- The synthetic Codex demo fixture moved from 51 percent to 84, so the demo set now lands one meter in each of the four bands and `openlimiter demo` teaches the whole scale. Nothing else about the demo changed: the policy stops recommending a provider at 80, so Codex drops out of the running and the demo still advises PREFER ANTIGRAVITY. Every capture in the README and on the site was regenerated from that same run.

## [0.1.0] (2026-08-09)

### Added

- The strict snapshot core: bounded validation, an atomic cache, freshness, forecast, and the advice policy.
- Six read only bounded payload parsers, every one marked UNVERIFIED and covered by synthetic fixtures. Claude arrives through native statusline input. Manual arrives from a local document or explicit ingest. OpenRouter, Codex, Antigravity, and OpenCode currently arrive only through explicit ingest payloads.
- A CLI with nine commands: init, snapshot, statusline, hook, doctor, demo, export, ingest, and serve.
- Three offline ingestion paths: the Claude Code statusline payload on standard input, a manual JSON document on disk, and the generic ingest command.
- A Claude Code adapter: a compact statusline and a UserPromptSubmit hook that injects bounded budget state and routing advice.
- The full test suite runs in continuous integration on Windows and Linux for pull requests and pushes to `main`.
- The openlimiter.com site, with documentation.

### Security

- Bounded agent context: the Claude Code hook validates every value again and wraps injected state in an explicit untrusted data boundary. Nothing is injected while every provider is unknown.
- Fail closed unknown handling: missing, expired, malformed, or unrecognized input becomes unknown state. It never becomes zero or exhausted.
- Zero telemetry: no command sends usage, diagnostics, identifiers, prompts, or quota state anywhere.
- No provider file mutation: every connector is read only. OpenLimiter never rewrites, backs up, repairs, or migrates a provider authentication artifact.

### Notes

- The Codex, Antigravity, and OpenCode connectors describe unofficial interfaces that can change or disappear without notice. They currently accept data only through `openlimiter ingest --provider <id>`.
- The OpenRouter connector parses its documented API response, but no API client or local reader ships. It currently accepts data only through `openlimiter ingest --provider openrouter`.
- Desktop, mobile, and encrypted sync are planned, not built. See the roadmap: https://openlimiter.com/docs/roadmap
