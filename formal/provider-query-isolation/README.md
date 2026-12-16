# Lean 4 Formal Verification: Provider Query Isolation

Machine-checked Lean 4 specification and proofs corresponding to `src/index.ts` and `src/config.ts`.

## Correspondence to TypeScript source

| Lean definition / theorem | TypeScript counterpart |
| --- | --- |
| `normalizeConfig` | `loadConfig()` `strictMcpConfig` normalization (`src/config.ts`) |
| `fixedQueryOptions` | `streamClaudeAgentSdk()` `strictMcpConfigEnabled`, `verbatimPrompts`, `skills: []`, and `extraArgs["disable-slash-commands"] = null` (`src/index.ts`) |
| `fixed_blocks_mcp_skills_and_slash_commands` | Proves external MCP auto-loading, CC skill injection, and slash-command expansion are always disabled |
| `fixed_prevents_unmediated_at_file_reads` | Proves `@path` file reads cannot occur when Pi granted no `read` tool |
| `fixed_preserves_at_file_when_read_tool_granted` | Proves interactive sessions with a `read` tool preserve `@file` mentions by default |

## Verify locally

```bash
cd formal/provider-query-isolation && lake build
```
