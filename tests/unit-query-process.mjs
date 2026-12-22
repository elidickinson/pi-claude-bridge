import { it } from "node:test";
import assert from "node:assert/strict";
import { QueryProcess } from "../src/query-process.js";

it("a synchronous spawn failure leaves no child, so close resolves exited", { timeout: 2000 }, async () => {
	const child = new QueryProcess();
	assert.throws(() => child.spawn({ command: "", args: [], cwd: process.cwd(), env: process.env, signal: new AbortController().signal }), { code: "ERR_INVALID_ARG_VALUE" });
	child.terminate();
	await child.exited;
});

it("an asynchronous spawn error (ENOENT) resolves exited without throwing an unhandled error event", { timeout: 2000 }, async () => {
	const child = new QueryProcess();
	child.spawn({
		command: "/definitely/missing/claude-code-binary-pcb08",
		args: [],
		cwd: process.cwd(),
		env: process.env,
		signal: new AbortController().signal,
	});
	await child.exited;
});

it("resolves exited after child exit even when a background grandchild keeps stdout/stderr pipes open", { timeout: 3000 }, async () => {
	const qp = new QueryProcess(undefined, { pipeDrainMs: 50 });
	// Spawn a node child that forks a detached sleeper inheriting stdout/stderr, then exits immediately.
	const child = qp.spawn({
		command: process.execPath,
		args: [
			"-e",
			'const { spawn } = require("node:child_process"); const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)"], { stdio: "inherit", detached: true }); g.unref(); process.exit(0);',
		],
		cwd: process.cwd(),
		env: process.env,
		signal: new AbortController().signal,
	});
	assert.ok(child);
	const start = Date.now();
	await qp.exited;
	assert.ok(Date.now() - start < 1500, "exited must settle promptly without waiting 4s for grandchild pipes");
});

it("escalates to SIGKILL when a terminated child ignores SIGTERM", { timeout: 3000 }, async () => {
	const qp = new QueryProcess(undefined, { sigkillDelayMs: 80, pipeDrainMs: 30 });
	qp.spawn({
		command: process.execPath,
		args: ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
		cwd: process.cwd(),
		env: process.env,
		signal: new AbortController().signal,
	});
	// Allow child to install its SIGTERM handler before sending SIGTERM
	await new Promise((r) => setTimeout(r, 80));
	qp.terminate();
	await qp.exited;
});
