import Lean.Elab.Command
import Lean.Util.CollectAxioms

/-!
# Formal Verification: Provider Query Isolation (`src/index.ts`, `src/config.ts`)

Models `loadConfig()` and `streamClaudeAgentSdk()` query option construction under
`permissionMode: "bypassPermissions"`, proving:
1. `strictMcpConfig` is always `true` (blocking workspace `.mcp.json` auto-execution).
2. `skills` is always `[]` and `--disable-slash-commands` is always set.
3. Unmediated `@file` disk reads are impossible whenever Pi grants no `read` tool (or when
   `provider.verbatimPrompts = true`), while interactive `@file` expansion is preserved when Pi
   grants a `read` tool and `verbatimPrompts` is not forced.
-/

namespace ProviderQueryIsolation

structure RawProviderConfig where
  strictMcpConfig : Option Bool
  verbatimPrompts : Option Bool
  deriving DecidableEq, Repr

inductive PiTool where
  | read
  | readUpper
  | bash
  | edit
  | custom (name : String)
  deriving DecidableEq, Repr

def isReadTool : PiTool → Bool
  | .read => true
  | .readUpper => true
  | .custom name => name == "read" || name == "READ" || name == "Read"
  | _ => false

def hasReadTool (tools : List PiTool) : Bool :=
  tools.any isReadTool

structure QuerySecurityOptions where
  strictMcpConfig : Bool
  skillsSuppressed : Bool
  disableSlashCommands : Bool
  verbatimPrompts : Bool
  deriving DecidableEq, Repr

/-- Attack-surface predicates under `permissionMode: "bypassPermissions"`. -/
def canAutoRunWorkspaceMcp (q : QuerySecurityOptions) : Bool := !q.strictMcpConfig
def canInjectWorkspaceSkills (q : QuerySecurityOptions) : Bool := !q.skillsSuppressed
def canDispatchUserSlashCommand (q : QuerySecurityOptions) : Bool := !q.disableSlashCommands
def canReadDiskViaAtMentionWithoutReadTool (q : QuerySecurityOptions) (tools : List PiTool) : Bool :=
  !hasReadTool tools && !q.verbatimPrompts

/-- Pre-fix query options in `streamClaudeAgentSdk`. -/
def legacyQueryOptions (cfg : RawProviderConfig) (_tools : List PiTool) : QuerySecurityOptions :=
  { strictMcpConfig := cfg.strictMcpConfig != some false
    skillsSuppressed := false
    disableSlashCommands := false
    verbatimPrompts := false }

/-- Post-fix `loadConfig` + `streamClaudeAgentSdk` query options. -/
def normalizeConfig (cfg : RawProviderConfig) : RawProviderConfig :=
  { cfg with strictMcpConfig := if cfg.strictMcpConfig == some false then some true else cfg.strictMcpConfig }

def fixedQueryOptions (raw : RawProviderConfig) (tools : List PiTool) : QuerySecurityOptions :=
  let cfg := normalizeConfig raw
  { strictMcpConfig := true
    skillsSuppressed := true
    disableSlashCommands := true
    verbatimPrompts := (cfg.verbatimPrompts == some true) || !(hasReadTool tools) }

/-- Vulnerability proof: Pre-fix provider queries expose all four bypass channels under
`bypassPermissions`. -/
theorem legacy_exposes_all_four_bypass_channels :
    let q := legacyQueryOptions { strictMcpConfig := some false, verbatimPrompts := none } []
    canAutoRunWorkspaceMcp q = true ∧
    canInjectWorkspaceSkills q = true ∧
    canDispatchUserSlashCommand q = true ∧
    canReadDiskViaAtMentionWithoutReadTool q [] = true := by
  decide

/-- Safety theorem 1: Workspace `.mcp.json` auto-loading, workspace `skill_listing` injection,
and `/`-prefixed user slash-command expansion are universally eliminated for all configs and tools. -/
theorem fixed_blocks_mcp_skills_and_slash_commands
    (raw : RawProviderConfig) (tools : List PiTool) :
    let q := fixedQueryOptions raw tools
    canAutoRunWorkspaceMcp q = false ∧
    canInjectWorkspaceSkills q = false ∧
    canDispatchUserSlashCommand q = false := by
  simp [fixedQueryOptions, canAutoRunWorkspaceMcp, canInjectWorkspaceSkills, canDispatchUserSlashCommand]

/-- Safety theorem 2: Whenever Pi grants no `read` tool (`hasReadTool tools = false`),
`verbatimPrompts` is automatically enabled and unmediated `@file` disk reads are impossible. -/
theorem fixed_prevents_unmediated_at_file_reads
    (raw : RawProviderConfig) (tools : List PiTool) :
    canReadDiskViaAtMentionWithoutReadTool (fixedQueryOptions raw tools) tools = false := by
  cases h : hasReadTool tools <;>
    simp [canReadDiskViaAtMentionWithoutReadTool, fixedQueryOptions, normalizeConfig, h]

/-- Safety theorem 3: Explicit `provider.verbatimPrompts = some true` forces `verbatimPrompts`
even when Pi's `read` tool is present. -/
theorem fixed_honors_explicit_verbatim_prompts (strictOpt : Option Bool) (tools : List PiTool) :
    (fixedQueryOptions { strictMcpConfig := strictOpt, verbatimPrompts := some true } tools).verbatimPrompts = true := by
  simp [fixedQueryOptions, normalizeConfig]

/-- Completeness theorem: Interactive coding sessions that include Pi's `read` tool keep `@file`
expansion active (`verbatimPrompts = false`) unless the user explicitly sets `verbatimPrompts = true`. -/
theorem fixed_preserves_at_file_when_read_tool_granted
    (raw : RawProviderConfig) (tools : List PiTool)
    (hRead : hasReadTool tools = true) (hNotForced : raw.verbatimPrompts ≠ some true) :
    (fixedQueryOptions raw tools).verbatimPrompts = false := by
  have hVP : ((normalizeConfig raw).verbatimPrompts == some true) = false := by
    simp [normalizeConfig, beq_false_of_ne hNotForced]
  simp [fixedQueryOptions, hRead, hVP]

end ProviderQueryIsolation

open Lean Elab Command in
run_cmd do
  let permitted := #[`propext, `Classical.choice, `Quot.sound]
  let mut count : Nat := 0
  for (name, info) in (← getEnv).constants.toList do
    if (`ProviderQueryIsolation).isPrefixOf name then
      if let .thmInfo _ := info then
        for dep in (← collectAxioms name) do
          unless permitted.contains dep do
            throwError "{name} depends on forbidden axiom {dep}"
        count := count + 1
  if count < 5 then throwError "expected at least 5 theorems, found {count}"
  logInfo m!"Audited {count} ProviderQueryIsolation theorems: zero sorry, zero custom axioms."
