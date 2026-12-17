# Lean 4 Formal Verification: MCP Tool-Name Mapping, Fallback Circuit-Breakers, & `QueryProcess` Liveness

Machine-checked Lean 4 specification and proofs corresponding to `src/index.ts`, `src/query-state.ts`, `src/query-process.ts`, and `askclaude/src/claude-code.ts`.

## Correspondence to TypeScript source

| Lean definition / theorem | TypeScript counterpart |
| --- | --- |
| `fixedBuildPiMap` | `resolveMcpTools` sanitized MCP tool alias registration (`src/index.ts`) |
| `fixedMcpHandler` | `buildMcpServers` + `tapRecording` + `failUnemittedToolCall` (`src/index.ts`, `src/query-state.ts`) |
| `fixedQueryProcessSettles` | `QueryProcess` `'error'`, post-`'exit'` pipe drain, and `SIGKILL` fallback (`src/query-process.ts`, `askclaude/src/claude-code.ts`) |
| `fixed_sanitized_tool_names_resolve_without_clobbering_exact` | Proves dotted/colon Pi tools map back from Claude Code's `_`-normalized API names without overwriting exact matches |
| `fixed_mcp_handler_never_deadlocks` | Universally proves unemitted parallel fallback sibling tool calls and discarded contexts never hang `pendingToolCalls` |
| `fixed_query_process_always_settles` | Universally proves `QueryProcess.exited` settles across all 5 child-process termination and failure modes |

## Verify locally

```bash
cd formal/mcp-and-process-liveness && lake build
```
