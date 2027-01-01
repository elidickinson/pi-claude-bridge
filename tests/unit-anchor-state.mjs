import { it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "cc-session-io";
import { anchorStateAt } from "../src/session-transcript.js";

const thinking = { type: "thinking", thinking: "hmm", signature: "sig" };
const text = (t) => ({ type: "text", text: t });
const toolUse = { type: "tool_use", id: "t1", name: "Read", input: {} };
let root, oldDir;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "anchor-state-"));
	oldDir = process.env.CLAUDE_CONFIG_DIR;
	process.env.CLAUDE_CONFIG_DIR = join(root, "cc");
});
afterEach(() => {
	if (oldDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
	else process.env.CLAUDE_CONFIG_DIR = oldDir;
	rmSync(root, { recursive: true, force: true });
});

/** Save a session ending in `blocks`, let `edit` rewrite the file, and judge `pick(uuid)`. */
function stateOf(blocks, { pick = (uuid) => uuid, edit, decoy = false } = {}) {
	const session = createSession({ projectPath: root, model: "sonnet" });
	session.addUserMessage("prompt");
	if (decoy) {
		session.addAssistantMessage([toolUse]);
		session.addToolResults([{ toolUseId: "t1", content: "DECOY" }]);
	}
	const uuid = session.addAssistantMessage(blocks);
	session.save();
	const path = session.jsonlPath;
	// A tool result quoting the anchor's own `"uuid":"..."` text, ahead of the real record.
	if (decoy) writeFileSync(path, readFileSync(path, "utf8").replace("DECOY", JSON.stringify(`"uuid":"${uuid}"`).slice(1, -1)));
	edit?.(path, uuid);
	return anchorStateAt({ ccSessionId: session.sessionId, cwd: root }, pick(uuid));
}

it("judges a visible, thinking-only or placeholder reply by the record CC loads", () => {
	assert.equal(stateOf([text("hello")]), "visible");
	assert.equal(stateOf([thinking]), "hidden");
	assert.equal(stateOf([thinking, text("(no content)")]), "hidden");
});

it("reports an anchor missing from the file as absent", () => {
	assert.equal(stateOf([text("hello")], { pick: () => randomUUID() }), "absent");
});

it("resolves a block-index uuid of a multi-block record", () => {
	const block = (i) => (uuid) => uuid.slice(0, 24) + i.toString(16).padStart(12, "0");
	assert.equal(stateOf([thinking, text("real"), toolUse], { pick: block(1) }), "visible");
	assert.equal(stateOf([thinking, text("real"), toolUse], { pick: block(5) }), "absent");
});

it("treats a torn anchor line as absent", () => {
	const tear = (path, uuid) => {
		const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
		const i = lines.findIndex((line) => line.includes(`"uuid":"${uuid}"`));
		writeFileSync(path, [...lines.slice(0, i), lines[i].slice(0, -15)].join("\n"));
	};
	assert.equal(stateOf([text("hello")], { edit: tear }), "absent");
});

it("ignores the anchor's uuid quoted in earlier content", () => {
	assert.equal(stateOf([text("reply")], { decoy: true }), "visible");
	assert.equal(stateOf([thinking], { decoy: true }), "hidden");
});

it("ignores an audit record carrying the anchor's uuid", () => {
	const missing = randomUUID();
	const audit = (path) => appendFileSync(path, JSON.stringify({ type: "api-request", uuid: missing }) + "\n");
	assert.equal(stateOf([text("hello")], { pick: () => missing, edit: audit }), "absent");
});
