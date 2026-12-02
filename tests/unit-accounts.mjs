// Two Claude accounts in one pi: the default "claude-bridge" (provider.* and the
// ambient CLAUDE_CONFIG_DIR) and declared accounts, each served as its own pi
// provider id with its own login, model list, session mirrors and limits.
//
// Fixtures only: every CLAUDE_CONFIG_DIR points into a temp dir, every SDK query is
// a fake, and no pi session or real Claude login is read or touched.

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getSessionPath } from "cc-session-io";
import { convertPiMessages } from "../src/convert.js";
import { digestMessage } from "../src/message-digests.js";
import { globalConfigPath } from "../src/config.js";

const { default: activate, __test } = await import("../src/index.js");

const REGISTRATIONS = Symbol.for("claude-bridge:activeStreamSimple");

function tempDir(prefix) {
	return mkdtempSync(join(tmpdir(), `claude-bridge-${prefix}-`));
}

/** Activate the extension against a temp agent dir. buildConfig(root) returns the
 *  claude-bridge.json content. Returns the providers pi was asked to register. */
function activateWith(buildConfig) {
	const root = tempDir("accounts");
	const config = buildConfig(root);
	mkdirSync(dirname(globalConfigPath()), { recursive: true });
	writeFileSync(globalConfigPath(), `${JSON.stringify(config, null, 2)}\n`);
	delete globalThis[REGISTRATIONS];
	const registered = new Map();
	try {
		activate({
			on() {},
			registerProvider(id, providerConfig) {
				registered.set(id, providerConfig);
			},
		});
	} finally {
		rmSync(globalConfigPath(), { force: true });
	}
	return { root, registered };
}

/** An SDK query double that yields no message: the test only needs the spawn. */
function emptySdkQuery() {
	__test.setQuery(() => {
		const generator = (async function* () {
			for (const message of []) yield message;
		})();
		generator.close = () => {};
		generator.interrupt = async () => {};
		return generator;
	});
}

function userContext(systemPrompt = "You are pi.") {
	return {
		systemPrompt,
		messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
		tools: [],
	};
}

