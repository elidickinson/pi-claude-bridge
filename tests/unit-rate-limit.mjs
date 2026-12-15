/**
 * rate_limit_event → pi's onResponse, as the Anthropic API's unified rate-limit headers.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { QueryContext } from "../src/query-state.js";
import { rateLimitResponse } from "../src/rate-limit.js";

const mod = await import("../src/index.js");
const { __test } = mod;

const fixtureModel = {
	api: "anthropic-messages", provider: "anthropic", id: "claude-haiku-4-5",
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function fixture(name) {
	const path = new URL(`./fixtures/sdk-streams/${name}.jsonl`, import.meta.url);
	return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

describe("rateLimitResponse", () => {
	it("names each unified window with Claude Code's header abbreviation", () => {
		const { status, headers } = rateLimitResponse({
			status: "allowed",
			resetsAt: 1789770600,
			rateLimitType: "five_hour",
			unifiedWindows: {
				five_hour: { utilization: 0.14, resetsAt: 1789770600 },
				seven_day: { utilization: 0.01, resetsAt: 1790042400 },
				seven_day_overage_included: { utilization: 0.5, resetsAt: 1790042400 },
			},
		});

		assert.equal(status, 200);
		assert.deepEqual(headers, {
			"anthropic-ratelimit-unified-status": "allowed",
			"anthropic-ratelimit-unified-reset": "1789770600",
			"anthropic-ratelimit-unified-representative-claim": "five_hour",
			"anthropic-ratelimit-unified-5h-utilization": "0.14",
			"anthropic-ratelimit-unified-5h-reset": "1789770600",
			"anthropic-ratelimit-unified-7d-utilization": "0.01",
			"anthropic-ratelimit-unified-7d-reset": "1790042400",
			"anthropic-ratelimit-unified-7d_oi-utilization": "0.5",
			"anthropic-ratelimit-unified-7d_oi-reset": "1790042400",
		});
	});

	it("reports the event's own window when there are no unifiedWindows", () => {
		const { headers } = rateLimitResponse({
			status: "allowed_warning", resetsAt: 1789770600, rateLimitType: "five_hour", utilization: 0.92,
		});

		assert.equal(headers["anthropic-ratelimit-unified-5h-utilization"], "0.92");
		assert.equal(headers["anthropic-ratelimit-unified-5h-reset"], "1789770600");
	});

	it("prefers unifiedWindows over the event's own window", () => {
		const { headers } = rateLimitResponse({
			status: "allowed", resetsAt: 1789000000, rateLimitType: "five_hour", utilization: 0.9,
			unifiedWindows: { five_hour: { utilization: 0.14, resetsAt: 1789770600 } },
		});

		assert.equal(headers["anthropic-ratelimit-unified-5h-utilization"], "0.14");
		assert.equal(headers["anthropic-ratelimit-unified-5h-reset"], "1789770600");
	});

	it("reports an overage window, keeping the explicit overage reset", () => {
		const { headers } = rateLimitResponse({
			status: "allowed_warning", resetsAt: 1789000000, rateLimitType: "overage", utilization: 0.8, overageResetsAt: 1790812800,
		});

		assert.equal(headers["anthropic-ratelimit-unified-overage-utilization"], "0.8");
		assert.equal(headers["anthropic-ratelimit-unified-overage-reset"], "1790812800");
	});

	it("does not invent a window header for a claim the API has no window for", () => {
		const { headers } = rateLimitResponse({ status: "allowed_warning", rateLimitType: "seven_day_opus", utilization: 0.5 });

		assert.ok(!Object.keys(headers).some((h) => h.endsWith("-utilization")), JSON.stringify(headers));
	});

	it("keeps a window name Claude Code has no abbreviation for", () => {
		const { headers } = rateLimitResponse({ status: "allowed", unifiedWindows: { seven_day_opus: { utilization: 0.3 } } });

		assert.equal(headers["anthropic-ratelimit-unified-seven_day_opus-utilization"], "0.3");
	});

	it("reports a rejection in the headers, not the status code", () => {
		const { status, headers } = rateLimitResponse({
			status: "rejected", rateLimitType: "five_hour", overageStatus: "rejected", overageResetsAt: 1790812800,
		});

		assert.equal(status, 200);
		assert.equal(headers["anthropic-ratelimit-unified-status"], "rejected");
		assert.equal(headers["anthropic-ratelimit-unified-overage-status"], "rejected");
		assert.equal(headers["anthropic-ratelimit-unified-overage-reset"], "1790812800");
	});
});

describe("consumeQuery forwarding rate_limit_event", () => {
	afterEach(() => __test.resetRateLimitWarn());

	async function replay(messages, onResponse) {
		const c = new QueryContext();
		c.currentPiStream = { push: () => {}, end: () => {} };
		c.currentOnResponse = onResponse;
		c.resetTurnState(fixtureModel);
		async function* stream() { for (const m of messages) yield m; }
		await __test.consumeQuery(stream(), new Map(), fixtureModel, () => false, c);
		return c;
	}

	it("hands every recorded event to the provider call's onResponse", async () => {
		const messages = fixture("text");
		const events = messages.filter((m) => m.type === "rate_limit_event");
		const responses = [];

		await replay(messages, (response, served) => responses.push({ response, served }));

		assert.ok(events.length > 0, "the fixture should carry rate_limit_event frames");
		assert.deepEqual(responses.map((r) => r.response), events.map((e) => rateLimitResponse(e.rate_limit_info)));
		assert.ok(responses.every((r) => r.served === fixtureModel));
	});

	// Recorded 2026-11-10 (diag/EXTRA-USAGE-400.md), Extra Usage on, plan at 15%:
	// pi 1.4.0's prompt appended, then CC's prompt alone.
	it("warns once when a request is billed to Extra Usage with the plan limit not reached", async () => {
		const event = (rate_limit_info) => ({ type: "rate_limit_event", rate_limit_info });
		const billed = event({ status: "allowed", resetsAt: 1796083200, rateLimitType: "overage", overageStatus: "allowed", overageResetsAt: 1796083200, isUsingOverage: false, overageInUse: true });
		const plan = event({ status: "allowed", resetsAt: 1794298800, rateLimitType: "five_hour", overageStatus: "allowed", overageResetsAt: 1796083200, isUsingOverage: false });
		// Plan window exhausted and served from Extra Usage: the existing rejection notice covers it.
		const exhausted = event({ status: "rejected", resetsAt: 1791580200, rateLimitType: "five_hour", overageStatus: "allowed", isUsingOverage: true, overageInUse: true });
		const notices = [];
		__test.setPiUI({ notify: (message) => notices.push(message) });
		try {
			// Two queries: the warning is once per process, not per query (#315).
			await replay([plan, billed], () => {});
			await replay([billed, exhausted], () => {});
		} finally {
			__test.setPiUI(null);
		}

		const warnings = notices.filter((n) => n.includes("third-party app"));
		assert.equal(warnings.length, 1, notices.join("\n"));
		assert.match(warnings[0], /billed to Extra Usage/);
	});

	it("warns about plan usage again only past a new 5% step, across queries (#315)", async () => {
		const warning = (utilization) => ({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", surpassedThreshold: 0.75, utilization } });
		const notices = [];
		__test.setPiUI({ notify: (message) => notices.push(message) });
		try {
			for (const utilization of [0.8, 0.81, 0.86]) await replay([warning(utilization)], () => {});
		} finally {
			__test.setPiUI(null);
		}

		assert.deepEqual(notices, ["Claude rate limit warning: 80% used (five_hour)", "Claude rate limit warning: 86% used (five_hour)"]);
	});

	it("dedupes each limit independently and warns again after its reset", async () => {
		const event = (rate_limit_info) => ({ type: "rate_limit_event", rate_limit_info });
		const warning = (rateLimitType, utilization, resetsAt) => event({ status: "allowed_warning", rateLimitType, utilization, resetsAt, surpassedThreshold: 0.75 });
		const weeklyReset = 1791925800;
		const fiveHour = warning("five_hour", 0.88, 1791580200);
		const notices = [];
		__test.setPiUI({ notify: (message) => notices.push(message) });
		try {
			await replay([fiveHour, warning("seven_day", 0.85, weeklyReset), fiveHour], () => {});
			await replay([
				event({ status: "allowed", rateLimitType: "five_hour" }),
				warning("seven_day", 0.86),
				warning("seven_day", 0.86, weeklyReset),
				warning("seven_day", 0.80, weeklyReset + 7 * 86400),
			], () => {});
		} finally {
			__test.setPiUI(null);
		}

		const at = (resetsAt) => new Date(resetsAt * 1000).toLocaleTimeString();
		assert.deepEqual(notices, [
			`Claude rate limit warning: 88% used (five_hour) — resets at ${at(1791580200)}`,
			`Claude rate limit warning: 85% used (seven_day) — resets at ${at(weeklyReset)}`,
			`Claude rate limit warning: 80% used (seven_day) — resets at ${at(weeklyReset + 7 * 86400)}`,
		]);
	});

	it("keeps the parent session's UI across a headless subagent session_start", async () => {
		const starts = [];
		mod.default({
			on: (event, fn) => { if (event === "session_start") starts.push(fn); },
			registerProvider: () => {},
		});
		const notices = [];
		const modelRegistry = { getProvider: () => ({}) };
		const emitStart = (sid, hasUI, notify) => {
			for (const fn of starts) fn({}, { cwd: "/tmp", hasUI, ui: { notify }, modelRegistry, sessionManager: { getSessionId: () => sid } });
		};
		try {
			emitStart("parent", true, (message) => notices.push(message));
			emitStart("subagent", false, () => { throw new Error("no-op UI should not be called"); });
			await replay([{ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1791580200, rateLimitType: "five_hour" } }], () => {});
		} finally {
			__test.setPiUI(null);
		}

		assert.equal(notices.length, 1);
		assert.match(notices[0], /rate limit reached/);
	});

	it("finishes the turn when onResponse throws", async () => {
		const c = await replay(fixture("text"), () => { throw new Error("consumer bug"); });

		assert.equal(c.turnOutput.stopReason, "stop");
		assert.equal(c.turnOutput.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim(), "ALPHA");
	});
});

describe("delivery to the provider call that owns the stream", () => {
	let providerConfig;
	mod.default({
		on: () => {},
		registerProvider: (_name, config) => { providerConfig = config; },
	});
	const model = providerConfig.models[0];

	const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { wait: () => p, open }; };
	const ev = (event) => ({ type: "stream_event", event });
	const usage = (utilization) => ({
		type: "rate_limit_event",
		rate_limit_info: { status: "allowed", rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization, resetsAt: 1789770600 } } },
	});
	const toolUse = (id) => [
		ev({ type: "message_start", message: { id: `msg_${id}`, usage: {} } }),
		ev({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "mcp__custom-tools__read", input: {} } }),
		ev({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"a"}' } }),
		ev({ type: "content_block_stop", index: 0 }),
		ev({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} }),
		ev({ type: "message_stop" }),
	];
	const msgUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const user = { role: "user", content: "read a", timestamp: 0 };
	const call = { role: "assistant", content: [{ type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a" } }],
		api: "claude-bridge", provider: "claude-bridge", model: "claude-bridge/opus", usage: msgUsage, stopReason: "toolUse", timestamp: 1 };
	const result = { role: "toolResult", toolCallId: "toolu_1", toolName: "read", content: [{ type: "text", text: "file" }], isError: false, timestamp: 2 };

	afterEach(() => __test.setQuery(null));

	const textReply = [
		ev({ type: "message_start", message: { id: "msg_text", usage: {} } }),
		ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
		ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } }),
		ev({ type: "content_block_stop", index: 0 }),
		ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} }),
		ev({ type: "message_stop" }),
	];
	const drain = async (stream, log) => { for await (const e of stream) log.push(e.type); };
	// Async, like an after_provider_response handler: the report must finish before the next event.
	const reportingTo = (log) => async (r) => {
		await new Promise(setImmediate);
		log.push(`usage ${r.headers["anthropic-ratelimit-unified-5h-utilization"]}`);
	};

	it("reports each event before the next event of the call that owns the stream", async () => {
		const toolDelivered = gate(), usageConsumed = gate();
		__test.setQuery(({ options }) => {
			const gen = (async function* () {
				yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume };
				yield* toolUse("toolu_1");
				// Claude Code reports usage after message_stop, once the tool call has ended the stream.
				yield usage(0.05);
				yield usage(0.1);
				usageConsumed.open();
				await toolDelivered.wait();
				yield* textReply;
				yield usage(0.2);
				yield { type: "result", subtype: "success", is_error: false, result: "done" };
			})();
			gen.interrupt = async () => {};
			gen.close = () => {};
			return gen;
		});
		const first = [], second = [];
		const tools = [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }];

		await drain(providerConfig.streamSimple(model, { messages: [user], tools }, { sessionId: "pi-rate-limit", onResponse: reportingTo(first) }), first);
		await usageConsumed.wait();
		const resumed = drain(providerConfig.streamSimple(model, { messages: [user, call, result], tools }, { sessionId: "pi-rate-limit", onResponse: reportingTo(second) }), second);
		toolDelivered.open();
		await resumed;

		assert.ok(!first.some((e) => e.startsWith("usage")), `a call whose stream has ended hears nothing: ${first}`);
		assert.equal(second[0], "usage 0.1", `the latest held event precedes the next call's first event: ${second}`);
		assert.ok(!second.includes("usage 0.05"), `a newer event replaces a held one: ${second}`);
		assert.deepEqual(second.slice(-3), ["text_end", "usage 0.2", "done"], `an event on an open stream precedes its end: ${second}`);
	});

	it("drops an aborted query's held event instead of reporting it on the next query", async () => {
		const usageConsumed = gate(), closed = gate();
		const queries = [
			async function* () {
				yield { type: "system", subtype: "init", session_id: "cc-rate-limit-abort" };
				yield* toolUse("toolu_1");
				yield usage(0.1);
				usageConsumed.open();
				await closed.wait();
			},
			async function* () {
				yield { type: "system", subtype: "init", session_id: "cc-rate-limit-next" };
				yield* textReply;
				yield { type: "result", subtype: "success", is_error: false, result: "done" };
			},
		];
		__test.setQuery(({ options }) => {
			const script = queries.shift()();
			const gen = (async function* () { for await (const step of script) yield step.type === "system" ? { ...step, session_id: options.sessionId ?? options.resume } : step; })();
			gen.interrupt = async () => {};
			gen.close = () => closed.open();
			return gen;
		});
		const first = [], second = [];
		const tools = [{ name: "read", description: "read", parameters: { type: "object", properties: {} } }];
		const abort = new AbortController();

		await drain(providerConfig.streamSimple(model, { messages: [user], tools }, { sessionId: "pi-rate-limit-abort", signal: abort.signal, onResponse: reportingTo(first) }), first);
		await usageConsumed.wait();
		abort.abort();
		await new Promise(setImmediate);
		const next = { role: "user", content: "something else", timestamp: 3 };
		await drain(providerConfig.streamSimple(model, { messages: [user, call, next], tools }, { sessionId: "pi-rate-limit-abort", onResponse: reportingTo(second) }), second);

		assert.ok(!second.some((e) => e.startsWith("usage")), `the next query hears nothing from the aborted one: ${second}`);
		assert.equal(second.at(-1), "done");
	});
});

describe("provider.stopAtPlanLimit", () => {
	const event = (rate_limit_info) => ({ type: "rate_limit_event", rate_limit_info });
	// The plan window is used up and Extra Usage is serving (and billing) the request.
	const served = (resetsAt) => event({ status: "rejected", resetsAt, rateLimitType: "five_hour", overageStatus: "allowed", isUsingOverage: true, overageInUse: true });
	const afterIt = { type: "result", subtype: "success", is_error: false, result: "kept going on Extra Usage" };
	const opus = { ...fixtureModel, id: "claude-opus-5-5" };

	async function run(messages, model = opus) {
		const c = new QueryContext();
		c.currentPiStream = { push: () => {}, end: () => {} };
		c.currentOnResponse = () => {};
		c.resetTurnState(model);
		async function* stream() { for (const m of messages) yield m; }
		await __test.consumeQuery(stream(), new Map(), model, () => false, c);
		return c;
	}
	async function nextCall(model = opus) {
		const stream = __test.streamClaudeAgentSdk(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, {});
		for await (const e of stream) if (e.type === "error") return e.error;
		return undefined;
	}
	const inAnHour = () => Math.floor(Date.now() / 1000) + 3600;

	afterEach(() => {
		__test.resetRateLimitWarn();
		__test.setProviderSettings({});
		__test.setPiUI(null);
	});

	it("ends the turn with a rate-limit error instead of billing Extra Usage, and refuses until the reset", async () => {
		__test.setProviderSettings({ stopAtPlanLimit: true });
		__test.setPiUI({ notify: () => {} });
		const c = await run([served(inAnHour()), afterIt]);

		assert.equal(c.turnOutput.stopReason, "error");
		assert.match(c.turnOutput.errorMessage, /rate\s*limit/i);
		assert.match(c.turnOutput.errorMessage, /five_hour/);
		const refused = await nextCall();
		assert.equal(refused?.stopReason, "error");
		assert.match(refused.errorMessage, /stopAtPlanLimit/);
	});

	it("a fresh process refuses from its first request when another one saved the used-up window", async () => {
		__test.setProviderSettings({ stopAtPlanLimit: true });
		__test.setPiUI({ notify: () => {} });
		await run([served(inAnHour()), afterIt]); // one process sees Extra Usage serving the window and saves it
		__test.forgetPlanLimitInMemory(); // a new process: the saved file stays, nothing in memory
		const refused = await nextCall();
		assert.equal(refused?.stopReason, "error", "refused before any request was sent");
		assert.match(refused.errorMessage, /stopAtPlanLimit/);
	});

	it("a saved window that has already reset doesn't block a fresh process", async () => {
		const { writeFileSync, mkdirSync } = await import("node:fs");
		const { join } = await import("node:path");
		const dir = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "plan-limit.json"), JSON.stringify({ info: { rateLimitType: "five_hour" }, until: Date.now() - 1000 }));
		__test.setProviderSettings({ stopAtPlanLimit: true });
		const refusedOrStarted = await Promise.race([nextCall().then((e) => e?.errorMessage ?? ""), new Promise((r) => setTimeout(() => r("started"), 200))]);
		assert.doesNotMatch(String(refusedOrStarted), /stopAtPlanLimit/);
	});

	it("lets requests through again once the window has reset", async () => {
		__test.setProviderSettings({ stopAtPlanLimit: true });
		__test.setPiUI({ notify: () => {} });
		await run([served(Math.floor(Date.now() / 1000) - 1)]);
		// No refusal: the call goes on to start Claude Code, which this test doesn't stub, so stop at the route.
		const refusedOrStarted = await Promise.race([nextCall().then((e) => e?.errorMessage ?? ""), new Promise((r) => setTimeout(() => r("started"), 200))]);
		assert.doesNotMatch(String(refusedOrStarted), /stopAtPlanLimit/);
	});

	it("without a reset time, refuses for a short while rather than until an unknown time", async () => {
		__test.setProviderSettings({ stopAtPlanLimit: true });
		__test.setPiUI({ notify: () => {} });
		await run([served(undefined)]);
		const refused = await nextCall();
		assert.match(refused.errorMessage, /stopAtPlanLimit/);
		assert.doesNotMatch(refused.errorMessage, /— resets \d/, "no reset time is invented");
	});

	it("is off by default: Claude Code's own behaviour, billed to Extra Usage with a warning", async () => {
		const notices = [];
		__test.setPiUI({ notify: (m) => notices.push(m) });
		const c = await run([served(inAnHour()), afterIt]);
		assert.notEqual(c.turnOutput.stopReason, "error");
		assert.ok(notices.some((n) => n.includes("billed to Extra Usage")), notices.join("\n"));
	});

	it("a model in stopAtPlanLimitExcept carries on to Extra Usage; other models still stop", async () => {
		const mythos = { ...fixtureModel, id: "claude-mythos-5-2" };
		__test.setProviderSettings({ stopAtPlanLimit: true, stopAtPlanLimitExcept: ["claude-mythos-*"] });
		__test.setPiUI({ notify: () => {} });
		const c = await run([served(inAnHour()), afterIt], mythos);
		assert.notEqual(c.turnOutput.stopReason, "error", "Mythos kept going on Extra Usage");
		const opusTurn = await run([served(inAnHour()), afterIt]);
		assert.equal(opusTurn.turnOutput.stopReason, "error", "Opus still stops");
		// The window Opus saved refuses Opus but not Mythos, in this process and in a fresh one.
		assert.match((await nextCall())?.errorMessage ?? "", /stopAtPlanLimit/);
		const started = () => Promise.race([nextCall(mythos).then((e) => e?.errorMessage ?? ""), new Promise((r) => setTimeout(() => r("started"), 200))]);
		assert.doesNotMatch(String(await started()), /stopAtPlanLimit/);
		__test.forgetPlanLimitInMemory();
		assert.doesNotMatch(String(await started()), /stopAtPlanLimit/);
		// An exact id matches only itself.
		__test.setProviderSettings({ stopAtPlanLimit: true, stopAtPlanLimitExcept: ["claude-mythos-5-1"] });
		assert.match((await nextCall(mythos))?.errorMessage ?? "", /stopAtPlanLimit/);
	});

	it("stops only a used-up window that Extra Usage is serving", async () => {
		__test.setProviderSettings({ stopAtPlanLimit: true });
		__test.setPiUI({ notify: () => {} });
		// Rejected but not served from Extra Usage: Claude Code fails the request itself, named as before.
		const plain = await run([event({ status: "rejected", resetsAt: inAnHour(), rateLimitType: "five_hour", isUsingOverage: false }), afterIt]);
		assert.notEqual(plain.turnOutput.stopReason, "error");
		assert.equal(await Promise.race([nextCall().then((e) => e?.errorMessage ?? ""), new Promise((r) => setTimeout(() => r("started"), 200))]).then((m) => /stopAtPlanLimit/.test(String(m))), false);
	});
});
