import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { USAGE_RESET_MAX_WAIT_MS, usageResetResumeAt } from "../src/rate-limit.js";

const mod = await import("../src/index.js");
const { __test } = mod;

let provider, shutdownHandlers = [];
function activate(providerConfig) {
	mkdirSync(getAgentDir(), { recursive: true });
	writeFileSync(join(getAgentDir(), "claude-bridge.json"), JSON.stringify({ provider: providerConfig }));
	shutdownHandlers = [];
	mod.default({
		on: (event, fn) => { if (event === "session_shutdown") shutdownHandlers.push(fn); },
		registerProvider: (_id, value) => { provider = value; },
	});
}
activate({});
const model = provider.models[0];

const NOW = 1_800_000_000_000;
const user = { role: "user", content: "hi", timestamp: 0 };
const ev = (event) => ({ type: "stream_event", event });
const rejected = (resetsAt) => [
	{ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour" } },
	{ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your limit · resets 6:30pm" }] } },
	{ type: "result", subtype: "success", is_error: true, result: "You've hit your limit · resets 6:30pm" },
];
const answered = [
	ev({ type: "message_start", message: { id: "msg_text", usage: {} } }),
	ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
	ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } }),
	ev({ type: "content_block_stop", index: 0 }),
	ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} }),
	ev({ type: "message_stop" }),
	{ type: "result", subtype: "success", is_error: false, result: "done" },
];

const toolUse = [
	ev({ type: "message_start", message: { id: "msg_tool", usage: {} } }),
	ev({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "mcp__custom-tools__read", input: {} } }),
	ev({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"a"}' } }),
	ev({ type: "content_block_stop", index: 0 }),
	ev({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} }),
	ev({ type: "message_stop" }),
];

let launches, notices, waitQueue;
function nextWait() {
	return new Promise((resolve) => { waitQueue.push(resolve); });
}
// Function steps pause the stream to simulate Claude Code waiting on a tool result.
function scriptQueries(...scripts) {
	__test.setQuery(({ options }) => {
		const script = scripts[launches++];
		const gen = (async function* () {
			yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume };
			for (const step of script) {
				if (typeof step === "function") await step();
				else yield step;
			}
		})();
		gen.interrupt = async () => {};
		gen.close = () => {};
		return gen;
	});
}

beforeEach(() => {
	launches = 0;
	notices = [];
	waitQueue = [];
	__test.setPiUI({
		notify: (message) => {
			notices.push(message);
			if (message.includes("waiting to retry")) waitQueue.shift()?.();
		},
	});
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
});

afterEach(() => {
	mock.timers.reset();
	__test.setQuery(null);
	__test.setPiUI(null);
	__test.resetSharedSession();
	activate({});
});

async function drain(stream) {
	const events = [];
	for await (const event of stream) events.push(event.type);
	return { events, output: await stream.result() };
}

describe("usageResetResumeAt", () => {
	it("adds 30-90s jitter after a reset within the 24h cap", () => {
		const resetSec = NOW / 1000 + 600;
		assert.equal(usageResetResumeAt({ resetsAt: resetSec }, NOW, () => 0), NOW + 600_000 + 30_000);
		assert.equal(usageResetResumeAt({ resetsAt: resetSec }, NOW, () => 0.5), NOW + 600_000 + 60_000);
		assert.equal(usageResetResumeAt({ resetsAt: NOW / 1000 + USAGE_RESET_MAX_WAIT_MS / 1000 }, NOW, () => 0), NOW + USAGE_RESET_MAX_WAIT_MS + 30_000);
	});

	it("anchors slightly past resets to now instead of scheduling in the past", () => {
		assert.equal(usageResetResumeAt({ resetsAt: NOW / 1000 - 10 }, NOW, () => 0), NOW + 30_000);
	});

	it("rejects missing, non-positive, non-finite, or over-24h reset times", () => {
		for (const resetsAt of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, NOW / 1000 + USAGE_RESET_MAX_WAIT_MS / 1000 + 1]) {
			assert.equal(usageResetResumeAt({ resetsAt }, NOW, () => 0), undefined, `resetsAt=${resetsAt}`);
		}
		assert.equal(usageResetResumeAt(undefined, NOW, () => 0), undefined);
	});
});

