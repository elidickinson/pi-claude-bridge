#!/usr/bin/env node

// pi-ai's compat complete() with a claude-bridge model: the route extensions such as
// session_query and pi-session-summary take. It throws "No API provider registered for
// api: claude-bridge" unless the bridge's api is in pi-ai's api registry. Real SDK and
// Claude Code against a local API stub.
import { it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { complete, getApiProvider, resetApiProviders } from "@earendil-works/pi-ai/compat";

const mod = await import("../src/index.js");
const { __test } = mod;
let model;
// One activation of the loaded module; pi can activate the same module for several sessions.
function activate() {
	const handlers = {};
	mod.default({ on: (name, fn) => (handlers[name] ??= []).push(fn), registerProvider: (id, value) => { model = { ...(value.models.find((m) => m.id.includes("haiku")) ?? value.models[0]), api: value.api, provider: id }; } });
	return (name, event) => { for (const fn of handlers[name] ?? []) fn(event, { cwd: process.cwd(), sessionManager: { getSessionId: () => "main" } }); };
}
const fire = activate();
const user = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });

const launches = [], env = {};
const server = createServer(async (request, response) => {
	const chunks = [];
	for await (const chunk of request) chunks.push(chunk);
	if (request.method !== "POST" || !request.url.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
		response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
		return;
	}
	const event = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end([
		event("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: "stub", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }),
		event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
		event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "REGISTRY-OK" } }),
		event("content_block_stop", { index: 0 }),
		event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
		event("message_stop", {}),
	].join(""));
});

before(async () => {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	Object.assign(env, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: "offline-test", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" });
	for (const [key, value] of Object.entries(env)) process.env[key] = value;
	__test.resetSharedSession();
	__test.setQuery((params) => { launches.push(params.options); return query(params); });
});
after(async () => {
	__test.setQuery(null);
	__test.resetSharedSession();
	for (const key of Object.keys(env)) delete process.env[key];
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
});

it("a session_query-shaped call runs isolated with the caller's own prompt", { timeout: 120_000 }, async () => {
	const output = await complete(model, { systemPrompt: "Answer briefly.", messages: [user("say the token")] }, { apiKey: "unused", headers: {}, signal: new AbortController().signal });
	assert.equal(output.stopReason, "stop", output.errorMessage);
	assert.deepEqual(output.content.filter((b) => b.type === "text").map((b) => b.text), ["REGISTRY-OK"]);
	assert.equal(output.usage.output, 2);
	const launch = launches.at(-1);
	assert.equal(launch.persistSession, false);
	assert.equal(launch.systemPrompt, "Answer briefly.");
});

it("a call carrying the conversation's sessionId leaves that conversation's session alone", { timeout: 120_000 }, async () => {
	const state = { ccSessionId: "cc-main" };
	__test.setSharedSession("main", state);
	const output = await complete(model, { systemPrompt: "Summarize.", messages: [user("say the token")] }, { sessionId: "main" });
	assert.equal(output.stopReason, "stop", output.errorMessage);
	assert.equal(__test.getSharedSession("main"), state);
	assert.equal(launches.at(-1).persistSession, false);
	__test.resetSharedSession("main");
});

it("a call with tools or history fails on the stream instead of reaching Claude Code", async () => {
	const launched = launches.length;
	const tool = { name: "read", description: "read", parameters: { type: "object", properties: {} } };
	const withTools = await complete(model, { messages: [user("hi")], tools: [tool] });
	const withHistory = await complete(model, { messages: [user("hi"), { role: "assistant", content: [{ type: "text", text: "yo" }], provider: model.provider, timestamp: 1 }, user("again")] });
	for (const output of [withTools, withHistory]) {
		assert.equal(output.stopReason, "error");
		assert.match(output.errorMessage, /single text user message with no tools/);
	}
	assert.equal(launches.length, launched);
});

// pi reloads extensions on /new, resume and fork and fires session_start on the fresh
// activation; subagents activate the module again and may shut down in any order.
// None of that may leave direct calls unserved. /reload clears the registry and
// reactivates.
it("the registration survives session_start, any activation's shutdown, and /reload", () => {
	fire("session_start", { reason: "new" });
	assert.ok(getApiProvider("claude-bridge"));
	const fireChild = activate();
	fire("session_shutdown", { reason: "quit" });
	assert.ok(getApiProvider("claude-bridge"));
	fireChild("session_shutdown", { reason: "quit" });
	assert.ok(getApiProvider("claude-bridge"));
	resetApiProviders();
	activate();
	assert.ok(getApiProvider("claude-bridge"));
});
