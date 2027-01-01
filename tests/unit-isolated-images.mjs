// The isolated path (compaction and branch summaries, extension one-shots, direct pi-ai
// calls) must send the caller's images. It used to send extractUserPrompt's text only,
// which drops image blocks, so an advisor asked about a screenshot answered blind.
// Contexts come from pi-ai's normalizeContext, as pi's ModelRuntime hands them over.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeContext } from "@earendil-works/pi-ai";

const mod = await import("../src/index.js");
const { __test } = mod;
let providerConfig;
mod.default({ on: () => {}, registerProvider: (_name, config) => { providerConfig = config; } });
const model = providerConfig.models[0];

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const user = (content) => ({ role: "user", content, timestamp: 1 });
const text = (t) => ({ type: "text", text: t });
const image = { type: "image", data: PNG, mimeType: "image/png" };
const advisorCall = (messages) => normalizeContext({ systemPrompt: "You are the advisor.", messages });

let launches;
beforeEach(() => {
	launches = [];
	__test.setQuery(({ prompt, options }) => {
		const launch = { options, promptType: typeof prompt, content: (async () => {
			if (typeof prompt === "string") return [text(prompt)];
			const first = await prompt[Symbol.asyncIterator]().next();
			return first.value.message.content;
		})() };
		launches.push(launch);
		const gen = (async function* () {
			await launch.content;
			yield { type: "result", subtype: "success", is_error: false, result: "ZEBRA" };
		})();
		gen.interrupt = async () => {};
		gen.close = () => {};
		return gen;
	});
});
afterEach(() => __test.setQuery(null));

async function runSummary(context) {
	const output = await providerConfig.streamSimple(model, context, { cacheRetention: "none", sessionId: "main" }).result();
	assert.equal(output.stopReason, "stop", output.errorMessage);
	assert.equal(launches.length, 1);
	assert.equal(launches[0].options.persistSession, false, "isolated path");
	return launches[0];
}

describe("images on the isolated path", () => {
	it("a fresh call sends its image to Claude Code", async () => {
		const launch = await runSummary(advisorCall([user([text("What word is in the image?"), image])]));
		const content = await launch.content;
		assert.deepEqual(content.map((b) => b.type), ["text", "image"]);
		assert.deepEqual(content[1].source, { type: "base64", media_type: "image/png", data: PNG });
	});

	it("a follow-up (two user messages) keeps the first message's image", async () => {
		const launch = await runSummary(advisorCall([user([text("What word is in the image?"), image]), user([text("Follow-up focus:\nSpell it.")])]));
		const content = await launch.content;
		assert.deepEqual(content.map((b) => b.type), ["text", "image", "text"]);
		assert.match(content[2].text, /Spell it/);
	});

	it("a text-only call still sends a plain string prompt", async () => {
		const launch = await runSummary(advisorCall([user([text("Summarize.")]), user("And briefly.")]));
		assert.equal(launch.promptType, "string");
		assert.deepEqual(await launch.content, [text("Summarize.\nAnd briefly.")]);
	});
});
