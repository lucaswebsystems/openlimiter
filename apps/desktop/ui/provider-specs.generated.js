/*
 * Generated from provider_specs by scripts/validate-provider-specs.mjs.
 * Do not edit by hand.
 * Regenerate with: node scripts/validate-provider-specs.mjs --emit
 *
 * The desktop window renders honesty labels from here and from nowhere
 * else. Hard coding one in index.html or app.js is how a surface ends up
 * softening a word the registry froze.
 */
export const PROVIDER_SPECS = {
  "schema": 2,
  "note": "Generated from provider_specs/**/*.yaml by scripts/validate-provider-specs.mjs. Do not edit by hand. Regenerate with: node scripts/validate-provider-specs.mjs --emit",
  "providers": [
    {
      "id": "amp/amp",
      "pollSeconds": 300,
      "providerId": "amp",
      "productId": "amp",
      "displayName": "Amp",
      "headlineMeter": "free",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Reads the API key the Amp CLI saved, read only. Only ampcode.com receives it, in a constant request. Honest OpenLimiter identity, no header taken from a file.",
      "maturity": "experimental",
      "directory": {
        "order": 15,
        "rowId": "amp/amp",
        "label": "Amp",
        "connectorId": "amp",
        "access": "automatic"
      },
      "docsUrl": null,
      "reviewedAt": "2026-11-04",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "amp_balance",
            "endpointId": "amp_balance",
            "credentialKind": "amp_api_key",
            "evidenceFixture": "amp.provisional.balance",
            "evidenceStatus": "pending_capture",
            "lastVerifiedAt": null
          }
        ]
      },
      "honesty": {
        "connectorId": "amp",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "free",
          "label": "Amp Free",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 86400
          },
          "optional": true,
          "meterCode": "FREE"
        },
        {
          "id": "balance",
          "label": "Credits",
          "kind": "credits",
          "unit": "currency",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "credit_balance"
          },
          "optional": true,
          "meterCode": "BALANCE"
        }
      ]
    },
    {
      "id": "anthropic/api",
      "providerId": "anthropic",
      "productId": "api",
      "displayName": "Anthropic API",
      "headlineMeter": "cost",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop"
      ],
      "acquisitionMethod": "remote_http_official",
      "d5Review": "Native desktop cost reader exists; shared connector absent and live verification pending.",
      "maturity": "experimental",
      "directory": null,
      "docsUrl": "https://docs.anthropic.com/en/api/admin-api/cost-report",
      "reviewedAt": "2026-09-28",
      "sourceStatus": "official",
      "support": {
        "parser": "absent",
        "reader": "absent",
        "auth": "absent",
        "verification": "experimental"
      },
      "collection": null,
      "honesty": null,
      "lastVerifiedAt": null,
      "readers": [
        "official_remote_api"
      ],
      "authModes": [
        "admin_api_key"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "cost",
          "label": "API cost",
          "kind": "api_spend",
          "unit": "currency",
          "scope": "organization",
          "sourceFormat": "json_path",
          "window": {
            "kind": "calendar_month"
          },
          "optional": true,
          "meterCode": "API_COST"
        }
      ]
    },
    {
      "id": "anthropic/claude-code",
      "providerId": "anthropic",
      "productId": "claude-code",
      "displayName": "Claude Code",
      "headlineMeter": "session_5h",
      "weeklyMeter": "weekly_7d",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop",
        "cli"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "statusline_payload",
      "d5Review": "Documented statusline fallback; native desktop OAuth uses a separate internal endpoint.",
      "maturity": "headline",
      "directory": {
        "order": 1,
        "rowId": "anthropic/claude-code",
        "label": "Claude Code",
        "connectorId": "claude",
        "access": "automatic"
      },
      "docsUrl": "https://code.claude.com/docs/en/statusline",
      "reviewedAt": "2026-08-10",
      "sourceStatus": "official",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "not_required",
        "verification": "unverified"
      },
      "collection": null,
      "honesty": {
        "connectorId": "claude",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "native-statusline-payload",
        "automationRisk": "low",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "statusline_payload"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "session_5h",
          "label": "Current session",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 18000
          },
          "optional": true,
          "meterCode": "FIVE_HOUR"
        },
        {
          "id": "weekly_7d",
          "label": "Weekly, all models",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 604800
          },
          "optional": true,
          "meterCode": "SEVEN_DAY"
        }
      ]
    },
    {
      "id": "charm/crush",
      "pollSeconds": 300,
      "providerId": "charm",
      "productId": "crush",
      "displayName": "Crush",
      "headlineMeter": "balance",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Reads the Hyper sign in Crush saved, read only and never refreshed. Only hyper.charm.land receives the token. Honest OpenLimiter identity, no header taken from a file.",
      "maturity": "experimental",
      "directory": {
        "order": 18,
        "rowId": "charm/crush",
        "label": "Crush",
        "connectorId": "crush",
        "access": "automatic"
      },
      "docsUrl": "https://github.com/charmbracelet/crush/blob/main/internal/agent/hyper/provider.go",
      "reviewedAt": "2026-11-04",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "crush_credits",
            "endpointId": "crush_credits",
            "credentialKind": "crush_session",
            "evidenceFixture": "crush.official_source.credits",
            "evidenceStatus": "pending_capture",
            "lastVerifiedAt": null
          }
        ]
      },
      "honesty": {
        "connectorId": "crush",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "balance",
          "label": "Balance",
          "kind": "credits",
          "unit": "credits_or_currency",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "credit_balance"
          },
          "optional": false,
          "meterCode": "BALANCE"
        }
      ]
    },
    {
      "id": "cline/clinepass",
      "pollSeconds": 300,
      "providerId": "cline",
      "productId": "clinepass",
      "displayName": "Cline",
      "headlineMeter": "five_hour",
      "weeklyMeter": "weekly",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Reads the sign in Cline saved, read only and never refreshed. Only the Cline API receives the token. Honest OpenLimiter identity, no Cline client headers.",
      "maturity": "experimental",
      "directory": {
        "order": 12,
        "rowId": "cline/clinepass",
        "label": "Cline",
        "connectorId": "cline",
        "access": "automatic"
      },
      "docsUrl": "https://github.com/steipete/CodexBar/blob/main/Sources/CodexBarCore/Resources/Plugins/clinepass.ts",
      "reviewedAt": "2026-11-04",
      "sourceStatus": "community",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "cline_usage",
            "endpointId": "cline_usage",
            "credentialKind": "cline_session",
            "evidenceFixture": "cline.provisional.usage_limits",
            "evidenceStatus": "pending_capture",
            "lastVerifiedAt": null
          }
        ]
      },
      "honesty": {
        "connectorId": "cline",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "five_hour",
          "label": "5 hour limit",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 18000
          },
          "optional": true,
          "meterCode": "FIVE_HOUR"
        },
        {
          "id": "weekly",
          "label": "Weekly limit",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 604800
          },
          "optional": true,
          "meterCode": "SEVEN_DAY"
        },
        {
          "id": "monthly",
          "label": "Monthly limit",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 2592000
          },
          "optional": true,
          "meterCode": "MONTHLY"
        }
      ]
    },
    {
      "id": "codebuff/codebuff",
      "pollSeconds": 300,
      "providerId": "codebuff",
      "productId": "codebuff",
      "displayName": "Codebuff",
      "headlineMeter": "weekly",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Reads the sign in the Codebuff CLI saved, read only. Only codebuff.com receives the token, in the Authorization header of two constant requests. Honest OpenLimiter identity, nothing taken from the file but the token.",
      "maturity": "experimental",
      "directory": {
        "order": 16,
        "rowId": "codebuff/codebuff",
        "label": "Codebuff",
        "connectorId": "codebuff",
        "access": "automatic"
      },
      "docsUrl": "https://github.com/CodebuffAI/codebuff/blob/main/cli/src/hooks/use-usage-query.ts",
      "reviewedAt": "2026-11-04",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "codebuff_usage",
            "endpointId": "codebuff_usage",
            "credentialKind": "codebuff_session",
            "evidenceFixture": "codebuff.official_source.usage",
            "evidenceStatus": "pending_capture",
            "lastVerifiedAt": null
          }
        ]
      },
      "honesty": {
        "connectorId": "codebuff",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "weekly",
          "label": "Weekly limit",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 604800
          },
          "optional": true,
          "meterCode": "SEVEN_DAY"
        },
        {
          "id": "balance",
          "label": "Credits left",
          "kind": "credits",
          "unit": "credits",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "credit_balance"
          },
          "optional": false,
          "meterCode": "BALANCE"
        }
      ]
    },
    {
      "id": "commandcode/command-code",
      "pollSeconds": 300,
      "providerId": "commandcode",
      "productId": "command-code",
      "displayName": "Command Code",
      "headlineMeter": "five_hour",
      "weeklyMeter": "weekly",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Reads the API key Command Code saved, read only. Only the Command Code API receives it. Honest OpenLimiter identity.",
      "maturity": "experimental",
      "directory": {
        "order": 11,
        "rowId": "commandcode/command-code",
        "label": "Command Code",
        "connectorId": "commandcode",
        "access": "automatic"
      },
      "docsUrl": "https://unpkg.com/command-code@1.88.2/dist/cli.mjs",
      "reviewedAt": "2026-11-04",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "commandcode_credits",
            "endpointId": "commandcode_credits",
            "credentialKind": "commandcode_api_key",
            "evidenceFixture": "commandcode.provisional.credits",
            "evidenceStatus": "pending_capture",
            "lastVerifiedAt": null
          }
        ]
      },
      "honesty": {
        "connectorId": "commandcode",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "five_hour",
          "label": "5 hour limit",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 18000
          },
          "optional": true,
          "meterCode": "FIVE_HOUR"
        },
        {
          "id": "weekly",
          "label": "Weekly limit",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 604800
          },
          "optional": true,
          "meterCode": "SEVEN_DAY"
        },
        {
          "id": "balance",
          "label": "Credits left",
          "kind": "credits",
          "unit": "currency",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "credit_balance"
          },
          "optional": false,
          "meterCode": "BALANCE"
        }
      ]
    },
    {
      "id": "cursor/editor",
      "providerId": "cursor",
      "productId": "editor",
      "displayName": "Cursor",
      "headlineMeter": "auto",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop",
        "cli"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Reads the existing local session in place without changing it. Only Cursor receives the cookie pair. Honest OpenLimiter identity, no refresh or impersonation.",
      "maturity": "experimental",
      "directory": {
        "order": 9,
        "rowId": "cursor/editor",
        "label": "Cursor",
        "connectorId": "cursor",
        "access": "automatic"
      },
      "docsUrl": "https://cursor.com/api/usage-summary",
      "reviewedAt": "2026-09-28",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "experimental"
      },
      "collection": {
        "readers": [
          {
            "readerId": "cursor_usage",
            "endpointId": "cursor_usage",
            "credentialKind": "cursor_session",
            "evidenceFixture": "cursor.synthetic.normal",
            "evidenceStatus": "pending_capture",
            "lastVerifiedAt": null
          }
        ]
      },
      "honesty": {
        "connectorId": "cursor",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "VERIFIED_FIXTURES"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "auto",
          "label": "Auto usage",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "billing_period"
          },
          "optional": true,
          "meterCode": "AUTO"
        },
        {
          "id": "api",
          "label": "API usage",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "billing_period"
          },
          "optional": true,
          "meterCode": "API"
        },
        {
          "id": "included",
          "label": "Included usage",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "billing_period"
          },
          "optional": true,
          "meterCode": "INCLUDED"
        }
      ]
    },
    {
      "id": "deepseek/api",
      "providerId": "deepseek",
      "productId": "api",
      "displayName": "DeepSeek",
      "headlineMeter": "balance",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [],
      "displaySurfaces": [],
      "acquisitionMethod": "remote_http_official",
      "d5Review": "Recipe only; no shipped reader.",
      "maturity": "planned",
      "directory": null,
      "docsUrl": "https://api-docs.deepseek.com/api/get-user-balance/",
      "reviewedAt": "2026-08-10",
      "sourceStatus": "official",
      "support": {
        "parser": "absent",
        "reader": "absent",
        "auth": "absent",
        "verification": "unverified"
      },
      "collection": null,
      "honesty": null,
      "lastVerifiedAt": null,
      "readers": [
        "official_remote_api"
      ],
      "authModes": [
        "api_key"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "balance",
          "label": "Account balance",
          "kind": "credits",
          "unit": "currency",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "credit_balance"
          },
          "optional": false,
          "meterCode": "BALANCE"
        }
      ]
    },
    {
      "id": "github/copilot",
      "pollSeconds": 300,
      "providerId": "github",
      "productId": "copilot",
      "displayName": "GitHub Copilot",
      "headlineMeter": "premium",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Reads the sign in the Copilot editor login saved, read only and never refreshed. Only api.github.com receives the token, for the github.com Copilot app alone. Honest OpenLimiter identity, no editor header.",
      "maturity": "experimental",
      "directory": {
        "order": 14,
        "rowId": "github/copilot",
        "label": "GitHub Copilot",
        "connectorId": "copilot",
        "access": "automatic"
      },
      "docsUrl": null,
      "reviewedAt": "2026-11-04",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "copilot_user",
            "endpointId": "copilot_user",
            "credentialKind": "copilot_session",
            "evidenceFixture": "copilot.provisional.user",
            "evidenceStatus": "pending_capture",
            "lastVerifiedAt": null
          }
        ]
      },
      "honesty": {
        "connectorId": "copilot",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "premium",
          "label": "Premium requests",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "calendar_month"
          },
          "optional": true,
          "meterCode": "PREMIUM"
        },
        {
          "id": "chat",
          "label": "Chat",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "calendar_month"
          },
          "optional": true,
          "meterCode": "CHAT"
        }
      ]
    },
    {
      "id": "google/antigravity",
      "providerId": "google",
      "productId": "antigravity",
      "displayName": "Antigravity",
      "headlineMeter": "session_5h",
      "weeklyMeter": "weekly_7d",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop",
        "cli"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "statusline_payload",
      "d5Review": "Documented status line payload with no credential access or network request.",
      "maturity": "headline",
      "directory": {
        "order": 3,
        "rowId": "google/antigravity",
        "label": "Antigravity",
        "connectorId": "antigravity",
        "access": "automatic"
      },
      "docsUrl": "https://antigravity.google/docs/cli/statusline/",
      "reviewedAt": "2026-10-02",
      "sourceStatus": "official",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "not_required",
        "verification": "unverified"
      },
      "collection": null,
      "honesty": {
        "connectorId": "antigravity",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "native-statusline-payload",
        "automationRisk": "low",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": "2026-10-02",
      "readers": [
        "statusline_payload"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "session_5h",
          "label": "5 hour quota",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 18000
          },
          "optional": true,
          "meterCode": "FIVE_HOUR"
        },
        {
          "id": "weekly_7d",
          "label": "Weekly quota",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 604800
          },
          "optional": true,
          "meterCode": "SEVEN_DAY"
        },
        {
          "id": "third_party_session",
          "label": "Third party 5 hour quota",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 18000
          },
          "optional": true,
          "meterCode": "THIRD_PARTY_SESSION"
        },
        {
          "id": "third_party_weekly",
          "label": "Third party weekly quota",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 604800
          },
          "optional": true,
          "meterCode": "THIRD_PARTY_WEEKLY"
        }
      ]
    },
    {
      "id": "google/gemini-cli",
      "providerId": "google",
      "productId": "gemini-cli",
      "displayName": "Gemini CLI",
      "headlineMeter": "gemini_3_1_pro_preview",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop",
        "cli"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Internal provider interface; high automation risk and capture pending.",
      "maturity": "headline",
      "directory": {
        "order": 2,
        "rowId": "google/gemini-cli",
        "label": "Gemini CLI",
        "connectorId": "gemini-cli",
        "access": "automatic"
      },
      "docsUrl": "https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/code_assist/server.ts",
      "reviewedAt": "2026-08-20",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "gemini_cli_quota",
            "endpointId": "gemini_cli_quota",
            "credentialKind": "gemini_cli_session",
            "evidenceFixture": "gemini-cli.official-source.quota",
            "evidenceStatus": "documented",
            "lastVerifiedAt": "2026-08-20"
          }
        ]
      },
      "honesty": {
        "connectorId": "gemini_cli",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "gemini_3_1_pro_preview",
          "label": "Gemini 3.1 Pro Preview",
          "kind": "model_quota",
          "unit": "percent_used",
          "scope": "model",
          "sourceFormat": "json_path",
          "window": {
            "kind": "provider_defined"
          },
          "optional": true,
          "meterCode": "GEMINI_3_1_PRO_PREVIEW"
        },
        {
          "id": "gemini_3_flash_preview",
          "label": "Gemini 3 Flash Preview",
          "kind": "model_quota",
          "unit": "percent_used",
          "scope": "model",
          "sourceFormat": "json_path",
          "window": {
            "kind": "provider_defined"
          },
          "optional": true,
          "meterCode": "GEMINI_3_FLASH_PREVIEW"
        }
      ]
    },
    {
      "id": "kilocode/kilo-code",
      "pollSeconds": 300,
      "providerId": "kilocode",
      "productId": "kilo-code",
      "displayName": "Kilo Code",
      "headlineMeter": "balance",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Reads the sign in Kilo saved, read only and never refreshed. Only the Kilo API receives the token. Honest OpenLimiter identity, no header taken from a file.",
      "maturity": "experimental",
      "directory": {
        "order": 13,
        "rowId": "kilocode/kilo-code",
        "label": "Kilo Code",
        "connectorId": "kilocode",
        "access": "automatic"
      },
      "docsUrl": "https://github.com/Kilo-Org/kilocode/blob/main/packages/kilo-gateway/src/api/profile.ts",
      "reviewedAt": "2026-11-04",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "kilocode_balance",
            "endpointId": "kilocode_balance",
            "credentialKind": "kilocode_session",
            "evidenceFixture": "kilocode.official_source.balance",
            "evidenceStatus": "pending_capture",
            "lastVerifiedAt": null
          }
        ]
      },
      "honesty": {
        "connectorId": "kilocode",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "balance",
          "label": "Balance",
          "kind": "credits",
          "unit": "currency",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "credit_balance"
          },
          "optional": false,
          "meterCode": "BALANCE"
        }
      ]
    },
    {
      "id": "kiro/kiro-cli",
      "pollSeconds": 300,
      "providerId": "kiro",
      "productId": "kiro-cli",
      "displayName": "Kiro",
      "headlineMeter": "monthly",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Reads the sign in the Kiro CLI saved, read only and never refreshed. Only the us-east-1 CodeWhisperer service receives the token, with one validated profile in the body. Honest OpenLimiter identity.",
      "maturity": "experimental",
      "directory": {
        "order": 17,
        "rowId": "kiro/kiro-cli",
        "label": "Kiro",
        "connectorId": "kiro",
        "access": "automatic"
      },
      "docsUrl": null,
      "reviewedAt": "2026-11-04",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "kiro_usage_limits",
            "endpointId": "kiro_usage_limits",
            "credentialKind": "kiro_session",
            "evidenceFixture": "kiro.provisional.usage_limits",
            "evidenceStatus": "pending_capture",
            "lastVerifiedAt": null
          }
        ]
      },
      "honesty": {
        "connectorId": "kiro",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "monthly",
          "label": "Monthly credits",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "billing_period"
          },
          "optional": false,
          "meterCode": "MONTHLY"
        }
      ]
    },
    {
      "id": "lmstudio/local",
      "providerId": "lmstudio",
      "productId": "local",
      "displayName": "LM Studio",
      "headlineMeter": null,
      "noQuotaConcept": true,
      "acquisitionSurfaces": [],
      "displaySurfaces": [],
      "acquisitionMethod": "local_command",
      "d5Review": "Recipe only; no shipped reader.",
      "maturity": "planned",
      "directory": null,
      "docsUrl": "https://lmstudio.ai/docs/developer/rest/endpoints",
      "reviewedAt": "2026-08-10",
      "sourceStatus": "official",
      "support": {
        "parser": "absent",
        "reader": "absent",
        "auth": "not_required",
        "verification": "unverified"
      },
      "collection": null,
      "honesty": null,
      "lastVerifiedAt": null,
      "readers": [
        "local_command"
      ],
      "authModes": [
        "none"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": []
    },
    {
      "id": "mistral/api",
      "providerId": "mistral",
      "productId": "api",
      "displayName": "Mistral AI",
      "headlineMeter": "usage_breakdown",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [],
      "displaySurfaces": [],
      "acquisitionMethod": "remote_http_official",
      "d5Review": "Recipe only; no shipped reader.",
      "maturity": "planned",
      "directory": null,
      "docsUrl": "https://docs.mistral.ai/api/endpoint/beta/admin/billing",
      "reviewedAt": "2026-08-10",
      "sourceStatus": "official",
      "support": {
        "parser": "absent",
        "reader": "absent",
        "auth": "absent",
        "verification": "unverified"
      },
      "collection": null,
      "honesty": null,
      "lastVerifiedAt": null,
      "readers": [
        "official_remote_api"
      ],
      "authModes": [
        "admin_api_key"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "usage_breakdown",
          "label": "Usage breakdown by category",
          "kind": "api_spend",
          "unit": "currency",
          "scope": "organization",
          "sourceFormat": "json_path",
          "window": {
            "kind": "calendar_month"
          },
          "optional": true,
          "meterCode": "USAGE_BREAKDOWN"
        }
      ]
    },
    {
      "id": "moonshot/api",
      "providerId": "moonshot",
      "productId": "api",
      "displayName": "Kimi (Moonshot AI)",
      "headlineMeter": "available_balance",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop"
      ],
      "acquisitionMethod": "remote_http_official",
      "d5Review": "Native desktop balance reader exists; shared connector absent and live verification pending.",
      "maturity": "experimental",
      "directory": null,
      "docsUrl": "https://platform.kimi.ai/docs/api/balance",
      "reviewedAt": "2026-08-10",
      "sourceStatus": "official",
      "support": {
        "parser": "absent",
        "reader": "absent",
        "auth": "absent",
        "verification": "unverified"
      },
      "collection": null,
      "honesty": null,
      "lastVerifiedAt": null,
      "readers": [
        "official_remote_api"
      ],
      "authModes": [
        "api_key"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "available_balance",
          "label": "Available balance",
          "kind": "credits",
          "unit": "currency",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "credit_balance"
          },
          "optional": false,
          "meterCode": "AVAILABLE_BALANCE"
        }
      ]
    },
    {
      "id": "moonshot/kimi-code",
      "providerId": "moonshot",
      "productId": "kimi-code",
      "displayName": "Kimi",
      "headlineMeter": "weekly",
      "weeklyMeter": "weekly",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop",
        "cli"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Internal provider interface; high automation risk and capture pending.",
      "maturity": "headline",
      "directory": {
        "order": 5,
        "rowId": "moonshot/api",
        "label": "Kimi",
        "connectorId": "kimi",
        "access": "automatic"
      },
      "docsUrl": "https://github.com/MoonshotAI/kimi-code/blob/main/packages/oauth/src/managed-usage.ts",
      "reviewedAt": "2026-08-19",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "kimi_usage",
            "endpointId": "kimi_usage",
            "credentialKind": "kimi_session",
            "evidenceFixture": "kimi.official_source.usages",
            "evidenceStatus": "documented",
            "lastVerifiedAt": "2026-08-19"
          }
        ]
      },
      "honesty": {
        "connectorId": "kimi",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "weekly",
          "label": "Weekly usage",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 604800
          },
          "optional": false,
          "meterCode": "WEEKLY"
        },
        {
          "id": "provider_window",
          "label": "Provider window",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "provider_defined"
          },
          "optional": true,
          "meterCode": "FIVE_HOUR"
        }
      ]
    },
    {
      "id": "nous/hermes",
      "pollSeconds": 300,
      "providerId": "nous",
      "productId": "hermes",
      "displayName": "Hermes",
      "headlineMeter": "monthly",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Reads the sign in Hermes saved, read only and never refreshed. Only the Nous Portal receives the token. Honest OpenLimiter identity.",
      "maturity": "experimental",
      "directory": {
        "order": 10,
        "rowId": "nous/hermes",
        "label": "Hermes",
        "connectorId": "hermes",
        "access": "automatic"
      },
      "docsUrl": "https://github.com/NousResearch/hermes-agent/blob/main/hermes_cli/nous_account.py",
      "reviewedAt": "2026-11-04",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "hermes_account",
            "endpointId": "hermes_account",
            "credentialKind": "hermes_session",
            "evidenceFixture": "hermes.official_source.account",
            "evidenceStatus": "pending_capture",
            "lastVerifiedAt": null
          }
        ]
      },
      "honesty": {
        "connectorId": "hermes",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "monthly",
          "label": "Monthly credits",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "billing_period"
          },
          "optional": true,
          "meterCode": "MONTHLY"
        },
        {
          "id": "balance",
          "label": "Purchased credits",
          "kind": "credits",
          "unit": "currency",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "credit_balance"
          },
          "optional": true,
          "meterCode": "BALANCE"
        }
      ]
    },
    {
      "id": "ollama/local",
      "providerId": "ollama",
      "productId": "local",
      "displayName": "Ollama",
      "headlineMeter": null,
      "noQuotaConcept": true,
      "acquisitionSurfaces": [],
      "displaySurfaces": [],
      "acquisitionMethod": "local_command",
      "d5Review": "Recipe only; no shipped reader.",
      "maturity": "planned",
      "directory": null,
      "docsUrl": "https://github.com/ollama/ollama/blob/main/docs/api.md",
      "reviewedAt": "2026-08-10",
      "sourceStatus": "official",
      "support": {
        "parser": "absent",
        "reader": "absent",
        "auth": "not_required",
        "verification": "unverified"
      },
      "collection": null,
      "honesty": null,
      "lastVerifiedAt": null,
      "readers": [
        "local_command"
      ],
      "authModes": [
        "none"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": []
    },
    {
      "id": "openai/api",
      "providerId": "openai",
      "productId": "api",
      "displayName": "OpenAI API",
      "headlineMeter": "cost",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop"
      ],
      "acquisitionMethod": "remote_http_official",
      "d5Review": "Native desktop cost reader exists; shared connector absent and live verification pending.",
      "maturity": "experimental",
      "directory": null,
      "docsUrl": "https://platform.openai.com/docs/api-reference/usage/costs",
      "reviewedAt": "2026-09-28",
      "sourceStatus": "official",
      "support": {
        "parser": "absent",
        "reader": "absent",
        "auth": "absent",
        "verification": "experimental"
      },
      "collection": null,
      "honesty": null,
      "lastVerifiedAt": null,
      "readers": [
        "official_remote_api"
      ],
      "authModes": [
        "admin_api_key"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "cost",
          "label": "API cost",
          "kind": "api_spend",
          "unit": "currency",
          "scope": "organization",
          "sourceFormat": "json_path",
          "window": {
            "kind": "calendar_month"
          },
          "optional": true,
          "meterCode": "API_COST"
        }
      ]
    },
    {
      "id": "openai/codex",
      "providerId": "openai",
      "productId": "codex",
      "displayName": "Codex",
      "headlineMeter": "primary",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop",
        "cli"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "local_command",
      "d5Review": "Documented local app server interface; low automation risk.",
      "maturity": "headline",
      "directory": {
        "order": 0,
        "rowId": "openai/codex",
        "label": "Codex",
        "connectorId": "codex",
        "access": "automatic"
      },
      "docsUrl": "https://learn.chatgpt.com/docs/app-server",
      "reviewedAt": "2026-10-01",
      "sourceStatus": "official",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "verified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "codex_usage",
            "endpointId": "codex_app_server",
            "credentialKind": "codex_session",
            "evidenceFixture": "codex.sanitized_live.usage",
            "evidenceStatus": "captured",
            "lastVerifiedAt": "2026-10-01"
          }
        ]
      },
      "honesty": {
        "connectorId": "codex",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "documented-api",
        "automationRisk": "low",
        "verification": "VERIFIED_FIXTURES"
      },
      "lastVerifiedAt": "2026-10-01",
      "readers": [
        "local_command"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "primary",
          "label": "Primary window",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "provider_defined"
          },
          "optional": false,
          "meterCode": "PRIMARY"
        }
      ]
    },
    {
      "id": "opencode/opencode",
      "providerId": "opencode",
      "productId": "opencode",
      "displayName": "OpenCode",
      "headlineMeter": "rolling",
      "weeklyMeter": "weekly",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Internal provider interface; high automation risk and capture pending.",
      "maturity": "headline",
      "directory": {
        "order": 6,
        "rowId": "opencode/opencode",
        "label": "OpenCode",
        "connectorId": "opencode",
        "access": "automatic"
      },
      "docsUrl": "packages/connectors/src/opencode.ts",
      "reviewedAt": "2026-11-03",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "opencode_usage",
            "endpointId": "opencode_usage",
            "credentialKind": "opencode_api_key",
            "evidenceFixture": "opencode.sanitized_live.usage",
            "evidenceStatus": "pending_capture",
            "lastVerifiedAt": null
          }
        ]
      },
      "honesty": {
        "connectorId": "opencode",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "rolling",
          "label": "Rolling usage",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 18000
          },
          "optional": false,
          "meterCode": "FIVE_HOUR"
        },
        {
          "id": "weekly",
          "label": "Weekly usage",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 604800
          },
          "optional": false,
          "meterCode": "SEVEN_DAY"
        },
        {
          "id": "monthly",
          "label": "Monthly usage",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "rolling",
            "durationSeconds": 2592000
          },
          "optional": true,
          "meterCode": "MONTHLY"
        }
      ]
    },
    {
      "id": "openlimiter/manual",
      "providerId": "openlimiter",
      "productId": "manual",
      "displayName": "Manual",
      "headlineMeter": "custom",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "manual",
      "d5Review": "User entered values; no automatic acquisition.",
      "maturity": "manual",
      "directory": null,
      "docsUrl": "packages/connectors/src/manual.ts",
      "reviewedAt": "2026-08-10",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "absent",
        "auth": "not_required",
        "verification": "unverified"
      },
      "collection": null,
      "honesty": {
        "connectorId": "manual",
        "credentialOrigin": "user-entered",
        "dataInterfaceStatus": "manual",
        "automationRisk": "low",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "manual"
      ],
      "authModes": [
        "none"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "custom",
          "label": "Manually entered meter",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "provider_defined"
          },
          "optional": true,
          "meterCode": null
        }
      ]
    },
    {
      "id": "openrouter/api",
      "providerId": "openrouter",
      "productId": "api",
      "displayName": "OpenRouter",
      "headlineMeter": "credits",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop",
        "cli"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_official",
      "d5Review": "Desktop key based billing reader; live account verification pending.",
      "maturity": "headline",
      "directory": {
        "order": 7,
        "rowId": "openrouter/api",
        "label": "OpenRouter",
        "connectorId": "openrouter",
        "access": "key"
      },
      "docsUrl": "https://openrouter.ai/docs/api-reference/get-credits",
      "reviewedAt": "2026-08-10",
      "sourceStatus": "official",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "openrouter_key",
            "endpointId": "openrouter_key",
            "credentialKind": "openrouter_inference_key",
            "evidenceFixture": "openrouter.documented.credits",
            "evidenceStatus": "documented",
            "lastVerifiedAt": "2026-08-10"
          },
          {
            "readerId": "openrouter_credits",
            "endpointId": "openrouter_credits",
            "credentialKind": "openrouter_management_key",
            "evidenceFixture": "openrouter.documented.credits",
            "evidenceStatus": "documented",
            "lastVerifiedAt": "2026-08-10"
          }
        ]
      },
      "honesty": {
        "connectorId": "openrouter",
        "credentialOrigin": "user-key",
        "dataInterfaceStatus": "documented-api",
        "automationRisk": "low",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "official_remote_api"
      ],
      "authModes": [
        "api_key"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "credits",
          "label": "Credits",
          "kind": "credits",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "credit_balance"
          },
          "optional": false,
          "meterCode": "CREDITS"
        }
      ]
    },
    {
      "id": "perplexity/api",
      "providerId": "perplexity",
      "productId": "api",
      "displayName": "Perplexity",
      "headlineMeter": "credits",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [],
      "displaySurfaces": [],
      "acquisitionMethod": "manual",
      "d5Review": "Recipe only; no shipped reader.",
      "maturity": "planned",
      "directory": null,
      "docsUrl": "https://docs.perplexity.ai/guides/api-organization",
      "reviewedAt": "2026-08-10",
      "sourceStatus": "official",
      "support": {
        "parser": "absent",
        "reader": "absent",
        "auth": "not_required",
        "verification": "unverified"
      },
      "collection": null,
      "honesty": null,
      "lastVerifiedAt": null,
      "readers": [
        "manual"
      ],
      "authModes": [
        "manual"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "credits",
          "label": "Credit balance",
          "kind": "credits",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "credit_balance"
          },
          "optional": true,
          "meterCode": "CREDITS"
        }
      ]
    },
    {
      "id": "together/api",
      "providerId": "together",
      "productId": "api",
      "displayName": "Together AI",
      "headlineMeter": "credits",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [],
      "displaySurfaces": [],
      "acquisitionMethod": "manual",
      "d5Review": "Recipe only; no shipped reader.",
      "maturity": "planned",
      "directory": null,
      "docsUrl": "https://docs.together.ai/docs/billing-credits",
      "reviewedAt": "2026-08-10",
      "sourceStatus": "official",
      "support": {
        "parser": "absent",
        "reader": "absent",
        "auth": "not_required",
        "verification": "unverified"
      },
      "collection": null,
      "honesty": null,
      "lastVerifiedAt": null,
      "readers": [
        "manual"
      ],
      "authModes": [
        "manual"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "credits",
          "label": "Credits",
          "kind": "credits",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "credit_balance"
          },
          "optional": true,
          "meterCode": "CREDITS"
        }
      ]
    },
    {
      "id": "windsurf/editor",
      "providerId": "windsurf",
      "productId": "editor",
      "displayName": "Devin Desktop (formerly Windsurf, Cognition)",
      "headlineMeter": "addon_credits",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [],
      "displaySurfaces": [],
      "acquisitionMethod": "remote_http_official",
      "d5Review": "Recipe only; no shipped reader.",
      "maturity": "planned",
      "directory": null,
      "docsUrl": "https://docs.devin.ai/windsurf/plugins/accounts/api-reference/get-team-credit-balance",
      "reviewedAt": "2026-08-10",
      "sourceStatus": "official",
      "support": {
        "parser": "absent",
        "reader": "absent",
        "auth": "absent",
        "verification": "unverified"
      },
      "collection": null,
      "honesty": null,
      "lastVerifiedAt": null,
      "readers": [
        "official_remote_api"
      ],
      "authModes": [
        "admin_api_key"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "addon_credits",
          "label": "Add on credits used this cycle",
          "kind": "credits",
          "unit": "percent_used",
          "scope": "organization",
          "sourceFormat": "json_path",
          "window": {
            "kind": "billing_period"
          },
          "optional": true,
          "meterCode": "ADDON_CREDITS"
        }
      ]
    },
    {
      "id": "xai/api",
      "providerId": "xai",
      "productId": "api",
      "displayName": "xAI",
      "headlineMeter": "prepaid_balance",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop"
      ],
      "displaySurfaces": [
        "desktop"
      ],
      "acquisitionMethod": "remote_http_official",
      "d5Review": "Native desktop billing reader exists; shared connector absent and live verification pending.",
      "maturity": "experimental",
      "directory": null,
      "docsUrl": "https://docs.x.ai/developers/rest-api-reference/management/billing",
      "reviewedAt": "2026-08-10",
      "sourceStatus": "official",
      "support": {
        "parser": "absent",
        "reader": "absent",
        "auth": "absent",
        "verification": "unverified"
      },
      "collection": null,
      "honesty": null,
      "lastVerifiedAt": null,
      "readers": [
        "official_remote_api"
      ],
      "authModes": [
        "management_key"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "prepaid_balance",
          "label": "Prepaid balance",
          "kind": "credits",
          "unit": "currency",
          "scope": "organization",
          "sourceFormat": "json_path",
          "window": {
            "kind": "credit_balance"
          },
          "optional": false,
          "meterCode": "PREPAID_BALANCE"
        }
      ]
    },
    {
      "id": "xai/grok-cli",
      "providerId": "xai",
      "productId": "grok-cli",
      "displayName": "Grok",
      "headlineMeter": "current_period",
      "noQuotaConcept": false,
      "acquisitionSurfaces": [
        "desktop",
        "cli"
      ],
      "displaySurfaces": [
        "desktop",
        "rail",
        "tray",
        "cli_cache",
        "web",
        "phone"
      ],
      "acquisitionMethod": "remote_http_internal",
      "d5Review": "Internal provider interface; high automation risk and capture pending.",
      "maturity": "headline",
      "directory": {
        "order": 4,
        "rowId": "xai/api",
        "label": "Grok (xAI)",
        "connectorId": "grok",
        "access": "automatic"
      },
      "docsUrl": "https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/src/extensions/billing.rs",
      "reviewedAt": "2026-08-19",
      "sourceStatus": "provisional",
      "support": {
        "parser": "implemented",
        "reader": "implemented",
        "auth": "implemented",
        "verification": "unverified"
      },
      "collection": {
        "readers": [
          {
            "readerId": "grok_usage",
            "endpointId": "grok_usage",
            "credentialKind": "grok_session",
            "evidenceFixture": "grok.official_source.billing",
            "evidenceStatus": "documented",
            "lastVerifiedAt": "2026-08-19"
          }
        ]
      },
      "honesty": {
        "connectorId": "grok",
        "credentialOrigin": "official-local-tool",
        "dataInterfaceStatus": "internal-endpoint",
        "automationRisk": "high",
        "verification": "UNVERIFIED"
      },
      "lastVerifiedAt": null,
      "readers": [
        "experimental"
      ],
      "authModes": [
        "existing_local_cli"
      ],
      "platforms": [
        "windows",
        "macos",
        "linux"
      ],
      "meters": [
        {
          "id": "current_period",
          "label": "Grok weekly usage across Grok products",
          "kind": "subscription_quota",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "provider_defined"
          },
          "optional": false,
          "meterCode": "WEEKLY"
        },
        {
          "id": "on_demand_monthly",
          "label": "On demand monthly cap",
          "kind": "api_budget",
          "unit": "percent_used",
          "scope": "account",
          "sourceFormat": "json_path",
          "window": {
            "kind": "calendar_month"
          },
          "optional": true,
          "meterCode": "ON_DEMAND_MONTHLY"
        }
      ]
    }
  ]
};
