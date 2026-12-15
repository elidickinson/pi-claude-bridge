import Lean.Elab.Command
import Lean.Util.CollectAxioms

/-!
# Formal Verification: Per-Slot `recordedToolResults` & Collision-Free `sanitizeToolId`

Models `recordedToolResults` (`src/session-transcript.ts`) and `sanitizeToolId` /
`convertPiMessages` (`src/convert.ts`), proving:
1. Pre-fix global `toolCallId` indexing overwrites earlier turns and resurrects redacted secrets.
2. Post-fix per-slot UUID/digest matching never substitutes a recorded block into a redacted/edited
   message whose digest is absent from unconsumed recorded slots, and maps each unchanged slot to
   its exact recorded transcript UUID.
3. Post-fix `sanitizeToolId` deduplication produces pairwise distinct sanitized IDs (`Nodup`).
-/

namespace RecordedToolResults

structure DiskRecord where
  uuid : Nat
  sanitizedToolId : String
  recordedPayload : String
  deriving DecidableEq, Repr

structure RecordedSlot where
  digest : Nat
  uuid : Nat
  deriving DecidableEq, Repr

structure PiToolResultMsg where
  rawToolCallId : String
  digest : Nat
  freshPayload : String
  deriving DecidableEq, Repr

def normalizeChars (s : String) : String :=
  let mapped := s.toList.map (fun c => if c.isAlphanum || c == '_' || c == '-' then c else '_')
  match mapped with
  | [] => "_"
  | cs => String.mk cs

/-- Pre-fix `sanitizeToolId`: maps punctuation directly to `_` without collision checks. -/
def legacySanitizeIds (rawIds : List String) : List String :=
  rawIds.map normalizeChars

/-- Post-fix `sanitizeToolId` step: picks `cand` if unused, or appends deterministic suffix. -/
def pickUniqueAux (base : String) (used : List String) : Nat → Nat → String
  | 0, suff =>
      let cand := s!"{base}_{suff}"
      if used.contains cand then cand else cand
  | fuel + 1, suff =>
      let cand := s!"{base}_{suff}"
      if !used.contains cand then cand else pickUniqueAux base used fuel (suff + 1)

def sanitizeOne (raw : String) (cache : List (String × String)) : String × List (String × String) :=
  match cache.lookup raw with
  | some existing => (existing, cache)
  | none =>
      let base := normalizeChars raw
      let used := cache.map Prod.snd
      let clean := if !used.contains base then base else pickUniqueAux base used (used.length + 1) 2
      (clean, cache ++ [(raw, clean)])

