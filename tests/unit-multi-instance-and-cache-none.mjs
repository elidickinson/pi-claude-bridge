/**
 * Multi-instance lifecycle isolation and cacheRetention:"none" routing guards:
 * 1. session_start and same-cwd subagent session_shutdown must not clear
 *    ACTIVE_STREAM_SIMPLE_KEY while a parent session remains live or parked,
 *    preventing a worktree subagent's fresh module instance from clobbering
 *    the parent's streamSimple registration.
 * 2. session_shutdown on a worktree module instance must close parked queries
 *    on the serving module instance via global closeSessionHooks, and agent_start
 *    must share rejectedToolCalls across module instances.
 * 3. cacheRetention:"none" (e.g. PI_CACHE_RETENTION=none) must only route
 *    single-message toolless text summaries to isolatedStreamFn, preserving full
 *    history, tools, and images on regular provider calls.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";

const PROVIDER_ID = "claude-bridge";
const ACTIVE_KEY = Symbol.for("claude-bridge:activeStreamSimple");

const inst1 = await import("../src/index.js?pcb09-inst1");
const inst2 = await import("../src/index.js?pcb09-inst2");

const MODEL = {
	id: "claude-haiku-4-5",
	name: "Claude Haiku 4.5",
	api: "claude-bridge",
	provider: "claude-bridge",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 64_000,
};

function mount(mod, sharedRegistry) {
	const handlers = new Map();
	const registrations = [];
	mod.default({
		on: (event, fn) => {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerProvider: (name, config) => {
			registrations.push({ name, config });
			sharedRegistry.set(name, config);
		},
	});
	const emit = (event, payload, sessionId) => {
		const ctx = {
			cwd: "/tmp",
			hasUI: false,
			sessionManager: { getSessionId: () => sessionId },
			modelRegistry: { getProvider: (id) => sharedRegistry.get(id) },
		};
		for (const fn of handlers.get(event) ?? []) fn(payload, ctx);
	};
	return { registrations, emit };
}

afterEach(() => {
	inst1.__test.setQuery(null);
	inst2.__test.setQuery(null);
	inst1.__test.resetSharedSession();
	inst2.__test.resetSharedSession();
	globalThis[ACTIVE_KEY] = undefined;
});

describe("multi-instance lifecycle and cacheRetention:none routing", () => {
	it("keeps ACTIVE_STREAM_SIMPLE_KEY pinned across session_start and subagent shutdown, and fans out closeSessionQueries across instances", async () => {
		globalThis[ACTIVE_KEY] = undefined;
		const sharedRegistry = new Map();

		// 1. Instance 1 activates and starts parent-session + same-cwd child-session
		const m1 = mount(inst1, sharedRegistry);
		assert.equal(m1.registrations.length, 1);
		const parentStreamFn = sharedRegistry.get(PROVIDER_ID).streamSimple;
		assert.equal(globalThis[ACTIVE_KEY], parentStreamFn);

		m1.emit("session_start", { reason: "new" }, "parent-session");
		assert.equal(globalThis[ACTIVE_KEY], parentStreamFn, "session_start:new must not clear ACTIVE_STREAM_SIMPLE_KEY");

		m1.emit("session_start", { reason: "new" }, "same-cwd-subagent");
		m1.emit("session_shutdown", { reason: "quit" }, "same-cwd-subagent");
		assert.equal(globalThis[ACTIVE_KEY], parentStreamFn, "subagent shutdown must not clear ACTIVE_STREAM_SIMPLE_KEY while parent lives");

		// 2. A fresh worktree module instance (inst3) loads while parent-session is still active:
		//    it must NOT clobber sharedRegistry's streamSimple at activation OR session_start!
		const inst3 = await import("../src/index.js?pcb09-inst3");
		const m3 = mount(inst3, sharedRegistry);
		assert.equal(m3.registrations.length, 0, "fresh worktree instance must not overwrite active provider at load");
		m3.emit("session_start", { reason: "new" }, "worktree-subagent");
		assert.equal(sharedRegistry.get(PROVIDER_ID).streamSimple, parentStreamFn, "shared modelRegistry keeps parent streamSimple");

		// 3. Simulate a parked terminate:true query for worktree-subagent inside Instance 1 (the serving instance)
		let stopped = false;
		const fakeParked = {
			piSessionId: "worktree-subagent",
			activeQuery: {},
			discarded: false,
			pendingToolCalls: new Map(),
			pendingResults: new Map(),
			turnToolCallIds: [],
			promptStream: null,
			commitRecording: () => {},
			releasePendingToolCalls: () => {},
			stopProcess: () => { stopped = true; },
		};
		inst1.__test.activeQueryContexts.add(fakeParked);

		// Shutting down worktree-subagent on m3 (Instance 3) must close the parked query in Instance 1!
		m3.emit("session_shutdown", { reason: "quit" }, "worktree-subagent");
		assert.equal(stopped, true, "cross-instance session_shutdown must stop parked query in serving instance");
		assert.equal(inst1.__test.activeQueryContexts.has(fakeParked), false);

		// 4. Once parent-session finally shuts down too, ACTIVE_STREAM_SIMPLE_KEY clears for /reload
		m1.emit("session_shutdown", { reason: "quit" }, "parent-session");
		assert.equal(globalThis[ACTIVE_KEY], undefined, "sole remaining session shutdown clears ACTIVE_STREAM_SIMPLE_KEY for /reload");
	});

	it("routes cacheRetention:'none' to isolated summary ONLY for single-message toolless text summaries", async () => {
		globalThis[ACTIVE_KEY] = undefined;
		const sharedRegistry = new Map();
		mount(inst1, sharedRegistry);
		const streamSimple = sharedRegistry.get(PROVIDER_ID).streamSimple;

		const launches = [];
		inst1.__test.setQuery(({ prompt, options }) => {
			launches.push({ prompt, options });
			const sid = options.sessionId ?? options.resume ?? "00000000-0000-4000-8000-000000000099";
			const q = (async function* () {
				if (typeof prompt !== "string") {
					for await (const _ of prompt) break;
				}
				yield { type: "system", subtype: "init", session_id: sid };
				yield { type: "result", subtype: "success", is_error: false, session_id: sid, result: "ok" };
			})();
			q.interrupt = async () => {};
			q.close = () => {};
			return q;
		});

		// A) True one-off summary (1 text user message, no tools) -> isolated summary (persistSession: false, string prompt)
		const summaryRes = await streamSimple(
			MODEL,
			{ systemPrompt: "Summarize.", messages: [{ role: "user", content: [{ type: "text", text: "summarize this" }], timestamp: 1 }] },
			{ cacheRetention: "none", sessionId: "s-summary" },
		).result();
		assert.equal(summaryRes.stopReason, "stop", summaryRes.errorMessage);
		assert.equal(launches[0].options.persistSession, false, "one-off summary routes to isolatedStreamFn");
		assert.equal(typeof launches[0].prompt, "string");

		// B) Tool-using conversation with PI_CACHE_RETENTION=none -> full provider path (MCP servers preserved!)
		const readTool = { name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } };
		const toolRes = await streamSimple(
			MODEL,
			{
				systemPrompt: "Agent.",
				messages: [{ role: "user", content: [{ type: "text", text: "use read" }], timestamp: 2 }],
				tools: [readTool],
			},
			{ cacheRetention: "none", sessionId: "s-tools" },
		).result();
		assert.equal(toolRes.stopReason, "stop", toolRes.errorMessage);
		assert.notEqual(launches[1].options.persistSession, false, "tool-bearing turn must not be shunted to isolatedStreamFn");
		assert.ok(launches[1].options.mcpServers?.["custom-tools"], "pi tools must be preserved when cacheRetention is none");

		// C) Multi-turn conversation (without tools) with cacheRetention:"none" -> full provider path (history preserved!)
		const multiTurnRes = await streamSimple(
			MODEL,
			{
				systemPrompt: "Chat.",
				messages: [
					{ role: "user", content: [{ type: "text", text: "my secret codeword is ALBATROSS" }], timestamp: 1 },
					{ role: "assistant", content: [{ type: "text", text: "Noted." }], provider: PROVIDER_ID, timestamp: 2 },
					{ role: "user", content: [{ type: "text", text: "what was my codeword?" }], timestamp: 3 },
				],
			},
			{ cacheRetention: "none", sessionId: "s-multiturn" },
		).result();
		assert.equal(multiTurnRes.stopReason, "stop", multiTurnRes.errorMessage);
		assert.notEqual(launches[2].options.persistSession, false, "multi-turn history must not be dropped when cacheRetention is none");
		assert.ok(launches[2].options.resume, "prior conversation history must be imported and resumed");
	});
});
