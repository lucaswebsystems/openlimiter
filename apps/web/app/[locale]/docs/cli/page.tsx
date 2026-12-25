import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import type { ReactNode } from "react";
import { DocArticle } from "@/components/docs/doc-article";
import { Bullets, Callout, Code, CodeBlock, DocLink, P, Sub, Table } from "@/components/docs/prose";
import {
  capturedOn,
  configCapture,
  demoCapture,
  statuslineAllMetersCapture,
  statuslineCapture,
  statuslineNarrowCapture,
  statuslinePlainCapture,
} from "@/lib/cli-capture";
import { docMetadata } from "@/lib/metadata";
import { type LocaleParams, pageLocale } from "@/i18n/params";

export async function generateMetadata({ params }: LocaleParams): Promise<Metadata> {
  return docMetadata("/docs/cli", await pageLocale(params));
}

export default async function CliPage({ params }: LocaleParams) {
  const captured = capturedOn(await pageLocale(params));
  /* Sentences come from the catalog, keyed by the anchor they render under. The
     command names heading each block are the commands themselves, so they stay
     here beside their transcripts, their flags and their exit codes. */
  const t = await getTranslations("docs.pages.cli.sections");
  const code = (chunks: ReactNode) => <Code>{chunks}</Code>;

  return (
    <DocArticle
      id="cli"
      sections={[
        {
          id: "overview",
          title: t("overview.title"),
          body: (
            <>
              <CodeBlock
                label="openlimiter help"
                code={`openlimiter
openlimiter --version | -v | version
openlimiter setup
openlimiter login [--open]
openlimiter logout
openlimiter whoami
openlimiter sync [on|off]
openlimiter init
openlimiter snapshot [--refresh]
openlimiter statusline [--host claude|antigravity|grok|codex|shell]
openlimiter terminal [--yes] [--host <id>] [--wrap]
openlimiter terminal status
openlimiter terminal install <host> [--wrap]
openlimiter terminal uninstall <host|all>
openlimiter terminal show <segment|provider|window ...>
openlimiter terminal hide <segment|provider|window ...>
openlimiter refresh
openlimiter hook [--dry-run]
openlimiter hooks install <agent>
openlimiter hooks uninstall <agent>
openlimiter hooks status <agent>
openlimiter hooks repair <agent>
openlimiter status --agent-context
openlimiter ingest [--provider <id>] [--payload <json>]
openlimiter config get statusline[.<key>]
openlimiter config set statusline.<key> <value>
openlimiter config get providers[.<key>]
openlimiter config set providers.<key> <value>
openlimiter doctor
openlimiter demo
openlimiter export

statusline keys: order, meters, width, rows, bars, color, style, captions, show, hosts.
providers keys: claude.poll.
terminal hosts: claude, antigravity, grok, codex, shell.
statusline and ingest read JSON from standard input when it is piped in.
openlimiter and openlimiter setup find your tools and show your bars first.
Choose status lines by number, press Enter for the recommended lines or n for none.
The shell prompt is optional. Sign in last to sync your bars for free.
login opens the device code sign in; sync uploads one round to the hub when
signed in with sync on. Refresh also syncs unless you run openlimiter sync off.
refresh reads the logins your provider tools already stored on this machine
and asks each provider for its own usage, at most once every 15 minutes, or
about every 5 minutes for the Claude usage request once it is on. While the
desktop app is running it leaves every provider but Claude to it. statusline
starts it in the background when the cache is older than a minute, and so
does snapshot --refresh.
Exit codes: 0 success, 1 failure, 2 usage, 3 no bounded quota data.`}
              />
              <P>{t.rich("overview.install", { code })}</P>
            </>
          ),
        },
        {
          id: "commands",
          title: t("commands.title"),
          body: (
            <>
              <Sub id="setup">setup</Sub>
              <P>{t.rich("commands.setup.body", { code })}</P>

              <Sub id="login">login</Sub>
              <P>{t.rich("commands.login.body", { code })}</P>

              <Sub id="logout">logout</Sub>
              <P>{t("commands.logout.body")}</P>

              <Sub id="whoami">whoami</Sub>
              <P>{t("commands.whoami.body")}</P>

              <Sub id="sync">sync</Sub>
              <P>{t.rich("commands.sync.body", { code })}</P>

              <Sub id="init">init</Sub>
              <P>{t("commands.init.body")}</P>
              <CodeBlock code={`openlimiter init
Configuration saved. Detected: none`} />

              <Sub id="snapshot">snapshot</Sub>
              <P>{t.rich("commands.snapshot.intro", { code })}</P>
              <P>{t.rich("commands.snapshot.columns", { code })}</P>
              <CodeBlock
                label={t("commands.snapshot.syntheticLabel")}
                code={`openlimiter snapshot
PROVIDER   METER           BAR        USAGE        AMOUNT STATE RESET                    IN    SOURCE
CODEX      Weekly          ########.. 84.00PERCENT NONE   fresh 2026-12-30T23:39:01.000Z 6d2h  [import only]
CLAUDE     Current session ######.... 62.00PERCENT NONE   fresh 2026-12-25T00:44:21.000Z 3h11m [local cli]
OPENROUTER Account balance NONE       NONE         $12.40 fresh NONE                     NONE  [import only]`}
              />
              <P>{t("commands.snapshot.failures")}</P>

              <Sub id="statusline">statusline</Sub>
              <P>{t("commands.statusline.intro")}</P>
              <P>
                {t.rich("commands.statusline.cells", {
                  code,
                  docs: (chunks) => <DocLink href="/docs/agent-context">{chunks}</DocLink>,
                })}
              </P>
              {/* The capture date is a real value from lib/cli-capture.ts, so the
                  caption takes it as an argument rather than spelling it out. */}
              <CodeBlock
                label={t("commands.capturedFixturesLabel", { date: captured })}
                code={`${statuslineCapture.command}\n${statuslineCapture.output}`}
              />
              <P>{t.rich("commands.statusline.order", { code })}</P>
              <CodeBlock
                label={t("commands.capturedFixturesLabel", { date: captured })}
                code={`${statuslineAllMetersCapture.command}\n${statuslineAllMetersCapture.output}`}
              />
              <P>{t("commands.statusline.stacking")}</P>
              <CodeBlock
                label={t("commands.capturedFixturesLabel", { date: captured })}
                code={`${statuslineNarrowCapture.command}\n${statuslineNarrowCapture.output}`}
              />
              <Callout tone="key" title={t("commands.statusline.calloutTitle")}>
                {t.rich("commands.statusline.calloutBody", { code })}
              </Callout>
              <CodeBlock
                label={t("commands.capturedFixturesLabel", { date: captured })}
                code={`${statuslinePlainCapture.command}\n${statuslinePlainCapture.output}`}
              />

              <Sub id="terminal">terminal</Sub>
              <P>{t.rich("commands.terminal.body", { code, docs: (chunks) => <DocLink href="/docs/agent-context">{chunks}</DocLink> })}</P>

              <Sub id="refresh">refresh</Sub>
              <P>{t.rich("commands.refresh.body", { code })}</P>

              <Sub id="config">config</Sub>
              <P>
                {t.rich("commands.config.body", {
                  docs: (chunks) => <DocLink href="/docs/configuration">{chunks}</DocLink>,
                })}
              </P>
              <P>{t.rich("commands.claudePoll", { code })}</P>
              <CodeBlock
                label={t("commands.capturedLabel", { date: captured })}
                code={`${configCapture.command}\n${configCapture.output}`}
              />
              <CodeBlock
                code={`openlimiter config set statusline.width 200
statusline.width=200

openlimiter config set statusline.rows 3
openlimiter config: statusline.rows must be 1 or 2.

openlimiter config set providers.claude.poll true
providers.claude.poll=true

openlimiter config set providers.claude.poll false
providers.claude.poll=false`}
              />

              <Sub id="hook">hook</Sub>
              <P>
                {t.rich("commands.hook.body", {
                  docs: (chunks) => <DocLink href="/docs/agent-context">{chunks}</DocLink>,
                })}
              </P>

              <Sub id="hooks">hooks</Sub>
              <P>
                {t.rich("commands.hooks.body", {
                  docs: (chunks) => <DocLink href="/docs/agent-context">{chunks}</DocLink>,
                })}
              </P>

              <Sub id="status">status</Sub>
              <P>{t("commands.status.body")}</P>
              <CodeBlock code={`openlimiter status --agent-context`} />

              <Sub id="ingest">ingest</Sub>
              <P>{t.rich("commands.ingest.body", { code })}</P>
              <CodeBlock
                code={`openlimiter ingest --payload '{"meters":[{"name":"AGENT_BUDGET","used_percent":12.5,"reset_at":"2030-01-01T00:00:00.000Z"}]}'
Ingested 1 bounded meters. Cached meters: 3.`}
              />

              <Sub id="doctor">doctor</Sub>
              <P>{t.rich("commands.doctor.body", { code })}</P>

              <Sub id="demo">demo</Sub>
              <P>{t("commands.demo.body")}</P>
              <CodeBlock
                label={t("commands.capturedFixturesLabel", { date: captured })}
                code={`${demoCapture.command}\n${demoCapture.output}`}
              />

              <Sub id="export">export</Sub>
              <P>{t("commands.export.body")}</P>
            </>
          ),
        },
        {
          id: "exit-codes",
          title: t("exit-codes.title"),
          body: (
            <>
              <Table
                caption={t("exit-codes.caption")}
                columns={[
                  { key: "code", header: t("exit-codes.columns.code") },
                  { key: "meaning", header: t("exit-codes.columns.meaning") },
                ]}
                /* The codes are the numbers themselves, so only the meaning of
                   each one is a sentence. Named rather than numbered, because a
                   key that reads as an array index invites keying by position. */
                rows={[
                  { code: <Code>0</Code>, meaning: t("exit-codes.rows.success") },
                  { code: <Code>1</Code>, meaning: t("exit-codes.rows.failure") },
                  { code: <Code>2</Code>, meaning: t("exit-codes.rows.usage") },
                  { code: <Code>3</Code>, meaning: t("exit-codes.rows.noData") },
                ]}
              />
              <Callout tone="key" title={t("exit-codes.calloutTitle")}>
                {t("exit-codes.calloutBody")}
              </Callout>
            </>
          ),
        },
        {
          id: "notes",
          title: t("notes.title"),
          body: (
            <Bullets
              items={[
                t("notes.bullets.stdin"),
                t("notes.bullets.truncated"),
                t.rich("notes.bullets.flags", { code }),
                t("notes.bullets.noNetwork"),
              ]}
            />
          ),
        },
      ]}
    />
  );
}
