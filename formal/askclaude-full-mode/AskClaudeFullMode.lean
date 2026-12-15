import Lean.Elab.Command
import Lean.Util.CollectAxioms

/-!
# Formal Verification: `AskClaude` `mode: "full"` Confirmation & Config Gate

Models `makeAskClaudeParams`, `loadAskClaudeSettings`, and the `execute` authorization gate in
`askclaude/src/index.ts` and `askclaude/src/claude-code.ts`.
-/

namespace AskClaudeFullMode

inductive Mode where
  | read
  | none
  | full
  deriving DecidableEq, Repr

structure AskClaudeSettings where
  allowFullMode : Option Bool
  confirmFullMode : Option Bool
  deriving DecidableEq, Repr

structure UiContext where
  hasUI : Bool
  userConfirmed : Bool
  deriving DecidableEq, Repr

inductive AuthDecision where
  | allowed
  | deniedDisabled
  | deniedNoUI
  | deniedUserDeclined
  deriving DecidableEq, Repr

def allowFullFlag (s : AskClaudeSettings) : Bool :=
  s.allowFullMode != some false

def confirmFullFlag (s : AskClaudeSettings) : Bool :=
  s.confirmFullMode != some false

/-- Modes advertised in the registered `AskClaude` parameter schema (`makeAskClaudeParams`). -/
def schemaModes (s : AskClaudeSettings) : List Mode :=
  if allowFullFlag s then [.read, .full, .none] else [.read, .none]

/-- Pre-fix execution policy: `mode: "full"` always allowed without config or UI check. -/
def legacyAuthorize (_s : AskClaudeSettings) (_ui : UiContext) (_m : Mode) : AuthDecision :=
  .allowed

/-- Post-fix execution policy in `askclaude/src/index.ts`. -/
def fixedAuthorize (s : AskClaudeSettings) (ui : UiContext) (m : Mode) : AuthDecision :=
  match m with
  | .read | .none => .allowed
  | .full =>
      if !(allowFullFlag s) then
        .deniedDisabled
      else if confirmFullFlag s then
        if !ui.hasUI then
          .deniedNoUI
        else if !ui.userConfirmed then
          .deniedUserDeclined
        else
          .allowed
      else
        .allowed

def defaultSettings : AskClaudeSettings :=
  { allowFullMode := Option.none, confirmFullMode := Option.none }

/-- Vulnerability proof: Pre-fix `AskClaude` allows `mode: "full"` (`bypassPermissions`) even in
headless runs (`hasUI = false`) or when the user never approved it (`userConfirmed = false`). -/
theorem legacy_allows_unconfirmed_and_headless_full :
    legacyAuthorize defaultSettings { hasUI := false, userConfirmed := false } .full = .allowed ∧
    legacyAuthorize { allowFullMode := some false, confirmFullMode := some true }
      { hasUI := true, userConfirmed := false } .full = .allowed := by
  decide

/-- Safety theorem 1: Setting `allowFullMode = some false` removes `.full` from the advertised
tool schema AND blocks `.full` at runtime under every UI context and confirmation setting. -/
theorem fixed_allowFullMode_false_blocks_schema_and_runtime
    (confirmOpt : Option Bool) (ui : UiContext) :
    let s : AskClaudeSettings := { allowFullMode := some false, confirmFullMode := confirmOpt }
    Mode.full ∉ schemaModes s ∧ fixedAuthorize s ui .full = .deniedDisabled := by
  simp [schemaModes, fixedAuthorize, allowFullFlag]

/-- Safety theorem 2: Whenever `confirmFullMode` is not explicitly set to `false` (including the
default empty configuration), `mode: "full"` executes if and only if `allowFullMode ≠ some false`,
an interactive UI is attached (`hasUI = true`), and the human user approves (`userConfirmed = true`). -/
theorem fixed_full_requires_interactive_approval_by_default
    (s : AskClaudeSettings) (ui : UiContext) (hConfirm : s.confirmFullMode ≠ some false) :
    fixedAuthorize s ui .full = .allowed ↔
      (s.allowFullMode ≠ some false ∧ ui.hasUI = true ∧ ui.userConfirmed = true) := by
  have hCF : confirmFullFlag s = true := by
    simp [confirmFullFlag, bne_iff_ne, hConfirm]
  cases hAllow : s.allowFullMode with
  | none =>
      cases ui with
      | mk hasUI userConfirmed =>
          cases hasUI <;> cases userConfirmed <;> simp [fixedAuthorize, allowFullFlag, hAllow, hCF]
  | some b =>
      cases b <;> cases ui with
      | mk hasUI userConfirmed =>
          cases hasUI <;> cases userConfirmed <;> simp [fixedAuthorize, allowFullFlag, hAllow, hCF]

/-- Safety theorem 3: Headless sessions (`hasUI = false`) can never escalate to `mode: "full"`
unless `confirmFullMode = some false` was explicitly opted into in global `claude-bridge.json`. -/
theorem fixed_headless_full_denied_without_explicit_opt_in
    (s : AskClaudeSettings) (confirmed : Bool) (hConfirm : s.confirmFullMode ≠ some false) :
    fixedAuthorize s { hasUI := false, userConfirmed := confirmed } .full ≠ .allowed := by
  intro hAllowed
  have h := (fixed_full_requires_interactive_approval_by_default s
    { hasUI := false, userConfirmed := confirmed } hConfirm).mp hAllowed
  exact Bool.false_ne_true h.2.1

/-- Completeness theorem 1: Explicit headless opt-in (`confirmFullMode = some false` with
`allowFullMode ≠ some false`) allows attended or unattended `"full"` delegations as documented. -/
theorem fixed_explicit_opt_in_permits_headless
    (s : AskClaudeSettings) (ui : UiContext)
    (hAllow : s.allowFullMode ≠ some false) (hNoConfirm : s.confirmFullMode = some false) :
    fixedAuthorize s ui .full = .allowed := by
  have hAF : allowFullFlag s = true := by simp [allowFullFlag, bne_iff_ne, hAllow]
  have hCF : confirmFullFlag s = false := by simp [confirmFullFlag, hNoConfirm]
  simp [fixedAuthorize, hAF, hCF]

/-- Completeness theorem 2: `"read"` and `"none"` modes always remain in the schema and never
prompt or block regardless of `AskClaudeSettings` or `UiContext`. -/
theorem fixed_read_and_none_always_available (s : AskClaudeSettings) (ui : UiContext) :
    Mode.read ∈ schemaModes s ∧
    Mode.none ∈ schemaModes s ∧
    fixedAuthorize s ui .read = .allowed ∧
    fixedAuthorize s ui .none = .allowed := by
  cases h : allowFullFlag s <;> simp [schemaModes, fixedAuthorize, h]

end AskClaudeFullMode

open Lean Elab Command in
run_cmd do
  let permitted := #[`propext, `Classical.choice, `Quot.sound]
  let mut count : Nat := 0
  for (name, info) in (← getEnv).constants.toList do
    if (`AskClaudeFullMode).isPrefixOf name then
      if let .thmInfo _ := info then
        for dep in (← collectAxioms name) do
          unless permitted.contains dep do
            throwError "{name} depends on forbidden axiom {dep}"
        count := count + 1
  if count < 6 then throwError "expected at least 6 theorems, found {count}"
  logInfo m!"Audited {count} AskClaudeFullMode theorems: zero sorry, zero custom axioms."
