# Lean 4 Formal Verification: Child Environment Case-Normalization & Hook Stripping

Machine-checked Lean 4 specification and proofs corresponding to `src/cc-child.ts` and `askclaude/src/claude-code.ts`.

## Correspondence to TypeScript source

| Lean definition / theorem | TypeScript counterpart |
| --- | --- |
| `deleteCI` / `hasTruthyCI` | `deleteEnvCaseInsensitive` / `hasTruthyEnvCaseInsensitive` |
| `fixedChildEnv` | `ccChildEnv(overrides, parent)` (`src/cc-child.ts`, `askclaude/src/claude-code.ts`) |
| `fixed_rejects_storage_overrides` | Proves `CLAUDE_CONFIG_DIR`, `HOME`, `USERPROFILE`, `HOMEDRIVE`, and `HOMEPATH` overrides are rejected in any casing |
| `fixed_always_strips_execution_hooks` | Proves `CLAUDE_ENV_FILE`, `CLAUDE_CODE_EXECPATH`, `CLAUDE_CODE_SSE_PORT`, `CLAUDE_CODE_MESSAGING_SOCKET`, `CLAUDE_CODE_MESSAGING_TOKEN`, and `CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS` never appear in any returned child env |
| `fixed_guards_unique_and_unshadowed` | Proves every `CC_CHILD_ENV` guard holds uniquely with zero mixed-case shadow keys |

## Verify locally

```bash
cd formal/cc-child-env && lake build
```