describe("provider.waitForUsageReset", () => {
	it("retries the call after the window resets, showing pi no failure", async () => {
		activate({ waitForUsageReset: true });
		scriptQueries(rejected(NOW / 1000 + 600), answered);

		const waited = nextWait();
		const turn = drain(provider.streamSimple(model, { messages: [user] }, { sessionId: "pi-wait" }));
		await waited;
		assert.equal(launches, 1);
		mock.timers.tick(600_000 + 90_000);
		const { events, output } = await turn;

		assert.equal(launches, 2);
		assert.equal(output.stopReason, "stop", output.errorMessage);
		assert.ok(!events.includes("error"), `the rate-limited attempt never reaches pi: ${events}`);
	});

	it("retries a turn the limit hit after a tool call from its tool result", async () => {
		activate({ waitForUsageReset: true });
		let deliver;
		const delivered = new Promise((resolve) => { deliver = resolve; });
		scriptQueries([...toolUse, () => delivered, ...rejected(NOW / 1000 + 600)], answered);
		const tools = [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }];

		const first = await drain(provider.streamSimple(model, { messages: [user], tools }, { sessionId: "pi-wait-tool" }));
		assert.equal(first.output.stopReason, "toolUse");
		const result = { role: "toolResult", toolCallId: "toolu_1", toolName: "read", content: [{ type: "text", text: "file" }], isError: false, timestamp: 2 };
		const waited = nextWait();
		const turn = drain(provider.streamSimple(model, { messages: [user, first.output, result], tools }, { sessionId: "pi-wait-tool" }));
		deliver();
		await waited;
		mock.timers.tick(600_000 + 90_000);
		const { events, output } = await turn;

		assert.equal(launches, 2);
		assert.equal(output.stopReason, "stop", output.errorMessage);
		assert.ok(!events.includes("error"), `the rate-limited attempt never reaches pi: ${events}`);
	});

	it("ends the wait when pi aborts the run", async () => {
		activate({ waitForUsageReset: true });
		scriptQueries(rejected(NOW / 1000 + 600), answered);
		const abort = new AbortController();

		const waited = nextWait();
		const turn = drain(provider.streamSimple(model, { messages: [user] }, { sessionId: "pi-wait-abort", signal: abort.signal }));
		await waited;
		abort.abort();
		const { output } = await turn;

		assert.equal(output.stopReason, "aborted");
		assert.equal(launches, 1);
	});

	it("cancels only the shutting-down session's wait on session_shutdown", async () => {
		activate({ waitForUsageReset: true });
		scriptQueries(rejected(NOW / 1000 + 600), rejected(NOW / 1000 + 600), answered);

		const waitedA = nextWait();
		const turnA = drain(provider.streamSimple(model, { messages: [user] }, { sessionId: "pi-shutdown-a" }));
		await waitedA;

		const waitedB = nextWait();
		const turnB = drain(provider.streamSimple(model, { messages: [user] }, { sessionId: "pi-shutdown-b" }));
		await waitedB;

		for (const fn of shutdownHandlers) fn({}, { sessionManager: { getSessionId: () => "pi-shutdown-a" } });
		const resultA = await turnA;
		assert.equal(resultA.output.stopReason, "aborted");

		mock.timers.tick(600_000 + 90_000);
		const resultB = await turnB;
		assert.equal(resultB.output.stopReason, "stop", resultB.output.errorMessage);
		assert.equal(launches, 3);
	});

	it("cancels a wait when session_shutdown runs on another module instance", async () => {
		activate({ waitForUsageReset: true });
		scriptQueries(rejected(NOW / 1000 + 600), answered);

		const waited = nextWait();
		const turn = drain(provider.streamSimple(model, { messages: [user] }, { sessionId: "pi-shutdown-other-instance" }));
		await waited;

		const childMod = await import(`../src/index.js?subagent=${Date.now()}`);
		const childShutdownHandlers = [];
		childMod.default({
			on: (event, fn) => { if (event === "session_shutdown") childShutdownHandlers.push(fn); },
			registerProvider: () => {},
		});
		for (const fn of childShutdownHandlers) fn({}, { sessionManager: { getSessionId: () => "pi-shutdown-other-instance" } });

		const { output } = await turn;
		assert.equal(output.stopReason, "aborted");
		assert.equal(launches, 1);
	});

	it("stops after 3 waits and surfaces the 4th rejection", async () => {
		activate({ waitForUsageReset: true });
		scriptQueries(
			rejected(NOW / 1000 + 60),
			rejected(NOW / 1000 + 240),
			rejected(NOW / 1000 + 420),
			rejected(NOW / 1000 + 600),
		);

		let waited = nextWait();
		const turn = drain(provider.streamSimple(model, { messages: [user] }, { sessionId: "pi-wait-cap" }));
		for (let i = 0; i < 3; i++) {
			await waited;
			if (i < 2) waited = nextWait();
			mock.timers.tick(180_000);
		}
		const { events, output } = await turn;

		assert.equal(launches, 4);
		assert.equal(output.stopReason, "error");
		assert.match(output.errorMessage, /quota exceeded/);
		assert.ok(events.includes("error"));
	});

	it("does not retry when output was already streamed before the rate-limit failure", async () => {
		activate({ waitForUsageReset: true });
		const partialThenRejected = [
			ev({ type: "message_start", message: { id: "msg_partial", usage: {} } }),
			ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
			ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "half" } }),
			...rejected(NOW / 1000 + 60),
		];
		scriptQueries(partialThenRejected, answered);

		const { events, output } = await drain(provider.streamSimple(model, { messages: [user] }, { sessionId: "pi-wait-partial" }));

		assert.equal(launches, 1);
		assert.equal(output.stopReason, "error");
		assert.ok(events.includes("text_delta"));
		assert.ok(!notices.some((n) => n.includes("waiting to retry")));
	});

	it("does not wait when an earlier overage-served rejection precedes an unrelated error", async () => {
		activate({ waitForUsageReset: true });
		let deliver;
		const delivered = new Promise((resolve) => { deliver = resolve; });
		const overageThenServerError = [
			{ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: NOW / 1000 + 600, rateLimitType: "five_hour", isUsingOverage: true, overageStatus: "allowed" } },
			...toolUse,
			() => delivered,
			{ type: "result", subtype: "success", is_error: true, result: "API Error: 500 Internal server error" },
		];
		scriptQueries(overageThenServerError, answered);
		const tools = [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }];

		const first = await drain(provider.streamSimple(model, { messages: [user], tools }, { sessionId: "pi-wait-overage" }));
		assert.equal(first.output.stopReason, "toolUse");
		const result = { role: "toolResult", toolCallId: "toolu_1", toolName: "read", content: [{ type: "text", text: "file" }], isError: false, timestamp: 2 };
		const turn = drain(provider.streamSimple(model, { messages: [user, first.output, result], tools }, { sessionId: "pi-wait-overage" }));
		deliver();
		const { output } = await turn;

		assert.equal(launches, 1);
		assert.equal(output.stopReason, "error");
		assert.equal(output.errorMessage, "API Error: 500 Internal server error");
		assert.ok(!notices.some((n) => n.includes("waiting to retry")));
	});

	it("wakes promptly when wall clock jumps past the reset after system sleep", async () => {
		activate({ waitForUsageReset: true });
		scriptQueries(rejected(NOW / 1000 + 3600), answered);

		const waited = nextWait();
		const turn = drain(provider.streamSimple(model, { messages: [user] }, { sessionId: "pi-wait-sleep" }));
		await waited;
		mock.timers.setTime(NOW + 3_600_000 + 90_000);
		mock.timers.tick(60_000);
		const { output } = await turn;

		assert.equal(launches, 2);
		assert.equal(output.stopReason, "stop", output.errorMessage);
	});

	it("fails the turn when resetsAt is missing or zero", async () => {
		activate({ waitForUsageReset: true });
		for (const resetsAt of [undefined, 0]) {
			launches = 0;
			scriptQueries(rejected(resetsAt), answered);
			const { output } = await drain(provider.streamSimple(model, { messages: [user] }, { sessionId: `pi-wait-bad-${resetsAt}` }));
			assert.equal(output.stopReason, "error");
			assert.equal(launches, 1);
		}
	});

	it("fails the turn when the window resets more than a day out", async () => {
		activate({ waitForUsageReset: true });
		scriptQueries(rejected(NOW / 1000 + 2 * 86_400), answered);

		const { output } = await drain(provider.streamSimple(model, { messages: [user] }, { sessionId: "pi-wait-far" }));

		assert.equal(output.stopReason, "error");
		assert.match(output.errorMessage, /quota exceeded/);
		assert.equal(launches, 1);
	});

	it("is off by default and ignores non-boolean truthy values", async () => {
		for (const config of [{}, { waitForUsageReset: "false" }]) {
			launches = 0;
			notices = [];
			activate(config);
			scriptQueries(rejected(NOW / 1000 + 600), answered);

			const { output } = await drain(provider.streamSimple(model, { messages: [user] }, { sessionId: `pi-wait-off-${JSON.stringify(config)}` }));

			assert.equal(output.stopReason, "error");
			assert.equal(launches, 1);
			assert.ok(!notices.some((n) => n.includes("waiting to retry")));
		}
	});
});
