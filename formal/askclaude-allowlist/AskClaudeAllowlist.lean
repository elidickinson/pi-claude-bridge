import Lean.Elab.Command
import Lean.Util.CollectAxioms

/-!
# Formal Verification: `AskClaude` Restricted-Mode Tool Allowlists (`askclaude/src/index.ts`)

Models both the pre-fix `MODE_DISALLOWED_TOOLS` denylist under `bypassPermissions` and the
post-fix explicit `tools` allowlist (`READ_ONLY_TOOLS = ["Read", "Glob", "Grep"]` / `[]`)
under `dontAsk` + `--disable-slash-commands` + `CLAUDE_CODE_USE_POWERSHELL_TOOL=0`.
-/

namespace AskClaudeAllowlist

inductive Mode where
  | full
  | read
  | none
  deriving DecidableEq, Repr

inductive PermissionMode where
  | bypassPermissions
  | dontAsk
  deriving DecidableEq, Repr

inductive Capability where
  | readFs
  | writeFs
  | shellExec
  | outboundNet
  | agentSpawn
  deriving DecidableEq, Repr

/-- Extensible CLI built-in tool universe, including `unlistedFutureTool` to model any
newly added or platform-specific Claude Code built-in tool (such as `PowerShell` or `Workflow`). -/
inductive Tool where
  | read
  | glob
  | grep
  | write
  | edit
  | bash
  | notebookEdit
  | webFetch
  | webSearch
  | agent
  | powerShell
  | workflow
  | sendMessage
  | unlistedFutureTool (id : Nat) (cap : Capability)
  deriving DecidableEq, Repr

def hasCapability : Tool → Capability → Bool
  | .read, .readFs => true
  | .glob, .readFs => true
  | .grep, .readFs => true
  | .write, .writeFs => true
  | .edit, .writeFs => true
  | .notebookEdit, .writeFs => true
  | .bash, .shellExec => true
  | .powerShell, .shellExec => true
  | .workflow, .shellExec => true
  | .webFetch, .outboundNet => true
  | .webSearch, .outboundNet => true
  | .agent, .agentSpawn => true
  | .unlistedFutureTool _ c, cap => c == cap
  | _, _ => false

structure QueryPolicy where
  explicitAllowlist : Option (List Tool)
  disallowedTools : List Tool
  permissionMode : PermissionMode
  disableSlashCommands : Bool
  powerShellDisabledInEnv : Bool
  deriving DecidableEq, Repr

/-- Effective built-in tools sent to the model given an arbitrary CLI tool catalog. -/
def effectiveTools (policy : QueryPolicy) (catalog : List Tool) : List Tool :=
  match policy.explicitAllowlist with
  | some allow => catalog.filter (fun t => allow.contains t && !policy.disallowedTools.contains t)
  | Option.none => catalog.filter (fun t => !policy.disallowedTools.contains t)

/-- Pre-fix `MODE_DISALLOWED_TOOLS` denylist + unconditional `bypassPermissions`. -/
def legacyDisallowed : Mode → List Tool
  | .full => []
  | .read => [.write, .edit, .bash, .notebookEdit]
  | .none => [.read, .write, .edit, .glob, .grep, .bash, .agent, .notebookEdit, .webFetch, .webSearch]

def legacyPolicy (m : Mode) : QueryPolicy :=
  { explicitAllowlist := Option.none
    disallowedTools := legacyDisallowed m
    permissionMode := .bypassPermissions
    disableSlashCommands := false
    powerShellDisabledInEnv := false }

/-- Post-fix `READ_ONLY_TOOLS` explicit allowlist + `dontAsk` in restricted modes. -/
def readOnlyTools : List Tool := [.read, .glob, .grep]

def fixedPolicy (m : Mode) : QueryPolicy :=
  match m with
  | .full =>
      { explicitAllowlist := Option.none
        disallowedTools := []
        permissionMode := .bypassPermissions
        disableSlashCommands := true
        powerShellDisabledInEnv := false }
  | .read =>
      { explicitAllowlist := some readOnlyTools
        disallowedTools := []
        permissionMode := .dontAsk
        disableSlashCommands := true
        powerShellDisabledInEnv := true }
  | .none =>
      { explicitAllowlist := some []
        disallowedTools := []
        permissionMode := .dontAsk
        disableSlashCommands := true
        powerShellDisabledInEnv := true }

def sampleCatalog : List Tool :=
  [.read, .glob, .grep, .write, .bash, .webFetch, .webSearch, .agent, .powerShell, .workflow]

