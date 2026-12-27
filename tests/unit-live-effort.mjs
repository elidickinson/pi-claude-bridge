/**
 * A thinking level changed while a tool runs reaches the parked query before the
 * tool result does. The query used to keep the effort it started with, so the
 * change waited for the next prompt.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

const mod = await import("../src/index.js");
const { setQuery, resetSharedSession, activeQueryContexts } = mod.__test;
let providerConfig;
mod.default({
	on: () => {},
	registerProvider: (_name, config) => { providerConfig = config; },
});
const streamSimple = providerConfig.streamSimple;
const model = providerConfig.models.find((m) => m.reasoning);

const ev = (event) => ({ type: "stream_event", event });
const toolUse = (id) => [
	ev({ type: "message_start", message: { id: `msg_${id}`, usage: {} } }),
	ev({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "mcp__custom-tools__read", input: {} } }),
	ev({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"a"}' } }),
	ev({ type: "content_block_stop", index: 0 }),
	ev({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} }),
	ev({ type: "message_stop" }),
];

let clock = 0;
const user = (t) => ({ role: "user", content: t, timestamp: clock++ });
const toolResult = (id) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "ok" }], timestamp: clock++ });
const tools = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
const settle = () => new Promise((r) => setTimeout(r, 30));

let order;
let applyFlagSettings;
beforeEach(() => {
	resetSharedSession();
	activeQueryContexts.clear();
	order = [];
	applyFlagSettings = async (settings) => {
		await new Promise((r) => setTimeout(r, 5));
		order.push(settings.effortLevel);
	};
	setQuery(({ prompt, options }) => {
		const gen = (async function* () {
			const first = (await prompt[Symbol.asyncIterator]().next()).value;
			yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume };
			yield { ...first, isReplay: true, session_id: options.sessionId ?? options.resume };
			for (const step of toolUse("toolu_1")) yield step;
			await new Promise(() => {});
		})();
		gen.interrupt = async () => {};
		gen.close = () => {};
		gen.applyFlagSettings = (settings) => applyFlagSettings(settings);
		return gen;
	});
});
afterEach(() => setQuery(null));

/** Parks a query at a tool call, then delivers the result at another level. */
async function continueAt(first, second, sessionId) {
	const ask = user("read a");
	const parked = await streamSimple(model, { messages: [ask], tools }, { sessionId, reasoning: first }).result();
	assert.equal(parked.stopReason, "toolUse");
	const [c] = activeQueryContexts;
	c.pendingToolCalls.set("toolu_1", { toolName: "read", resolve: () => order.push("result") });
	streamSimple(model, { messages: [ask, parked, toolResult("toolu_1")], tools }, { sessionId, reasoning: second });
	await settle();
	return c;
}

describe("thinking level changed mid-turn", () => {
	it("applies the new effort before delivering the tool result", async () => {
		const c = await continueAt("low", "high", "effort-changed");
		assert.deepEqual(order, ["high", "result"]);
		assert.equal(c.effort, "high");
	});

	it("sends nothing when the level is unchanged", async () => {
		await continueAt("low", "low", "effort-same");
		assert.deepEqual(order, ["result"]);
	});

	it("still delivers the tool result when Claude Code refuses the change", async () => {
		applyFlagSettings = async () => { throw new Error("refused"); };
		const c = await continueAt("low", "high", "effort-refused");
		assert.deepEqual(order, ["result"]);
		assert.equal(c.effort, "low");
	});
});
