import Lean.Elab.Command
import Lean.Util.CollectAxioms

/-!
# Formal Verification: Multi-Instance Provider Lifecycle & `cacheRetention: "none"` Routing

Models `streamClaudeAgentSdk`'s `isOneOffSummary` routing gate and the cross-instance
`ACTIVE_STREAM_SIMPLE_KEY` / `liveSessions` / `sponsorCloseSessionQueries` state machine in
`src/index.ts`.
-/

namespace MultiInstanceAndCacheRouting

structure RequestShape where
  cacheRetentionNone : Bool
  toolCount : Nat
  messageCount : Nat
  onlyMsgIsUser : Bool
  allBlocksText : Bool
  deriving DecidableEq, Repr

inductive Route where
  | isolatedSummary
  | fullProvider
  deriving DecidableEq, Repr

def legacyRoute (req : RequestShape) : Route :=
  if req.cacheRetentionNone then .isolatedSummary else .fullProvider

def fixedRoute (req : RequestShape) : Route :=
  let isOneOffSummary :=
    req.cacheRetentionNone &&
    (req.toolCount == 0) &&
    (req.messageCount == 1) &&
    req.onlyMsgIsUser &&
    req.allBlocksText
  if isOneOffSummary then .isolatedSummary else .fullProvider

structure ProcessState where
  activeStreamOwner : Option Nat
  sharedRegistryOwner : Option Nat
  liveSessions : List (Nat × Nat)
  parkedQueries : List (Nat × Nat)
  deriving DecidableEq, Repr

def instanceHasWork (st : ProcessState) (inst : Nat) : Bool :=
  st.liveSessions.any (fun p => p.1 == inst) ||
  st.parkedQueries.any (fun p => p.1 == inst)

def legacyClearSession (inst : Nat) (st : ProcessState) : ProcessState :=
  if st.activeStreamOwner == some inst then { st with activeStreamOwner := none } else st

def legacySessionStart (inst sid : Nat) (st : ProcessState) : ProcessState :=
  legacyClearSession inst { st with liveSessions := (inst, sid) :: st.liveSessions }

def legacyActivateInstance (inst : Nat) (sharesParentRegistry : Bool) (st : ProcessState) : ProcessState :=
  match st.activeStreamOwner with
  | none =>
      { st with
        activeStreamOwner := some inst
        sharedRegistryOwner := if sharesParentRegistry then some inst else st.sharedRegistryOwner }
  | some _ => st

def legacySessionShutdown (inst sid : Nat) (st : ProcessState) : ProcessState :=
  let live' := st.liveSessions.filter (fun p => !(p.1 == inst && p.2 == sid))
  let parked' := st.parkedQueries.filter (fun p => !(p.1 == inst && p.2 == sid))
  legacyClearSession inst { st with liveSessions := live', parkedQueries := parked' }

def fixedClearSession (inst : Nat) (st : ProcessState) : ProcessState :=
  if instanceHasWork st inst then st
  else if st.activeStreamOwner == some inst then { st with activeStreamOwner := none }
  else st

def fixedSessionStart (inst sid : Nat) (st : ProcessState) : ProcessState :=
  { st with liveSessions := (inst, sid) :: st.liveSessions }

def fixedActivateInstance (inst : Nat) (sharesParentRegistry : Bool) (st : ProcessState) : ProcessState :=
  match st.activeStreamOwner with
  | none =>
      { st with
        activeStreamOwner := some inst
        sharedRegistryOwner := if sharesParentRegistry then some inst else st.sharedRegistryOwner }
  | some _ => st

def fixedSessionShutdown (inst sid : Nat) (st : ProcessState) : ProcessState :=
  let live' := st.liveSessions.filter (fun p => !(p.1 == inst && p.2 == sid))
  let parked' := st.parkedQueries.filter (fun p => p.2 != sid)
  fixedClearSession inst { st with liveSessions := live', parkedQueries := parked' }

theorem fixedClearSession_parkedQueries (inst : Nat) (st : ProcessState) :
    (fixedClearSession inst st).parkedQueries = st.parkedQueries := by
  unfold fixedClearSession
  split
  · rfl
  · split <;> rfl

/-- Vulnerability proof 1: Pre-fix `cacheRetention: "none"` drops tools, multi-turn history, and
images by routing all of them to `isolatedSummary`. -/
theorem legacy_cache_none_drops_tools_history_and_images :
    legacyRoute { cacheRetentionNone := true, toolCount := 3, messageCount := 1, onlyMsgIsUser := true, allBlocksText := true } = .isolatedSummary ∧
    legacyRoute { cacheRetentionNone := true, toolCount := 0, messageCount := 5, onlyMsgIsUser := true, allBlocksText := true } = .isolatedSummary ∧
    legacyRoute { cacheRetentionNone := true, toolCount := 0, messageCount := 1, onlyMsgIsUser := true, allBlocksText := false } = .isolatedSummary := by
  decide

/-- Exact Routing Characterization Theorem: `fixedRoute` selects `.isolatedSummary` if and only if
`cacheRetentionNone = true`, `toolCount = 0`, `messageCount = 1`, `onlyMsgIsUser = true`, and
`allBlocksText = true`. -/
theorem fixedRoute_isolated_iff (req : RequestShape) :
    fixedRoute req = .isolatedSummary ↔
      (req.cacheRetentionNone = true ∧
       req.toolCount = 0 ∧
       req.messageCount = 1 ∧
       req.onlyMsgIsUser = true ∧
       req.allBlocksText = true) := by
  rcases req with ⟨cr, tc, mc, ou, abt⟩
  cases cr <;> cases ou <;> cases abt <;>
    simp [fixedRoute]