/-- Vulnerability proof 1: Pre-fix `"read"` mode exposes an exfiltration pair (`Read` + `WebFetch`)
and `PowerShell` under `bypassPermissions`. -/
theorem legacy_read_exposes_exfiltration_and_powershell :
    Tool.read ∈ effectiveTools (legacyPolicy .read) sampleCatalog ∧
    Tool.webFetch ∈ effectiveTools (legacyPolicy .read) sampleCatalog ∧
    Tool.powerShell ∈ effectiveTools (legacyPolicy .read) sampleCatalog ∧
    (legacyPolicy .read).permissionMode = .bypassPermissions := by
  decide

/-- Vulnerability proof 2: Pre-fix `"none"` mode leaks `PowerShell`, `Workflow`, and any future
unlisted shell tool `unlistedFutureTool id .shellExec` whenever present in the CLI catalog. -/
theorem legacy_none_leaks_any_unlisted_tool (id : Nat) (cap : Capability) (catalog : List Tool)
    (hMem : Tool.unlistedFutureTool id cap ∈ catalog) :
    Tool.unlistedFutureTool id cap ∈ effectiveTools (legacyPolicy .none) catalog := by
  simp [effectiveTools, legacyPolicy, legacyDisallowed, List.mem_filter, hMem]

/-- Safety theorem 1: Post-fix `"none"` mode exposes zero built-in tools across every possible
future Claude Code catalog (`effectiveTools = []`). -/
theorem fixed_none_exposes_no_tools (catalog : List Tool) :
    effectiveTools (fixedPolicy .none) catalog = [] := by
  induction catalog with
  | nil => rfl
  | cons hd tl ih => simp [effectiveTools, fixedPolicy]

/-- Safety theorem 2: Every tool exposed by post-fix `"read"` mode belongs strictly to
`[Read, Glob, Grep]`, regardless of what new tools future Claude Code releases add to `catalog`. -/
theorem fixed_read_subset_allowlist (catalog : List Tool) (t : Tool)
    (h : t ∈ effectiveTools (fixedPolicy .read) catalog) :
    t = .read ∨ t = .glob ∨ t = .grep := by
  simp [effectiveTools, fixedPolicy, readOnlyTools, List.mem_filter] at h
  rcases h with ⟨_, hAllow⟩
  exact hAllow

/-- Safety theorem 3: Post-fix `"read"` mode never exposes outbound network, shell execution,
filesystem write, or subagent-spawning capabilities under any tool catalog. -/
theorem fixed_read_blocks_all_non_read_capabilities (catalog : List Tool) (t : Tool)
    (h : t ∈ effectiveTools (fixedPolicy .read) catalog) :
    hasCapability t .outboundNet = false ∧
    hasCapability t .shellExec = false ∧
    hasCapability t .writeFs = false ∧
    hasCapability t .agentSpawn = false := by
  rcases fixed_read_subset_allowlist catalog t h with rfl | rfl | rfl <;> decide

/-- Safety theorem 4: Every restricted mode (`m ≠ .full`) enforces `dontAsk`, disables user
slash-command expansion, and disables `CLAUDE_CODE_USE_POWERSHELL_TOOL` in the child environment. -/
theorem fixed_restricted_modes_hardened (m : Mode) (h : m ≠ .full) :
    (fixedPolicy m).permissionMode = .dontAsk ∧
    (fixedPolicy m).disableSlashCommands = true ∧
    (fixedPolicy m).powerShellDisabledInEnv = true := by
  cases m with
  | full => contradiction
  | read => decide
  | none => decide

/-- Completeness theorem: Post-fix `"read"` mode still retains `Read`, `Glob`, and `Grep`
whenever they are present in the CLI catalog. -/
theorem fixed_read_retains_read_glob_grep (catalog : List Tool) (t : Tool)
    (hCat : t ∈ catalog) (hReadOnly : t = .read ∨ t = .glob ∨ t = .grep) :
    t ∈ effectiveTools (fixedPolicy .read) catalog := by
  rcases hReadOnly with rfl | rfl | rfl <;>
    simp [effectiveTools, fixedPolicy, readOnlyTools, List.mem_filter, hCat]

end AskClaudeAllowlist

open Lean Elab Command in
run_cmd do
  let permitted := #[`propext, `Classical.choice, `Quot.sound]
  let mut count : Nat := 0
  for (name, info) in (← getEnv).constants.toList do
    if (`AskClaudeAllowlist).isPrefixOf name then
      if let .thmInfo _ := info then
        for dep in (← collectAxioms name) do
          unless permitted.contains dep do
            throwError "{name} depends on forbidden axiom {dep}"
        count := count + 1
  if count < 7 then throwError "expected at least 7 theorems, found {count}"
  logInfo m!"Audited {count} AskClaudeAllowlist theorems: zero sorry, zero custom axioms."
