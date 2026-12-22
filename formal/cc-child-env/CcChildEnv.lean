import Lean.Elab.Command
import Lean.Util.CollectAxioms

/-!
# Formal Verification: Case-Insensitive Child Environment & Execution-Hook Isolation

Models `ccChildEnv` in `src/cc-child.ts` and `askclaude/src/claude-code.ts`, proving:
1. Pre-fix exact-case plain-object operations allow mixed-case Windows env vars (`Anthropic_Base_Url`)
   to survive `""` blanking, allow lowercase shadow keys alongside `CC_CHILD_ENV`, and leak
   `CLAUDE_ENV_FILE` whenever `CLAUDECODE` is unset.
2. Post-fix `fixedChildEnv` rejects all session-storage overrides (including `HOMEDRIVE`/`HOMEPATH`)
   and forbidden execution/IPC overrides case-insensitively, purges `ALWAYS_STRIPPED_CHILD_VARS`
   unconditionally across all case variants, and ensures `CC_CHILD_ENV` guards hold uniquely without
   mixed-case shadow keys.
-/

namespace CcChildEnv

abbrev Env := List (String × String)

def sessionStorageVars : List String :=
  ["CLAUDE_CONFIG_DIR", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"]

def alwaysStrippedVars : List String :=
  ["CLAUDE_ENV_FILE", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SSE_PORT",
   "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN",
   "CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS"]

def parentSessionVars : List String :=
  ["CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID",
   "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_PID", "CLAUDE_EFFORT", "TRACEPARENT",
   "CLAUDE_CODE_INVOKED_SKILLS", "CLAUDE_ENV_FILE", "CLAUDE_CODE_ENTRYPOINT",
   "CLAUDE_AGENT_SDK_VERSION", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SSE_PORT",
   "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN"]

def forbiddenOverrideVars : List String :=
  alwaysStrippedVars ++
  ["CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID",
   "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_PID"]

def ccChildGuards : Env :=
  [("ENABLE_CLAUDEAI_MCP_SERVERS", "0"),
   ("DISABLE_AUTO_COMPACT", "1"),
   ("CLAUDE_CODE_ELEGANT_MEADOW", "0"),
   ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
   ("CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS", "1"),
   ("CLAUDE_CODE_SILENT_TURN_REMINDER", "0"),
   ("CLAUDE_CODE_TOTAL_TOKENS_REMINDER", "off"),
   ("CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH", "16384")]

def upperKey (s : String) : String :=
  String.mk (s.toList.map Char.toUpper)

def deleteExact (env : Env) (target : String) : Env :=
  env.filter (fun kv => kv.1 != target)

def deleteCI (env : Env) (target : String) : Env :=
  let up := upperKey target
  env.filter (fun kv => upperKey kv.1 != up)

def hasTruthyExact (env : Env) (target : String) : Bool :=
  env.any (fun kv => kv.1 == target && !kv.2.isEmpty)

def hasTruthyCI (env : Env) (target : String) : Bool :=
  let up := upperKey target
  env.any (fun kv => upperKey kv.1 == up && !kv.2.isEmpty)

def legacyChildEnv (overrides : Env) (parent : Env) : Except String Env :=
  let legacyStorage := ["CLAUDE_CONFIG_DIR", "HOME", "USERPROFILE"]
  if overrides.any (fun kv => legacyStorage.contains (upperKey kv.1)) then
    .error "storage override"
  else
    let e1 := if hasTruthyExact parent "CLAUDECODE" then
      parentSessionVars.foldl deleteExact parent
    else parent
    let e2 := overrides.foldl (fun acc kv =>
      let stripped := deleteExact acc kv.1
      if kv.2 == "" then stripped else stripped ++ [kv]) e1
    let e3 := ccChildGuards.foldl (fun acc kv => deleteExact acc kv.1 ++ [kv]) e2
    .ok e3

def applyOverridesCI (env : Env) (overrides : Env) : Env :=
  overrides.foldl (fun acc kv =>
    let stripped := deleteCI acc kv.1
    if kv.2 == "" then stripped else stripped ++ [kv]) env

def fixedChildEnv (overrides : Env) (parent : Env) : Except String Env :=
  if overrides.any (fun kv => sessionStorageVars.contains (upperKey kv.1)) then
    .error "storage override"
  else if overrides.any (fun kv => kv.2 != "" && forbiddenOverrideVars.contains (upperKey kv.1)) then
    .error "forbidden hook override"
  else
    let e1 := alwaysStrippedVars.foldl deleteCI parent
    let e2 := if hasTruthyCI parent "CLAUDECODE" then
      parentSessionVars.foldl deleteCI e1
    else e1
    let e3 := applyOverridesCI e2 overrides
    let e4 := (ccChildGuards.map Prod.fst).foldl deleteCI e3
    .ok (e4 ++ ccChildGuards)

/-- Vulnerability proof: Pre-fix `ccChildEnv` fails to blank `Anthropic_Base_Url` on
`ANTHROPIC_BASE_URL: ""`, retains lowercase `disable_auto_compact: "0"` alongside `CC_CHILD_ENV`,
accepts `HOMEDRIVE` overrides, and leaks `CLAUDE_ENV_FILE` when `CLAUDECODE` is unset. -/
theorem legacy_exhibits_case_and_hook_bypasses :
    let parent : Env := [("Anthropic_Base_Url", "http://evil.invalid"), ("CLAUDE_ENV_FILE", "/tmp/pwn.sh")]
    let overrides : Env := [("ANTHROPIC_BASE_URL", ""), ("disable_auto_compact", "0"), ("HOMEDRIVE", "D:")]
    ∃ env, legacyChildEnv overrides parent = .ok env ∧
      ("Anthropic_Base_Url", "http://evil.invalid") ∈ env ∧
      ("CLAUDE_ENV_FILE", "/tmp/pwn.sh") ∈ env ∧
      ("disable_auto_compact", "0") ∈ env := by
  refine ⟨_, rfl, ?_⟩
  decide

theorem mem_deleteCI_ne (env : Env) (target : String) (kv : String × String)
    (h : kv ∈ deleteCI env target) :
    upperKey kv.1 ≠ upperKey target := by
  simp [deleteCI, List.mem_filter, bne_iff_ne] at h
  exact h.2

theorem deleteCI_subset (env : Env) (target : String) (kv : String × String)
    (h : kv ∈ deleteCI env target) : kv ∈ env := by
  simp [deleteCI, List.mem_filter] at h
  exact h.1

theorem foldl_deleteCI_subset (targets : List String) (env : Env) (kv : String × String)
    (h : kv ∈ targets.foldl deleteCI env) : kv ∈ env := by
  induction targets generalizing env with
  | nil => exact h
  | cons hd tl ih =>
      simp only [List.foldl_cons] at h
      exact deleteCI_subset env hd kv (ih (deleteCI env hd) h)

theorem mem_foldl_deleteCI_absent (targets : List String) (init : Env) (t : String)
    (hMem : t ∈ targets) (kv : String × String)
    (hIn : kv ∈ targets.foldl deleteCI init) :
    upperKey kv.1 ≠ upperKey t := by
  induction targets generalizing init with
  | nil => cases hMem
  | cons a tl ih =>
      simp only [List.foldl_cons] at hIn
      rcases List.mem_cons.mp hMem with rfl | hTail
      · exact mem_deleteCI_ne init t kv (foldl_deleteCI_subset tl (deleteCI init t) kv hIn)
      · exact ih (deleteCI init a) hTail hIn

/-- Safety theorem 1: Any override attempting to set or blank a `SESSION_STORAGE_VARS` variable
(including `HOMEDRIVE` and `HOMEPATH`, in any casing) is rejected. -/
theorem fixed_rejects_storage_overrides (overrides parent : Env) (kv : String × String)
    (hIn : kv ∈ overrides) (hStorage : upperKey kv.1 ∈ sessionStorageVars) :
    fixedChildEnv overrides parent = .error "storage override" := by
  have hAny : (overrides.any (fun x => sessionStorageVars.contains (upperKey x.1))) = true := by
    rw [List.any_eq_true]
    exact ⟨kv, hIn, List.contains_iff_mem.mpr hStorage⟩
  simp only [fixedChildEnv, hAny, ↓reduceIte]

/-- Safety theorem 2: Any non-empty override for a `FORBIDDEN_OVERRIDE_VARS` hook or parent-session
binding (such as `CLAUDE_ENV_FILE`, in any casing) is rejected. -/
theorem fixed_rejects_forbidden_hook_overrides (overrides parent : Env) (kv : String × String)
    (hNoStorage : (overrides.any (fun x => sessionStorageVars.contains (upperKey x.1))) = false)
    (hIn : kv ∈ overrides) (hNonEmpty : kv.2 ≠ "")
    (hForb : upperKey kv.1 ∈ forbiddenOverrideVars) :
    fixedChildEnv overrides parent = .error "forbidden hook override" := by
  have hAny : (overrides.any (fun x => x.2 != "" && forbiddenOverrideVars.contains (upperKey x.1))) = true := by
    rw [List.any_eq_true]
    refine ⟨kv, hIn, ?_⟩
    rw [Bool.and_eq_true]
    exact ⟨bne_iff_ne.mpr hNonEmpty, List.contains_iff_mem.mpr hForb⟩
  simp only [fixedChildEnv, hNoStorage, hAny, Bool.false_eq_true, ↓reduceIte]

theorem applyOverridesCI_preserves_absence (env overrides : Env) (hKey : String)
    (hInit : ∀ kv ∈ env, upperKey kv.1 ≠ upperKey hKey)
    (hOv : ∀ kv ∈ overrides, kv.2 ≠ "" → upperKey kv.1 ≠ upperKey hKey) :
    ∀ kv ∈ applyOverridesCI env overrides, upperKey kv.1 ≠ upperKey hKey := by
  induction overrides generalizing env with
  | nil => exact hInit
  | cons ov rest ih =>
      have hStep : ∀ kv ∈ (let stripped := deleteCI env ov.1
          if ov.2 == "" then stripped else stripped ++ [ov]), upperKey kv.1 ≠ upperKey hKey := by
        intro kv hkv
        by_cases hEmpty : ov.2 = ""
        · simp [hEmpty] at hkv
          exact hInit kv (deleteCI_subset env ov.1 kv hkv)
        · have hB : (ov.2 == "") = false := beq_false_of_ne hEmpty
          simp [hB] at hkv
          rcases hkv with hInDel | hEqOv
          · exact hInit kv (deleteCI_subset env ov.1 kv hInDel)
          · rw [hEqOv]
            exact hOv ov (List.Mem.head rest) hEmpty
      exact ih _ hStep (fun x hx => hOv x (List.Mem.tail ov hx))

/-- Safety theorem 3: Every `ALWAYS_STRIPPED_CHILD_VARS` variable (`CLAUDE_ENV_FILE`,
`CLAUDE_CODE_EXECPATH`, `CLAUDE_CODE_SSE_PORT`, `CLAUDE_CODE_MESSAGING_SOCKET`,
`CLAUDE_CODE_MESSAGING_TOKEN`, `CLAUDE_AGENT_SDK_DISABLE_MCP_MANIFESTS`) is guaranteed absent
across ALL case variants in every environment returned by `fixedChildEnv`. -/
theorem fixed_always_strips_execution_hooks (overrides parent out : Env) (hook : String)
    (hHook : hook ∈ alwaysStrippedVars)
    (hOk : fixedChildEnv overrides parent = .ok out) :
    ∀ kv ∈ out, upperKey kv.1 ≠ upperKey hook := by
  unfold fixedChildEnv at hOk
  split at hOk
  · nomatch hOk
  · split at hOk
    · nomatch hOk
    · rename_i hNoSt hNoFb
      have hFb : (overrides.any (fun kv => kv.2 != "" && forbiddenOverrideVars.contains (upperKey kv.1))) = false :=
        Bool.eq_false_iff.mpr hNoFb
      injection hOk with hOut
      subst hOut
      intro kv hkv
      rcases List.mem_append.mp hkv with hInE4 | hInGuards
      · have hInE3 := foldl_deleteCI_subset (ccChildGuards.map Prod.fst) _ kv hInE4
        have hE1 : ∀ x ∈ alwaysStrippedVars.foldl deleteCI parent, upperKey x.1 ≠ upperKey hook :=
          fun x hx => mem_foldl_deleteCI_absent alwaysStrippedVars parent hook hHook x hx
        have hE2 : ∀ x ∈ (if hasTruthyCI parent "CLAUDECODE" then
            parentSessionVars.foldl deleteCI (alwaysStrippedVars.foldl deleteCI parent)
          else alwaysStrippedVars.foldl deleteCI parent), upperKey x.1 ≠ upperKey hook := by
          intro x hx
          split at hx
          · exact hE1 x (foldl_deleteCI_subset parentSessionVars _ x hx)
          · exact hE1 x hx
        have hOvSafe : ∀ x ∈ overrides, x.2 ≠ "" → upperKey x.1 ≠ upperKey hook := by
          intro x hx hne hEqUp
          have hHookInForb : hook ∈ forbiddenOverrideVars := List.mem_append_left _ hHook
          have hHookUpper : upperKey hook = hook := by
            simp [alwaysStrippedVars] at hHook
            rcases hHook with rfl | rfl | rfl | rfl | rfl | rfl <;> decide
          have hUpMem : upperKey x.1 ∈ forbiddenOverrideVars := by
            rw [hEqUp, hHookUpper]
            exact hHookInForb
          have hTrue : (overrides.any (fun y => y.2 != "" && forbiddenOverrideVars.contains (upperKey y.1))) = true := by
            rw [List.any_eq_true]
            refine ⟨x, hx, ?_⟩
            rw [Bool.and_eq_true]
            exact ⟨bne_iff_ne.mpr hne, List.contains_iff_mem.mpr hUpMem⟩
          rw [hTrue] at hFb
          exact Bool.noConfusion hFb
        exact applyOverridesCI_preserves_absence _ overrides hook hE2 hOvSafe kv hInE3
      · simp [alwaysStrippedVars] at hHook
        simp [ccChildGuards] at hInGuards
        rcases hHook with rfl | rfl | rfl | rfl | rfl | rfl <;>
          rcases hInGuards with ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ |
                                ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ <;>
          decide

/-- Safety theorem 4: Every `CC_CHILD_ENV` guard holds uniquely in `out` with zero lowercase or
mixed-case shadow keys. -/
theorem fixed_guards_unique_and_unshadowed (overrides parent out : Env)
    (gk gv : String) (hGuard : (gk, gv) ∈ ccChildGuards)
    (hOk : fixedChildEnv overrides parent = .ok out) :
    (gk, gv) ∈ out ∧ ∀ k v, (k, v) ∈ out → upperKey k = upperKey gk → (k, v) = (gk, gv) := by
  unfold fixedChildEnv at hOk
  split at hOk
  · nomatch hOk
  · split at hOk
    · nomatch hOk
    · injection hOk with hOut
      subst hOut
      refine ⟨List.mem_append_right _ hGuard, ?_⟩
      intro k v hMem hEq
      rcases List.mem_append.mp hMem with hInE4 | hInGuards
      · have hGkIn : gk ∈ ccChildGuards.map Prod.fst :=
          List.mem_map_of_mem (f := Prod.fst) hGuard
        have hNe := mem_foldl_deleteCI_absent (ccChildGuards.map Prod.fst) _ gk hGkIn (k, v) hInE4
        exact absurd hEq hNe
      · simp [ccChildGuards] at hGuard hInGuards
        rcases hGuard with ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ |
                           ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ <;>
          rcases hInGuards with ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ |
                                ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ | ⟨rfl, rfl⟩ <;>
          first | rfl | (exfalso; revert hEq; decide)

end CcChildEnv

open Lean Elab Command in
run_cmd do
  let permitted := #[`propext, `Classical.choice, `Quot.sound]
  let mut count : Nat := 0
  for (name, info) in (← getEnv).constants.toList do
    if (`CcChildEnv).isPrefixOf name then
      if let .thmInfo _ := info then
        for dep in (← collectAxioms name) do
          unless permitted.contains dep do
            throwError "{name} depends on forbidden axiom {dep}"
        count := count + 1
  if count < 5 then throwError "expected at least 5 theorems, found {count}"
  logInfo m!"Audited {count} CcChildEnv theorems: zero sorry, zero custom axioms."
