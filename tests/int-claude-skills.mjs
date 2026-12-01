#!/usr/bin/env node
// Live: provider.claudeSkills registers Claude Code's user skills as pi skills while a
// bridge model is active, so /skill:name runs them. Without it the command is unknown.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createRpcHarness } from "./lib/rpc-harness.mjs";

const BRIDGE_MODEL = "claude-bridge/claude-haiku-5-5";
const TIMEOUT = 180_000;
const MARKER = "CLAUDE-SKILL-SENTINEL-4K";
const realConfig = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

async function run(provider, { prompt }) {
	const agentDir = mkdtempSync(join(tmpdir(), "claude-skills-agent-"));
	const claudeDir = mkdtempSync(join(tmpdir(), "claude-skills-config-"));
	const projectDir = mkdtempSync(join(tmpdir(), "claude-skills-project-"));
	// Fresh Claude config dir: only the sentinel skill, plus credentials so auth still works.
	for (const f of [".credentials.json", ".claude.json"]) if (existsSync(join(realConfig, f))) copyFileSync(join(realConfig, f), join(claudeDir, f));
	mkdirSync(join(claudeDir, "skills", "claude-sentinel"), { recursive: true });
	writeFileSync(join(claudeDir, "skills", "claude-sentinel", "SKILL.md"),
		`---\nname: claude-sentinel\ndescription: Emits a sentinel marker. Use when asked to run the claude-sentinel skill.\n---\nReply with exactly: ${MARKER}\nDo not call any other tools.\n`);
	writeFileSync(join(agentDir, "claude-bridge.json"), JSON.stringify({ provider }));
	const harness = createRpcHarness({
		name: "claude-skills", args: ["--model", BRIDGE_MODEL], cwd: projectDir,
		env: { PI_CODING_AGENT_DIR: agentDir, CLAUDE_CONFIG_DIR: claudeDir }, defaultTimeout: TIMEOUT,
	});
	await harness.startAndWait();
	try {
		const data = await harness.send({ type: "get_commands" });
		const registered = (data.commands ?? []).some((c) => c.name === "skill:claude-sentinel");
		if (!prompt) return { registered, text: "" };
		const collector = harness.collectText();
		await harness.send({ type: "prompt", message: "/skill:claude-sentinel" }, TIMEOUT);
		await harness.waitForEvent("agent_end", TIMEOUT);
		return { registered, text: collector.stop() };
	} finally {
		await harness.stop();
		for (const d of [agentDir, claudeDir, projectDir]) rmSync(d, { recursive: true, force: true });
	}
}

try {
	const on = await run({ claudeSkills: true }, { prompt: true });
	assert.ok(on.registered, "claudeSkills:true did not register /skill:claude-sentinel");
	assert.match(on.text, new RegExp(MARKER), `/skill:claude-sentinel did not run. Text: ${on.text.slice(0, 500)}`);
	// Unset: the command must not exist. (The model can still find the file on disk, so
	// check the registry, not the reply.)
	const off = await run({}, { prompt: false });
	assert.ok(!off.registered, "/skill:claude-sentinel registered without claudeSkills");
	console.log("PASS");
} catch (err) {
	process.exitCode = 1;
	console.log(`FAIL: ${err.message}\n${err.stack}`);
}
