import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { convertPiMessages, sanitizeToolId } from "../src/convert.js";
import { digestMessages } from "../src/message-digests.js";
import { recordedToolResults } from "../src/session-transcript.js";

describe("per-slot recorded tool result matching and sanitized ID deduplication", () => {
	it("does not resurrect a redacted secret or overwrite earlier turns when toolCallId repeats across turns", () => {
		const original = [
			{ role: "user", content: "read readme" },
			{ role: "assistant", provider: "openrouter", content: [{ type: "toolCall", id: "functions.read:0", name: "read", arguments: { path: "README.md" } }] },
			{ role: "toolResult", toolCallId: "functions.read:0", toolName: "read", content: "PUBLIC_README" },
			{ role: "user", content: "read env" },
			{ role: "assistant", provider: "openrouter", content: [{ type: "toolCall", id: "functions.read:0", name: "read", arguments: { path: ".env" } }] },
			{ role: "toolResult", toolCallId: "functions.read:0", toolName: "read", content: "LIVE_API_SECRET_TOKEN" },
		];
		const digests = digestMessages(original);
		const uuids = ["u0", "a0", "r0", "u1", "a1", "r1"];
		const transcript = [
			{ type: "user", uuid: "r0", parentUuid: "a0", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "functions_read_0", content: "PUBLIC_README" }] } },
			{ type: "user", uuid: "r1", parentUuid: "a1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "functions_read_0", content: "LIVE_API_SECRET_TOKEN" }] } },
		];

		const redacted = structuredClone(original);
		redacted[5].content = "[REDACTED]";

		// Both with and without aligned record UUIDs, neither turn may receive LIVE_API_SECRET_TOKEN.
		for (const recMap of [
			recordedToolResults(transcript, digests, redacted, uuids),
			recordedToolResults(transcript, digests, redacted),
		]) {
			const { anthropicMessages } = convertPiMessages(redacted, new Map(), recMap);
			const toolResults = anthropicMessages
				.filter((m) => Array.isArray(m.content) && m.content[0]?.type === "tool_result")
				.map((m) => m.content[0].content);
			assert.deepEqual(toolResults, ["PUBLIC_README", "[REDACTED]"]);
		}
	});

	it("preserves distinct CC-recorded notices across unchanged turns that share a repeated toolCallId", () => {
		const messages = [
			{ role: "user", content: "first" },
			{ role: "assistant", provider: "openrouter", content: [{ type: "toolCall", id: "functions.bash:0", name: "bash", arguments: { command: "cmd1" } }] },
			{ role: "toolResult", toolCallId: "functions.bash:0", toolName: "bash", content: "full-output-1" },
			{ role: "user", content: "second" },
			{ role: "assistant", provider: "openrouter", content: [{ type: "toolCall", id: "functions.bash:0", name: "bash", arguments: { command: "cmd2" } }] },
			{ role: "toolResult", toolCallId: "functions.bash:0", toolName: "bash", content: "full-output-2" },
		];
		const digests = digestMessages(messages);
		const uuids = ["u0", "a0", "r0", "u1", "a1", "r1"];
		const transcript = [
			{ type: "user", uuid: "r0", parentUuid: "a0", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "functions_bash_0", content: "[saved /tmp/cc-1.txt]" }] } },
			{ type: "user", uuid: "r1", parentUuid: "a1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "functions_bash_0", content: "[saved /tmp/cc-2.txt]" }] } },
		];

		const recMap = recordedToolResults(transcript, digests, messages, uuids);
		const { anthropicMessages } = convertPiMessages(messages, new Map(), recMap);
		const toolResults = anthropicMessages
			.filter((m) => Array.isArray(m.content) && m.content[0]?.type === "tool_result")
			.map((m) => m.content[0].content);
		assert.deepEqual(toolResults, ["[saved /tmp/cc-1.txt]", "[saved /tmp/cc-2.txt]"]);
	});

	it("deduplicates distinct toolCallIds that sanitize to the same base identifier", () => {
		const cache = new Map();
		assert.equal(sanitizeToolId("call.1", cache), "call_1");
		assert.equal(sanitizeToolId("call:1", cache), "call_1_2");
		assert.equal(sanitizeToolId("call/1", cache), "call_1_3");
		assert.equal(sanitizeToolId("call.1", cache), "call_1");

		const messages = [
			{ role: "user", content: "parallel" },
			{
				role: "assistant",
				provider: "openrouter",
				content: [
					{ type: "toolCall", id: "call.1", name: "read", arguments: { path: "a" } },
					{ type: "toolCall", id: "call:1", name: "read", arguments: { path: "b" } },
				],
			},
			{ role: "toolResult", toolCallId: "call:1", toolName: "read", content: "RES_COLON" },
			{ role: "toolResult", toolCallId: "call.1", toolName: "read", content: "RES_DOT" },
		];
		const { anthropicMessages } = convertPiMessages(messages);
		const uses = anthropicMessages[1].content.map((b) => [b.id, b.input.path]);
		const results = anthropicMessages[2].content.map((b) => [b.tool_use_id, b.content]);
		assert.deepEqual(uses, [["call_1", "a"], ["call_1_2", "b"]]);
		assert.deepEqual(results, [["call_1_2", "RES_COLON"], ["call_1", "RES_DOT"]]);
	});
});
