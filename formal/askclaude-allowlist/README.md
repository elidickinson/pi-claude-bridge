# Lean 4 Formal Verification: `AskClaude` Restricted-Mode Tool Allowlists

Machine-checked Lean 4 specification and proofs corresponding to `askclaude/src/index.ts`.

## Correspondence to TypeScript source

| Lean definition / theorem | TypeScript counterpart (`askclaude/src/index.ts`) |
| --- | --- |
| `legacyPolicy` | Pre-fix `MODE_DISALLOWED_TOOLS` + `permissionMode: "bypassPermissions"` |
| `fixedPolicy` | Post-fix `READ_ONLY_TOOLS` (`["Read", "Glob", "Grep"]`), `modeTools` (`[]` for `"none"`), `permissionMode: "dontAsk"`, `"disable-slash-commands": null`, and `CLAUDE_CODE_USE_POWERSHELL_TOOL: "0"` |
| `fixed_none_exposes_no_tools` | Proves `"none"` mode sends `0` built-in tools for every possible CLI tool catalog |
| `fixed_read_subset_allowlist` & `fixed_read_blocks_all_non_read_capabilities` | Proves `"read"` mode exposes strictly `{Read, Glob, Grep}` and never exposes network, shell, write, or agent-spawning tools even when new tools are added to Claude Code |
| `fixed_restricted_modes_hardened` | Proves every non-`"full"` call uses `dontAsk`, disables slash commands, and disables PowerShell in env |

## Verify locally

```bash
cd formal/askclaude-allowlist && lake build
```
