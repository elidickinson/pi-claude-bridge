#!/usr/bin/env node
// Does carrying Claude Code's own context attachment records into a rebuilt
// session make the rebuilt request cache-exact, or does CC re-inject / duplicate
// its context anyway? See eli/rebuilds-carry.md for the measured results.
//
//   node --import tsx diag/probe-rebuild-carry.mjs [--model claude-haiku-5-5] [--out DIR]
//
// Arms, each resuming the same project with the same continuation prompt:
//   control        the native session file, as is (must read back in full, else invalid)
//   carry          a rebuild that carries every attachment record verbatim
//                  (diag/lib/session-writer.mjs rebuildRecords), pi-form tool results
//   carry-native   the same rebuild with CC's tool_result shape and tool_use inputs
// Must run outside the sandbox (needs the local Claude login).

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createSession, deleteSession, openSession, readSession } from "cc-session-io";
import { collectCarriedAttachments, normalizeAnchors } from "../src/attachments.js";
import { importHistory } from "../src/session-sync.js";
import { FIRST_PARTY_ENV } from "./lib/first-party.mjs";
import { compareRequestBodies } from "./lib/request-diff.mjs";
import { rebuildRecords } from "./lib/session-writer.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
	const index = args.indexOf(`--${name}`);
	return index === -1 ? fallback : args[index + 1];
};
const MODEL = flag("model", "claude-haiku-5-5");
const EFFORT = "medium";
const CC_SETTINGS = {
	autoMemoryEnabled: false,
	claudeMdExcludes: ["**/CLAUDE.md", "**/AGENTS.md", "**/.claude/rules/**"],
	includeGitInstructions: false,
};
const EXTRA_ARGS = { "strict-mcp-config": null, "thinking-display": "summarized" };
const OUT = flag("out") ?? mkdtempSync(join(tmpdir(), "probe-carry-"));
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR;

const textOf = (content) => typeof content === "string" ? content
	: (content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");

function toolServer() {
	const server = new McpServer({ name: "custom-tools", version: "1.0.0" }, { capabilities: { tools: {} } });
	const tools = [{ name: "cache_probe", description: "Returns a fixed cache probe marker.", inputSchema: { type: "object", properties: {} } }];
	server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
	server.server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: "text", text: "FIXED-CACHE-PROBE-RESULT" }] }));
	return { "custom-tools": { type: "sdk", name: "custom-tools", instance: server } };
}

async function freePort() {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

async function waitForPort(port) {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		const open = await new Promise((resolve) => {
			const socket = connect(port, "127.0.0.1", () => { socket.end(); resolve(true); });
			socket.once("error", () => resolve(false));
		});
		if (open) return;
		await delay(100);
	}
	throw new Error(`capture proxy did not listen on ${port}`);
}

async function runTurn({ cwd, proxyUrl, prompt, resume }) {
	const q = query({
		prompt,
		options: {
			cwd,
			model: MODEL,
			tools: [],
			permissionMode: "bypassPermissions",
			allowDangerouslySkipPermissions: true,
			effort: EFFORT,
			settings: CC_SETTINGS,
			settingSources: ["user", "project"],
			maxTurns: 2,
			env: {
				...process.env,
				...FIRST_PARTY_ENV,
				ANTHROPIC_BASE_URL: proxyUrl,
				ENABLE_CLAUDEAI_MCP_SERVERS: "0",
				DISABLE_AUTO_COMPACT: "1",
			},
			extraArgs: EXTRA_ARGS,
			systemPrompt: { type: "preset", preset: "claude_code" },
			mcpServers: toolServer(),
			...(resume ? { resume } : {}),
		},
	});
	let sessionId = null;
	let ccVersion = null;
	let error = null;
	for await (const message of q) {
		if (message.type === "system" && message.subtype === "init") {
			ccVersion = message.claude_code_version;
			if (message.session_id) sessionId = message.session_id;
		}
		if (message.type === "result") {
			sessionId = message.session_id;
			if (message.is_error) error = message.result ?? "Claude Code reported an error";
		}
	}
	if (!sessionId) throw new Error(`no session id${error ? `: ${error}` : ""}`);
	if (error) throw new Error(`query failed: ${error}`);
	return { sessionId, ccVersion };
}

