/**
 * OMP's bundled Pi shim does not export `ToolCallArgumentsStream`; a static
 * named import of it failed the whole extension at load time. The bridge must
 * resolve the class at runtime and still stream tool-call arguments when it
 * is absent (and keep using pi-ai's class when present).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ShimToolCallArgumentsStream, createToolCallArgumentsStream } from "../src/tool-call-arguments.js";

describe("ShimToolCallArgumentsStream (no ToolCallArgumentsStream export)", () => {
	it("accumulates partial JSON and finishes with the parsed arguments", () => {
		const stream = new ShimToolCallArgumentsStream();
		assert.deepEqual(stream.append('{"path": "sr'), { path: "sr" });
		assert.equal(stream.text, '{"path": "sr');
		stream.append('c/main.ts", "timeout": 3}');
		assert.deepEqual(stream.finish(), { arguments: { path: "src/main.ts", timeout: 3 } });
	});

	it("reports malformed final arguments instead of throwing", () => {
		const stream = new ShimToolCallArgumentsStream();
		stream.append('{"path": ');
		const { arguments: args, argumentsError } = stream.finish();
		assert.deepEqual(args, {});
		assert.equal(typeof argumentsError, "string");
	});

	it("rejects non-object final arguments", () => {
		const stream = new ShimToolCallArgumentsStream();
		stream.append('["not", "an", "object"]');
		const { arguments: args, argumentsError } = stream.finish();
		assert.deepEqual(args, {});
		assert.equal(typeof argumentsError, "string");
	});

	it("prefers pi-ai's class when the shim exports it", async () => {
		const piAi = await import("@earendil-works/pi-ai");
		const stream = createToolCallArgumentsStream();
		assert.ok(stream instanceof piAi.ToolCallArgumentsStream);
	});
});
