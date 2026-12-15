# Lean 4 Formal Verification: Per-Slot `recordedToolResults` & `sanitizeToolId`

Machine-checked Lean 4 specification and proofs corresponding to `src/session-transcript.ts` and `src/convert.ts`.

## Correspondence to TypeScript source

| Lean definition / theorem | TypeScript counterpart |
| --- | --- |
| `sanitizeOne` / `fixedSanitizeIds` | `sanitizeToolId` deduplication (`src/convert.ts`) |
| `matchAndConsumeSlot` / `fixedConvert` | `recordedToolResults` (`src/session-transcript.ts`) + `convertPiMessages` (`src/convert.ts`) |
| `secret_resurrection_eliminated` | Proves pre-fix global ID map resurrects a redacted secret across repeated `functions.read:0` IDs while post-fix per-slot matching preserves Turn 1 and emits `"[REDACTED]"` in Turn 2 |
| `fixedConvert_never_resurrects_redacted_message` | Universally proves that for any transcript and any redacted/edited message with an unrecorded digest, `fixedConvert` always emits `freshPayload` and never substitutes historical disk blocks |
| `matchAndConsumeSlot_provenance` | Proves every reused disk block comes from a recorded slot with matching `digest` and exact transcript `uuid` |

## Verify locally

```bash
cd formal/recorded-tool-results && lake build
```
