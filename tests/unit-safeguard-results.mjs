/**
 * provider.permissionMode "auto": the query runs in auto mode with a PreToolUse hook
 * that allows every call, and each verdict in a message_delta's safeguard_results
 * goes out as "claude-bridge:safeguard" on the event bus of the query's pi session.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { globalConfigPath } from "../src/config.js";
import { QueryContext } from "../src/query-state.js";
import activate, { __test } from "../src/index.js";

// Only the first activation in a process registers the provider. Later ones share its
// streamSimple, and each sets the module's provider settings.
let providerConfig;

/** Activate the extension with `provider` as its config, as pi does for each session,
 *  and start a pi session of id `sessionId` on it when one is given.
 *  @returns the events that session's bus got */
function activateWith(provider, sessionId) {
	mkdirSync(getAgentDir(), { recursive: true });
	writeFileSync(globalConfigPath(), JSON.stringify({ provider }));
	const handlers = {};
	const emitted = [];
	activate({
		on: (name, fn) => { (handlers[name] ??= []).push(fn); },
		registerProvider: (_name, config) => { providerConfig = config; },
		registerTool: () => {},
		events: { emit: (name, data) => emitted.push({ name, data }) },
	});
	rmSync(globalConfigPath());
	if (sessionId !== undefined) {
		for (const fn of handlers.session_start) fn({ reason: "startup" }, { cwd: process.cwd(), sessionManager: { getSessionId: () => sessionId }, modelRegistry: { getProvider: () => providerConfig } });
	}
	return emitted;
}

/** The options the provider passes to query() for one prompt. */
async function queryOptions() {
	let captured;
	__test.setQuery(({ options }) => {
		captured = options;
		const gen = (async function* () {
			yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume };
			yield { type: "result", subtype: "success", is_error: false, result: "ok" };
		})();
		gen.interrupt = async () => {};
		gen.close = () => {};
		return gen;
	});
	await providerConfig.streamSimple(
		providerConfig.models[0],
		{ messages: [{ role: "user", content: "hi", timestamp: 0 }], tools: [] },
		{ sessionId: `s-permission-${Math.random()}` },
	).result();
	return captured;
}

/** Run one message_delta with `delta` through a query of pi session `piSessionId`. */
async function consumeDelta(piSessionId, delta) {
	const model = { api: "anthropic-messages", provider: "anthropic", id: "test-model" };
	const c = new QueryContext();
	c.currentPiStream = { push: () => {}, end: () => {} };
	c.resetTurnState(model);
	c.piSessionId = piSessionId;
	async function* gen() { yield { type: "stream_event", event: { type: "message_delta", delta } }; }
	await __test.consumeQuery(gen(), new Map(), model, () => false, c);
}

const verdicts = (status) => ({ stop_reason: "tool_use", safeguard_results: [{ type: "dangerous_tool_use", status }] });

afterEach(() => __test.setQuery(null));

describe("permissionMode", () => {
	it("runs in bypassPermissions without hooks when unset", async () => {
		activateWith({});
		const options = await queryOptions();
		assert.equal(options.permissionMode, "bypassPermissions");
		assert.equal(options.hooks, undefined);
	});

	it("runs in auto mode with a PreToolUse hook that allows every call", async () => {
		activateWith({ permissionMode: "auto" });
		const options = await queryOptions();
		assert.equal(options.permissionMode, "auto");
		const [matcher] = options.hooks.PreToolUse;
		const output = await matcher.hooks[0]({ hook_event_name: "PreToolUse", tool_name: "mcp__custom-tools__bash", tool_input: {} });
		assert.deepEqual(output, { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });
	});
});

describe("safeguard_results", () => {
	it("emits each evaluated verdict on the query's session bus only", async () => {
		const emittedA = activateWith({ permissionMode: "auto" }, "pi-a");
		const emittedB = activateWith({ permissionMode: "auto" }, "pi-b");
		await consumeDelta("pi-a", verdicts({
			type: "available",
			tool_uses: {
				toolu_1: { type: "evaluated", outcome: "not_flagged" },
				toolu_2: { type: "evaluated", outcome: "flagged", cited_rule: "rule text" },
				toolu_3: { type: "skipped" },
			},
		}));
		assert.deepEqual(emittedA, [
			{ name: "claude-bridge:safeguard", data: { toolCallId: "toolu_1", outcome: "not_flagged" } },
			{ name: "claude-bridge:safeguard", data: { toolCallId: "toolu_2", outcome: "flagged", citedRule: "rule text" } },
		]);
		assert.deepEqual(emittedB, []);
	});

	it("emits nothing for an unavailable result, another result type, or no session", async () => {
		const emitted = activateWith({ permissionMode: "auto" }, "pi-c");
		const evaluated = { toolu_1: { type: "evaluated", outcome: "flagged" } };
		await consumeDelta("pi-c", verdicts({ type: "unavailable", tool_uses: evaluated }));
		await consumeDelta("pi-c", { safeguard_results: [{ type: "other", status: { type: "available", tool_uses: evaluated } }] });
		await consumeDelta("pi-c", { stop_reason: "end_turn" });
		await consumeDelta(null, verdicts({ type: "available", tool_uses: evaluated }));
		assert.deepEqual(emitted, []);
	});
});
