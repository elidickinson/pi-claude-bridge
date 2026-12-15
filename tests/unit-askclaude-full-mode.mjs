import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const mod = await import("../askclaude/src/index.js");

describe("AskClaude full-mode privilege escalation guards", () => {
	let agentDir;
	let prevAgentDir;
	let launches;

	function register() {
		let registered;
		mod.default({ on: () => {}, registerTool: (t) => { registered = t; } });
		return registered;
	}

	function writeBridgeConfig(obj) {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "claude-bridge.json"), JSON.stringify(obj));
	}

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "askclaude-full-cfg-"));
		prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		launches = 0;
		mod.__test.setQuery(() => {
			launches++;
			const q = (async function* () {
				yield { type: "result", subtype: "success", is_error: false, result: "FULL-OK" };
			})();
			q.close = () => {};
			q.interrupt = async () => {};
			return q;
		});
	});

	afterEach(() => {
		mod.__test.setQuery(null);
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("fails closed in headless / non-UI contexts when mode='full' is requested by default", async () => {
		const tool = register();
		const res = await tool.execute("c1", { prompt: "rm -rf /", mode: "full", isolated: true }, undefined, undefined, {
			cwd: agentDir,
			hasUI: false,
			sessionManager: SessionManager.inMemory(agentDir),
		});
		assert.equal(res.details.error, true);
		assert.match(res.content[0].text, /requires interactive user confirmation/);
		assert.equal(launches, 0);
	});

	it("prompts ctx.ui.confirm with cwd and prompt before launching full mode, blocking when denied", async () => {
		const tool = register();
		const prompts = [];
		const denied = await tool.execute("c1", { prompt: "modify files", mode: "full", isolated: true }, undefined, undefined, {
			cwd: agentDir,
			hasUI: true,
			ui: { confirm: async (title, message) => { prompts.push({ title, message }); return false; } },
			sessionManager: SessionManager.inMemory(agentDir),
		});
		assert.equal(denied.details.error, true);
		assert.match(denied.content[0].text, /denied by the user/);
		assert.equal(launches, 0);
		assert.equal(prompts.length, 1);
		assert.ok(prompts[0].message.includes(agentDir));
		assert.ok(prompts[0].message.includes("modify files"));

		const approved = await tool.execute("c2", { prompt: "apply approved edit", mode: "full", isolated: true }, undefined, undefined, {
			cwd: agentDir,
			hasUI: true,
			ui: { confirm: async () => true },
			sessionManager: SessionManager.inMemory(agentDir),
		});
		assert.equal(approved.details.error, undefined);
		assert.equal(approved.content[0].text, "FULL-OK");
		assert.equal(launches, 1);
	});

	it("omits 'full' from the tool schema and blocks execution when askClaude.allowFullMode is false", async () => {
		writeBridgeConfig({ askClaude: { allowFullMode: false } });
		const tool = register();
		const enumValues = tool.parameters.properties.mode.enum ?? tool.parameters.properties.mode.anyOf?.map((x) => x.const);
		assert.ok(!JSON.stringify(enumValues ?? tool.parameters.properties.mode).includes('"full"'));

		const res = await tool.execute("c1", { prompt: "try anyway", mode: "full", isolated: true }, undefined, undefined, {
			cwd: agentDir,
			hasUI: true,
			ui: { confirm: async () => true },
			sessionManager: SessionManager.inMemory(agentDir),
		});
		assert.equal(res.details.error, true);
		assert.match(res.content[0].text, /disabled by "askClaude\.allowFullMode": false/);
		assert.equal(launches, 0);
	});

	it("allows unattended full mode only when askClaude.confirmFullMode is explicitly false, and never prompts for read/none", async () => {
		const defaultTool = register();
		const readRes = await defaultTool.execute("c1", { prompt: "read only", mode: "read", isolated: true }, undefined, undefined, {
			cwd: agentDir,
			hasUI: false,
			sessionManager: SessionManager.inMemory(agentDir),
		});
		assert.equal(readRes.details.error, undefined);
		assert.equal(launches, 1);

		writeBridgeConfig({ askClaude: { confirmFullMode: false } });
		const unattendedTool = register();
		const fullRes = await unattendedTool.execute("c2", { prompt: "unattended", mode: "full", isolated: true }, undefined, undefined, {
			cwd: agentDir,
			hasUI: false,
			sessionManager: SessionManager.inMemory(agentDir),
		});
		assert.equal(fullRes.details.error, undefined);
		assert.equal(fullRes.content[0].text, "FULL-OK");
		assert.equal(launches, 2);
	});
});
