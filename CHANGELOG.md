# Changelog

## UNRELEASED

- **Add: register model ids a gateway or router serves (`models.json`)** — Add entries under `providers["claude-bridge"].models` in `~/.pi/agent/models.json`; they register after the catalog. Give each entry `api` and `baseUrl` set to `claude-bridge` (at provider or model level). Catalog ids keep the catalog's metadata and 1M policy; additive models keep their declared window and token limit, and the bridge never applies its `[1m]` rewrite to them.

## 0.13.4 — 2026-12-22

- **Add: 1M context for Opus 5.6 and Sonnet 5.6 (#334)** — Request `[1m]` explicitly so Claude Code no longer limits these models to 200K in the bridge. Thanks @jacargentina and @williamleong.
- **Add: `provider.disableAllHooks` (#269, #317)** — Stops Claude Code from running your `~/.claude/settings.json` and plugin hooks inside bridge turns, for setups where a pi extension runs them instead. Thanks @novarii and @voiji.
- **Add: `provider.userSettings: false` skips `~/.claude/settings.json` (#252)** — Claude Code then runs bridge turns without the user's hooks, plugins, `env` and `apiKeyHelper`; defaults to `true` for backward compatibility. Thanks @Nyuuk.
- **Fix: rebuilds with unchanged history keep the prompt cache** — When the model, system prompt and cwd haven't changed, the bridge carries over Claude Code's own context records so the rebuilt request matches what's cached.
- **Fix: rebuilt `@file` attachments send the text Claude Code originally sent** — Their stored rendering is carried along instead of being re-rendered.
- **Fix: a reply Claude Code drops on load can no longer break every later turn (#311)** — Resume and fork only name records CC keeps, and an anchor whose record is gone from the file now rebuilds instead of failing. Thanks @SamuelBadr.
- **Hardening: cut resolution keeps a sibling attachment sharing a parent** — Raised in #327; not seen in real transcripts. Thanks @Oskii.
- **Fix: no 400 loop when the last turn converts to nothing (#248)** — A rebuilt session whose tail was thinking from another provider, or a reply cut off mid-thought, ended on a placeholder the API rejects, and every retry failed the same way. Turn now dropped. Thanks @vnetmx.

## 0.13.3 — 2026-12-09

- **Fix: the turn after an abort no longer starts without pi's tools (#306)** — After an aborted tool call, a restart or a compaction, Claude Code could send the next prompt before registering pi's tools, so the model couldn't call any. Thanks @Zikoat and @Termina1.
- **Fix: resume cleanly after a thinking-only reply (#305)** — The next prompt no longer fails or replays Claude Code's hidden retry prompt or filler reply, even in older sessions. Thanks @Termina1.
- **Fix: no stuck `Session boundary … is absent from the transcript` errors (#290)** — After Claude Code retried an empty stream without streaming, the bridge could save an id missing from its transcript and fail every later turn; sessions already stuck recover. Thanks @MataM15 and @noahreese-dev.
- **Fix: rate limit warnings no longer repeat on every message (#315)** — Each quota window warns at new 5% steps and starts fresh at reset; the Extra Usage warning shows once per pi process. Thanks @Max-Tayne.
- **Fix: no `<total_tokens>` countdown reminders** — On Haiku 5.5, Sonnet 4.6 and older models, Claude Code no longer adds a made-up "tokens left" budget after every prompt and tool result.

## 0.13.2 — 2026-11-30

- **Fix: no multi-second delay before each query on Linux (#287)** — To work around an issue in the upstream Agent SDK, the bridge now finds Claude Code's bundled binary itself and memoizes it. Thanks @MiguezPablo.
- **Fix: prevent hangs and missing history in rebuilt sessions (#297)** — Stale Claude Code checkpoints no longer hide the new prompt or recent messages. Thanks @Kiraibens.
- **Fix: extensions can call claude-bridge models directly through pi-ai (#268)** — Tools like `session_query` that call pi-ai's `complete()` no longer fail with `No API provider registered for api: claude-bridge`. These one-shot calls run in their own Claude Code process and leave the conversation's session alone; calls with tools or history are not supported. Thanks @james-tindal.
- **Fix: one-off calls report token usage and use your Claude Code auth settings** — Compaction and branch summaries and direct pi-ai calls no longer report zero tokens and cost, and now read `~/.claude/settings.json` like normal turns (auth via `env`/`apiKeyHelper`, model routing) while running in Claude Code's safe mode, without your skills, plugins, hooks or slash commands. A call cancelled before it starts no longer launches Claude Code.

## 0.13.1 — 2026-11-27

- **Fix: preserve parent UI when headless subagents start (#292)** — Rate-limit warnings and other bridge notices still reach the parent session. Thanks @leierx.
- **Fix: rate-limit headers carry utilization for overage and warning-only events (#275)** — When Claude Code's event has no per-window table, its own window's utilization and reset fill the `anthropic-ratelimit-unified-*` headers. Thanks @Ribelio.
- **Fix: tool call arguments now stream as deltas arrive (#294)** — Partial tool call JSON is parsed incrementally instead of waiting for a complete JSON object, so pi tool renderers show paths, commands and previews while streaming. Thanks @dandjo.
- **Fix: no stray `"No response requested."` reply when resuming after a tool result (#274)** — Applies to the bundled Claude Code after mid-turn compaction or restart. Thanks @steve-wecompare, @ricardofelixb, @georgeharker and @alfred-marketingagranel.

## 0.13.0 — 2026-11-16

- **Add: new system prompt handling including option to suppress Claude Code system prompt (#112, #185)** — The bridge appends pi's prompt to Claude Code's preset as pi renders it (tools, rules, docs and context files included) instead of just selected parts. Set `provider.systemPromptPreset: false` to send pi's prompt alone, without Claude Code's preset. These changes simplify the code and remove a whole category of bugs: #71, #72, #153, #158, #178, #247, #249. Thanks @iamhucong and @jmtoepperwien. 
- **Fix: tool calls rejected by Claude Code no longer hang the turn (#218)** — We now fail the turn if a tool call is rejected (e.g. because Claude Code permission hook blocked). Running tools are not canceled or undone. Unknown and wrong-case tool names are intentionally ignored so CC can retry itself. If CC sends invalid arguments it can now require a new user prompt to continue. Thanks @sonSunnoi.
- **Add: Claude Mythos 5.2 and 5.1 with 1M context (#259)** — pi-ai doesn't list these access-gated models, so the bridge now adds them, cloned from the Fable releases they shipped beside. Measured at 1M on Max. Listed last in `/model`; requests fail on accounts without Mythos access. Thanks @borski.

## 0.12.0 — 2026-11-10

- **Add: Claude Fable 5.2 with 1M context** — Agent SDK bumped to 0.3.321 (Claude Code 2.1.321), which knows Fable 5.2; AskClaude's too.
- **Bump: require pi ≥1.5.1** — Also for AskClaude.
- **Remove: the system prompt guard** — pi 1.5's prompt no longer trips Anthropic's third-party billing check.
- **Add: warn when an extension's per-request message keeps rewriting the prompt cache (#246)** — A message added to every request but never saved (for example from a `context` hook, as pi-todo-rail does) makes each request rewrite the whole cache; the bridge now says so once, quoting the message.
- **Add: warn when Extra Usage is billed with plan limits left** — Claude Code's `overageInUse` without a reached plan limit, or an "out of extra usage" error with none, now points at the system prompt.

## 0.11.0 — 2026-11-06

- **Breaking: AskClaude moved to its own package** — Run `pi install npm:pi-claude-bridge-askclaude` if you want to keep using the AskClaude tool.
- **Refactor: code simplification and removal of dead/duplicated code** — No change in behavior intended. Tool results are no longer serialized for the debug log when debug is off, and the package no longer depends on `pi-tui`, `typebox` or `change-case`.
- **Fix: a Claude Code output style no longer reaches bridge turns (#220)** — The provider runs Claude Code with its default output style, so a custom `outputStyle` in `~/.claude/settings.json` no longer competes with pi's system prompt.
- **Fix: a tool that failed with no output no longer breaks the session (#227)** — A rebuilt session sent the empty error result as-is, which the API rejects on every later turn. Empty results now get the same placeholder text Claude Code uses live. This also applies when AskClaude sends pi's conversation to Claude Code. Thanks @ShyftXero.
- **Fix: JSON-encoded tool arguments no longer rebuild the session every prompt (#242)** — pi now gets the arguments as Claude Code converted them. Thanks @alppp.
- **Fix: `--thinking off` turns thinking off (#152, #209)** — On models that allow it; Claude Code keeps it on for Haiku 5.5. Thanks @pcbeingused333.
- **Fix: Claude Code env vars to prevent useless reminders and truncate tool descriptions** — Opt out of CC adding "The user hasn't heard from you" reminders. Increase tool description limit from 4k chars to 16k chars.
- **Remove: startup notice about `provider.plan`** — Current models get 1M context on every plan; `plan` only matters for Opus 4.6.
- **Tests: remove redundant tests** — Drop integration and unit tests that repeated other tests or covered cc-session-io rather than the bridge.

## 0.10.0 — 2026-11-04

- **Breaking: Claude settings files in the repo and project-level `provider` config are ignored (#198)** — Claude Code's project and local settings (`.claude/settings.json`, `.claude/settings.local.json`) are no longer loaded, so a repo's hooks, `apiKeyHelper` and `env` don't run; `~/.claude/settings.json` still applies. A project `.pi/claude-bridge.json` can no longer set `provider` options, which include the Claude Code executable path; set them at user-level in `~/.pi/agent/claude-bridge.json`. Thanks @superninjv.
- **Fix: session sync keeps Claude Code history that still matches pi's (#222)** — The bridge now compares message content instead of counting messages, so it catches edits and keeps everything up to the first difference. Rewinds, edits, interruptions and restarts fork or trim the Claude Code session instead of rebuilding it, preserving prompt cache and thinking. History edits made while a query waits on a tool are caught before the result is delivered. Fixes #30, #42, #62, #86, #103, #165, #182, #202, #243; helps #55, #77, #114, #207. Builds on PR #136; thanks @sonSunnoi and @rochecompaan.
- **Fix: changed instructions reach Claude Code mid-session** — Edited AGENTS.md/CLAUDE.md, skills or extension prompt sections now take effect on the next turn (for example after `/reload`) instead of waiting for a new session. That turn costs one cache miss.
- **Fix: rewritten history sends tool output as Claude Code first sent it (#207)** — After an edit, output Claude Code had saved to a file is sent as its short notice again instead of in full, and images keep their source line. Requires cc-session-io `^0.4.1`.
- **Fix: `/fork` and clone keep the prompt cache and earlier thinking** — they now continue from the parent's Claude Code session instead of re-sending the whole conversation.
- **Fix: the query left after a `terminate: true` tool (#210, #200, issue #199)** — `pi -p` now exits instead of being kept alive by it, and aborting the next run works. Thanks @maxboettinger, @orshih6 and @cootue.
- **Fix: a tool result could reach another pi session's query (#111)** — when two sessions in one process share history (a worker seeded from its host, a fork), one session's turn could be delivered into the other's waiting Claude Code query and answered from that conversation. Results now go only to their own session's query. Thanks @iamhucong and @Adeptask.
- **Fix: say when requests are billed to Extra Usage (#201, #213)** — The rate limit warning now says when Extra Usage is serving requests past the plan limit. The README install steps now cover logging in to Claude Code and picking `claude-bridge` models instead of pi's built-in `anthropic` ones.
- **Add: pi's provider `env` reaches Claude Code** — A `claude-bridge` credential's `env` in `auth.json`, or a caller's per-request `env`, now applies to Claude Code's environment, so a proxy or gateway can apply to bridge requests only; an empty value unsets a variable, e.g. to keep an exported `ANTHROPIC_BASE_URL` (#107) away from Claude Code. See README "Claude Code's environment".
- **Fix: no stray "Continue from where you left off." prompt when a session resumes at a tool result (#145)** — after a tool that ends the run (`terminate: true`) or a history edit, Claude Code could insert that user message ahead of pi's prompt. Thanks @Karrq.
- **Fix: queued steering keeps MCP input open through later turns (#172)** — Keep Claude Code's input open until each steer is replayed into a turn, then close after that turn completes. An error result still ends the query, so a steer Claude Code had queued can no longer run on and replace the failure. Thanks @Maverobot.
- **Fix: an abort or error could change a finished tool-call turn (issue #181)** — after a turn ended on a tool call, pi's copy of that message was changed to aborted/error, which could later orphan its tool result on Codex. Thanks @good-nightmoon.
- **Fix: environment leaks to and from Claude Code (#198)** — The non-essential-traffic flag is set only for Claude Code, not on pi's own process, so commands pi runs no longer inherit it. When pi is started from inside a Claude Code session, that session's markers (entrypoint, session id, env file, IDE port) no longer reach the bridge's Claude Code. Thanks @superninjv.
- **Fix: bash default timeout broke the prompt cache on rebuild (#203)** — The 120s default now applies when the command runs instead of being saved in pi's history, so rebuilt sessions match Claude Code's. A `background: true` call does not receive the default. Thanks @cad0p, @superninjv and @vindavs.
- **Bump: Claude Agent SDK 0.3.308 (Claude Code 2.1.308)** — Claude Code's new per-request log in session files is turned off; it made them about a third larger.
- **Debug: opt-in cache trace** — `CLAUDE_BRIDGE_TRACE_DIR` logs session decisions to help diagnose prompt-cache loss. See `diag/CACHE.md`.

## 0.9.3 — 2026-10-13

- **Remove: compaction and branch-summary takeovers (#189)** — pi runs them natively; the bridge routes summary calls to its isolated path. Other compaction extensions should now work. Resolves #115. Thanks @sonSunnoi.
- **Deprecate: AskClaude tool** — Show a one-time notice on first use; remove the startup reminder to opt in.
- **Fix: Haiku 5.5 registered at 1M (#190)** — Thanks @Blue-B.
- **Fix: hang when a stream is cut right after a tool call starts (#146)** — Tool calls now dispatch only once their block closes, so pi no longer gets a `{}`-argument call Claude Code has dropped. Thanks @andreypopp.
- **Fix: tool result after a restart resumes the turn (#174)** — a result with no parked query ends the turn only when pi delivers it on an aborted request; otherwise (restart, crash, stall, retry) it resumes the Claude Code session. Thanks @jcwasher.
- **Fix: Claude Code runs in the pi session's cwd (#175)** — hosts serving many sessions from one process (pi-web) spawned it in the host process cwd, so it loaded that directory's AGENTS.md and mirrored the session under the wrong project. Thanks @SoulKyu.
- **Add: report plan usage through pi's `after_provider_response` (#171)** — Claude Code's usage updates arrive as `anthropic-ratelimit-unified-*` headers, so extensions that read usage from the built-in `anthropic` provider work with the bridge too. Thanks @fj.
- **Fix: one-off calls honor the caller's reasoning level (#184)** — compaction summaries, `/bug-report` summaries and extension one-shots that pass `reasoning` now send it to Claude Code as `effort` instead of using its default. Thanks @roberthmms.
- **Fix: exhausted subscription windows go straight to fallback (#183)** — the error now leads with "Claude quota exceeded", which pi does not retry, and still says "rate limit" for fallback chains. Thanks @good-nightmoon.
- **Fix: tools with a top-level `anyOf`/`oneOf`/`allOf` schema (#180, issue #179)** — Claude Code dropped them, so a call could run twice or hang the turn. The bridge now flattens the schema the way CC's own normalizer does. Thanks @MataM15.

## 0.9.2 — 2026-10-07

- **Fix: synthetic failure notices no longer stream as assistant output (#162)** — keeps pre-output failover working for consumers like pi-model-fallback-alias; the notice text stays on the failed turn's error event. A notice following a stalled stream also drops the dead stream's abandoned partial blocks.
- **Fix: system prompt sections survive prompt capture (issue #153)** — pi 0.99.2+ adds an `mcp_servers` section through its MCP extension. The transcript replay now ranks unlisted sections after the built-ins, matching pi's builder, so the capture key matches instead of failing every turn; and recorded sections are projected to Claude Code instead of being silently dropped. The failure message points at a section-order divergence instead of blaming extension load order.
- **Fix: duplicate AGENTS.md instructions (#151)** — Exclude Claude Code's native copy, matching the existing CLAUDE.md exclusions.
- **Bump: Agent SDK `^0.3.293`** — bundles Claude Code 2.1.293, includes Haiku 5.5.
- **Tests: fix test isolation by lazy loading log path (#164)** — log-paths resolves debug/diag paths per call instead of at import time. Fixes issues with config tests overwriting real user settings in some situations.

## 0.9.1 — 2026-09-30

- **Bump: Claude Sonnet 5.5 and pi-ai 0.99.1** — pi-ai update brings `claude-sonnet-5-5` with 1M context. Agent SDK now requires `^0.3.284`.
- **Tests: add PR CI** — Run unit tests on GitHub Actions without Claude credentials.
- **Fix: write the debug and diagnostics logs into pi's agent dir (#147)** — Honour `PI_CODING_AGENT_DIR` instead of always writing to (and recreating) `~/.pi/agent`; `CLAUDE_BRIDGE_DEBUG_PATH` still overrides the debug log. Thanks @Susensio.
- **Fix: unresolvable or refused system prompt ends the turn as a stream error (#124)** — The prompt-capture checks end the returned stream with an error event instead of throwing out of the provider call, so callers outside pi's agent loop see a failed turn too. The fallback to the freshest capture proposed in #124 is not included: an unmatched mid-query turn still fails, now as a failed turn rather than a throw. Thanks @jmtoepperwien.
- **Add: name pi#5581 when an extension-triggered turn's prompt can't be matched (#144)** — An idle `sendMessage` with `triggerTurn` skips `before_agent_start`, so its prompt lacks that turn's extension additions. The turn still fails, but the error now says so and suggests sending a user message instead.
- **Fix: thinking tokens never reached pi's `usage.reasoning` (#139)** — Read the SDK's nested `output_tokens_details.thinking_tokens`, as pi's own Anthropic provider does. Reasoning stays a subset of output tokens and out of cost. Thanks @cmembreno048.

## 0.9.0 — 2026-09-27

- **Bump: require pi ≥0.86.1 and drop pre-0.86 compat** — This breaks support for pi <0.86.1. Use pi-ai's transcript helpers and update dev peers to `^0.87.1` and the Agent SDK to `^0.3.280`; the API now rejects older Claude Code clients.
- **Fix: make mid-turn compaction rebuilds session-safe (issue #101)** — Restart parked queries from pi's rewritten history, with separate Claude Code mirrors per pi session. Prevents compaction loops and subagents taking over the parent's conversation; covered by `tests/int-compact-midturn-rebuild.mjs` and `tests/unit-cross-session-turns.mjs`. Thanks @andreypopp (PR #128), @chigkim, and @QuBiit0.
- **Fix: recover when a response stream stalls** — Accept Claude Code's non-streaming retry under a new message id and drop incomplete blocks from the stalled stream so tool calls reach pi. Covered by `tests/unit-nonstreaming-fallback.mjs`.
- **Fix: rebuild after an undelivered steer** — keep the rebuild request through successful completion, including on a first turn without a session mirror. Turn-level tests check that the next turn restores the missed message.
- **Fix: reject prompts that trigger Anthropic's third-party gate (issue #88)** — Refuse prompts carrying pi's harness or both documented trigger paths (`docs/custom-provider.md` and `docs/packages.md`) rather than risk a 400 or Extra Usage charge. See README.
- **Fix: AskClaude reports its effective configured defaults (issue #65)** — its schema, description, and TUI agree on mode and isolation; disabling full mode removes it from the enum. Thanks @fmguerreiro (PR #69).
- **Fix: honor unsupported per-model reasoning levels** — when pi-ai's `thinkingLevelMap` marks a level `null`, omit the effort setting instead of falling through to the generic mapping.
- **Add: Claude Opus 5.5 1M context (issue #116)** — Requires pi-ai ≥0.87.1.
- **Tests: strengthen integration and cache diagnostics** — Fail runs on bridge-origin `BUG:`/stranded-handler warnings; add an opt-in live-API git-commit cache test (`tests/int-cache-git.sh`) and a rebuild-fidelity probe. The probe confirms cache loss beyond the system prompt after rebuilds on CC 2.1.263+; see `diag/AUDIT.md`.

## 0.8.0 — 2026-09-20

- **Fix: pi 0.86 support (issues #106, #109)** — 0.86 moved the provider contract to `TranscriptContext`: the system prompt and tool set arrive as `role:"system"` messages, `context.systemPrompt`/`context.tools` are gone, and `summarizeForBugReport` joined as a fourth `streamFn` consumer. Every fresh session therefore took the rebuild path with zero records, wrote no session file, and failed with `WARNING session verify: file missing after save` followed by `No conversation found with session ID`. A new `src/transcript.ts` replays the transcript back into the 0.85-shaped `Context` at the stream entry points (and `syncSharedSession` filters system messages out of history), which also repairs what else 0.86 silently broke: skills/context files not projected to Claude Code (prompt capture resolved nothing), MCP tools never served — turns ran with no tools at all, and the model wrote tool calls out as prose rather than calling them — compaction and branch summaries throwing on their `[system,user]` context, and cursor arithmetic counting system messages. One-off summarizer calls — /bug has no takeover hook, and pi marks them all `cacheRetention: "none"` — now route to the isolated-summary path (separate CC process, no session sync), so a future summarizer consumer needs no bridge change. Sections are re-emitted in pi's canonical render order so the replayed prompt still matches the key prompt capture recorded (a section deleted and re-added — skills while `read`+`bash` are disabled — would otherwise land at the Map tail and fail every later turn). Mid-conversation system messages stay in the transcript space, never enter CC sessions, and the 0.85 path is byte-identical to before.
- **Add: the model picker is driven by pi-ai's catalog** — the hardcoded 8-model allowlist is gone, so a model Anthropic ships reaches `/model` as soon as pi-ai lists it, with no bridge change. Dated snapshot ids (`claude-opus-4-5-20251101`-style) stay hidden. `claude-bridge/claude-fable-5-1`, selectable as `fable` with 1M context, arrives this way.
- **Fix: 1M context goes only to models measured to serve it** — the `[1m]` id is no longer derived from pi-ai's declared window: an unentitled `[1m]` fails every turn, so only the measured set (Fable 5/5.1, Opus 5/4.8/4.7, Sonnet 5) gets it, and everything unmeasured serves the bare id at 200K until measured and added. Opus 4.7 now sends `[1m]`, Opus 4.5 and Sonnet 4.5 are newly selectable at 200K, Opus 4.6 and Sonnet 4.6 keep their plan gates, and an optimistic id can be pinned per-user with `provider.forceTwoHundredK`. Selection now prefers an exact id over a partial match, newest partial first.
- **Fix: subagent turns resolve their captured system prompt (issues #64, #91)** — captures now live in one process-wide registry, so isolated children (fresh module instances) resolve against it; `agent_start` records the prompt again after pi widens it with MCP tool descriptions, which is the prompt a subagent embeds verbatim at dispatch (measured 23,479 vs 10,988 chars at `before_agent_start`); and `turn_start` re-keys it so a mid-run re-render (tool-loadout change on 0.85.1) still resolves. A failed resolution now names the closest known capture, where it diverges and which boundary recorded it. Covered by `tests/unit-agent-start-capture.mjs`; the shapes still outside are pinned in `tests/unit-agent-start-capture-gaps.mjs` (tail-stripped inheritance #88, prompts composed outside pi's pipeline #102, prompts replaced between `turn_start` and the stream call #91).
- **Fix: claude-bridge models resolve in children given their own model registry (issue #91)** — a later bridge instance registers at `session_start` when its session's registry lacks the provider, instead of skipping registration unconditionally; it stays hands-off when the parent's registry is passed down, where re-registering would overwrite the parent's pinned stream fn. Every `claude-bridge/*` dispatch in such a child failed with "Model not found", frontmatter declaration included.
- **Fix: git-status changes no longer bust the prompt cache (issue #73)** — the `claude_code` preset embeds a git-status snapshot in the cached system block, so every git transition (new file, staging, commit) rewrote the whole conversation prefix at cache-write rates. The provider path now sets `includeGitInstructions: false`; it costs nothing there, since that path also runs CC with `tools: []`.
- **Fix: an exhausted subscription triggers fallback models (issue #58)** — Claude Code words a spent quota as "You're out of extra usage · resets 6:30pm", which matches none of the patterns retry logic (`fallbackModels`, key rotation) looks for, so the turn died as a plain error. A failure preceded by a rate-limit rejection is now labelled as one, with its limit type and reset time. Same code path: the warning no longer prints "1% used" at 98% or a 1970 reset time, and repeats only past a new 5% step rather than once per request.
- **Fix: better isolate AskClaude tool (issue #59)** — AskClaude children no longer inherit the user's `~/.claude` `CLAUDE.md` files or skill listing, and now always get Claude Code's system prompt preset instead of only when pi-side skills exist. Thanks @JAtkinsonKO.
- **Fix: bogus debug message about "record count mismatch" after switching providers** — the post-rebuild integrity check did not take `@file` expansion into account when switching providers.
- **Bump: pi-ai, pi-coding-agent and pi-tui to `>=0.85.0`** — the picker reads pi-ai's Anthropic catalog, and Fable 5.1 needs Claude Code 2.1.251+, so `@anthropic-ai/claude-agent-sdk` goes to `^0.3.267` (PR #94) and `@anthropic-ai/sdk` to `^0.124.0` (types only). With an older pi-ai the catalog yields nothing and the picker comes up empty; the bridge now says which dependency to update.
- **Tests: repair two suites** — session-resume's AskClaude turns now run after the first provider exchange (a second "recall the words" exchange in one transcript made the API refuse the request: "safeguards flagged this message"), and the branch-summary mock stubs `registerTool`, which `activate()` calls when AskClaude is enabled globally (PR #95).

## 0.7.0 — 2026-08-08

- **BREAKING: AskClaude tool now off by default** — If you want to continue using the AskClaude tool, set `askClaude.enabled` to `true` in your config (see README.md).
- **New: mid-turn steering actually works (issue #39)** — a steer sent while a tool was running used to be stashed and replayed as a follow-up after Claude's whole turn finished. The prompt is now a long-lived streaming generator and the steer is written to CC's stdin (`priority: "next"`) before the tool result is released, so CC drains it at that tool boundary and acts on it in the same turn.
- **Fix: system prompt loading** — Claude Code now receives the same global and hierarchical `AGENTS.md` / `CLAUDE.md` files that Pi loads. Config settings`provider.appendSystemPrompt` / `provider.settingSources` are no longer needed and have been removed gone). Improved compatibility with for children agent (i.e. subagents) and for other extensions that modify the system prompt. Unhandled system prompt configurations should fail loudly rather than silently discarding instructions.
- **Fix: branch summarization ran through the live provider** — rewinding or forking with "summarize" runs through the *agent's* stream function, so unlike `/compact` the request reached this provider and the live Claude Code session rather than an isolated subprocess. The bridge now takes over `session_before_tree` the way it already took over `session_before_compact`.
- **Fix: `@file` mentions were lost when a session was rebuilt** — Claude Code expands an at-mention itself (unlike pi) and stores the file's contents as an `attachment` record in its own session file; pi never sees it, so a rebuild kept the prompt text and silently dropped the file the model was reasoning about. Expansions are now carried across. Requires cc-session-io `^0.4.0`.
- **Fix: images dropped from prompts and rebuilt sessions (issue #34)** — an image followed by a trailing text preview lost the image, and tool results carrying images were flattened to text whenever the bridge rewrote pi's history into a Claude Code session. Images survive both paths now.
- **Fix: session rebuilds could corrupt turn structure** — pi records one message per tool result, and `repairToolPairing` (applied inside `Session.importMessages`, so unavoidable) only pairs results sharing the user message right after their assistant message, so tool results past the first can become `[no tool result recorded]`; a turn's results are now collected into one message placed directly after its assistant message. Minor: a turn aborted before anything streamed was rebuilt as `[incompatible content omitted]` potentially misleading the agent into thinking it is missing something. Empty turns are dropped now, while genuinely filtered content keeps its slot and label. Rebuilds also incorrectly wrote pi's bare model id instead of the resolved CLI id, dropping the `[1m]` suffix (issue #42; minor metadata fix only, since `--model` was already correct).
- **Fix: errored turns could report as a successful stop** — CC flags failures with `is_error` on a result whose subtype is still `"success"`, so the bridge duplicated the error text and finalized normally (issue #43); failed results now end the turn with `stopReason: "error"`, and the compact-summary path no longer accepts an errored result. Separately, a turn that ended on a tool call has its pi stream closed, and the guard suppressing content events for a closed stream also swallowed the `result` message, so a 429 or overload mid-tool set no `stopReason` and logged nothing (part of issue #35). The no-event stream watchdog idea in #35 has not been addressed.
- **Fix: a reentrant subagent could disturb the parent's session** — the shared session cursor was written from whichever context delivered tool results, so a background subagent dragged the parent's cursor backwards and cost its next turn a full rebuild and a flushed prompt cache. Removal from the active-context set is now guarded like the cleanups beside it, and an orphaned tool result no longer resets the live top-level context's turn state.
- **Fix: bridge could deadlock on a tool name Claude can't call** — Claude sometimes called `bash` instead of `mcp__custom-tools__bash`; CC rejected it with "No such tool available" and retried under a fresh tool_use id, but the bridge had already run the rejected call, so the retry's MCP handler waited on a result that never came. Calls for anything the bridge does not serve over MCP are now ignored. Rebuilt transcripts contributed to this by sometimes naming tools as `Bash`/`Read`/`Edit`/`Write` in past calls; those names now stay in the `mcp__custom-tools__` namespace.
- **Fix: nested tool schemas flattened (issue #44)** — converting pi schemas to Zod collapsed nested objects and dropped `anyOf`/`const`, so Claude saw only the top level of tools like `edit` and `subagent`. The MCP server now serves pi's JSON Schema verbatim.
- **Fix: tool results paired by call order** — MCP handlers took their `toolCallId` from a positional cursor, so a call arriving out of order silently paired its result with the wrong tool call. Now pairs by Claude's `_meta["claudecode/toolUseId"]` and fails loudly if it is absent.
- **Fix: Claude Code could write memory from bridge turns** — provider and AskClaude queries now disable auto-memory through the SDK; set `provider.autoMemoryEnabled` to `true` to opt in if you actually want it. Isolated compaction queries always disable it.
- **Tests: suites now drive the real code** — `tests/lib/record-sdk-streams.mjs` captures verbatim SDK streams (scrubbed, and refusing any fixture the username survived) for `tests/unit-stream-replay.mjs`, replacing hand-written messages that missed the `system/status` and `rate_limit_event` frames a real stream carries. `tests/int-shutdown-kills-cc.mjs` pins that a pi shutdown and a user abort each reap the Claude Code subprocess with a tool call in flight.
- **Tests: correctness audit tooling** — `diag/audit-{transcripts,cache,warnings}.mjs` scan session transcripts and the bridge log for silent data loss, prefix-cache breaks and stranded tool handlers, gated on `--since`; `diag/replay-write-path.mjs` replays any pi session through the rebuild. `tests/int-cc-contracts.mjs` pins the undocumented Claude Code behavior the bridge depends on against the installed SDK, and `tests/unit-convert-determinism.mjs` pins that a rebuild is deterministic and extends the previous transcript rather than rewriting it.
- **Internal: trim redundant dependencies** — pi bundles typebox and its extension loader always aliases the import to that copy, so shipping our own only made consumers install a redundant one that pi ignores. Now `peerDependencies: "*"` plus a devDependency for typechecking, as pi's packaging docs require; dev peers track pi 0.83.0. `@anthropic-ai/sdk` moves to devDependencies for the same reason — it is only ever imported for types.

## 0.6.3 — 2026-07-26

- **Add: claude-opus-5 model** — Claude Opus 5 is selectable via `/model` and the `opus` shortcut now points to it.
- **Bump: pi >=0.82.1** — required for the `claude-opus-5` model catalog entry.
- **Internal: remove obsolete QueryContext stack** — remove the unused push/pop/depth infrastructure superseded by `activeQueryContexts`.

## 0.6.2 — 2026-07-06

- **Fix: Sonnet 5 and Fable 5 with 1M context** — bare model IDs (`claude-sonnet-5`, `claude-fable-5`) are 200K context. Must pass `[1m]` suffix for both, similar to Opus 4.8.
- **Fix: xhigh thinking level hidden for Sonnet 5 and Sonnet 4.6 (issue #32)** — pi-ai ships no `thinkingLevelMap` for these models, and pi's `getSupportedThinkingLevels` requires an explicit mapping to show `xhigh` in the picker. This is a workaround for https://github.com/earendil-works/pi/issues/6371

## 0.6.1 — 2026-07-01

- **Add: claude-fable-5 and claude-sonnet-5 models** — Anthropic's Claude Fable 5 (released 2026-06-09) and Sonnet 5 (released 2026-06-30) are now selectable via `/model`. Both force adaptive thinking. The `fable` and `sonnet` shortcuts resolve to these new models.
- **Bump: pi-ai >=0.80.3** — required for claude-fable-5 and claude-sonnet-5 model catalog entries.

## 0.6.0 — 2026-06-29

- **Fix: `/compact` hang (issue #18)** — the bridge now owns compaction for claude-bridge models, running split-turn summaries as isolated Claude Code subprocesses instead of routing them through the live provider stream. File ops (`<read-files>`/`<modified-files>`) carry forward across compactions. If compaction fails it is cancelled with a notification rather than falling back to the buggy native path.
- **Fix: subagent routing (issue #19)** — provider calls from subagents while a parent query is active now start a nested query instead of being mistaken for empty tool-result delivery.
- **Fix: session preservation across `/compact` and tree nav (issue #25)** — the main Claude Code session is no longer clobbered by shorter synthetic contexts (compact summaries) or stale post-rewrite history.
- **Add: plan-aware 1M context (issue #24)** — new `provider.plan` (default `"pro"`) and `provider.longContextExtraUsage` config. See README for which models get 1M on which plan.
- **Add: reasoning token tracking** — Claude Code `reasoning_tokens`/`thinking_tokens` are preserved on pi usage objects and in debug logs.
- **Bump: pi 0.80 APIs** — compat catalog import, `CONFIG_DIR_NAME`, compaction metadata. Claude Agent SDK 0.2.x, TypeBox 1.3, tsx 4.22.

## 0.5.0 — 2026-06-05

- **Add: claude-opus-4-8 model** — migrated pi imports/dev peers from deprecated `@mariozechner/*` packages to `@earendil-works/*` 0.78.x so the official pi-ai registry supplies Opus 4.8. The `opus` shortcut now resolves to 4.8; 4.7/4.6 remain available for explicit pinning.
- **Docs: Agent SDK quota warning** — note Anthropic's announced June 15, 2026 Agent SDK billing/quota change.
- **Tests: isolate AskClaude config** — AskClaude integration tests now use project-local test config so they are unaffected by a user's global `askClaude.enabled` setting.
- **Tests: harden shell integration tests** — use explicit alternate provider/model settings and pre-increment counters under `set -e`.

## 0.4.0 — 2026-05-04

- **Fix: Opus 4.7 + xhigh sent wrong effort to SDK** — pi-ai 0.72 ships per-model `thinkingLevelMap` overrides (e.g. `claude-opus-4-7` declares `xhigh→xhigh`, not `xhigh→max`), but our hardcoded `REASONING_TO_EFFORT` table ignored them. Effort lookup now consults `model.thinkingLevelMap` first, falls back to the table for older pi-ai or unmapped levels. Forwarded `thinkingLevelMap` through `buildModels` projection.
- **Fix: zero out model cost in `buildModels`** — per-token pricing in the footer was wrong because models inherited pi-ai's non-zero cost fields, which pi then multiplied by the huge token counts from the SDK. Now explicitly zeroed so pi's footer shows no cost.
- **Use `tools: []` instead of `disallowedTools` blocklist** — switch from blocking specific tools to explicitly passing an empty tools list, preventing any new default tools from silently leaking into bridge sessions.
- **Disable CC-side autocompact (`DISABLE_AUTO_COMPACT=1`)** — pi already owns context management and propagates its own `/compact` to CC. Letting CC autocompact too double-flushed the prompt cache and raced pi's threshold; manual `/compact` in CC is unaffected.
- **Fix: pi `/compact` no longer triggers CC autocompact-thrashing (issue #8)** — pi's compaction shrinks its messages array, but `syncSharedSession`'s REUSE check (`slice(cursor)`) silently returned `[]`, so the bridge kept `--resume`ing the pre-compact CC session JSONL. Over long sessions CC's own autocompact then refilled within 3 turns and tripped its anti-thrashing guard. Now subscribes to pi's `session_compact` event and forces the next sync down the REBUILD path so CC sees the post-compact history. Also subscribes to `session_tree` (branch nav has the same shape).
- **Refactor: split `needsRebuild` into `needsRebuild` + `forceRotate`** — only the abort case needs UUID rotation (to dodge late writes from the dying CC subprocess). Compact/tree now rebuild in place, preserving the sessionId and not leaking orphan JSONL files into `~/.claude/projects/`.
- **Block user-installed MCP servers from leaking into bridge sessions** — pass `--strict-mcp-config` unconditionally and set `ENABLE_CLAUDEAI_MCP_SERVERS=0` in the spawned CC env, suppressing both filesystem (`~/.claude.json`, `.mcp.json`) and claude.ai cloud MCP servers. Override with `provider.strictMcpConfig: false`.
- **Consolidate config** — SDK plumbing (`appendSystemPrompt`, `settingSources`, `strictMcpConfig`) moved from `~/.pi/agent/settings.json` (`claudeAgentSdkProvider` block) to a `provider` block in `~/.pi/agent/claude-bridge.json`. Old location no longer read. Drop deprecated, unsafe `maxHistoryMessages`.
- **Bump deps** — `@anthropic-ai/claude-agent-sdk` → ^0.2.126; migrate to TypeBox 1.x (new import paths per pi-mono 0.69); pi devDeps → ^0.72.1. Extract `registerTool` schemas to const with explicit `<typeof params>` generic to avoid TS2589 deep-instantiation under TypeBox 1.x.
- **Internal: move sources into `src/`** — `index.ts` and the extracted modules now live under `src/`; screenshots under `assets/`. `pi.extensions` and published `files` updated accordingly.

## 0.3.1 — 2026-04-18

- **Fix: empty thinking blocks on Opus 4.7** — Opus 4.7 silently changed default `thinking.display` from `"summarized"` to `"omitted"`, so streams emitted `thinking_start` + `signature_delta` with zero `thinking_delta` events, leaving `ThinkingBlock.thinking == ""`. Now pass `--thinking-display=summarized` via `extraArgs` whenever `effort` is set (both provider and AskClaude paths). Bump `@anthropic-ai/claude-agent-sdk` to ^0.2.111 (required for Opus 4.7 + `--thinking-display` CLI flag). See [anthropics/claude-agent-sdk-python#830](https://github.com/anthropics/claude-agent-sdk-python/pull/830).
- **Fix: `cachePct` debug metric misleading** — denominator was `input + cacheRead`, so once a conversation warmed up (tiny `input`, huge `cacheRead`) every turn rounded to 100% — even turns that rebuilt the cache from scratch. Now `cacheRead / (input + cacheRead + cacheWrite)`, so cache-rebuild turns show a low percentage.
- **Internal: extract pure modules from `index.ts`** — split `models`, `skills`, `session-verify`, `extract-tool-results`, and `query-state` into their own TS files with real unit tests (no more `.js`+`.d.ts` mirror drift). Add `typecheck` script, `typescript` + `tsx` devDeps; test scripts run via `--import tsx`.

## 0.3.0 — 2026-04-17

- **Add: claude-opus-4-7 model** — Added `claude-opus-4-7` as a selectable model. The `opus` shortcut now resolves to 4.7 by default; 4.6 remains available for explicit pinning. Bumped `@mariozechner/pi-ai` to ^0.67.6 to include official model definitions (removed fallback).
- **Refactor: QueryContext class replaces module-level state** — 12 mutable `let` variables + manual `SavedQueryState` push/pop replaced with a `QueryContext` class and context stack. Adding new per-query state is now 1 property instead of 6 edit sites. Fixes `deferredUserMessages` not being isolated across reentrant queries (subagent could consume parent's deferred steers). MCP handlers now close over captured context, abort handler captures context at the correct point after push.
- **Fix: MODELS baseUrl leak** — the MODELS array exported to pi's provider registration now projects only the fields pi needs (id/name/reasoning/input/cost/contextWindow/maxTokens), stripping pi-ai's `baseUrl`/`api`/`provider`/`headers` so they can't shadow the values `registerProvider` supplies.
- **Internal: `repairToolPairing` moved to cc-session-io 0.3.0**; convert logic extracted to `convert.js` with `convert.d.ts` types; various dead-code / type-safety cleanup.

## 0.2.0 — 2026-04-15

- **Fix: stale cursor after tool-using first turn (issue #4)** — after the first turn used tools, the session cursor pointed at the wrong message, causing Claude to re-process stale context. Now correctly advances past all tool_result blocks.
- **Fix: session resume on symlinked paths / CLAUDE_CONFIG_DIR** — cc-session-io now resolves symlinks (realpathSync + NFC) and honors `CLAUDE_CONFIG_DIR`, matching how Claude Code resolves session paths. Fixes "No conversation found" on macOS symlinked dirs. Bump cc-session-io → 0.2.0.
- **Verify-after-write for session files** — warns with diagnostic context if the written session file doesn't round-trip correctly, instead of letting Claude silently resume a corrupt session.
- **Session rebuild preserves sessionId** — provider switches no longer churn UUIDs.
- **CC CLI debug capture** — `CLAUDE_BRIDGE_DEBUG=1` now also writes Claude Code's own debug stream to `~/.pi/agent/cc-cli-logs/`, one file per query.
- **Fix: debug() logged Error objects as `{}`** — now formats with message and stack.
- **Repair orphan tool_use/tool_result pairs before import** — prevents potential API 400s when history starts mid-turn after a provider switch.

## 0.1.6 — 2026-04-10

- **Fix: steer messages during tool execution now reach Claude** — when a user sends a steer while a tool is executing, pi injects it into context alongside the tool result. The bridge previously only processed tool results in this path, silently dropping the steer. Now detected and replayed as a continuation query after the current query completes.
- **Fix: "No conversation found with session ID" in dirs with dots/underscores/spaces** — bump `cc-session-io` to 0.1.2; `projectPathToHash` now matches the CLI's sanitization (`/[^a-zA-Z0-9]/g` → `-`) instead of only replacing slashes
- **Fix: steer/followUp during tool execution no longer hangs** — `extractAllToolResults` now walks past injected user messages instead of stopping at them
- **ID-based tool result matching** — tool results are matched to MCP handlers by `toolCallId` instead of FIFO position; eliminates silent wrong-result delivery if order diverges
- Add integration tests for tool execution scenarios (normal, followUp, steer, parallel+steer, abort) with auto-restart on failure
- Add `defaultIsolated` config option for AskClaude
- Remove skill path aliasing (`.pi/` → `.claude/` round-trip); pass through real paths instead
- Rewrite skills block to reference MCP-bridged read tool (`mcp__custom-tools__read`)
- **Fix: AskClaude action summary showed raw SDK tool names** — normalize `mcp__custom-tools__*` and SDK names at creation; hide redundant `BashOutput` and recursive `AskClaude`; collapse only consecutive same-tool calls
