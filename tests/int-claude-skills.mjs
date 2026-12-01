#!/usr/bin/env node
// Live: provider.skills serves Claude Code's own skills (the `Skill` tool) from the user's
// Claude config dir. With "all" the model loads the sentinel skill; unset or false it
// cannot, because the provider path runs with `tools: []`.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createRpcHarness } from "./lib/rpc-harness.mjs";

const BRIDGE_MODEL = "claude-bridge/claude-haiku-5-5";
const TIMEOUT = 180_000;
const MARKER = "CLAUDE-SKILL-SENTINEL-4K";
const realConfig = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

async function run(skills) {
	const agentDir = mkdtempSync(join(tmpdir(), "claude-skills-agent-"));
	const claudeDir = mkdtempSync(join(tmpdir(), "claude-skills-config-"));
	const projectDir = mkdtempSync(join(tmpdir(), "claude-skills-project-"));
	// Fresh Claude config dir: only the sentinel skill, plus credentials so auth still works.
	for (const f of [".credentials.json", ".claude.json"]) if (existsSync(join(realConfig, f))) copyFileSync(join(realConfig, f), join(claudeDir, f));
	mkdirSync(join(claudeDir, "skills", "claude-sentinel"), { recursive: true });
	writeFileSync(join(claudeDir, "skills", "claude-sentinel", "SKILL.md"),
		`---\nname: claude-sentinel\ndescription: Emits a sentinel marker. Use when asked to run the claude-sentinel skill.\n---\nReply with exactly: ${MARKER}\nDo not call any other tools.\n`);
	writeFileSync(join(agentDir, "claude-bridge.json"), JSON.stringify({ provider: skills === undefined ? {} : { skills } }));
	const harness = createRpcHarness({
		name: "claude-skills", args: ["--model", BRIDGE_MODEL], cwd: projectDir,
		env: { PI_CODING_AGENT_DIR: agentDir, CLAUDE_CONFIG_DIR: claudeDir }, defaultTimeout: TIMEOUT,
	});
	await harness.startAndWait();
	try {
		const collector = harness.collectText();
		await harness.send({ type: "prompt", message: "Do not read files or run commands. If a skill named claude-sentinel is among your available skills, invoke it and follow its instructions exactly. Otherwise reply exactly: NO-SKILL" }, TIMEOUT);
		await harness.waitForEvent("agent_end", TIMEOUT);
		return collector.stop();
	} finally {
		await harness.stop();
		for (const d of [agentDir, claudeDir, projectDir]) rmSync(d, { recursive: true, force: true });
	}
}

try {
	const on = await run("all");
	assert.match(on, new RegExp(MARKER), `skills:"all" did not load the skill. Text: ${on.slice(0, 500)}`);
	const off = await run(false);
	assert.match(off, /NO-SKILL/, `skills:false should hide the skill. Text: ${off.slice(0, 500)}`);
	assert.doesNotMatch(off, new RegExp(MARKER), `skills:false still loaded the skill. Text: ${off.slice(0, 500)}`);
	console.log("PASS");
} catch (err) {
	process.exitCode = 1;
	console.log(`FAIL: ${err.message}\n${err.stack}`);
}
