import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession, getSessionPath, openSession } from "cc-session-io";
import { stateFor } from "./lib/session-state.mjs";
import { compareHistory, copyRecording, importHistory, LiveRecording, validateRecording } from "../src/session-sync.js";
import { digestMessages } from "../src/message-digests.js";

const { __test } = await import("../src/index.js");
const user = (content) => ({ role: "user", content, timestamp: 1 });
const assistant = (content) => ({ role: "assistant", content, provider: "claude-bridge", timestamp: 1 });
const say = (text) => assistant([{ type: "text", text }]);
const calls = (...ids) => assistant(ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: { path: id } })));
const prefix = (recorded, count) => Object.fromEntries(Object.entries(recorded).map(([key, values]) => [key, values.slice(0, count)]));
const result = (id) => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text: `result-${id}` }], isError: false, timestamp: 1 });
let root, cwd, oldClaudeDir;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "session-sync-"));
	cwd = root;
	oldClaudeDir = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = join(root, "cc");
	__test.resetSharedSession();
});
afterEach(() => {
	__test.resetSharedSession();
	__test.setPiUI(null);
	if (oldClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
	else process.env.CLAUDE_CONFIG_DIR = oldClaudeDir;
	rmSync(root, { recursive: true, force: true });
});
const sync = (messages, model = "sonnet", sid = "pi", path = cwd) => __test.syncSharedSession(messages, path, new Map(), model, sid, undefined, "");
function seed(messages, extra = {}) {
	const session = createSession({ projectPath: cwd, model: "sonnet" });
	const state = stateFor(session, messages, "sonnet", extra);
	session.save();
	__test.setSharedSession("pi", state);
	return { session, state };
}

describe("digest session decisions", () => {
	it("starts without a resume or state when only system state precedes the first prompt", () => {
		const synced = sync([{ role: "system", content: "system" }, user("hello")]);
		assert.equal(synced.sessionId, null);
		assert.equal(__test.getSharedSession("pi"), null);
	});
	it("plain-resumes exactly equal history without writing any bytes, ignoring system and metadata", () => {
		const priors = [user("hi"), say("hello")];
		const { session } = seed(priors);
		session.addAttachment({ type: "sentinel", value: "must survive" });
		session.save();
		const before = readFileSync(session.jsonlPath);
		const synced = sync([user("hi"), { ...priors[1], timestamp: 900, usage: { output: 500 }, stopReason: "length" }, { role: "system", content: "changed tools" }, user("next")]);
		assert.equal(synced.sessionId, session.sessionId);
		assert.deepEqual(readFileSync(session.jsonlPath), before);
	});
	it("rewrites a hidden tail when a visible reply rules out inline delivery", () => {
		const hidden = assistant([{ type: "thinking", thinking: "silent", thinkingSignature: "sig" }]);
		const priors = [user("hi"), say("hello"), hidden];
		const { session } = seed(priors);
		const synced = __test.syncSharedSession([...priors, user("next")], cwd, new Map(), "sonnet", "pi", undefined, "", "next");
		assert.notEqual(synced.sessionId, session.sessionId);
		assert.equal(synced.inlinePromptUuid, undefined);
	});
	for (const [name, rewrite] of [
		["same-count rewrite", [user("redacted"), say("hello")]],
		["same-count replacement/removal", [say("hello"), say("replacement")]],
		["shorter history", [say("hello")]],
		["unseen assistant", [user("hi"), say("hello"), say("other provider")]],
	]) it(`${name} writes a fresh id and preserves the old transcript`, () => {
		const { session } = seed([user("hi"), say("hello")]);
		const before = readFileSync(session.jsonlPath);
		const synced = sync([...rewrite, user("next")]);
		assert.notEqual(synced.sessionId, session.sessionId);
		assert.deepEqual(synced.recorded.digests, digestMessages(rewrite));
		assert.deepEqual(readFileSync(session.jsonlPath), before);
	});
	it("an inline prompt tail prefix-writes priors plus the trailing user prompt without adding it to recorded (#274)", () => {
		const priors = [user("read"), calls("A"), result("A")];
		const { session } = seed(priors);
		const synced = __test.syncSharedSession([...priors, user("follow up")], cwd, new Map(), "sonnet", "pi", undefined, "", "follow up");
		assert.notEqual(synced.sessionId, session.sessionId);
		assert.equal(synced.forkAt, undefined);
		assert.ok(synced.inlinePromptUuid);
		assert.deepEqual(synced.recorded.digests, digestMessages(priors), "recorded covers priors only; LiveRecording tracks the inline prompt");
		const records = readFileSync(getSessionPath(synced.sessionId, cwd, process.env.CLAUDE_CONFIG_DIR), "utf8").trim().split("\n").map(JSON.parse)
			.filter((r) => r.type === "user" || r.type === "assistant");
		assert.equal(records.at(-1).uuid, synced.inlinePromptUuid);
		assert.equal(records.at(-1).message.content, "follow up");
		assert.equal(records.at(-2).message.content[0].type, "tool_result");
	});
	it("does not inline after an unmatched tool result is dropped and leaves an assistant tail", () => {
		const messages = [user("read"), say("answer"), result("unmatched"), user("follow up")];
		const synced = __test.syncSharedSession(messages, cwd, new Map(), "sonnet", "pi", undefined, "", "follow up");
		assert.equal(synced.inlinePromptUuid, undefined);
	});
	it("model changes rotate even for equal history", () => {
		const priors = [user("hi"), say("hello")];
		const { session } = seed(priors);
		const synced = sync([...priors, user("next")], "opus");
		assert.notEqual(synced.sessionId, session.sessionId);
		assert.equal(__test.getSharedSession("pi").model, "sonnet", "the prior state stays until live progress");
	});
	it("a changed system prompt imports pi's history; an unchanged one resumes", () => {
		const priors = [user("hi"), say("hello")];
		const { session } = seed(priors, { promptDigest: "p1" });
		const next = [...priors, user("next")];
		const withPrompt = (digest) => __test.syncSharedSession(next, cwd, new Map(), "sonnet", "pi", undefined, digest);
		assert.equal(withPrompt("p1").sessionId, session.sessionId);
		const changed = withPrompt("p2");
		assert.notEqual(changed.sessionId, session.sessionId);
		assert.equal(changed.forkAt, undefined, "a fork would keep CC's recorded prompt");
	});
	it("a carried prompt change keeps the session; without carry or across a model change it imports (#310)", () => {
		const priors = [user("hi"), say("hello")];
		const { session } = seed(priors, { promptDigest: "p1" });
		const next = [...priors, user("next")];
		const run = (digest, carry, model = "sonnet") => __test.syncSharedSession(next, cwd, new Map(), model, "pi", undefined, digest, undefined, carry);
		const kept = run("p2", { reminder: "<system-reminder>x</system-reminder>" });
		assert.equal(kept.sessionId, session.sessionId);
		assert.equal(kept.carried, true);
		assert.equal(run("p1", { reminder: undefined }).carried, false, "an unchanged prompt is a plain resume, not a carry");
		assert.equal(run("p2", undefined).carried, false);
		assert.notEqual(run("p2", undefined).sessionId, session.sessionId);
		const moved = run("p2", { reminder: "r" }, "opus");
		assert.equal(moved.carried, false, "a model change still imports");
		assert.notEqual(moved.sessionId, session.sessionId);
	});
	it("a carried change with an inline prompt writes the reminder ahead of the prompt (#310)", () => {
		const priors = [user("read"), calls("A"), result("A")];
		seed(priors, { promptDigest: "p1" });
		const synced = __test.syncSharedSession([...priors, user("follow up")], cwd, new Map(), "sonnet", "pi", undefined, "p2", "follow up", { reminder: "REMINDER" });
		assert.equal(synced.carried, true);
		assert.ok(synced.forkAt === undefined && synced.inlinePromptUuid);
		const records = readFileSync(getSessionPath(synced.sessionId, cwd, process.env.CLAUDE_CONFIG_DIR), "utf8").trim().split("\n").map(JSON.parse)
			.filter((r) => r.type === "user");
		assert.deepEqual(records.at(-1).message.content, [{ type: "text", text: "REMINDER" }, { type: "text", text: "follow up" }]);
	});
	it("unattributed calls import independently and never write provider state", () => {
		const priors = [user("hi"), say("hello")];
		const { session, state } = seed(priors);
		const synced = sync([...priors, user("next")], "sonnet", null);
		assert.notEqual(synced.sessionId, session.sessionId);
		assert.strictEqual(__test.getSharedSession("pi"), state);
	});
	it("missing files import into a new session instead of attempting resume", () => {
		const priors = [user("hi"), say("hello")];
		const { session } = seed(priors);
		unlinkSync(session.jsonlPath);
		assert.notEqual(sync([...priors, user("next")]).sessionId, session.sessionId);
	});
	it("cwd changes never resume a file in an unrelated project", () => {
		const priors = [user("hi"), say("hello")];
		const { session } = seed(priors);
		const synced = sync([...priors, user("next")], "sonnet", "pi", join(cwd, "other"));
		assert.notEqual(synced.sessionId, session.sessionId);
		assert.notEqual(__test.getSharedSession("pi").cwd, join(cwd, "other"), "the import is query-local until progress");
		assert.ok(existsSync(session.jsonlPath));
	});
	for (const [name, model, reply] of [["a prefix-write", "sonnet", say("edited")], ["a full import", "opus", say("b")]]) {
		it(`${name} sends the block Claude Code recorded for unchanged tool results, and pi's form for changed ones`, () => {
			const failed = { ...result("t3"), isError: true };
			const priors = [user("a"), say("b"), user("c"), calls("t1", "t2", "t3"), result("t1"), result("t2"), failed, say("done")];
			const { session } = seed(priors);
			// CC's forms, in CC's key order: output it saved to a file, and an error.
			const notice = [{ type: "text", text: "Output has been saved to tool-results/t.txt" }];
			const cc = {
				t1: { tool_use_id: "t1", type: "tool_result", content: notice },
				t2: { tool_use_id: "t2", type: "tool_result", content: notice },
				t3: { type: "tool_result", content: [{ type: "text", text: "result-t3" }], is_error: true, tool_use_id: "t3" },
			};
			const records = readFileSync(session.jsonlPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
			for (const record of records) if (Array.isArray(record.message?.content)) {
				record.message.content = record.message.content.map((b) => b.type === "tool_result" ? cc[b.tool_use_id] : b);
			}
			writeFileSync(session.jsonlPath, records.map((record) => JSON.stringify(record) + "\n").join(""));
			const redacted = { ...result("t2"), content: [{ type: "text", text: "redacted" }] };
			const synced = sync([priors[0], reply, ...priors.slice(2, 5), redacted, ...priors.slice(6), user("next")], model);
			const written = readFileSync(getSessionPath(synced.sessionId, cwd, process.env.CLAUDE_CONFIG_DIR), "utf8").trim().split("\n").map((line) => JSON.parse(line));
			const results = Object.fromEntries(written.flatMap((r) => Array.isArray(r.message?.content) ? r.message.content : []).filter((b) => b.type === "tool_result").map((b) => [b.tool_use_id, b]));
			assert.equal(JSON.stringify(results.t1), JSON.stringify(cc.t1));
			assert.equal(JSON.stringify(results.t3), JSON.stringify(cc.t3));
			assert.equal(JSON.stringify(results.t2), JSON.stringify({ type: "tool_result", tool_use_id: "t2", content: "redacted" }));
		});
	}
	it("carries attachments to the new transcript without reporting a count mismatch", () => {
		const priors = [user("Review @fixture.txt"), say("noted")];
		const original = createSession({ projectPath: cwd });
		const recorded = importHistory(original, priors, undefined, [{ userOrdinal: 0, parentText: "Review @fixture.txt", attachment: { type: "file", filename: join(cwd, "fixture.txt"), content: { type: "text", file: { filePath: join(cwd, "fixture.txt"), content: "token" } } } }]);
		original.save();
		__test.setSharedSession("pi", { ...recorded, ccSessionId: original.sessionId, cwd, model: "sonnet", promptDigest: "", dirtyTail: true });
		const notices = [];
		__test.setPiUI({ notify: (message) => notices.push(message) });
		const synced = sync([...priors, say("changed tail"), user("next")]);
		assert.equal(openSession({ sessionId: synced.sessionId, projectPath: cwd }).attachments.length, 1);
		assert.deepEqual(notices, []);
		assert.ok(existsSync(original.jsonlPath));
	});
});

describe("actual import recording", () => {
	function imported(messages) {
		const session = createSession({ projectPath: cwd });
		const recorded = importHistory(session, messages);
		session.save();
		assert.deepEqual(recorded.digests, digestMessages(messages));
		const uuids = new Set(session.records.map((r) => r.uuid));
		for (const uuid of recorded.uuids) if (uuid !== null) assert.ok(uuids.has(uuid));
		validateRecording(recorded);
		return { session, recorded };
	}
	it("keeps leading/consecutive omissions aligned, including entirely omitted imports", () => {
		const empty = assistant([]);
		const { recorded } = imported([empty, empty, user("hi"), empty]);
		assert.deepEqual(recorded.uuids.map((uuid) => uuid === null), [true, true, false, true]);
		assert.deepEqual(recorded.cuttable, [false, false, true, false]);
		const synced = sync([empty, empty, user("next")]);
		assert.equal(synced.sessionId, null);
		assert.equal(synced.recorded.digests.length, 2);
		assert.equal(__test.getSharedSession("pi"), null);
	});
	it("unchanged omitted slots resume instead of rebuilding repeatedly", () => {
		const priors = [assistant([]), user("hi"), say("hello"), assistant([])];
		const { session } = seed(priors);
		assert.equal(sync([...priors, user("next")]).sessionId, session.sessionId);
	});
	it("a reply whose only text is a Claude Code placeholder is never cuttable (#311)", () => {
		for (const text of ["(no content)", " [Empty text removed] "]) {
			const priors = [user("hi"), assistant([{ type: "thinking", thinking: "t", thinkingSignature: "sig" }, { type: "text", text }])];
			const { recorded } = imported(priors);
			assert.deepEqual(recorded.cuttable, [true, false], text);
			assert.equal(compareHistory(priors, { ...recorded, cuttable: [true, true] }).cutCount, 1, "a saved cuttable placeholder reply is skipped");
		}
	});
	it("empty text emits a placeholder, unlike no content", () => {
		const { session, recorded } = imported([assistant([]), say("")]);
		assert.notEqual(recorded.digests[0], recorded.digests[1]);
		assert.equal(recorded.uuids[0], null);
		assert.match(JSON.stringify(session.records), /incompatible content omitted/);
	});
	it("does not cut inside parallel results across an omitted assistant", () => {
		const { recorded } = imported([calls("X", "Y"), result("X"), assistant([]), result("Y")]);
		assert.deepEqual(recorded.cuttable, [false, false, false, true]);
		assert.equal(recorded.uuids[1], recorded.uuids[3]);
	});
	it("the final result boundary includes the hoisted steer", () => {
		const { session, recorded } = imported([calls("X", "Y"), result("X"), user("steer"), result("Y")]);
		assert.deepEqual(recorded.cuttable, [false, false, false, true]);
		assert.equal(recorded.uuids[3], session.records.at(-1).uuid);
		assert.equal(session.records.at(-1).message.content, "steer");
	});
	it("synthetic repairs belong to the assistant boundary; dropped results remain omissions", () => {
		const { session, recorded } = imported([calls("X"), say("next"), result("orphan")]);
		assert.match(JSON.stringify(session.records[1]), /no tool result recorded/);
		assert.equal(recorded.uuids[0], session.records[1].uuid);
		assert.equal(recorded.cuttable[0], false, "synthetic repair cannot close pi's outstanding call");
		assert.equal(recorded.uuids[2], null);
		assert.equal(recorded.cuttable[2], false);
	});
	it("a real result arriving after a dangling imported call backs the cut up before the call", () => {
		const priors = [user("hi"), calls("X")];
		const { session, recorded } = imported(priors);
		assert.match(JSON.stringify(session.records.at(-1)), /no tool result recorded/);
		assert.equal(recorded.uuids[1], session.records.at(-1).uuid, "synthetic UUID is informational only");
		assert.deepEqual(recorded.cuttable, [true, false]);
		const live = new LiveRecording(recorded, priors);
		live.assistant(digestMessages([say("continuation")])[0], [], "live-assistant");
		assert.deepEqual(live.recorded.cuttable, [true, false, true], "a new nonempty assistant starts a fresh logical batch");
		const continued = [...priors, result("X")];
		assert.deepEqual(compareHistory(continued, recorded), { commonPrefix: 2, cutCount: 1, equal: false });
		// The future prefix-write path must convert from that cut, retaining the
		// assistant alongside its real result instead of dropping an orphan.
		const suffix = imported(continued.slice(1)).session;
		assert.match(JSON.stringify(suffix.records), /result-X/);
		assert.doesNotMatch(JSON.stringify(suffix.records), /no tool result recorded/);
	});
	it("an omitted assistant between results leaves the logical batch outstanding", () => {
		const priors = [user("hi"), calls("X", "Y"), result("X"), assistant([])];
		const { recorded } = imported(priors);
		assert.deepEqual(recorded.cuttable, [true, false, false, false]);
		assert.equal(compareHistory([...priors, result("Y")], recorded).cutCount, 1);
	});
	for (const stopReason of ["aborted", "error"]) it(`a ${stopReason} tool call does not poison later imported or live batches`, () => {
		const history = [user("first"), { ...calls("X"), stopReason }, user("second"), say("second answer"), user("third"), calls("Z"), result("Z"), say("third answer")];
		const { recorded } = imported(history);
		assert.equal(recorded.cuttable[3], true, "the later text assistant closes the previous logical batch");
		assert.equal(recorded.cuttable[5], false, "the new tool batch still needs its result");
		assert.equal(recorded.cuttable[6], true);
		assert.equal(recorded.cuttable[7], true);
		const live = new LiveRecording(prefix(recorded, 2), history.slice(0, 2));
		live.users(history.slice(0, 3), 2, "second-prompt", true);
		live.assistant(digestMessages([history[3]])[0], [], "second-answer");
		live.users(history.slice(0, 5), 4, "third-prompt", true);
		live.assistant(digestMessages([history[5]])[0], ["Z"], "third-call");
		live.results(history.slice(0, 7));
		live.result("Z", "third-result");
		live.assistant(digestMessages([history[7]])[0], [], "third-answer");
		assert.deepEqual(live.recorded.cuttable.slice(2), [false, true, true, false, true, true]);
		const tail = imported(history.slice(0, 2)).recorded;
		assert.deepEqual(tail.cuttable, [true, false], "an interrupted tail still needs its real result");
		assert.equal(compareHistory([...history.slice(0, 2), result("X")], tail).cutCount, 1);
		assert.deepEqual(tail.cuttable, imported([history[0], { ...history[1], stopReason: "toolUse" }]).recorded.cuttable, "cut safety never depends on metadata-only stopReason");
	});
	it("comparison selects the preceding valid cut when the prefix ends in omissions", () => {
		const messages = [user("hi"), assistant([]), assistant([])];
		const { recorded } = imported(messages);
		assert.deepEqual(compareHistory(messages, recorded), { commonPrefix: 3, cutCount: 1, equal: true });
	});
	it("rejects absent/misaligned arrays and invalid nullable boundaries", () => {
		for (const state of [{}, { digests: [], uuids: [] }, { digests: ["d"], uuids: [], cuttable: [] }, { digests: ["d"], uuids: [null], cuttable: [true] }, { digests: ["d"], uuids: [""], cuttable: [false] }]) assert.throws(() => compareHistory([], state));
		assert.deepEqual(copyRecording(), { digests: [], uuids: [], cuttable: [] });
	});
});

describe("messages pi never keeps (#246)", () => {
	// Each request ends with the trailing user messages it sends; the next request's history says whether pi kept them.
	function notices(requests) {
		const seen = [];
		__test.setPiUI({ notify: (message) => seen.push(message) });
		for (const messages of requests) __test.noticeDroppedTurn("pi", messages);
		return seen;
	}
	it("warns once when a message appended to every request never stays in history", () => {
		const todo = user("Current todo: #1 read files (0/3 done).");
		const history = [user("go")];
		const requests = [];
		for (const id of ["a", "b", "c", "d", "e"]) {
			requests.push([...history, todo]);
			history.push(calls(id), result(id));
		}
		const seen = notices(requests);
		assert.equal(seen.length, 1);
		assert.match(seen[0], /"Current todo: #1 read files \(0\/3 done\)\."/);
	});
	it("retries neither reset the dropped-message streak nor repeat its warning", () => {
		const seen = [];
		__test.setPiUI({ notify: (message) => seen.push(message) });
		const history = [user("go")];
		for (const [i, id] of ["a", "b", "c", "d", "e"].entries()) {
			const request = [...history, user("Current todo: read files")];
			for (const attempt of ["initial", "retry"]) {
				__test.noticeDroppedTurn("pi", request);
				assert.equal(seen.length, i < 3 ? 0 : 1, `request ${id}, ${attempt}`);
			}
			history.push(calls(id), result(id));
		}
	});
	it("stays quiet when pi keeps prompts and steers, and on retries", () => {
		const turn1 = [user("go")];
		const turn2 = [...turn1, calls("a"), result("a"), user("steer")];
		const turn3 = [...turn2, calls("b"), result("b")];
		const turn4 = [...turn3, say("done"), user("next")];
		assert.deepEqual(notices([turn1, turn2, turn2, turn3, turn4, turn4]), []);
	});
});
