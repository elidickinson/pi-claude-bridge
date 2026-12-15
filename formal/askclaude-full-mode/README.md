# Lean 4 Formal Verification: `AskClaude` `mode: "full"` Confirmation & Config Gate

Machine-checked Lean 4 specification and proofs corresponding to `askclaude/src/index.ts` and `askclaude/src/claude-code.ts`.

## Correspondence to TypeScript source

| Lean definition / theorem | TypeScript counterpart |
| --- | --- |
| `schemaModes` | `makeAskClaudeParams(allowFullMode)` (`askclaude/src/index.ts`) |
| `fixedAuthorize` | `registerTool.execute` `mode === "full"` gate (`askclaude/src/index.ts`) |
| `fixed_allowFullMode_false_blocks_schema_and_runtime` | Proves `allowFullMode: false` omits `"full"` from schema and blocks runtime calls |
| `fixed_full_requires_interactive_approval_by_default` | Proves `mode: "full"` runs under default settings iff `hasUI && userConfirmed` |
| `fixed_headless_full_denied_without_explicit_opt_in` | Proves headless/non-UI calls cannot run `"full"` unless `confirmFullMode: false` is explicitly configured |

## Verify locally

```bash
cd formal/askclaude-full-mode && lake build
```
