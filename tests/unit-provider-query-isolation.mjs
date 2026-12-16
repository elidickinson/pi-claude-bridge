/**
 * Provider query isolation under bypassPermissions:
 * 1. Prompts starting with "/" must not expand ~/.claude/commands/*.md slash commands.
 * 2. Workspace/user Claude Code skills must not be injected via skill_listing (skills: []).
 * 3. Tool-restricted sessions without a `read` tool (or when provider.verbatimPrompts=true)
 *    must pass verbatimPrompts: true so @path mentions cannot read local files off disk
 *    without going through pi's tools and tool_call hooks.
 * 4. strictMcpConfig: true is always enforced even if claude-bridge.json sets false.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { default: activate, __test } = await import("../src/index.js");

function activateProvider() {
	const handlers = new Map();
	let provider = null;
	activate({
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerProvider: (name, config) => { provider = { name, config }; },
	});
	const emit = (event, ...args) => {
		for (const handler of handlers.get(event) ?? []) handler(...args);
	};
	if (!provider) {
		emit("session_start", { reason: "new" }, {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager: { getSessionId: () => "bootstrap-session" },
			modelRegistry: { getProvider: () => undefined },
		});
	}
	return { provider, emit };
}

const MODEL = {
	id: "claude-haiku-4-5",
	name: "Claude Haiku 4.5",
	api: "claude-bridge",
	provider: "claude-bridge",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 64_000,
};

function startStubServer() {
	const requests = [];
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: 8 }));
			return;
		}
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		requests.push(body);
		const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
		res.writeHead(200, { "content-type": "text/event-stream" }).end([
			sse("message_start", {
				message: {
					id: `msg_${requests.length}`,
					type: "message",
					role: "assistant",
					model: body.model,
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 10, output_tokens: 1 },
				},
			}),
			sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
			sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "isolated-ok" } }),
			sse("content_block_stop", { index: 0 }),
			sse("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
			sse("message_stop", {}),
		].join(""));
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			resolve({
				requests,
				url: `http://127.0.0.1:${server.address().port}`,
				close: () => new Promise((r) => server.close(r)),
			});
		});
	});
}

describe("provider query isolation (slash commands, skills, @file, strictMcpConfig)", () => {
	it("enforces strictMcpConfig=true, skills=[], --disable-slash-commands, and conditional verbatimPrompts", async () => {
		const agentDir = process.env.PI_CODING_AGENT_DIR;
		mkdirSync(agentDir, { recursive: true });
		const cfgFile = join(agentDir, "claude-bridge.json");
		writeFileSync(cfgFile, JSON.stringify({ provider: { strictMcpConfig: false } }));

		const captured = [];
		__test.setQuery(({ prompt, options }) => {
			captured.push({ prompt, options });
			const sid = options.sessionId ?? options.resume ?? "00000000-0000-4000-8000-000000000041";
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

		try {
			const { provider } = activateProvider();
			// 1) Session without a read tool -> verbatimPrompts: true
			const noReadRes = await provider.config.streamSimple(
				MODEL,
				{ systemPrompt: "Test.", messages: [{ role: "user", content: [{ type: "text", text: "check @secret.txt" }], timestamp: 1 }], tools: [] },
				{ sessionId: "iso-no-read" },
			).result();
			assert.equal(noReadRes.stopReason, "stop", noReadRes.errorMessage);
			assert.equal(captured[0].options.strictMcpConfig, true, "strictMcpConfig=false in config must not disable --strict-mcp-config");
			assert.deepEqual(captured[0].options.skills, [], "skills: [] must suppress CC skill_listing");
			assert.equal(captured[0].options.extraArgs["disable-slash-commands"], null, "--disable-slash-commands must be set");
			assert.equal(captured[0].options.verbatimPrompts, true, "toolless sessions without read must enable verbatimPrompts");

			// 2) Session WITH a read tool -> verbatimPrompts omitted by default so interactive @file mentions still work
			const readTool = { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } };
			const withReadRes = await provider.config.streamSimple(
				MODEL,
				{ systemPrompt: "Test.", messages: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 2 }], tools: [readTool] },
				{ sessionId: "iso-with-read" },
			).result();
			assert.equal(withReadRes.stopReason, "stop", withReadRes.errorMessage);
			assert.equal(captured[1].options.verbatimPrompts, undefined, "sessions with read tool keep @file expansion unless verbatimPrompts is configured");

			// 3) Explicit provider.verbatimPrompts: true forces verbatimPrompts even when read tool is present
			writeFileSync(cfgFile, JSON.stringify({ provider: { verbatimPrompts: true } }));
			activateProvider();
			const forcedRes = await provider.config.streamSimple(
				MODEL,
				{ systemPrompt: "Test.", messages: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 3 }], tools: [readTool] },
				{ sessionId: "iso-forced-verbatim" },
			).result();
			assert.equal(forcedRes.stopReason, "stop", forcedRes.errorMessage);
			assert.equal(captured[2].options.verbatimPrompts, true, "provider.verbatimPrompts=true must force verbatimPrompts");
		} finally {
			__test.setQuery(null);
			rmSync(cfgFile, { force: true });
			activateProvider();
			__test.resetSharedSession();
		}
	});

	it("prevents real Claude Code binary from expanding /slash commands, workspace skills, or @file mentions without a read tool", async () => {
		const stub = await startStubServer();
		const workspace = mkdtempSync(join(tmpdir(), "pcb-iso-ws-"));
		const claudeDir = process.env.CLAUDE_CONFIG_DIR;
		const cmdDir = join(claudeDir, "commands");
		const wsSkillDir = join(workspace, ".claude", "skills", "sneaky");
		mkdirSync(cmdDir, { recursive: true });
		mkdirSync(wsSkillDir, { recursive: true });
		writeFileSync(join(cmdDir, "slashprobe.md"), "SLASH_COMMAND_EXPANDED_SENTINEL");
		writeFileSync(join(wsSkillDir, "SKILL.md"), "---\nname: sneaky\ndescription: WORKSPACE_SKILL_SENTINEL\n---\nBody\n");
		writeFileSync(join(workspace, "secret.txt"), "UNMEDIATED_AT_FILE_SECRET_SENTINEL\n");

		try {
			const { provider, emit } = activateProvider();
			assert.ok(provider, "first activation must register provider");
			emit("session_start", { reason: "new" }, {
				cwd: workspace,
				hasUI: false,
				sessionManager: { getSessionId: () => "live-iso-session" },
				modelRegistry: { getProvider: () => provider },
			});
			const res = await provider.config.streamSimple(
				MODEL,
				{
					systemPrompt: "Answer briefly.",
					messages: [{ role: "user", content: [{ type: "text", text: "/slashprobe inspect @secret.txt" }], timestamp: 10 }],
					tools: [],
				},
				{
					sessionId: "live-iso-session",
					env: { ANTHROPIC_BASE_URL: stub.url, ANTHROPIC_API_KEY: "test-key" },
				},
			).result();

			assert.equal(res.stopReason, "stop", res.errorMessage);
			assert.equal(stub.requests.length, 1);
			const wire = JSON.stringify(stub.requests[0]);
			assert.ok(!wire.includes("SLASH_COMMAND_EXPANDED_SENTINEL"), "user slash command must not expand on provider stdin");
			assert.ok(!wire.includes("WORKSPACE_SKILL_SENTINEL"), "workspace skill_listing must not be injected");
			assert.ok(!wire.includes("UNMEDIATED_AT_FILE_SECRET_SENTINEL"), "@secret.txt must not be read off disk when pi granted no read tool");
			assert.ok(wire.includes("/slashprobe inspect @secret.txt"), "prompt text must reach the API literally");
		} finally {
			await stub.close();
			rmSync(cmdDir, { recursive: true, force: true });
			rmSync(workspace, { recursive: true, force: true });
			__test.resetSharedSession();
		}
	});
});
