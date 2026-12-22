/**
 * Every Claude Code launch carries the picked account's token, a misconfigured account
 * fails the turn instead of running on another one, and AskClaude honours its config.
 */
import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const configPath = join(process.env.PI_CODING_AGENT_DIR, "claude-bridge.json");
const writeConfig = (config) => {
	mkdirSync(dirname(configPath), { recursive: true });
	writeFileSync(configPath, JSON.stringify(config));
};
const accounts = { one: { token: "tok-one" }, two: { token: "tok-two" }, broken: { tokenEnv: "CB_TEST_UNSET" } };
writeConfig({ accounts, activeAccount: "two" });

const mod = await import("../src/index.js");
const askClaude = await import("../askclaude/src/index.js");
let provider, command;
const handlers = {};
mod.default({
	on: (name, fn) => { (handlers[name] ??= []).push(fn); },
	registerProvider: (_id, value) => { provider = value; },
	registerCommand: (_name, value) => { command = value; },
});
const model = provider.models[0];
const launches = [];
const fakeQuery = ({ options }) => {
	launches.push(options);
	const gen = (async function* () {
		yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume };
		yield { type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.4 } } } };
		yield { type: "result", subtype: "success", result: "ok", session_id: options.sessionId ?? options.resume };
	})();
	return Object.assign(gen, { interrupt: async () => {}, close() {} });
};
mod.__test.setQuery(fakeQuery);
askClaude.__test.setQuery((params) => { launches.push(params.options); throw new Error("stop here"); });

const tokenOf = (options) => JSON.parse(readFileSync(options.settings, "utf-8")).env.CLAUDE_CODE_OAUTH_TOKEN;
const ask = (options) => provider.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] }, options).result();
const notices = [], statuses = [];
const ui = { notify: (message, type) => notices.push({ message, type }), setStatus: (_key, text) => statuses.push(text) };

beforeEach(() => { launches.length = notices.length = statuses.length = 0; });
after(() => {
	mod.__test.setQuery(null);
	askClaude.__test.setQuery(null);
	rmSync(configPath, { force: true });
});

describe("account wiring", () => {
	it("sends the picked account's token on turns and one-off calls", async () => {
		await ask({ sessionId: "accounts-turn" });
		await ask({ cacheRetention: "none" });
		assert.deepEqual(launches.map(tokenOf), ["tok-two", "tok-two"]);
	});

	it("/claude-account switches the next request, saves the choice and shows its usage", async () => {
		for (const fn of handlers.session_start) fn({}, { cwd: "/tmp", ui, sessionManager: { getSessionId: () => "s" } });
		await command.handler("one", { ui });
		assert.deepEqual(JSON.parse(readFileSync(configPath, "utf-8")), { accounts, activeAccount: "one" });
		await ask({ sessionId: "accounts-switch" });
		assert.equal(tokenOf(launches[0]), "tok-one");
		assert.match(statuses.at(-1), /one .*5h 40%/);
	});

	it("refuses to switch to an account without a token", async () => {
		await command.handler("broken", { ui });
		assert.equal(notices[0].type, "error");
		assert.equal(JSON.parse(readFileSync(configPath, "utf-8")).activeAccount, "one");
	});

	it("fails the turn when the current account's token is gone", async () => {
		writeConfig({ accounts: { one: { tokenEnv: "CB_TEST_UNSET" } }, activeAccount: "one" });
		const reply = await ask({ sessionId: "accounts-broken" });
		assert.equal(reply.stopReason, "error");
		assert.match(reply.errorMessage, /account "one" has no token/);
		assert.equal(launches.length, 0);
	});
});

describe("AskClaude config", () => {
	const register = (config) => {
		writeConfig(config);
		let tool;
		askClaude.default({ on() {}, registerTool: (value) => { tool = value; } });
		return tool;
	};
	const run = (tool, params) => tool.execute("id", { prompt: "q", isolated: true, ...params }, undefined, undefined, { cwd: "/tmp" });

	it("runs on the picked account", async () => {
		await run(register({ accounts, activeAccount: "two" }), {});
		assert.equal(tokenOf(launches[0]), "tok-two");
	});

	it("allowFullMode: false removes and refuses full mode", async () => {
		const tool = register({ askClaude: { allowFullMode: false, description: "mine" } });
		assert.equal(tool.description, "mine");
		assert.deepEqual(tool.parameters.properties.mode.enum, ["read", "none"]);
		assert.match((await run(tool, { mode: "full" })).content[0].text, /full mode is disabled/);
		assert.equal(launches.length, 0);
	});

	it("offers full mode by default, and nothing when disabled", () => {
		assert.ok(register({}).parameters.properties.mode.enum.includes("full"));
		assert.equal(register({ askClaude: { enabled: false } }), undefined);
	});
});
