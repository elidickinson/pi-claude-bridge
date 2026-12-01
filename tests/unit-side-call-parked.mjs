// An extension's side call (pi-advisor-flow's ask_advisor) arrives through pi's
// ModelRuntime with the conversation's sessionId while that conversation's query sits
// parked on the very tool call that made it. The main lane took it for a reentrant
// query and discarded the parked query, rebuilding the conversation's Claude Code
// session mid-turn. It must be served standalone and leave the parked query alone.
// Contexts are built with pi-ai's own normalizeContext, as ModelRuntime hands them over.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createSession, getSessionPath } from "cc-session-io";
import { normalizeContext } from "@earendil-works/pi-ai";
import { carriesPiPrompt } from "../src/transcript.js";

const root = process.env.CLAUDE_CONFIG_DIR;
const mod = await import("../src/index.js");
const { __test } = mod;
let providerConfig;
mod.default({ on: () => {}, registerProvider: (_name, config) => { providerConfig = config; } });
const model = providerConfig.models[0];

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const user = (content) => ({ role: "user", content, timestamp: 1 });
const text = (t) => ({ type: "text", text: t });
const image = { type: "image", data: PNG, mimeType: "image/png" };
const tools = [{ name: "read", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } } }];
const result = (id) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [text("file")], isError: false, timestamp: 1 });
const gate = () => { let open; const wait = new Promise((r) => { open = r; }); return { wait, open }; };
const settle = () => new Promise((r) => setTimeout(r, 20));

/** pi's own turn: the session transcript's prompt-state message (sections, real timestamp). */
const piTurn = (messages, withTools = true) => ({
	messages: [
		{ role: "system", content: "", sections: { identity: "You are pi." }, ...(withTools ? { toolsAdded: tools } : {}), timestamp: 1_700_000_000_000 },
		...messages,
	],
});
/** What ModelRuntime.streamSimple hands the provider for an extension's plain call. */
const sideCall = (messages, systemPrompt = "You are the advisor.") => normalizeContext({ systemPrompt, messages });

let scripts, launches;

/** Isolated calls (persistSession:false, one turn) answer at once; main-lane queries follow `scripts`. */
async function promptContent(prompt) {
	if (typeof prompt === "string") return [text(prompt)];
	const first = await prompt[Symbol.asyncIterator]().next();
	const content = first.value.message.content;
	return typeof content === "string" ? [text(content)] : content;
}

beforeEach(() => {
	__test.resetSharedSession();
	__test.activeQueryContexts.clear();
	scripts = [];
	launches = [];
	__test.setQuery(({ prompt, options }) => {
		if (options.persistSession === false) {
			const launch = { isolated: true, options, promptType: typeof prompt, content: promptContent(prompt) };
			launches.push(launch);
			const gen = (async function* () {
				await launch.content;
				yield { type: "result", subtype: "success", is_error: false, result: "side answer" };
			})();
			gen.interrupt = async () => {};
			gen.close = () => {};
			return gen;
		}
		const script = scripts.shift();
		assert.ok(script, "main-lane script queued");
		const sessionId = options.sessionId ?? options.resume;
		launches.push({ isolated: false, options });
		const path = getSessionPath(sessionId, options.cwd, root);
		let parentUuid = null;
		const record = (role, content, uuid) => {
			const builder = createSession({ projectPath: options.cwd, sessionId });
			if (role === "assistant") builder.addAssistantMessage(content);
			else builder.addUserMessage(content);
			const value = { ...builder.records[0], ...(uuid ? { uuid } : {}), parentUuid };
			parentUuid = value.uuid;
			mkdirSync(dirname(path), { recursive: true });
			appendFileSync(path, JSON.stringify(value) + "\n");
			return value;
		};
		const gen = (async function* () {
			const input = prompt[Symbol.asyncIterator]();
			const initial = (await input.next()).value;
			void input.next().catch(() => {});
			record("user", initial.message.content, initial.uuid);
			yield { type: "system", subtype: "init", session_id: sessionId };
			yield { type: "user", isReplay: true, parent_tool_use_id: null, uuid: initial.uuid, session_id: sessionId, message: initial.message };
			const sdkAssistant = (content, id) => {
				const value = record("assistant", content);
				return { type: "assistant", parent_tool_use_id: null, uuid: value.uuid, session_id: sessionId, message: { id, model: model.id, content } };
			};
			if (script.tool) yield sdkAssistant([{ type: "tool_use", id: script.tool, name: "mcp__custom-tools__read", input: { path: "a" } }], `msg_${script.tool}`);
			if (script.wait) await script.wait;
			if (script.tool) {
				for (const c of __test.activeQueryContexts) c.dispatchedToolCalls.add(script.tool);
				const value = record("user", [{ type: "tool_result", tool_use_id: script.tool, content: "file" }]);
				yield { type: "user", parent_tool_use_id: null, uuid: value.uuid, message: value.message };
			}
			yield sdkAssistant([text("main answer")], "msg_final");
			yield { type: "result", subtype: "success", is_error: false, result: "main answer", session_id: sessionId };
		})();
		gen.interrupt = async () => {};
		gen.close = () => {};
		return gen;
	});
});
afterEach(() => __test.setQuery(null));

