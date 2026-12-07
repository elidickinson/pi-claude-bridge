import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CONTENT_KEY, canCarryInstructions, currentInstructions, instructionsReminder, withReminder } from "../src/instructions.js";

const tool = (name) => ({ name, description: `${name} tool`, parameters: { type: "object", properties: {} } });
const system = (sections, extra = {}) => ({ role: "system", content: "", sections, timestamp: 1, ...extra });
const user = (text) => ({ role: "user", content: text, timestamp: 2 });

describe("currentInstructions", () => {
	it("folds pi's section patches in order, as pi-ai does", () => {
		const messages = [
			system({ preamble: "You are pi.", skills: "<skills>a</skills>" }, { toolsAdded: [tool("read")] }),
			user("hi"),
			system({ skills: "<skills>b</skills>", mcp_servers: "<mcp_servers>x</mcp_servers>" }),
		];
		const now = currentInstructions(messages, "TEXT", "claude_code");
		assert.deepEqual(now.sections, { preamble: "You are pi.", skills: "<skills>b</skills>", mcp_servers: "<mcp_servers>x</mcp_servers>" });
		assert.equal(now.text, "TEXT");
		assert.equal(now.preset, "claude_code");
	});
	it("keeps the system message's own text under a key no section can use", () => {
		const now = currentInstructions([{ role: "system", content: "base prompt", timestamp: 1 }, user("hi")], "T", null);
		assert.deepEqual(now.sections, { [CONTENT_KEY]: "base prompt" });
	});
	it("digests the tool set, so a tool change is visible", () => {
		const a = currentInstructions([system({}, { toolsAdded: [tool("read")] })], "T", null);
		const b = currentInstructions([system({}, { toolsAdded: [tool("read"), tool("bash")] })], "T", null);
		assert.notEqual(a.toolsDigest, b.toolsDigest);
		assert.equal(a.toolsDigest, currentInstructions([system({}, { toolsAdded: [tool("read")] })], "other", null).toolsDigest);
	});
});

describe("canCarryInstructions", () => {
	const stored = { text: "T", sections: { a: "1" }, toolsDigest: "tools", preset: "claude_code" };
	it("carries only when enabled, recorded, and with the same tools and preset", () => {
		assert.equal(canCarryInstructions(stored, { ...stored, sections: { a: "2" } }, true), true);
		assert.equal(canCarryInstructions(stored, { ...stored, sections: { a: "2" } }, false), false, "opt-in");
		assert.equal(canCarryInstructions(undefined, stored, true), false, "a state saved before #310 has nothing to carry into");
		assert.equal(canCarryInstructions(stored, { ...stored, toolsDigest: "other" }, true), false, "tool changes take a full import");
		assert.equal(canCarryInstructions(stored, { ...stored, preset: null }, true), false, "preset changes take a full import");
	});
});

describe("instructionsReminder", () => {
	it("is undefined when no section changed (e.g. only their order did)", () => {
		assert.equal(instructionsReminder({ a: "1", b: "2" }, { b: "2", a: "1" }), undefined);
	});
	it("names changed and added sections with their new text, and lists removed ones", () => {
		const reminder = instructionsReminder(
			{ keep: "UNCHANGED-TEXT", skills: "<skills>old</skills>", gone: "<gone>x</gone>" },
			{ keep: "UNCHANGED-TEXT", skills: "<skills>new</skills>", preamble: "plain text" },
		);
		assert.match(reminder, /^<system-reminder>\n/);
		assert.match(reminder, /\n<\/system-reminder>$/);
		assert.ok(reminder.includes("<skills>new</skills>"));
		assert.ok(reminder.includes("<preamble>\nplain text\n</preamble>"), "untagged sections are wrapped in their name");
		assert.ok(!reminder.includes("UNCHANGED-TEXT"), "unchanged sections are not repeated");
		assert.ok(!reminder.includes("<skills>old"));
		assert.ok(reminder.includes("These sections no longer apply: gone."));
	});
});

describe("withReminder", () => {
	it("puts the reminder first and keeps the prompt's own blocks, images included", () => {
		assert.deepEqual(withReminder("hello", "R"), [{ type: "text", text: "R" }, { type: "text", text: "hello" }]);
		const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } };
		assert.deepEqual(withReminder([image, { type: "text", text: "look" }], "R"), [{ type: "text", text: "R" }, image, { type: "text", text: "look" }]);
	});
});
