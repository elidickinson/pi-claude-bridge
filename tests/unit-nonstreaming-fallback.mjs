/**
 * When a response stream stalls, Claude Code abandons it and repeats the request
 * without streaming ("Error streaming, falling back to non-streaming mode"). The
 * answer arrives one `assistant` message per content block, all under a new message
 * id, with no stream_events of its own and no message_stop for the dead stream.
 *
 * The dead stream had already set turnSawStreamEvent, so processAssistantMessage
 * skipped the fallback as "already streamed" -- or, once the first block had passed,
 * skipped the rest as repeats of it. Its tool calls never reached pi, CC waited in
 * the MCP handler for results that never came, and the turn sat on "Working" until
 * the user aborted it.
 *
 * A fallback with parallel tool calls still loses all but the first: the stream ends
 * on the first tool_use block, and nothing marks the message's last block (PR #225).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { digestMessage } from "../src/message-digests.js";
import { QueryContext } from "../src/query-state.js";

const { __test } = await import("../src/index.js");

const fakeModel = { api: "anthropic-messages", provider: "anthropic", id: "test-model" };
const toolMap = new Map([["mcp__custom-tools__bash", "bash"]]);

function fakeStream() {
	const events = [];
	return { events, push: (e) => events.push(e), end: () => events.push({ type: "end" }) };
}

function makeCtx() {
	const c = new QueryContext();
	c.currentPiStream = fakeStream();
	c.resetTurnState(fakeModel);
	return c;
}

async function consume(c, messages) {
	async function* gen() { for (const m of messages) yield m; }
	await __test.consumeQuery(gen(), toolMap, fakeModel, () => false, c);
}

const streamEvent = (event) => ({ type: "stream_event", event });

// A stream that got as far as a thinking block and the start of a tool call, then stalled.
const stalledStream = (id) => [
	streamEvent({ type: "message_start", message: { id } }),
	streamEvent({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
	streamEvent({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Let me look" } }),
	streamEvent({ type: "content_block_start", index: 1, content_block: { type: "tool_use", name: "mcp__custom-tools__bash", id: "toolu_dead", input: {} } }),
	streamEvent({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"comm' } }),
];

// One `assistant` message per block, as in tests/fixtures/sdk-streams/parallel-tools.jsonl.
const fallbackMessages = (id) => [
	{ type: "thinking", thinking: "Let me look.", signature: "sig" },
	{ type: "text", text: "Reading the log." },
	{ type: "tool_use", name: "mcp__custom-tools__bash", id: "toolu_a", input: { command: "ls" } },
].map((block, i) => ({ type: "assistant", parent_tool_use_id: null, uuid: `${id}-${i}`, message: { id, content: [block] } }));

describe("non-streaming fallback after a stalled stream", () => {
	it("delivers the fallback in place of the dead stream and ends the turn on its tool call", async () => {
		const c = makeCtx();
		const stream = c.currentPiStream;
		await consume(c, [...stalledStream("msg_dead"), ...fallbackMessages("msg_fallback")]);

		// The dead stream's partial thinking and tool call are dropped, not replayed.
		assert.deepStrictEqual(c.turnOutput.content.map((b) => [b.type, b.id]),
			[["thinking", undefined], ["text", undefined], ["toolCall", "toolu_a"]]);
		assert.strictEqual(c.turnOutput.content[0].thinking, "Let me look.");
		assert.strictEqual(c.turnOutput.content[0].thinkingSignature, "sig");
		assert.deepStrictEqual(c.turnToolCallIds, ["toolu_a"]);
		assert.strictEqual(c.turnOutput.stopReason, "toolUse");
		assert.strictEqual(c.currentPiStream, null);
		assert.deepStrictEqual(stream.events.filter((e) => e.type === "done" || e.type === "end").map((e) => e.type), ["done", "end"]);
		// Recorded as Claude Code's copy of the emitted message.
		assert.deepStrictEqual(c.recording.recorded.digests, [digestMessage(c.turnOutput)]);
		assert.deepStrictEqual(c.recording.recorded.uuids, ["msg_fallback-2"]);
	});

	it("drops the dead stream when Claude Code retries it as a new stream", async () => {
		const c = makeCtx();
		await consume(c, [
			...stalledStream("msg_dead"),
			streamEvent({ type: "message_start", message: { id: "msg_retry" } }),
			streamEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "mcp__custom-tools__bash", id: "toolu_retry", input: {} } }),
			streamEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' } }),
			streamEvent({ type: "content_block_stop", index: 0 }),
			streamEvent({ type: "message_stop" }),
		]);

		assert.deepStrictEqual(c.turnOutput.content.map((b) => [b.type, b.id]), [["toolCall", "toolu_retry"]]);
		assert.strictEqual(c.turnOutput.stopReason, "toolUse");
	});

	it("still skips the assistant message that repeats a completed stream", async () => {
		const c = makeCtx();
		await consume(c, [
			streamEvent({ type: "message_start", message: { id: "msg_1" } }),
			streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
			streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }),
			streamEvent({ type: "content_block_stop", index: 0 }),
			{ type: "assistant", message: { id: "msg_1", content: [{ type: "text", text: "hi" }] } },
			streamEvent({ type: "message_stop" }),
		]);

		assert.deepStrictEqual(c.turnOutput.content.map((b) => b.text), ["hi"]);
	});

	it("does not deadlock when a non-streaming fallback emits parallel tool calls after the first closed pi's stream", async () => {
		const c = makeCtx();
		const bashTool = {
			name: "bash",
			description: "Run bash",
			parameters: { type: "object", properties: { command: { type: "string" } } },
		};
		const servers = __test.buildMcpServers([bashTool], c);
		assert.ok(servers);

		// Simulate CC dispatching tools/call for toolu_b BEFORE the second assistant message arrives
		// and tools/call for toolu_c AFTER the third assistant message arrives.
		const parallelFallback = [
			{ type: "tool_use", name: "mcp__custom-tools__bash", id: "toolu_a", input: { command: "echo a" } },
			{ type: "tool_use", name: "mcp__custom-tools__bash", id: "toolu_b", input: { command: "echo b" } },
			{ type: "tool_use", name: "mcp__custom-tools__bash", id: "toolu_c", input: { command: "echo c" } },
		].map((block, i) => ({
			type: "assistant",
			parent_tool_use_id: null,
			uuid: `msg_par-${i}`,
			message: { id: "msg_par", content: [block] },
		}));

		// Pre-park toolu_b in pendingToolCalls to test the handler-before-message race
		let earlyResolved = null;
		const earlyPromise = new Promise((resolve) => {
			c.pendingToolCalls.set("toolu_b", { toolName: "bash", resolve });
		}).then((res) => { earlyResolved = res; return res; });

		await consume(c, [...stalledStream("msg_dead"), ...parallelFallback]);

		// Pi received toolu_a and ended the stream cleanly
		assert.deepStrictEqual(c.turnToolCallIds, ["toolu_a"]);
		assert.strictEqual(c.currentPiStream, null);

		// Pre-parked toolu_b was immediately resolved with an error instead of hanging forever
		const resB = await earlyPromise;
		assert.strictEqual(resB.isError, true);
		assert.ok(earlyResolved);
		assert.strictEqual(c.pendingToolCalls.has("toolu_b"), false);

		// Late tools/call for toolu_c is also recorded in unemittedToolCalls so MCP fails fast
		assert.ok(c.unemittedToolCalls.has("toolu_c"));
	});

	it("maps Claude Code's sanitized MCP tool names (dots/colons -> underscores) back to pi's tool names", () => {
		const tools = [
			{ name: "lsp.hover", description: "Hover", parameters: { type: "object", properties: {} } },
			{ name: "git:status", description: "Git status", parameters: { type: "object", properties: {} } },
		];
		const { customToolNameToPi } = __test.resolveMcpTools({ messages: [], tools });
		assert.strictEqual(__test.piToolNameFor("mcp__custom-tools__lsp.hover", customToolNameToPi), "lsp.hover");
		assert.strictEqual(__test.piToolNameFor("mcp__custom-tools__lsp_hover", customToolNameToPi), "lsp.hover");
		assert.strictEqual(__test.piToolNameFor("mcp__custom-tools__git_status", customToolNameToPi), "git:status");
	});
});
