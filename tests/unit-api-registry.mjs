#!/usr/bin/env node

// pi-ai's compat complete() with a claude-bridge model: the route extensions such as
// session_query and pi-session-summary take. It throws "No API provider registered for
// api: claude-bridge" unless the bridge's api is in pi-ai's api registry. Real SDK and
// Claude Code against a local API stub.
import { it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { complete, getApiProvider, resetApiProviders } from "@earendil-works/pi-ai/compat";

const configDir = mkdtempSync(join(tmpdir(), "claude-bridge-registry-"));
process.env.CLAUDE_CONFIG_DIR = configDir;
process.on("exit", () => rmSync(configDir, { recursive: true, force: true }));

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

const launches = [], apiKeys = [], bodies = [];
const realQuery = ({ prompt, options }) => {
	launches.push(options);
	// Replace the child environment so inherited auth or routing can't divert the stub request.
	const env = {
		PATH: process.env.PATH,
		SystemRoot: process.env.SystemRoot,
		HOME: configDir,
		USERPROFILE: configDir,
		CLAUDE_CONFIG_DIR: configDir,
		ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
		ANTHROPIC_API_KEY: "offline-test",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		CLAUDE_CODE_ELEGANT_MEADOW: "0",
	};
	return query({ prompt, options: { ...options, env } });
};
const server = createServer(async (request, response) => {
	const chunks = [];
	for await (const chunk of request) chunks.push(chunk);
	if (request.method !== "POST" || !request.url.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
		response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
		return;
	}
	apiKeys.push(request.headers["x-api-key"]);
	bodies.push(Buffer.concat(chunks).toString());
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
	__test.resetSharedSession();
	__test.setQuery(realQuery);
});
after(async () => {
	__test.setQuery(null);
	__test.resetSharedSession();
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
});

it("a session_query-shaped call runs isolated with the caller's own prompt", { timeout: 120_000 }, async () => {
	const output = await complete(model, { systemPrompt: "Answer briefly.", messages: [user("say the token")] }, { apiKey: "unused", headers: {}, signal: new AbortController().signal });
	assert.equal(output.stopReason, "stop", output.errorMessage);
	assert.deepEqual(output.content.filter((b) => b.type === "text").map((b) => b.text), ["REGISTRY-OK"]);
	assert.deepEqual([output.usage.input, output.usage.output, output.usage.totalTokens], [10, 2, 12]);
	const launch = launches.at(-1);
	assert.equal(launch.persistSession, false);
	assert.equal(launch.systemPrompt, "Answer briefly.");
});

// Bedrock/Vertex and apiKeyHelper users keep their auth in ~/.claude/settings.json.
it("a direct call authenticates with the user's Claude Code settings but skips their output style", { timeout: 120_000 }, async () => {
	const settingsPath = join(configDir, "settings.json");
	writeFileSync(settingsPath, JSON.stringify({ env: { ANTHROPIC_API_KEY: "from-user-settings" }, outputStyle: "Concise" }));
	try {
		const output = await complete(model, { systemPrompt: "Answer briefly.", messages: [user("say the token")] });
		assert.equal(output.stopReason, "stop", output.errorMessage);
		assert.equal(apiKeys.at(-1), "from-user-settings");
		assert.ok(!bodies.at(-1).includes("Concise Style Active"));
	} finally {
		rmSync(settingsPath);
	}
});

it("a direct call's prompt reaches the model literally, not as the user's own slash command", { timeout: 120_000 }, async () => {
	const commandDir = join(configDir, "commands");
	mkdirSync(commandDir, { recursive: true });
	writeFileSync(join(commandDir, "regtest.md"), "EXPANDED-COMMAND-BODY");
	try {
		const output = await complete(model, { systemPrompt: "Answer briefly.", messages: [user("/regtest")] });
		assert.equal(output.stopReason, "stop", output.errorMessage);
		assert.ok(bodies.at(-1).includes("/regtest"));
		assert.ok(!bodies.at(-1).includes("EXPANDED-COMMAND-BODY"));
	} finally {
		rmSync(commandDir, { recursive: true });
	}
});

it("a direct call's image reaches the API, and the one-turn query still ends", { timeout: 120_000 }, async () => {
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
	const message = { role: "user", content: [{ type: "text", text: "what is in the image?" }, { type: "image", data: png, mimeType: "image/png" }], timestamp: 1 };
	const output = await complete(model, { systemPrompt: "Answer briefly.", messages: [message] });
	assert.equal(output.stopReason, "stop", output.errorMessage);
	assert.deepEqual(output.content.filter((b) => b.type === "text").map((b) => b.text), ["REGISTRY-OK"]);
	// Claude Code may append its own messages after the prompt; find the prompt's user message.
	const sent = JSON.parse(bodies.at(-1)).messages.filter((m) => m.role === "user").flatMap((m) => (Array.isArray(m.content) ? m.content : []));
	assert.ok(sent.some((b) => b.type === "image" && b.source?.data === png), "image block sent to the API");
	assert.ok(sent.some((b) => b.type === "text" && b.text.includes("what is in the image?")));
});

it("an already-aborted direct call ends aborted without launching Claude Code", async () => {
	const launched = launches.length;
	const output = await complete(model, { messages: [user("hi")] }, { signal: AbortSignal.abort() });
	assert.equal(output.stopReason, "aborted");
	assert.equal(launches.length, launched);
});

it("a direct call cancelled during SDK setup interrupts the query and ends aborted", async () => {
	const controller = new AbortController();
	let interrupted = false;
	__test.setQuery(() => {
		controller.abort();
		return { interrupt: async () => { interrupted = true; }, close() {}, async *[Symbol.asyncIterator]() {} };
	});
	try {
		const output = await complete(model, { messages: [user("hi")] }, { signal: controller.signal });
		assert.equal(output.stopReason, "aborted");
		assert.ok(interrupted);
	} finally {
		__test.setQuery(realQuery);
	}
});

it("a direct call cancelled mid-flight ends aborted even when closing the SDK query rejects", async () => {
	__test.setQuery(() => {
		let reject;
		const pending = new Promise((_, r) => { reject = r; });
		return { interrupt: async () => {}, close: () => reject(new Error("closed")), [Symbol.asyncIterator]: () => ({ next: () => pending }) };
	});
	try {
		const controller = new AbortController();
		const result = complete(model, { messages: [user("hi")] }, { signal: controller.signal });
		controller.abort();
		assert.equal((await result).stopReason, "aborted");
	} finally {
		__test.setQuery(realQuery);
	}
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
		assert.match(output.errorMessage, /single user message with no tools/);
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
