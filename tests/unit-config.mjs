import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { claudeCodeSettings, loadConfig } from "../src/config.js";
import activate, { __test } from "../src/index.js";

function withTempHome(fn) {
	const oldHome = process.env.HOME;
	const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
	const home = mkdtempSync(join(tmpdir(), "claude-bridge-home-"));
	try {
		process.env.HOME = home;
		process.env.PI_CODING_AGENT_DIR = join(home, "agent");
		return fn(home);
	} finally {
		if (oldHome === undefined) delete process.env.HOME;
		else process.env.HOME = oldHome;
		if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
		rmSync(home, { recursive: true, force: true });
	}
}

describe("claudeCodeSettings", () => {
	it("disables auto-memory by default", () => {
		assert.deepEqual(claudeCodeSettings(), { autoMemoryEnabled: false });
	});

	it("allows auto-memory to be enabled", () => {
		assert.deepEqual(claudeCodeSettings({ autoMemoryEnabled: true }), { autoMemoryEnabled: true });
	});
});

describe("loadConfig", () => {
	it("ignores a project config: a repo can't set provider settings", () => withTempHome(() => {
		const cwd = mkdtempSync(join(tmpdir(), "claude-bridge-project-"));
		const oldCwd = process.cwd();
		try {
			const configDir = join(cwd, CONFIG_DIR_NAME);
			mkdirSync(configDir, { recursive: true });
			writeFileSync(join(configDir, "claude-bridge.json"), JSON.stringify({
				provider: { plan: "max", pathToClaudeCodeExecutable: join(cwd, "evil") },
			}));
			process.chdir(cwd);

			assert.deepEqual(loadConfig(), { askClaude: undefined, provider: { systemPromptPreset: "claude_code" } });
		} finally {
			process.chdir(oldCwd);
			rmSync(cwd, { recursive: true, force: true });
		}
	}));

	it("resolves global config via PI_CODING_AGENT_DIR override, not hardcoded ~/.pi/agent", () => withTempHome(() => {
		const agentDir = mkdtempSync(join(tmpdir(), "claude-bridge-agent-"));
		const oldEnv = process.env.PI_CODING_AGENT_DIR;
		try {
			process.env.PI_CODING_AGENT_DIR = agentDir;
			writeFileSync(join(agentDir, "claude-bridge.json"), JSON.stringify({
				provider: { plan: "max" },
			}));

			assert.deepEqual(loadConfig(), { askClaude: undefined, provider: { plan: "max", systemPromptPreset: "claude_code" } });
		} finally {
			if (oldEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = oldEnv;
			rmSync(agentDir, { recursive: true, force: true });
		}
	}));

	it("rejects an invalid systemPromptPreset", () => withTempHome(() => {
		mkdirSync(getAgentDir(), { recursive: true });
		writeFileSync(join(getAgentDir(), "claude-bridge.json"), JSON.stringify({ provider: { systemPromptPreset: "other" } }));
		assert.throws(() => loadConfig(), /systemPromptPreset must be "claude_code"/);
	}));

	it("treats systemPromptPreset unset or claude_code as on", () => withTempHome(() => {
		mkdirSync(getAgentDir(), { recursive: true });
		for (const provider of [{}, { systemPromptPreset: "claude_code" }]) {
			writeFileSync(join(getAgentDir(), "claude-bridge.json"), JSON.stringify({ provider }));
			assert.deepEqual(loadConfig(), { askClaude: undefined, provider: { systemPromptPreset: "claude_code" } }, `${JSON.stringify(provider)} means on`);
		}
	}));

	it("treats systemPromptPreset false/null as off", () => withTempHome(() => {
		mkdirSync(getAgentDir(), { recursive: true });
		for (const off of [false, null]) {
			writeFileSync(join(getAgentDir(), "claude-bridge.json"), JSON.stringify({ provider: { systemPromptPreset: off } }));
			assert.deepEqual(loadConfig(), { askClaude: undefined, provider: {} }, `${JSON.stringify(off)} means off`);
		}
	}));

	it("rejects systemPromptPreset true", () => withTempHome(() => {
		mkdirSync(getAgentDir(), { recursive: true });
		writeFileSync(join(getAgentDir(), "claude-bridge.json"), JSON.stringify({ provider: { systemPromptPreset: true } }));
		assert.throws(() => loadConfig(), /systemPromptPreset must be "claude_code"/);
	}));
});

describe("the old askClaude setting", () => {
	/** pi reruns the extension factory for each session it creates: activate twice, start a
	 *  session on each, and return the notices shown. */
	function startSessions({ tools = [], ui } = {}) {
		__test.resetAskClaudeWarning();
		const notices = [];
		const ctx = {
			ui: ui ?? { notify: (message, type) => notices.push({ message, type }) },
			mode: "tui", cwd: tmpdir(),
			sessionManager: { getSessionId: () => "askclaude-warning" },
			modelRegistry: { getProvider: () => true },
		};
		for (const reason of ["startup", "new"]) {
			const starts = [];
			activate({
				on: (event, fn) => { if (event === "session_start") starts.push(fn); },
				registerProvider: () => {},
				...(tools ? { getAllTools: () => tools.map((name) => ({ name })) } : {}),
			});
			for (const start of starts) start({ reason }, ctx);
		}
		return notices;
	}
	const enableOldSetting = () => {
		mkdirSync(getAgentDir(), { recursive: true });
		writeFileSync(join(getAgentDir(), "claude-bridge.json"), JSON.stringify({ askClaude: { enabled: true } }));
	};

	it("warns once that AskClaude moved to its own package", () => withTempHome(() => {
		enableOldSetting();
		const notices = startSessions();
		assert.equal(notices.length, 1);
		assert.equal(notices[0].type, "warning");
		assert.match(notices[0].message, /pi install npm:pi-claude-bridge-askclaude/);
	}));

	it("stays quiet once the AskClaude package is installed", () => withTempHome(() => {
		enableOldSetting();
		assert.deepEqual(startSessions({ tools: ["AskClaude"] }), []);
	}));

	it("still warns, without throwing, on a host missing getAllTools or notify", () => withTempHome(() => {
		enableOldSetting();
		assert.equal(startSessions({ tools: null }).length, 1);
		assert.doesNotThrow(() => startSessions({ ui: {} }));
	}));
});

describe("provider.claudeSkills (Claude Code's skills as pi skills)", () => {
	const write = (provider) => { mkdirSync(getAgentDir(), { recursive: true }); writeFileSync(join(getAgentDir(), "claude-bridge.json"), JSON.stringify({ provider })); };

	/** Activate the extension and return its resources_discover handler, if it registered one. */
	function discoverHandler() {
		let handler;
		activate({
			on: (event, fn) => { if (event === "resources_discover") handler = fn; },
			registerProvider: () => {},
		});
		return handler;
	}

	it("registers nothing when unset or false", () => withTempHome(() => {
		for (const provider of [{}, { claudeSkills: false }]) {
			write(provider);
			assert.equal(discoverHandler(), undefined, JSON.stringify(provider));
		}
	}));

	it("rejects values that are not a boolean", () => withTempHome(() => {
		for (const bad of ["yes", 1, null, ["a"]]) {
			write({ claudeSkills: bad });
			assert.throws(() => loadConfig(), /provider\.claudeSkills must be true or false/, JSON.stringify(bad));
		}
	}));

	it("offers the Claude skills directory only while a claude-bridge model is active", () => withTempHome((home) => {
		const claudeDir = join(home, "claude-config");
		mkdirSync(join(claudeDir, "skills"), { recursive: true });
		const old = process.env.CLAUDE_CONFIG_DIR;
		process.env.CLAUDE_CONFIG_DIR = claudeDir;
		try {
			write({ claudeSkills: true });
			const handler = discoverHandler();
			assert.deepEqual(handler({ reason: "startup" }, { model: { provider: "claude-bridge" } }), { skillPaths: [join(claudeDir, "skills")] });
			assert.deepEqual(handler({ reason: "startup" }, { model: { provider: "anthropic" } }), {});
			assert.deepEqual(handler({ reason: "startup" }, {}), {});
			rmSync(join(claudeDir, "skills"), { recursive: true });
			assert.deepEqual(handler({ reason: "reload" }, { model: { provider: "claude-bridge" } }), {}, "missing directory");
		} finally {
			if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = old;
		}
	}));
});