/-- Vulnerability proof 2: Pre-fix `session_start` clears `activeStreamOwner`, allowing a worktree
subagent (`inst = 2`) to overwrite `sharedRegistryOwner`, and `session_shutdown` on `inst = 2`
leaks `(1, 20)` in Instance 1's `parkedQueries`. -/
theorem legacy_clobbers_registry_and_leaks_cross_instance_query :
    let s0 : ProcessState := {
      activeStreamOwner := some 1
      sharedRegistryOwner := some 1
      liveSessions := []
      parkedQueries := [(1, 10), (1, 20)]
    }
    let s1 := legacySessionStart 1 10 s0
    let s2 := legacyActivateInstance 2 true s1
    let s3 := legacySessionShutdown 2 20 s2
    s2.sharedRegistryOwner = some 2 ∧ (1, 20) ∈ s3.parkedQueries := by
  decide

/-- Safety theorem 1: Whenever `st.activeStreamOwner = some owner`, loading any worktree instance
`otherInst` leaves both `activeStreamOwner` and `sharedRegistryOwner` completely untouched. -/
theorem fixed_activate_never_clobbers_active_owner
    (st : ProcessState) (owner otherInst : Nat) (shares : Bool)
    (hActive : st.activeStreamOwner = some owner) :
    let st' := fixedActivateInstance otherInst shares st
    st'.activeStreamOwner = some owner ∧ st'.sharedRegistryOwner = st.sharedRegistryOwner := by
  simp [fixedActivateInstance, hActive]

/-- Safety theorem 2: `fixedSessionStart` never clears `activeStreamOwner`, and
`fixedSessionShutdown` of a subagent `subSid` never clears `activeStreamOwner = some owner` while
`owner` still has a live parent session `parentSid ≠ subSid`. -/
theorem fixed_subagent_shutdown_keeps_owner_pinned
    (st : ProcessState) (owner closingInst parentSid subSid : Nat)
    (hOwner : st.activeStreamOwner = some owner)
    (hParentLive : (owner, parentSid) ∈ st.liveSessions)
    (hNe : parentSid ≠ subSid) :
    (fixedSessionStart owner parentSid st).activeStreamOwner = some owner ∧
    (fixedSessionShutdown closingInst subSid st).activeStreamOwner = some owner := by
  refine ⟨hOwner, ?_⟩
  dsimp only [fixedSessionShutdown, fixedClearSession]
  split
  · exact hOwner
  · rename_i hNoWork
    split
    · rename_i hOwnEq
      have hInstEq : owner = closingInst := by
        have : some owner = some closingInst := hOwner.symm.trans (eq_of_beq hOwnEq)
        injection this
      subst hInstEq
      exfalso
      apply hNoWork
      have hRemains : (owner, parentSid) ∈
          st.liveSessions.filter (fun p => !(p.1 == owner && p.2 == subSid)) := by
        rw [List.mem_filter]
        refine ⟨hParentLive, ?_⟩
        simp [beq_false_of_ne hNe]
      simp only [instanceHasWork, Bool.or_eq_true]
      left
      rw [List.any_eq_true]
      exact ⟨(owner, parentSid), hRemains, by simp⟩
    · exact hOwner

/-- Liveness / No-Leak Theorem: `fixedSessionShutdown closingInst sid st` closes and removes every
parked query for `sid` across ALL module instances in the process, while leaving every other
session's (`sid' ≠ sid`) parked queries intact. -/
theorem fixed_cross_instance_shutdown_reaps_all_parked_queries
    (st : ProcessState) (closingInst anyInst sid : Nat) :
    (anyInst, sid) ∉ (fixedSessionShutdown closingInst sid st).parkedQueries ∧
    ∀ otherInst otherSid, otherSid ≠ sid →
      (otherInst, otherSid) ∈ st.parkedQueries →
      (otherInst, otherSid) ∈ (fixedSessionShutdown closingInst sid st).parkedQueries := by
  simp only [fixedSessionShutdown, fixedClearSession_parkedQueries]
  refine ⟨?_, ?_⟩
  · intro hMem
    rw [List.mem_filter] at hMem
    simp at hMem
  · intro otherInst otherSid hNe hIn
    rw [List.mem_filter]
    exact ⟨hIn, by simp [bne_iff_ne, hNe]⟩

/-- Reload Completeness Theorem: Once the sole remaining session `sid` on `owner` shuts down and no
other live sessions or parked queries remain on `owner`, `activeStreamOwner` clears to `none` so
`/reload` can register a fresh primary instance. -/
theorem fixed_sole_session_shutdown_unlocks_reload (sid owner : Nat) :
    let st : ProcessState := {
      activeStreamOwner := some owner
      sharedRegistryOwner := some owner
      liveSessions := [(owner, sid)]
      parkedQueries := [(owner, sid)]
    }
    (fixedSessionShutdown owner sid st).activeStreamOwner = none := by
  simp [fixedSessionShutdown, fixedClearSession, instanceHasWork]

end MultiInstanceAndCacheRouting

open Lean Elab Command in
run_cmd do
  let permitted := #[`propext, `Classical.choice, `Quot.sound]
  let mut count : Nat := 0
  for (name, info) in (← getEnv).constants.toList do
    if (`MultiInstanceAndCacheRouting).isPrefixOf name then
      if let .thmInfo _ := info then
        for dep in (← collectAxioms name) do
          unless permitted.contains dep do
            throwError "{name} depends on forbidden axiom {dep}"
        count := count + 1
  if count < 7 then throwError "expected at least 7 theorems, found {count}"
  logInfo m!"Audited {count} MultiInstanceAndCacheRouting theorems: zero sorry, zero custom axioms."