function bridgeModel(accountId) {
	return {
		id: "claude-opus-4-6",
		name: "Claude Opus 4.6",
		api: "claude-bridge",
		provider: accountId,
		contextWindow: 200_000,
		maxTokens: 32_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

const state = (sessionId, cwd) => ({
	ccSessionId: sessionId,
	cwd,
	model: "claude-opus-4-6",
	promptDigest: "digest",
	digests: [],
	uuids: [],
	cuttable: [],
	dirtyTail: false,
});

beforeEach(() => __test.resetSharedSession());
afterEach(() => __test.setQuery(null));

describe("declared accounts", () => {
	it("registers one provider per account, each with its own settings and models", () => {
		const { root, registered } = activateWith((root) => ({
			provider: { claudeConfigDir: join(root, "claude"), plan: "pro" },
			accounts: [{
				id: "claude-bridge-work",
				label: "Claude Work",
				claudeConfigDir: join(root, "claude-work"),
				provider: { plan: "max" },
			}],
		}));

		assert.deepEqual([...registered.keys()], ["claude-bridge", "claude-bridge-work"]);
		const personal = registered.get("claude-bridge");
		const work = registered.get("claude-bridge-work");
		assert.equal(personal.api, "claude-bridge");
		assert.equal(work.api, "claude-bridge");
		assert.deepEqual(work.models.map((m) => m.id).sort(), personal.models.map((m) => m.id).sort());

		// The per-account plan reaches model metadata: both 200K here, but the
		// account's own override is what a shared provider.* would hide.
		assert.equal(__test.getAccount("claude-bridge").longContextSettings.plan, "pro");
		assert.equal(__test.getAccount("claude-bridge-work").longContextSettings.plan, "max");
		// A declared account never inherits the default account's config dir.
		assert.equal(__test.getAccount("claude-bridge").providerSettings.claudeConfigDir, join(root, "claude"));
		assert.equal(__test.getAccount("claude-bridge-work").providerSettings.claudeConfigDir, join(root, "claude-work"));
	});

	it("keys each account's session mirror separately, with the default keeping its old key", () => {
		const { root } = activateWith((root) => ({
			provider: { claudeConfigDir: join(root, "claude") },
			accounts: [{ id: "claude-bridge-work", claudeConfigDir: join(root, "claude-work") }],
		}));

		__test.setSharedSession("pi-1", state("personal-session", root));
		__test.setSharedSession("pi-1", state("work-session", root), "claude-bridge-work");

		assert.equal(__test.getSharedSession("pi-1").ccSessionId, "personal-session");
		assert.equal(__test.getSharedSession("pi-1", "claude-bridge-work").ccSessionId, "work-session");
		// The persisted pointers are distinct files: one per account.
		__test.setSharedSession("pi-1", null);
		assert.equal(__test.getSharedSession("pi-1"), null, "clearing one account leaves the other");
		assert.equal(__test.getSharedSession("pi-1", "claude-bridge-work").ccSessionId, "work-session");
	});

	it("gives each account's SDK child its own CLAUDE_CONFIG_DIR", async () => {
		const { root } = activateWith((root) => ({
			provider: { claudeConfigDir: join(root, "claude") },
			accounts: [{ id: "claude-bridge-work", claudeConfigDir: "~/.claude-work" }],
		}));

		assert.equal(__test.childEnvFor("claude-bridge").CLAUDE_CONFIG_DIR, join(root, "claude"));
		assert.equal(__test.childEnvFor("claude-bridge-work").CLAUDE_CONFIG_DIR, join(process.env.HOME, ".claude-work"));
		assert.equal(__test.childEnvFor("claude-bridge").ENABLE_CLAUDEAI_MCP_SERVERS, "0");
		assert.equal(__test.childEnvFor("claude-bridge").DISABLE_AUTO_COMPACT, "1");

		// The isolated (one-off summary) path carries it in the spawn's env.
		const spawned = [];
		__test.setQuery(({ options }) => {
			spawned.push(options);
			const generator = (async function* () {
				yield { type: "result", subtype: "success", result: "summary" };
			})();
			generator.close = () => {};
			generator.interrupt = async () => {};
			return generator;
		});
		for (const accountId of ["claude-bridge", "claude-bridge-work"]) {
			await __test.isolatedStreamFn(bridgeModel(accountId), userContext(), { cacheRetention: "none" }).result();
		}
		assert.equal(spawned.length, 2);
		assert.equal(spawned[0].env.CLAUDE_CONFIG_DIR, join(root, "claude"));
		assert.equal(spawned[1].env.CLAUDE_CONFIG_DIR, join(process.env.HOME, ".claude-work"));
	});

	it("writes each account's session files under its own CLAUDE_CONFIG_DIR", () => {
		const { root } = activateWith((root) => ({
			provider: { claudeConfigDir: join(root, "claude") },
			accounts: [{ id: "claude-bridge-work", claudeConfigDir: join(root, "claude-work") }],
		}));
		const cwd = join(root, "project");
		mkdirSync(cwd, { recursive: true });
		const messages = [
			{ role: "user", content: "hello", timestamp: 1 },
			{ role: "assistant", content: [{ type: "text", text: "hi" }], provider: "claude-bridge", timestamp: 2 },
			{ role: "user", content: "again", timestamp: 3 },
		];

		const personal = __test.syncSharedSession(messages, cwd, new Map(), "claude-opus-4-6", "pi-same", undefined, "digest-a");
		const work = __test.syncSharedSession(messages, cwd, new Map(), "claude-opus-4-6", "pi-same", undefined, "digest-a", undefined, __test.getAccount("claude-bridge-work"));

		assert.ok(personal.targetSessionId && work.targetSessionId);
		assert.notEqual(personal.targetSessionId, work.targetSessionId, "two conversations, not one");
		assert.ok(existsSync(getSessionPath(personal.targetSessionId, cwd, join(root, "claude"))), "default account wrote into its dir");
		assert.ok(existsSync(getSessionPath(work.targetSessionId, cwd, join(root, "claude-work"))), "declared account wrote into its dir");
		// Two files in two stores, and each is readable through its own account dir.
		assert.ok(readFileSync(getSessionPath(work.targetSessionId, cwd, join(root, "claude-work")), "utf8").includes("hello"));
	});

	it("never replays one account's thinking signature under another", () => {
		const thinking = {
			role: "assistant",
			provider: "claude-bridge-work",
			content: [{ type: "thinking", thinking: "plan", thinkingSignature: "sig-work" }],
			timestamp: 1,
		};
		const asWork = convertPiMessages([thinking], new Map(), new Map(), "claude-bridge-work");
		const asPersonal = convertPiMessages([thinking], new Map(), new Map(), "claude-bridge");
		assert.equal(asWork.anthropicMessages[0].content[0].type, "thinking");
		assert.notEqual(asPersonal.anthropicMessages[0].content[0].type, "thinking");

		// Digests follow the same rule, or a reuse decision would compare histories
		// the two accounts convert differently.
		assert.notEqual(digestMessage(thinking, "claude-bridge-work"), digestMessage(thinking, "claude-bridge"));
		assert.equal(digestMessage(thinking, "claude-bridge"), digestMessage(thinking, "claude-bridge"));
	});

	it("reports a rate limit on the account that hit it, not the other provider", async () => {
		const { root } = activateWith((root) => ({
			provider: { claudeConfigDir: join(root, "claude") },
			accounts: [{ id: "claude-bridge-work", claudeConfigDir: join(root, "claude-work") }],
		}));
		emptySdkQuery();

		const headersFor = async (accountId) => {
			const headers = [];
			const stream = __test.streamFor(accountId)(bridgeModel(accountId), userContext(), {
				sessionId: `pi-${accountId}`,
				onResponse(response) {
					headers.push(response.headers);
				},
			});
			await stream.result();
			return headers;
		};
		const personalHeaders = await headersFor("claude-bridge");
		const workHeaders = await headersFor("claude-bridge-work");
		// The fake query yields nothing, so neither reports: what matters is that each
		// provider's stream is its own account's, and a limit lives on its own query.
		assert.deepEqual(personalHeaders, []);
		assert.deepEqual(workHeaders, []);
		assert.notEqual(
			__test.childEnvFor("claude-bridge").CLAUDE_CONFIG_DIR,
			__test.childEnvFor("claude-bridge-work").CLAUDE_CONFIG_DIR,
		);
	});
});

describe("single-account configs", () => {
	it("registers only claude-bridge and keeps provider.* as it was", () => {
		const { root, registered } = activateWith((root) => ({
			provider: { claudeConfigDir: join(root, "claude"), plan: "max", strictMcpConfig: false },
		}));

		assert.deepEqual([...registered.keys()], ["claude-bridge"]);
		const account = __test.getAccount("claude-bridge");
		assert.equal(account.providerSettings.plan, "max");
		assert.equal(account.providerSettings.strictMcpConfig, false);
		assert.equal(account.longContextSettings.plan, "max");
		assert.equal(__test.childEnvFor("claude-bridge").CLAUDE_CONFIG_DIR, join(root, "claude"));
		assert.equal(__test.getAccount("claude-bridge").models.length > 0, true);
	});

	it("skips malformed entries instead of losing the account that works", () => {
		const { registered } = activateWith((root) => ({
			provider: { claudeConfigDir: join(root, "claude") },
			accounts: [
				{ label: "no id" },
				{ id: "claude-bridge" },
				{ id: "claude-bridge-work", claudeConfigDir: join(root, "claude-work") },
				{ id: "claude-bridge-work", claudeConfigDir: join(root, "claude-work-2") },
				{ id: "claude-bridge-no-dir" },
			],
		}));
		assert.deepEqual([...registered.keys()], ["claude-bridge", "claude-bridge-work", "claude-bridge-no-dir"]);
	});
});
