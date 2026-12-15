# Lean 4 Formal Verification: Session Transcript Cut Resolution

Machine-checked Lean 4 specification and proofs corresponding to `src/session-transcript.ts` and `src/index.ts`.

## Correspondence to TypeScript source

| Lean definition / theorem | TypeScript counterpart |
| --- | --- |
| `fixedLeaf` / `buildChain` | `primaryParentChain` (`src/session-transcript.ts`) |
| `advanceThroughAttachments` | `advanceThroughAttachments` (`src/session-transcript.ts`) |
| `fixedResolveRecordingCut` | `resolveRecordingCut` (`src/session-transcript.ts`) |
| `syncWithFallback` | `syncSharedSession` `try / catch` rebuild fallback (`src/index.ts`) |
| `parallel_sibling_fanout_resolved` | Proves parallel sibling fan-out (`R_X`, `R_Y` sharing `parentUuid = A1` with chain continuing from `R_X`) resolves cleanly and retains all siblings |
| `fixedLeaf_ignores_trailing_detached_system` | Universally proves trailing `{ type: "system", parentUuid: null }` records never alter the primary chain leaf |
| `advanceThroughAttachments_sound` | Universally proves `cut.uuid` stays on the primary parent chain while `cut.index` advances monotonically across sibling attachments |

## Verify locally

```bash
cd formal/session-cut-resolution && lake build
```