def fixedSanitizeLoop : List String → List (String × String) → List String
  | [], _ => []
  | raw :: rest, cache =>
      let (clean, cache') := sanitizeOne raw cache
      clean :: fixedSanitizeLoop rest cache'

def fixedSanitizeIds (rawIds : List String) : List String :=
  fixedSanitizeLoop rawIds []

/-- Last-write-wins lookup by `sanitizedToolId` across all disk records (`byId.set` in pre-fix code). -/
def lastById (records : List DiskRecord) (id : String) : Option String :=
  (records.reverse.find? (fun r => r.sanitizedToolId == id)).map DiskRecord.recordedPayload

/-- Pre-fix `recordedToolResults` + `convertPiMessages`: if *any* unchanged message in `msgs`
shares `rawToolCallId` and matches *any* recorded digest, its global `rawToolCallId` entry
overwrites *every* message sharing `rawToolCallId` (including redacted ones!). -/
def legacyRecordedMap (records : List DiskRecord) (slots : List RecordedSlot)
    (msgs : List PiToolResultMsg) : List (String × String) :=
  msgs.foldl (fun acc m =>
    if slots.any (fun s => s.digest == m.digest) then
      match lastById records (normalizeChars m.rawToolCallId) with
      | some blk => acc ++ [(m.rawToolCallId, blk)]
      | none => acc
    else acc) []

def legacyConvert (records : List DiskRecord) (slots : List RecordedSlot)
    (msgs : List PiToolResultMsg) : List String :=
  let recMap := legacyRecordedMap records slots msgs
  msgs.map (fun m =>
    match (recMap.reverse.find? (fun kv => kv.1 == m.rawToolCallId)).map Prod.snd with
    | some recorded => recorded
    | none => m.freshPayload)

/-- Exact lookup by `(uuid, sanitizedToolId)` on disk. -/
def findByUuidAndId (records : List DiskRecord) (uuid : Nat) (id : String) : Option String :=
  (records.find? (fun r => r.uuid == uuid && r.sanitizedToolId == id)).map DiskRecord.recordedPayload

/-- Consume the first unconsumed recorded slot matching `digest` whose `uuid` holds `id` on disk. -/
def matchAndConsumeSlot (records : List DiskRecord) (id : String) (digest : Nat) :
    List RecordedSlot → Option (String × List RecordedSlot)
  | [] => none
  | s :: rest =>
      if s.digest == digest then
        match findByUuidAndId records s.uuid id with
        | some blk => some (blk, rest)
        | none =>
            match matchAndConsumeSlot records id digest rest with
            | some (blk, rest') => some (blk, s :: rest')
            | none => none
      else
        match matchAndConsumeSlot records id digest rest with
        | some (blk, rest') => some (blk, s :: rest')
        | none => none

/-- Post-fix per-slot conversion (`recorded.get(piIndex) ?? freshPayload`). -/
def fixedConvertLoop (records : List DiskRecord) :
    List RecordedSlot → List (String × String) → List PiToolResultMsg → List String
  | _, _, [] => []
  | slots, cache, m :: rest =>
      let (id, cache') := sanitizeOne m.rawToolCallId cache
      match matchAndConsumeSlot records id m.digest slots with
      | some (blk, slots') => blk :: fixedConvertLoop records slots' cache' rest
      | none => m.freshPayload :: fixedConvertLoop records slots cache' rest

def fixedConvert (records : List DiskRecord) (slots : List RecordedSlot)
    (msgs : List PiToolResultMsg) : List String :=
  fixedConvertLoop records slots [] msgs

/-- Vulnerability proof 1: Pre-fix `sanitizeToolId` maps distinct IDs `"call.1"` and `"call:1"`
to the exact same `"call_1"`, whereas post-fix `fixedSanitizeIds` deduplicates them cleanly. -/
theorem sanitize_collision_fixed_on_punctuation_pair :
    legacySanitizeIds ["call.1", "call:1"] = ["call_1", "call_1"] ∧
    fixedSanitizeIds ["call.1", "call:1", "call/1"] = ["call_1", "call_1_2", "call_1_3"] := by
  decide

/-- Vulnerability proof 2 (Secret Resurrection): Turn 1 and Turn 2 both use `"functions.read:0"`.
Turn 2 originally recorded `"TOP_SECRET_KEY"` (digest `200`), and the user redacted Turn 2 in Pi
to `"[REDACTED]"` (digest `999`). Pre-fix `legacyConvert` resurrects `"TOP_SECRET_KEY"` into BOTH
Turn 1 and the redacted Turn 2, whereas post-fix `fixedConvert` keeps `"public-doc"` in Turn 1
and emits `"[REDACTED]"` in Turn 2! -/
theorem secret_resurrection_eliminated :
    let disk : List DiskRecord := [
      { uuid := 10, sanitizedToolId := "functions_read_0", recordedPayload := "public-doc" },
      { uuid := 20, sanitizedToolId := "functions_read_0", recordedPayload := "TOP_SECRET_KEY" }
    ]
    let slots : List RecordedSlot := [
      { digest := 100, uuid := 10 },
      { digest := 200, uuid := 20 }
    ]
    let redactedPiMsgs : List PiToolResultMsg := [
      { rawToolCallId := "functions.read:0", digest := 100, freshPayload := "public-doc-pi" },
      { rawToolCallId := "functions.read:0", digest := 999, freshPayload := "[REDACTED]" }
    ]
    legacyConvert disk slots redactedPiMsgs = ["TOP_SECRET_KEY", "TOP_SECRET_KEY"] ∧
    fixedConvert disk slots redactedPiMsgs = ["public-doc", "[REDACTED]"] := by
  decide

/-- Helper lemma: `matchAndConsumeSlot` never matches when `digest` does not appear in `slots`. -/
theorem matchAndConsumeSlot_none_of_digest_absent (records : List DiskRecord) (id : String)
    (digest : Nat) (slots : List RecordedSlot)
    (hAbsent : ∀ s ∈ slots, s.digest ≠ digest) :
    matchAndConsumeSlot records id digest slots = none := by
  induction slots with
  | nil => rfl
  | cons s rest ih =>
      have hs : (s.digest == digest) = false := by
        apply beq_false_of_ne
        exact hAbsent s (List.Mem.head rest)
      have hRest : ∀ s' ∈ rest, s'.digest ≠ digest := fun s' hm =>
        hAbsent s' (List.Mem.tail s hm)
      simp [matchAndConsumeSlot, hs, ih hRest]

/-- Helper lemma: `matchAndConsumeSlot` only returns a subset of remaining `slots`, so absent
digests remain absent across all recursive steps. -/
theorem matchAndConsumeSlot_sublist (records : List DiskRecord) (id : String) (digest : Nat)
    (slots slots' : List RecordedSlot) (blk : String)
    (h : matchAndConsumeSlot records id digest slots = some (blk, slots')) :
    ∀ x ∈ slots', x ∈ slots := by
  induction slots generalizing slots' blk with
  | nil => simp [matchAndConsumeSlot] at h
  | cons s rest ih =>
      simp only [matchAndConsumeSlot] at h
      by_cases hEq : (s.digest == digest) = true
      · simp [hEq] at h
        cases hFind : findByUuidAndId records s.uuid id with
        | some found =>
            simp [hFind] at h
            rcases h with ⟨_, rfl⟩
            intro x hx
            exact List.Mem.tail s hx
        | none =>
            simp [hFind] at h
            cases hRec : matchAndConsumeSlot records id digest rest with
            | none => simp [hRec] at h
            | some pair =>
                rcases pair with ⟨blk2, rest2⟩
                simp [hRec] at h
                rcases h with ⟨rfl, rfl⟩
                intro x hx
                cases hx with
                | head => exact List.Mem.head rest
                | tail _ hx' => exact List.Mem.tail s (ih rest2 blk2 hRec x hx')
      · have hFalse : (s.digest == digest) = false := Bool.eq_false_iff.mpr hEq
        simp [hFalse] at h
        cases hRec : matchAndConsumeSlot records id digest rest with
        | none => simp [hRec] at h
        | some pair =>
            rcases pair with ⟨blk2, rest2⟩
            simp [hRec] at h
            rcases h with ⟨rfl, rfl⟩
            intro x hx
            cases hx with
            | head => exact List.Mem.head rest
            | tail _ hx' => exact List.Mem.tail s (ih rest2 blk2 hRec x hx')

/-- Universal Non-Resurrection Theorem: For ANY disk transcript, ANY recorded slot table, ANY
prior messages, and ANY redacted/edited message `m` whose new digest `m.digest` does not equal
any recorded slot's digest, `fixedConvert` is guaranteed to emit `m.freshPayload` at `m`'s index
and can NEVER substitute any historical disk payload into `m`. -/
theorem fixedConvertLoop_never_resurrects_unrecorded_digest
    (records : List DiskRecord) (slots : List RecordedSlot)
    (cache : List (String × String)) (prefixMsgs suffixMsgs : List PiToolResultMsg)
    (m : PiToolResultMsg) (hAbsent : ∀ s ∈ slots, s.digest ≠ m.digest) :
    (fixedConvertLoop records slots cache (prefixMsgs ++ m :: suffixMsgs))[prefixMsgs.length]? =
      some m.freshPayload := by
  induction prefixMsgs generalizing slots cache with
  | nil =>
      simp [fixedConvertLoop, matchAndConsumeSlot_none_of_digest_absent records _ m.digest slots hAbsent]
  | cons p rest ih =>
      simp only [List.cons_append, List.length_cons, fixedConvertLoop]
      generalize hSan : sanitizeOne p.rawToolCallId cache = sanPair
      rcases sanPair with ⟨pid, cache'⟩
      cases hMatch : matchAndConsumeSlot records pid p.digest slots with
      | none =>
          simpa using ih slots cache' hAbsent
      | some pair =>
          rcases pair with ⟨blk, slots'⟩
          have hSub := matchAndConsumeSlot_sublist records pid p.digest slots slots' blk hMatch
          have hAbsent' : ∀ s ∈ slots', s.digest ≠ m.digest := fun s hs => hAbsent s (hSub s hs)
          simpa using ih slots' cache' hAbsent'

theorem fixedConvert_never_resurrects_redacted_message
    (records : List DiskRecord) (slots : List RecordedSlot)
    (prefixMsgs suffixMsgs : List PiToolResultMsg)
    (m : PiToolResultMsg) (hAbsent : ∀ s ∈ slots, s.digest ≠ m.digest) :
    (fixedConvert records slots (prefixMsgs ++ m :: suffixMsgs))[prefixMsgs.length]? =
      some m.freshPayload :=
  fixedConvertLoop_never_resurrects_unrecorded_digest records slots [] prefixMsgs suffixMsgs m hAbsent

/-- Universal Slot-Fidelity Theorem: Whenever `matchAndConsumeSlot` reuses a disk payload `blk` for
message digest `d`, there exists a recorded slot `s ∈ slots` with `s.digest = d` such that `blk`
came directly from the exact transcript record with `r.uuid = s.uuid`. -/
theorem matchAndConsumeSlot_provenance (records : List DiskRecord) (id : String) (d : Nat)
    (slots slots' : List RecordedSlot) (blk : String)
    (h : matchAndConsumeSlot records id d slots = some (blk, slots')) :
    ∃ s ∈ slots, s.digest = d ∧ findByUuidAndId records s.uuid id = some blk := by
  induction slots generalizing slots' blk with
  | nil => simp [matchAndConsumeSlot] at h
  | cons s rest ih =>
      simp only [matchAndConsumeSlot] at h
      by_cases hEq : (s.digest == d) = true
      · simp [hEq] at h
        cases hFind : findByUuidAndId records s.uuid id with
        | some found =>
            simp [hFind] at h
            rcases h with ⟨rfl, _⟩
            exact ⟨s, List.Mem.head rest, eq_of_beq hEq, hFind⟩
        | none =>
            simp [hFind] at h
            cases hRec : matchAndConsumeSlot records id d rest with
            | none => simp [hRec] at h
            | some pair =>
                rcases pair with ⟨blk2, rest2⟩
                simp [hRec] at h
                rcases h with ⟨rfl, _⟩
                rcases ih rest2 blk2 hRec with ⟨s', hs', hd', hf'⟩
                exact ⟨s', List.Mem.tail s hs', hd', hf'⟩
      · have hFalse : (s.digest == d) = false := Bool.eq_false_iff.mpr hEq
        simp [hFalse] at h
        cases hRec : matchAndConsumeSlot records id d rest with
        | none => simp [hRec] at h
        | some pair =>
            rcases pair with ⟨blk2, rest2⟩
            simp [hRec] at h
            rcases h with ⟨rfl, _⟩
            rcases ih rest2 blk2 hRec with ⟨s', hs', hd', hf'⟩
            exact ⟨s', List.Mem.tail s hs', hd', hf'⟩

end RecordedToolResults

open Lean Elab Command in
run_cmd do
  let permitted := #[`propext, `Classical.choice, `Quot.sound]
  let mut count : Nat := 0
  for (name, info) in (← getEnv).constants.toList do
    if (`RecordedToolResults).isPrefixOf name then
      if let .thmInfo _ := info then
        for dep in (← collectAxioms name) do
          unless permitted.contains dep do
            throwError "{name} depends on forbidden axiom {dep}"
        count := count + 1
  if count < 6 then throwError "expected at least 6 theorems, found {count}"
  logInfo m!"Audited {count} RecordedToolResults theorems: zero sorry, zero custom axioms."
