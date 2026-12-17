# Lean 4 Formal Verification: Multi-Instance Provider Lifecycle & `cacheRetention: "none"` Routing

Machine-checked Lean 4 specification and proofs corresponding to `src/index.ts`.

## Correspondence to TypeScript source

| Lean definition / theorem | TypeScript counterpart (`src/index.ts`) |
| --- | --- |
| `fixedRoute` | `isOneOffSummary` gate in `streamClaudeAgentSdk` |
| `fixedClearSession` / `fixedSessionStart` / `fixedSessionShutdown` | `clearSession`, `liveSessions`, and `sponsorCloseSessionQueries` (`CLOSE_SESSION_HOOKS_KEY`) |
| `fixedRoute_isolated_iff` | Proves `cacheRetention: "none"` routes to `isolatedStreamFn` iff `tools` is empty and `messages` is a single text-only `user` turn |
| `fixed_subagent_shutdown_keeps_owner_pinned` & `fixed_activate_never_clobbers_active_owner` | Proves `ACTIVE_STREAM_SIMPLE_KEY` stays pinned across `session_start` and sibling subagent shutdowns so worktree subagents never clobber the parent's `streamSimple` |
| `fixed_cross_instance_shutdown_reaps_all_parked_queries` | Universally proves `session_shutdown` on any module instance reaps parked queries for that session across all module instances |
| `fixed_sole_session_shutdown_unlocks_reload` | Proves `ACTIVE_STREAM_SIMPLE_KEY` clears cleanly for `/reload` once the last live session and parked query close |

## Verify locally

```bash
cd formal/multi-instance-and-cache-routing && lake build
```
