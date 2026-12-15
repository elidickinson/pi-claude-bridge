// Real SDK and Claude Code against a local API stub: every sync row's
// generated launch flags must be ones the native CLI accepts.
import { it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { createSession } from "cc-session-io";
import { digestMessages } from "../src/message-digests.js";
import { saveSessionState } from "../src/session-store.js";
import { stateFor } from "./lib/session-state.mjs";
const mod = await import("../src/index.js");
const { __test } = mod;
const handlers = {};
let provider;
mod.default({ on: (name, fn) => { (handlers[name] ??= []).push(fn); }, registerProvider: (_id, value) => { provider = value; } });
// pi's model registry stamps the provider id; the bare provider object leaves it unset.
const model = { ...(provider.models.find((m) => m.id.includes("haiku")) ?? provider.models[0]), provider: "claude-bridge" };
const user = (content) => ({ role: "user", content, timestamp: 1 });
const say = (text) => ({ role: "assistant", content: [{ type: "text", text }], provider: model.provider, timestamp: 1 });
const cwd = mkdtempSync(join(tmpdir(), "native-launch-"));
// A cloned repo's Claude Code settings must not run anything in bridge queries.
const repoHookRan = join(cwd, "repo-hook-ran");
mkdirSync(join(cwd, ".claude"));
for (const file of ["settings.json", "settings.local.json"]) {
	writeFileSync(join(cwd, ".claude", file), JSON.stringify({
		hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `touch '${repoHookRan}'` }] }] },
	}));
}
const requests = [], launches = [], env = {};
let thinkingOnlyReplies = 0;
let fallbackReplies = 0;
const server = createServer(async (request, response) => {
	const chunks = [];
	for await (const chunk of request) chunks.push(chunk);
	if (request.method !== "POST" || !request.url.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
		response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
		return;
	}
	const body = JSON.parse(Buffer.concat(chunks).toString());
	requests.push(JSON.stringify(body.messages));
	// An empty stream makes Claude Code retry without streaming; the JSON reply
	// lands as one multi-block record whose SDK uuids are per-block aliases (#290).
	if (fallbackReplies > 0 && body.stream) {
		fallbackReplies--;
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end("");
		return;
	}
	if (!body.stream) {
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "FALLBACK ONE" }, { type: "text", text: "FALLBACK TWO" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 2 } }));
		return;
	}
	const event = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
	response.writeHead(200, { "content-type": "text/event-stream" });
	const thinkingOnly = thinkingOnlyReplies > 0;
	if (thinkingOnly) thinkingOnlyReplies--;
	response.end([
		event("message_start", { message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }),
		...(thinkingOnly ? [
			event("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }),
			event("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "pondering silently" } }),
			event("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "sig-thinking-only" } }),
		] : [
			event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
			event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ACK" } }),
		]),
		event("content_block_stop", { index: 0 }),
		event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
		event("message_stop", {}),
	].join(""));
});

before(async () => {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	Object.assign(env, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: "offline-test", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" });
	for (const [key, value] of Object.entries(env)) process.env[key] = value;
	for (const fn of handlers.session_start) fn({}, { cwd, sessionManager: { getSessionId: () => "pi-native" } });
	__test.resetSharedSession();
	__test.setQuery((params) => { launches.push(params.options); return query(params); });
});
after(async () => {
	__test.setQuery(null);
	__test.resetSharedSession();
	for (const key of Object.keys(env)) delete process.env[key];
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	rmSync(cwd, { recursive: true, force: true });
});

async function turn(messages, signal, text = ["ACK"]) {
	const output = await provider.streamSimple(model, { messages, tools: [] }, { sessionId: "pi-native", signal, env: { PROVIDER_ENV_PROBE: "1" } }).result();
	assert.equal(output.stopReason, "stop", output.errorMessage);
	assert.deepEqual(output.content.filter((b) => b.type === "text").map((b) => b.text), text);
	return output;
}

it("native Claude Code accepts import, restart fork and prefix-write launches", { timeout: 120_000 }, async () => {
	const prior = [user("first question"), say("first answer")];
	const second = await turn([...prior, user("second")]);
	assert.equal(launches[0].env.PROVIDER_ENV_PROBE, "1", "pi's provider env reaches Claude Code");
	assert.equal(launches[0].sessionId, undefined, "row 2 resumes its written import");
	assert.ok(launches[0].resume);
	assert.match(requests.at(-1), /first answer/);

	const saved = __test.getSharedSession("pi-native");
	assert.deepEqual(saved.digests, digestMessages([...prior, user("second"), second]), "CC's replay acknowledged the prompt");
	assert.equal(saved.dirtyTail, false);
	__test.forgetSessionMemory();
	const third = await turn([...prior, user("second"), second, user("third")]);
	assert.equal(launches[1].forkSession, true, "a restart forks the persisted pointer");
	assert.equal(launches[1].resume, saved.ccSessionId);
	assert.ok(launches[1].sessionId);

	await turn([user("REDACTED question"), say("first answer"), user("second"), second, user("third"), third, user("fourth")]);
	assert.equal(launches[2].sessionId, undefined, "row 7 resumes its written prefix");
	assert.equal(launches[2].forkSession, undefined);
	assert.match(requests.at(-1), /REDACTED question/);

	assert.equal(existsSync(repoHookRan), false, "a hook from the repo's .claude settings ran");
});

it("a compacted tool turn resumes once, keeping its steer and compaction notice (#274)", { timeout: 10_000 }, async () => {
	const calls = ["a", "b"].map((id) => ({ type: "toolCall", id: `toolu_${id}`, name: "read", arguments: { path: id } }));
	const result = (id) => ({ role: "toolResult", toolCallId: `toolu_${id}`, toolName: "read", content: [{ type: "text", text: `result-${id}` }], isError: false, timestamp: 1 });
	const before = requests.length;
	__test.markRebuildForSession("pi-native");
	await turn([
		user("read both files"), { ...say(""), content: calls },
		result("a"), user("focus on the second file"), result("b"),
	]);
	assert.equal(requests.length, before + 1);
	const request = requests.at(-1);
	for (const text of ["result-a", "result-b", "focus on the second file", "context was compacted"]) assert.ok(request.includes(text), text);
	assert.doesNotMatch(request, /No response requested\./);
});

for (const delivery of ["inline", "stdin"]) it(`a rebuilt transcript keeps its history when resuming via ${delivery} (#297)`, { timeout: 30_000 }, async () => {
	const first = user("first prompt");
	const reply = await turn([first], AbortSignal.timeout(10_000));
	const { model, promptDigest } = __test.getSharedSession("pi-native");
	const session = createSession({ projectPath: cwd, model });
	const call = { type: "toolCall", id: "toolu_read", name: "read", arguments: { path: "a" } };
	const priors = [first, reply, user("read a"), { ...say(""), content: [call] }, {
		role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: "result-a" }], isError: false, timestamp: 1,
	}];
	const state = stateFor(session, priors, model, { promptDigest });
	const [opening, answer, ...toolTurn] = session.records;
	const leafUuid = randomUUID();
	const checkpoint = [
		{ ...answer, type: "attachment", message: undefined, uuid: leafUuid, parentUuid: answer.uuid, attachment: { type: "todo_reminder", content: [], itemCount: 0 } },
		{ type: "last-prompt", sessionId: session.sessionId, lastPrompt: first.content, leafUuid },
	];
	session.save();
	writeFileSync(session.jsonlPath, [opening, answer, ...checkpoint, ...toolTurn].map((row) => JSON.stringify(row) + "\n").join(""));
	__test.setSharedSession("pi-native", state);

	const suffix = delivery === "stdin" ? [user("what did you read?"), say("an imported answer")] : [];
	const before = requests.length;
	await turn([...priors, ...suffix, user("continue after the read")], AbortSignal.timeout(10_000));
	const launch = launches.at(-1);
	assert.ok(launch.resume && launch.resume !== session.sessionId, "resumes the rebuilt transcript");
	assert.equal(launch.forkSession, undefined);
	assert.equal(launch.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN, delivery === "inline" ? "1" : undefined);
	assert.equal(requests.length, before + 1);
	assert.match(requests.at(-1), /result-a.*continue after the read/);
	if (delivery === "stdin") assert.match(requests.at(-1), /what did you read\?.*an imported answer/);
});