const call = (context, options = {}) => providerConfig.streamSimple(model, context, { sessionId: "main", ...options });

describe("a side call while the conversation's query is parked on a tool call", () => {
	for (const [label, side] of [
		["an advisor call with a folded prompt", sideCall([user([text("question")])])],
		["a follow-up with a folded prompt", sideCall([user([text("question"), image]), user([text("Follow-up focus:\nmore")])])],
		["a systemless user-only call", normalizeContext({ messages: [user([text("classify this")])] })],
	]) it(`${label} is served standalone and the main turn resumes on its query`, async () => {
		const ask = user([text("research")]), g = gate();
		scripts.push({ tool: "tool-P", wait: g.wait });
		const toolTurn = await call({ messages: [ask], tools }).result();
		assert.equal(toolTurn.stopReason, "toolUse");
		const parked = [...__test.activeQueryContexts].find((c) => c.piSessionId === "main");
		assert.ok(parked, "main query parked");

		const sideOutput = await call(side).result();
		assert.equal(sideOutput.stopReason, "stop", sideOutput.errorMessage);
		assert.equal(launches.at(-1).isolated, true, "side call served on the isolated path");
		assert.equal(parked.discarded, false, "parked query kept");
		assert.ok(__test.activeQueryContexts.has(parked), "parked query still active");

		const continuation = call({ messages: [ask, toolTurn, result("tool-P")], tools });
		await settle();
		g.open();
		const answer = await continuation.result();
		assert.equal(answer.stopReason, "stop", answer.errorMessage);
		assert.deepEqual(answer.content.filter((b) => b.type === "text").map((b) => b.text), ["main answer"]);
		assert.equal(launches.filter((l) => !l.isolated).length, 1, "the main turn resumed on its parked query, no new main-lane query");
	});

	it("pi's own new prompt in the same session still replaces the parked query", async () => {
		const ask = user([text("research")]), g = gate();
		scripts.push({ tool: "tool-P", wait: g.wait });
		await call({ messages: [ask], tools }).result();
		const parked = [...__test.activeQueryContexts].find((c) => c.piSessionId === "main");
		scripts.push({});
		const output = await call(piTurn([user([text("new prompt")])])).result();
		g.open();
		assert.equal(output.stopReason, "stop", output.errorMessage);
		assert.equal(parked.discarded, true);
		assert.equal(launches.filter((l) => !l.isolated).length, 2);
	});

	for (const [label, context] of [
		["a tool-less pi turn", piTurn([user([text("no tools here")])], false)],
		["a tool-less pi turn with an extension-forced prompt", { messages: [{ role: "system", content: "Forced.", timestamp: 1_700_000_000_000 }, user([text("hi")])] }],
	]) it(`${label} of another session still takes the main lane`, async () => {
		const g = gate();
		scripts.push({ tool: "tool-P", wait: g.wait });
		await call({ messages: [user([text("parent")])], tools }).result();
		scripts.push({});
		const output = await call(context, { sessionId: "other" }).result();
		g.open();
		assert.equal(output.stopReason, "stop", output.errorMessage);
		assert.equal(launches.at(-1).isolated, false);
	});

	it("a reentrant child turn with tools still gets its own main-lane query", async () => {
		const g = gate();
		scripts.push({ tool: "tool-P", wait: g.wait });
		await call({ messages: [user([text("parent")])], tools }).result();
		scripts.push({});
		const child = await call({ messages: [user([text("child")])], tools }, { sessionId: "child" }).result();
		g.open();
		assert.equal(child.stopReason, "stop", child.errorMessage);
		assert.equal(launches.at(-1).isolated, false);
	});
});

describe("carriesPiPrompt", () => {
	it("a caller's prompt folded by normalizeContext, or no system message, is not pi's", () => {
		assert.equal(carriesPiPrompt(sideCall([user("q")]).messages), false);
		assert.equal(carriesPiPrompt(normalizeContext({ systemPrompt: "x", tools, messages: [user("q")] }).messages), false);
		assert.equal(carriesPiPrompt([user("q")]), false);
	});

	it("pi's transcript prompt state is pi's: sections, a real timestamp, or more than one system message", () => {
		assert.equal(carriesPiPrompt(piTurn([user("q")]).messages), true);
		assert.equal(carriesPiPrompt(piTurn([user("q")], false).messages), true);
		assert.equal(carriesPiPrompt([{ role: "system", content: "Forced.", timestamp: 1_700_000_000_000 }, user("q")]), true);
		const fold = sideCall([user("q")]).messages;
		assert.equal(carriesPiPrompt([...fold, { role: "system", content: "", toolsAdded: tools, timestamp: 0 }]), true);
		assert.equal(carriesPiPrompt([{ ...fold[0], sections: { identity: "pi" } }, user("q")]), true);
	});
});