function requestRows(captureDir) {
	const rows = readFileSync(join(captureDir, "index.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
	return rows.filter((row) => /^\/v1\/messages(\?|$)/.test(row.path ?? "") && (row.tools ?? 0) > 0).sort((a, b) => a.n - b.n).map((row) => ({
		...row,
		body: JSON.parse(readFileSync(join(captureDir, `req-${String(row.n).padStart(4, "0")}.json`), "utf8")),
	}));
}

const hasMarker = (request, marker) => (request.body.messages ?? []).some((message) => textOf(message.content).includes(marker));

function armRequest(captureDir, afterN, marker) {
	const requests = requestRows(captureDir).filter((request) => request.n > afterN && hasMarker(request, marker));
	if (!requests.length) throw new Error(`no request after #${afterN} carried ${marker}; see ${captureDir}`);
	if (requests[0].status !== 200 || !requests[0].usage) throw new Error(`first request carrying ${marker} was not a measured 200: ${JSON.stringify(requests.map((r) => [r.n, r.status]))}`);
	return { request: requests[0], count: requests.length };
}

const maxN = (captureDir) => {
	if (!existsSync(join(captureDir, "index.jsonl"))) return 0;
	const lines = readFileSync(join(captureDir, "index.jsonl"), "utf8").split("\n").filter(Boolean);
	return lines.length ? Math.max(...lines.map((line) => JSON.parse(line).n)) : 0;
};

const shape = (message) => message && {
	role: message.role,
	blocks: typeof message.content === "string" ? "string" : (message.content ?? []).map((b) => b.type),
};

const SERVED_TOOL_NAMES = { cacheProbe: "mcp__custom-tools__cache_probe" };
const piToolName = (served) => Object.entries(SERVED_TOOL_NAMES).find(([, sdk]) => sdk === served)?.[0] ?? served;

/** Records of a CC session as the pi messages a rebuild is written from, plus
 *  the native record uuid each message came from (for context attachments). */
function piMessages(records) {
	const messages = [];
	const anchors = [];
	const push = (message, uuid) => { messages.push(message); anchors.push(uuid); };
	for (const record of records) {
		const content = record.message?.content;
		if (record.type === "user") {
			const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content ?? [];
			const results = blocks.filter((b) => b.type === "tool_result");
			const rest = blocks.filter((b) => b.type !== "tool_result");
			for (const block of results) {
				const body = Array.isArray(block.content) && block.content.length === 1 && block.content[0].type === "text" ? block.content[0].text : block.content;
				push({ role: "toolResult", toolCallId: block.tool_use_id, content: body, ...(block.is_error ? { isError: true } : {}), timestamp: 1 }, record.uuid);
			}
			if (rest.length) push({ role: "user", content: rest, timestamp: 1 }, record.uuid);
		} else if (record.type === "assistant") {
			push({
				role: "assistant",
				provider: "claude-bridge",
				timestamp: 1,
				content: (typeof content === "string" ? [{ type: "text", text: content }] : content ?? []).map((block) =>
					block.type === "tool_use" ? { type: "toolCall", id: block.id, name: piToolName(block.name), arguments: block.input }
					: block.type === "thinking" ? { type: "thinking", thinking: block.thinking, thinkingSignature: block.signature }
					: block),
			}, record.uuid);
		}
	}
	return { messages, anchors };
}

async function main() {
	mkdirSync(OUT, { recursive: true });
	const cwd = join(OUT, `probe-cwd-${process.pid}-${Date.now()}`);
	const captureDir = join(OUT, "capture");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(captureDir, { recursive: true });
	const port = await freePort();
	const proxyLog = openSync(join(OUT, "proxy.log"), "w");
	const proxy = spawn(process.execPath, [join(REPO, "diag/capture-proxy.mjs"), "--port", String(port), "--out", captureDir], { stdio: ["ignore", "ignore", proxyLog] });
	const extraSessions = [];
	let sessionId = null;
	let versions = new Set();
	try {
		await waitForPort(port);
		const proxyUrl = `http://127.0.0.1:${port}`;
		const seedMarker = `[CARRY-SEED-${process.pid}]`;
		const start = maxN(captureDir);
		const seed = await runTurn({ cwd, proxyUrl, prompt: `${seedMarker} Call cache_probe exactly once, then reply with exactly: seeded.` });
		sessionId = seed.sessionId;
		versions.add(seed.ccVersion);
		const seedRequests = requestRows(captureDir).filter((r) => r.n > start && r.status === 200 && hasMarker(r, seedMarker));
		if (!seedRequests.length) throw new Error("seed prompt did not reach capture");
		const cached = seedRequests.at(-1);
		const jsonl = readFileSync(openSession({ sessionId, projectPath: cwd, claudeDir: CLAUDE_DIR }).jsonlPath, "utf8");
		writeFileSync(join(OUT, "native-session.jsonl"), jsonl);
		const native = jsonl.split("\n").filter(Boolean).map((line) => JSON.parse(line));
		const attachments = native.filter((r) => r.type === "attachment").map((r) => r.attachment.type);
		console.log(`seed #${cached.n} cacheRead ${cached.usage.cacheRead} write ${cached.usage.cacheWrite}; attachments ${JSON.stringify(attachments)}`);

		const { messages, anchors } = piMessages(native);
		const projectDir = dirname(openSession({ sessionId, projectPath: cwd, claudeDir: CLAUDE_DIR }).jsonlPath);
		const arms = { control: { sessionId } };
		for (const nativeToolDetails of [false, true]) {
			const { records, placed, omitted } = rebuildRecords({ native, messages, servedToolNames: SERVED_TOOL_NAMES, projectPath: cwd, model: MODEL, nativeToolDetails });
			const id = randomUUID();
			const path = join(projectDir, `${id}.jsonl`);
			writeFileSync(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
			writeFileSync(join(OUT, `records-${nativeToolDetails ? "carry-native" : "carry"}.json`), JSON.stringify({ placed, omitted, records }, null, 1));
			extraSessions.push(id);
			arms[nativeToolDetails ? "carry-native" : "carry"] = { sessionId: id };
		}
		// The bridge's own rebuild path: importHistory plus the carried context records.
		{
			const id = randomUUID();
			const session = createSession({ sessionId: id, projectPath: cwd, claudeDir: CLAUDE_DIR, model: MODEL });
			const carried = collectCarriedAttachments(native, { context: true });
			const normalized = normalizeAnchors(native, anchors);
			importHistory(session, messages, new Map(Object.entries(SERVED_TOOL_NAMES)), carried, undefined, normalized);
			session.save();
			writeFileSync(join(OUT, "records-bridge.json"), JSON.stringify({ carried: carried.map((c) => ({ type: c.attachment.type, anchorUuid: c.anchorUuid, fields: c.fields ? Object.keys(c.fields) : [] })), records: session.records }, null, 1));
			extraSessions.push(id);
			arms["carry-bridge"] = { sessionId: id };
		}

		const results = {};
		for (const [arm, spec] of Object.entries(arms)) {
			const id = spec.sessionId;
			const marker = `[CARRY-${arm}-${process.pid}-${Date.now()}]`;
			const before = maxN(captureDir);
			const turn = await runTurn({ cwd, proxyUrl, prompt: `${marker} Resume this history and reply with exactly: continued.`, resume: id });
			versions.add(turn.ccVersion);
			const { request, count } = armRequest(captureDir, before, marker);
			const shortfall = (cached.usage.cacheRead + cached.usage.cacheWrite) - request.usage.cacheRead;
			const diff = compareRequestBodies(cached.body, request.body, { prefixOnly: true });
			results[arm] = {
				request: request.n, requestsCarryingMarker: count,
				cacheRead: request.usage.cacheRead, cacheWrite: request.usage.cacheWrite, shortfall,
				messageCount: request.body.messages.length,
				messages0: shape(request.body.messages[0]),
				systemMessages: (request.body.messages ?? []).map((m, i) => [i, m.role]).filter(([, role]) => role === "system"),
				systemBlocks: Array.isArray(request.body.system) ? request.body.system.length : request.body.system ? 1 : 0,
				firstUserTextLength: textOf(request.body.messages[0]?.content).length,
				diffs: diff.normalized.aligned, rawDiffs: diff.raw.aligned.length,
			};
			writeFileSync(join(OUT, `request-${arm}.json`), JSON.stringify({ cached: cached, arm: request, diff }, null, 1));
			console.log(`${arm}: cacheRead ${request.usage.cacheRead} write ${request.usage.cacheWrite} shortfall ${shortfall}; messages ${request.body.messages.length}, first ${JSON.stringify(shape(request.body.messages[0]))}, system-role at ${JSON.stringify(results[arm].systemMessages)}`);
			for (const d of diff.normalized.aligned.slice(0, 12)) console.log(`  ${d.kind} ${d.path ?? ""}${d.afterPath ? ` -> ${d.afterPath}` : ""}`);
		}
		writeFileSync(join(OUT, "report.json"), JSON.stringify({ model: MODEL, versions: { sdk: "0.3.321", bundled: "2.1.321", observed: [...versions] }, attachments, results }, null, 1));
		console.log(`model ${MODEL}; out ${OUT}`);
	} finally {
		closeSync(proxyLog);
		proxy.kill("SIGTERM");
		if (sessionId) deleteSession(sessionId, cwd, CLAUDE_DIR);
		for (const id of extraSessions) deleteSession(id, cwd, CLAUDE_DIR);
	}
}

await main();
