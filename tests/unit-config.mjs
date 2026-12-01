import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { claudeCodeSettings, claudeSkillsOption, loadConfig } from "../src/config.js";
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

describe("provider.skills (Claude Code's own skills)", () => {
	const write = (provider) => writeFileSync(join(getAgentDir(), "claude-bridge.json"), JSON.stringify({ provider }));
	const load = (provider) => { mkdirSync(getAgentDir(), { recursive: true }); write(provider); return loadConfig().provider; };

	it("serves no Claude Code tools when unset, so no skills reach the model", () => withTempHome(() => {
		assert.deepEqual(claudeSkillsOption(load({})), { tools: [] });
	}));

	it("false serves no Claude Code tools either", () => withTempHome(() => {
		assert.deepEqual(claudeSkillsOption(load({ skills: false })), { tools: [] });
	}));

	it("\"all\" and a name list serve the Skill tool, filtered by the SDK option", () => withTempHome(() => {
		assert.deepEqual(claudeSkillsOption(load({ skills: "all" })), { tools: ["Skill"], skills: "all" });
		assert.deepEqual(claudeSkillsOption(load({ skills: ["hallmark", "plug:one"] })), { tools: ["Skill"], skills: ["hallmark", "plug:one"] });
	}));

	it("rejects values that are not false, \"all\" or a list of names", () => withTempHome(() => {
		for (const bad of [true, "none", 3, ["ok", 1], [""], null]) {
			assert.throws(() => load({ skills: bad }), /provider\.skills must be false, "all" or an array/, JSON.stringify(bad));
		}
	}));
});