it("Claude Code's reserved transcript markers reach the API through stdin", async () => {
	const call = { type: "toolCall", id: "toolu_read", name: "read", arguments: { path: "a" } };
	const prior = [user("read a"), { ...say(""), content: [call] }, {
		role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: "result-a" }], isError: false, timestamp: 1,
	}];
	const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
	for (const content of ["[Request interrupted by user]", [image, { type: "text", text: "<bash-input>echo hi</bash-input>" }]]) {
		const before = requests.length;
		await turn([...prior, user(content)], AbortSignal.timeout(5_000));
		assert.equal(requests.length, before + 1);
		assert.equal(launches.at(-1).env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN, undefined);
	}
});

// Claude Code drops a reply with no visible output when it loads the session.
for (const { name, restart = true, legacy, prompt = "try again" } of [
	{ name: "after a restart" },
	{ name: "in the same process with an inline prompt", restart: false },
	{ name: "in the same process with a stdin prompt", restart: false, prompt: "/try again" },
	{ name: "from v0.13.2 state with an inline prompt", legacy: true },
	{ name: "from v0.13.2 state with a stdin prompt", legacy: true, prompt: "/try again" },
]) it(`a turn after a thinking-only reply resumes cleanly ${name}`, { timeout: 30_000 }, async () => {
	__test.resetSharedSession();
	const first = user("think silently");
	thinkingOnlyReplies = 2; // Claude Code retries a reply with no visible output once
	const silent = await turn([first], AbortSignal.timeout(10_000), []);
	assert.ok(silent.content.length && silent.content.every((b) => b.type === "thinking"));
	if (legacy) {
		const state = __test.getSharedSession("pi-native");
		// v0.13.2 saved the thinking-only reply as a valid cut point.
		saveSessionState("pi-native", { ...state, cuttable: [true, true] });
	}
	if (restart) __test.forgetSessionMemory();
	const before = requests.length;
	await turn([first, silent, user(prompt)], AbortSignal.timeout(10_000));
	assert.equal(requests.length, before + 1);
	const request = requests.at(-1);
	for (const text of [first.content, prompt]) assert.equal(request.split(text).length, 2, `"${text}" is sent once`);
	for (const text of ["pondering silently", "no visible output", "No response requested.", "incompatible content omitted"]) assert.ok(!request.includes(text), text);
});

it("a non-streaming fallback reply survives a restart (#290)", { timeout: 30_000 }, async () => {
	__test.resetSharedSession();
	fallbackReplies = 1;
	const first = user("trigger the fallback");
	const reply = await turn([first], AbortSignal.timeout(10_000), ["FALLBACK ONE", "FALLBACK TWO"]);
	__test.forgetSessionMemory();
	await turn([first, reply, user("after restart")], AbortSignal.timeout(10_000));
});
