import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MCP_TOOL_PREFIX } from "../src/skills.js";
import { promptDigestInput, TOOL_NAME_NOTE, withToolNameNote } from "../src/tool-names.js";

describe("tool-name note (#293)", () => {
	it("leaves pi's prompt untouched when off", () => {
		assert.equal(withToolNameNote("PROMPT", false), "PROMPT");
		assert.equal(withToolNameNote(null, false), undefined);
		assert.equal(withToolNameNote(undefined, false), undefined);
	});

	it("appends one fixed note when on, naming the real prefix", () => {
		assert.equal(withToolNameNote("PROMPT", true), `PROMPT\n\n${TOOL_NAME_NOTE}`);
		assert.equal(withToolNameNote("", true), TOOL_NAME_NOTE);
		assert.ok(TOOL_NAME_NOTE.includes(`${MCP_TOOL_PREFIX}bash`));
		// Same input, same bytes: the note never varies between requests.
		assert.equal(withToolNameNote("PROMPT", true), withToolNameNote("PROMPT", true));
	});

	it("keeps the digest of sessions without the note and changes it with the note", () => {
		assert.equal(promptDigestInput("claude_code", "P", false), JSON.stringify(["claude_code", "P"]));
		assert.equal(promptDigestInput(undefined, undefined, false), JSON.stringify([null, ""]));
		assert.notEqual(promptDigestInput("claude_code", "P", true), promptDigestInput("claude_code", "P", false));
	});
});
